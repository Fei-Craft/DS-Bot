// Runs a browser_exec body away from the host process. The model writes the body,
// and a page can talk the model into writing anything, so it must not run with the
// host's Node: it would reach secrets.json, the network and every Bot's files with no
// approval card. See script-child.js for what the body can and cannot reach.
// Supports TypeScript syntax stripping (via code-mode/ts-strip.js) and optional
// persistent named VM sessions across consecutive browser_exec rounds.
import { fork } from 'node:child_process'
import { stripTypeScriptTypes } from 'node:module'
import { fileURLToPath } from 'node:url'
import { probePermissionFlag, unpackedAsarPath, workerReadAllowArgs } from '../sandbox-permission.js'

export const SCRIPT_TIMEOUT = 45_000
const MAX_ANSWER_CHARS = 45_000
const MAX_ERROR_CHARS = 8_000
const MAX_STDERR_CHARS = 2_048
const DEFAULT_MAX_PERSISTENT_SESSIONS = 4
const DEFAULT_SESSION_IDLE_MS = 5 * 60_000
const CHILD_MODULE_PATH = fileURLToPath(new URL('./script-child.js', import.meta.url))

export function resolveChildScriptPath(basePath = CHILD_MODULE_PATH, options) {
  return unpackedAsarPath(basePath, options)
}

function boundScriptAnswer(text) {
  if (typeof text !== 'string' || text.length <= MAX_ANSWER_CHARS) return text
  const suffix = `\n[truncated: browser_exec returned ${text.length} chars; capped at ${MAX_ANSWER_CHARS}. Narrow your script output.]`
  return `${text.slice(0, Math.max(0, MAX_ANSWER_CHARS - suffix.length))}${suffix}`
}

function boundScriptError(text) {
  if (typeof text !== 'string' || text.length <= MAX_ERROR_CHARS) return text
  const suffix = '... [truncated]'
  return `${text.slice(0, Math.max(0, MAX_ERROR_CHARS - suffix.length))}${suffix}`
}

const FALLBACK_WRAP_PREFIX = 'async function __script__() {'
const FALLBACK_WRAP_SUFFIX = '\n}'
let tsStripModulePromise = null

function loadTsStripper() {
  if (!tsStripModulePromise) {
    tsStripModulePromise = import('../code-mode/ts-strip.js').catch((err) => {
      // Allow minimal standalone / app.asar fixtures that do not co-locate code-mode/ts-strip.js
      // or acorn to still import script-runner.js and strip TypeScript via Node's built-in stripper.
      if (err?.code === 'ERR_MODULE_NOT_FOUND') return null
      tsStripModulePromise = null
      throw err
    })
  }
  return tsStripModulePromise
}

function fallbackUnwrapFences(rawCode) {
  const lines = rawCode.split('\n')
  let openIdx = 0
  while (openIdx < lines.length && lines[openIdx].trim() === '') openIdx++
  let closeIdx = lines.length - 1
  while (closeIdx > openIdx && lines[closeIdx].trim() === '') closeIdx--
  if (openIdx >= closeIdx) return rawCode
  const openLine = lines[openIdx].replace(/\r$/, '')
  const closeLine = lines[closeIdx].replace(/\r$/, '')
  if (!/^[ \t]*```(?:js|ts|javascript|typescript)?[ \t]*$/i.test(openLine) || !/^[ \t]*```[ \t]*$/.test(closeLine)) {
    return rawCode
  }
  const out = lines.slice()
  out[openIdx] = lines[openIdx].endsWith('\r') ? '\r' : ''
  out[closeIdx] = lines[closeIdx].endsWith('\r') ? '\r' : ''
  return out.join('\n')
}

async function prepareScriptBody(body) {
  const raw = String(body ?? '')
  const tsStrip = await loadTsStripper()
  if (tsStrip) {
    const unwrapped = tsStrip.unwrapCodeFences(raw)
    const stripped = tsStrip.stripTypeScriptSyntax(unwrapped.code)
    if (stripped.error) {
      const msg = String(stripped.error.message || 'Invalid script syntax')
      return { error: msg.startsWith('SyntaxError') ? msg : `SyntaxError: ${msg}` }
    }
    return { code: stripped.code }
  }
  const unwrapped = fallbackUnwrapFences(raw)
  try {
    const out = stripTypeScriptTypes(FALLBACK_WRAP_PREFIX + unwrapped + FALLBACK_WRAP_SUFFIX)
    return { code: out.slice(FALLBACK_WRAP_PREFIX.length, -FALLBACK_WRAP_SUFFIX.length) }
  } catch (err) {
    const msg = String(err?.message || 'Invalid script syntax')
    return { error: msg.startsWith('SyntaxError') ? msg : `SyntaxError: ${msg}` }
  }
}

// The child sees none of the host's environment (keys, tokens, DSH_HOME). Windows needs
// SystemRoot to start a process; the desktop app's host is Electron run as Node, and so
// must the child be.
function childEnv() {
  const env = {}
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
  return env
}

function childExecArgv() {
  // The host's flags (loaders, --expose-internals) are not the child's.
  // Omit --allow-fs-write, --allow-child-process, and --allow-worker for defense in depth.
  const args = ['--max-old-space-size=128']
  if (probePermissionFlag(childEnv())) {
    args.push('--permission', ...workerReadAllowArgs())
  }
  return args
}

function stopChildProcess(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return
  const target = child
  try { target.kill('SIGTERM') } catch {}
  if (target.exitCode !== null || target.signalCode !== null) return
  const clear = () => {
    clearTimeout(killTimer)
    target.off?.('exit', clear)
    target.off?.('error', clear)
  }
  const killTimer = setTimeout(() => {
    clear()
    if (target.exitCode === null && target.signalCode === null) {
      try { target.kill('SIGKILL') } catch {}
    }
  }, 2_000)
  killTimer.unref?.()
  target.once('exit', clear)
  target.once('error', clear)
}

/**
 * Bounded pool of persistent QuickJS child processes keyed by session name.
 * Evicts LRU entries past `maxSessions`, closes idle sessions after `idleTimeoutMs`,
 * and records killed/crashed sessions so the next run reports that state was rebuilt.
 */
export function createScriptSessionPool({
  maxSessions = DEFAULT_MAX_PERSISTENT_SESSIONS,
  idleTimeoutMs = DEFAULT_SESSION_IDLE_MS,
} = {}) {
  const entries = new Map() // key -> { key, child, readyPromise, stderrTail, activeRun, idleTimer, lastUsed, disposed }
  const rebuiltNotice = new Set()
  let nextRunId = 0
  let poolDisposed = false

  const destroyEntry = (entryOrKey, { markRebuilt = false, reason = 'Script session was closed before it became ready.' } = {}) => {
    const entry = typeof entryOrKey === 'string' ? entries.get(entryOrKey) : entryOrKey
    if (!entry) return
    if (entries.get(entry.key) === entry) entries.delete(entry.key)
    if (markRebuilt && !poolDisposed) {
      rebuiltNotice.delete(entry.key)
      rebuiltNotice.add(entry.key)
      if (rebuiltNotice.size > 64) {
        const oldest = rebuiltNotice.values().next().value
        if (oldest !== undefined) rebuiltNotice.delete(oldest)
      }
    }
    if (entry.disposed) return
    entry.disposed = true
    if (entry.readyPending) {
      entry.readyPending = false
      try { entry.rejectReady?.(new Error(reason)) } catch {}
    }
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer)
      entry.idleTimer = null
    }
    entry.child?.stderr?.destroy()
    stopChildProcess(entry.child)
  }

  const scheduleIdle = (entry) => {
    if (entry.idleTimer) clearTimeout(entry.idleTimer)
    if (poolDisposed || !idleTimeoutMs || idleTimeoutMs <= 0) return
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null
      if (!entry.activeRun && !entry.readyPending) destroyEntry(entry.key)
    }, idleTimeoutMs)
    entry.idleTimer.unref?.()
  }

  const evictIfNeeded = () => {
    if (entries.size < maxSessions) return
    const candidates = [...entries.values()]
      .filter(e => !e.activeRun && !e.readyPending)
      .sort((a, b) => a.lastUsed - b.lastUsed)
    for (const victim of candidates) {
      if (entries.size < maxSessions) break
      destroyEntry(victim.key, { markRebuilt: true })
    }
  }

  const spawnPersistentEntry = (key) => {
    evictIfNeeded()
    const child = fork(resolveChildScriptPath(), [], {
      execArgv: childExecArgv(),
      env: childEnv(),
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      serialization: 'json',
      windowsHide: true,
    })
    const entry = {
      key,
      child,
      readyPromise: null,
      readyPending: true,
      rejectReady: null,
      stderrTail: '',
      activeRun: null,
      idleTimer: null,
      lastUsed: Date.now(),
      disposed: false,
    }
    child.stderr?.on('data', chunk => {
      entry.stderrTail = (entry.stderrTail + chunk.toString('utf8')).slice(-MAX_STDERR_CHARS)
    })
    child.stderr?.on('error', () => {})

    let resolveReady
    let rejectReady
    entry.readyPromise = new Promise((resolve, reject) => {
      resolveReady = () => {
        entry.readyPending = false
        resolve()
      }
      rejectReady = (err) => {
        entry.readyPending = false
        reject(err)
      }
    })
    entry.rejectReady = rejectReady
    entry.readyPromise.catch(() => {})

    child.on('message', async (message) => {
      if (entry.disposed) return
      if (message?.type === 'ready') {
        resolveReady()
        return
      }
      const run = entry.activeRun
      if (!run) return
      if (message?.type === 'done') {
        if (message.runId !== undefined && message.runId !== run.runId) return
        if (typeof message.error === 'string') run.fail(new Error(boundScriptError(message.error)), { fatal: message.fatal === true })
        else if (typeof message.answer === 'string' || message.answer === null) run.succeed(boundScriptAnswer(message.answer))
        else run.fail(new Error('Script produced an answer that is not text.'), { fatal: message.fatal === true })
        return
      }
      if (message?.type !== 'call' || typeof message.name !== 'string' || typeof message.args !== 'string') return
      let reply
      try {
        if (!Object.hasOwn(run.helpers, message.name)) throw new Error(`${message.name} is not a browser helper.`)
        const args = JSON.parse(message.args)
        const value = await run.helpers[message.name](...(Array.isArray(args) ? args : []))
        const json = JSON.stringify(value)
        reply = { id: message.id, ok: true, value: json === undefined ? null : json }
      } catch (error) {
        reply = { id: message.id, ok: false, error: String(error?.message ?? error) }
      }
      if (!entry.disposed && entry.activeRun === run) {
        try { child.send(reply) } catch {}
      }
    })

    const onEnd = (errText) => {
      if (entry.disposed) return
      const run = entry.activeRun
      const wasActive = Boolean(run)
      destroyEntry(entry, { markRebuilt: wasActive, reason: errText })
      if (run) run.fail(new Error(errText))
    }
    child.on('error', error => onEnd(`Script session stopped: ${error?.message ?? error}`))
    child.on('close', (code, exitSignal) => {
      const detail = entry.stderrTail.trim()
      const suffix = detail ? `: ${boundScriptError(detail)}` : '.'
      onEnd(`Script session stopped before it finished (${exitSignal ?? `exit ${code}`})${suffix}`)
    })

    entries.set(key, entry)
    try { child.send({ type: 'start', persistent: true, wait: SCRIPT_TIMEOUT }) } catch (err) {
      onEnd(`Could not start script session: ${err?.message ?? err}`)
    }
    return entry
  }

  const sessionQueues = new Map() // key -> Promise tail for per-session concurrency serialization

  async function runSerialized(key, fn) {
    const prev = sessionQueues.get(key) ?? Promise.resolve()
    let release
    const next = new Promise(resolve => { release = resolve })
    const chained = prev.then(() => next)
    sessionQueues.set(key, chained)
    await prev
    try {
      return await fn()
    } finally {
      release()
      if (sessionQueues.get(key) === chained) sessionQueues.delete(key)
    }
  }

  async function run(sessionKey, body, helpers, { timeout = SCRIPT_TIMEOUT, signal, onTimerControl } = {}) {
    const key = String(sessionKey)
    return runSerialized(key, async () => {
      if (poolDisposed) throw new Error('The script session pool is closed.')
      const prepared = await prepareScriptBody(body)
      if (prepared.error) throw new Error(prepared.error)

      const abortError = () => {
        const reason = signal?.reason
        if (reason instanceof Error) return reason
        return new Error(typeof reason === 'string' && reason ? reason : 'The browser script was aborted.')
      }
      if (signal?.aborted) throw abortError()

      const wasRebuilt = rebuiltNotice.delete(key)
      let entry = entries.get(key)
      if (!entry || entry.disposed || entry.child.exitCode !== null || entry.child.signalCode !== null) {
        entry = spawnPersistentEntry(key)
      }
      if (entry.idleTimer) {
        clearTimeout(entry.idleTimer)
        entry.idleTimer = null
      }
      entry.lastUsed = Date.now()

      // Wait for persistent child startup with abort + bounded timeout so pool disposal,
      // eviction, or child startup hangs can never deadlock runSerialized.
      const startupTimeoutMs = Math.max(500, Math.min(timeout, 15_000))
      let startupTimer = null
      let onStartupAbort = null
      try {
        await new Promise((resolve, reject) => {
          if (signal?.aborted) {
            destroyEntry(entry, { markRebuilt: true, reason: 'The browser script was aborted.' })
            reject(abortError())
            return
          }
          onStartupAbort = () => {
            destroyEntry(entry, { markRebuilt: true, reason: 'The browser script was aborted.' })
            reject(abortError())
          }
          signal?.addEventListener('abort', onStartupAbort, { once: true })
          startupTimer = setTimeout(() => {
            startupTimer = null
            const err = new Error(`Script session failed to start within ${startupTimeoutMs / 1000} seconds.`)
            destroyEntry(entry, { markRebuilt: true, reason: err.message })
            reject(err)
          }, startupTimeoutMs)
          startupTimer.unref?.()
          entry.readyPromise.then(resolve, reject)
        })
      } finally {
        if (startupTimer !== null) clearTimeout(startupTimer)
        if (onStartupAbort) signal?.removeEventListener('abort', onStartupAbort)
      }
      if (signal?.aborted) throw abortError()

      const runId = ++nextRunId
      const result = await new Promise((resolve, reject) => {
        let settled = false
        let remaining = timeout
        let startedAt = performance.now()
        let pauseDepth = 0
        let timer = null

        const finish = (fn, value, { killSession = false } = {}) => {
          if (settled) return
          settled = true
          if (timer !== null) { clearTimeout(timer); timer = null }
          signal?.removeEventListener('abort', onAbort)
          if (entry.activeRun === runObj) entry.activeRun = null
          if (killSession) {
            destroyEntry(entry, { markRebuilt: true })
          } else if (!entry.disposed) {
            entry.lastUsed = Date.now()
            scheduleIdle(entry)
          }
          fn(value)
        }

        const startTimer = () => {
          if (settled || pauseDepth > 0 || timer !== null) return
          startedAt = performance.now()
          timer = setTimeout(() => {
            timer = null
            finish(reject, new Error(`Script ran longer than ${timeout / 1000} seconds.`), { killSession: true })
          }, Math.max(0, remaining))
        }
        const pause = () => {
          if (settled) return
          pauseDepth += 1
          if (pauseDepth === 1 && timer !== null) {
            clearTimeout(timer)
            timer = null
            remaining = Math.max(0, remaining - Math.max(0, performance.now() - startedAt))
          }
        }
        const resume = () => {
          if (settled || pauseDepth === 0) return
          pauseDepth -= 1
          if (pauseDepth === 0) startTimer()
        }
        onTimerControl?.({ pause, resume })
        const onAbort = () => finish(reject, abortError(), { killSession: true })
        signal?.addEventListener('abort', onAbort, { once: true })

        const runObj = {
          runId,
          helpers,
          succeed: val => finish(resolve, val),
          fail: (err, { fatal = false } = {}) => finish(reject, err, {
            killSession: fatal || /out of memory|CPU time limit/i.test(String(err?.message ?? '')),
          }),
        }
        entry.activeRun = runObj
        startTimer()
        try {
          entry.child.send({ type: 'exec', runId, body: prepared.code, names: Object.keys(helpers), wait: timeout })
        } catch (err) {
          finish(reject, new Error(`Failed to send script to session: ${err?.message ?? err}`), { killSession: true })
        }
      })

      if (wasRebuilt) {
        const notice = `[note: browser_exec session "${key}" was rebuilt after a previous reset; prior in-memory state was cleared]`
        return result === null ? notice : `${notice}\n${result}`
      }
      return result
    })
  }

  function dispose() {
    poolDisposed = true
    for (const entry of Array.from(entries.values())) destroyEntry(entry)
    rebuiltNotice.clear()
  }

  return { run, dispose, size: () => entries.size }
}

// helpers: name → async function on the host. Only JSON crosses in either direction.
export async function runIsolatedScript(body, helpers, { timeout = SCRIPT_TIMEOUT, signal, onTimerControl, session, sessionPool } = {}) {
  if (session && sessionPool) {
    return sessionPool.run(session, body, helpers, { timeout, signal, onTimerControl })
  }
  const abortError = () => {
    const reason = signal?.reason
    if (reason instanceof Error) return reason
    return new Error(typeof reason === 'string' && reason ? reason : 'The browser script was aborted.')
  }
  if (signal?.aborted) throw abortError()
  const prepared = await prepareScriptBody(body)
  if (signal?.aborted) throw abortError()
  if (prepared.error) throw new Error(prepared.error)
  const execBody = prepared.code

  return new Promise((resolve, reject) => {
    let settled = false
    let child
    let remaining = timeout
    let startedAt = performance.now()
    let pauseDepth = 0
    let timer = null
    const end = (settle, value) => {
      if (settled) return
      settled = true
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      signal?.removeEventListener('abort', onAbort)
      stopChildProcess(child)
      child?.stderr?.destroy()
      settle(value)
    }
    const startTimer = () => {
      if (settled || pauseDepth > 0 || timer !== null) return
      startedAt = performance.now()
      // kill() stops a script that never yields, which a Promise.race cannot.
      timer = setTimeout(() => {
        timer = null
        end(reject, new Error(`Script ran longer than ${timeout / 1000} seconds.`))
      }, Math.max(0, remaining))
    }
    const pause = () => {
      if (settled) return
      pauseDepth += 1
      if (pauseDepth === 1 && timer !== null) {
        clearTimeout(timer)
        timer = null
        remaining = Math.max(0, remaining - Math.max(0, performance.now() - startedAt))
      }
    }
    const resume = () => {
      if (settled || pauseDepth === 0) return
      pauseDepth -= 1
      if (pauseDepth === 0) startTimer()
    }
    onTimerControl?.({ pause, resume })
    const onAbort = () => end(reject, abortError())
    signal?.addEventListener('abort', onAbort, { once: true })
    startTimer()
    try {
      child = fork(resolveChildScriptPath(), [], {
        execArgv: childExecArgv(),
        env: childEnv(),
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        serialization: 'json',
        windowsHide: true,
      })
    } catch (error) {
      end(reject, new Error(`Could not start the script: ${error?.message ?? error}`))
      return
    }
    let stderrTail = ''
    child.stderr?.on('data', chunk => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-MAX_STDERR_CHARS)
    })
    child.stderr?.on('error', () => {})
    const send = message => {
      try { child.send(message) } catch {}
    }
    child.on('message', async (message) => {
      // Messages already queued when the run ended still arrive; none may act.
      if (settled) return
      if (message?.type === 'done') {
        if (typeof message.error === 'string') end(reject, new Error(boundScriptError(message.error)))
        else if (typeof message.answer === 'string' || message.answer === null) end(resolve, boundScriptAnswer(message.answer))
        else end(reject, new Error('Script produced an answer that is not text.'))
        return
      }
      if (message?.type !== 'call' || typeof message.name !== 'string' || typeof message.args !== 'string') return
      let reply
      try {
        if (!Object.hasOwn(helpers, message.name)) throw new Error(`${message.name} is not a browser helper.`)
        const args = JSON.parse(message.args)
        const value = await helpers[message.name](...(Array.isArray(args) ? args : []))
        const json = JSON.stringify(value)
        reply = { id: message.id, ok: true, value: json === undefined ? null : json }
      } catch (error) {
        reply = { id: message.id, ok: false, error: String(error?.message ?? error) }
      }
      if (!settled) send(reply)
    })
    child.on('error', error => end(reject, new Error(`Script stopped: ${error?.message ?? error}`)))
    child.on('close', (code, exitSignal) => {
      const detail = stderrTail.trim()
      const suffix = detail ? `: ${boundScriptError(detail)}` : '.'
      end(reject, new Error(`Script stopped before it finished (${exitSignal ?? `exit ${code}`})${suffix}`))
    })
    send({ type: 'start', body: execBody, names: Object.keys(helpers), wait: timeout })
  })
}
