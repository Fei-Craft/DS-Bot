// Runs a browser_exec body away from the host process. The model writes the body,
// and a page can talk the model into writing anything, so it must not run with the
// host's Node: it would reach secrets.json, the network and every Bot's files with no
// approval card. See script-child.js for what the body can and cannot reach.
import { fork, spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { dirname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const SCRIPT_TIMEOUT = 45_000
const DS_BOT_ROOT = resolve(import.meta.dirname, '..', '..', '..')
const CHILD = fileURLToPath(new URL('./script-child.js', import.meta.url))

// The child sees none of the host's environment (keys, tokens, DSH_HOME). Windows needs
// SystemRoot to start a process; the desktop app's host is Electron run as Node, and so
// must the child be.
function childEnv() {
  const env = {}
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
  return env
}

function enclosingNodeModules(filePath) {
  let dir = dirname(filePath)
  const marker = `${sep}node_modules`
  const idx = dir.lastIndexOf(marker)
  if (idx !== -1) return dir.slice(0, idx + marker.length)
  return dir
}

function workerReadAllowArgs() {
  const dirs = new Set([DS_BOT_ROOT])
  try {
    dirs.add(realpathSync(DS_BOT_ROOT))
  } catch {}
  for (const specifier of ['quickjs-emscripten-core', '@jitl/quickjs-ng-wasmfile-release-sync']) {
    try {
      const resolved = fileURLToPath(import.meta.resolve(specifier))
      dirs.add(enclosingNodeModules(resolved))
      dirs.add(enclosingNodeModules(realpathSync(resolved)))
    } catch {}
  }
  return [...dirs].map(dir => `--allow-fs-read=${dir}`)
}

let cachedPermissionSupport = null

function probePermissionFlag() {
  if (cachedPermissionSupport !== null) return cachedPermissionSupport
  try {
    const res = spawnSync(
      process.execPath,
      ['--permission', ...workerReadAllowArgs(), '-e', ''],
      {
        env: childEnv(),
        stdio: 'ignore',
        timeout: 5000,
        windowsHide: true,
      },
    )
    cachedPermissionSupport = res.status === 0 && !res.error
  } catch {
    cachedPermissionSupport = false
  }
  return cachedPermissionSupport
}

function childExecArgv() {
  // The host's flags (loaders, --expose-internals) are not the child's.
  // Omit --allow-fs-write, --allow-child-process, and --allow-worker for defense in depth.
  const args = ['--max-old-space-size=128']
  if (probePermissionFlag()) {
    args.push('--permission', ...workerReadAllowArgs())
  }
  return args
}

// helpers: name → async function on the host. Only JSON crosses in either direction.
export function runIsolatedScript(body, helpers, { timeout = SCRIPT_TIMEOUT, signal } = {}) {
  const abortError = () => {
    const reason = signal?.reason
    if (reason instanceof Error) return reason
    return new Error(typeof reason === 'string' && reason ? reason : 'The browser script was aborted.')
  }
  if (signal?.aborted) return Promise.reject(abortError())
  return new Promise((resolve, reject) => {
    let settled = false
    let child
    const stopChild = () => {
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
    const end = (settle, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      stopChild()
      settle(value)
    }
    const onAbort = () => end(reject, abortError())
    signal?.addEventListener('abort', onAbort, { once: true })
    // kill() stops a script that never yields, which a Promise.race cannot.
    const timer = setTimeout(() => end(reject, new Error(`Script ran longer than ${timeout / 1000} seconds.`)), timeout)
    try {
      child = fork(CHILD, [], {
        execArgv: childExecArgv(),
        env: childEnv(),
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        serialization: 'json',
        windowsHide: true,
      })
    } catch (error) {
      end(reject, new Error(`Could not start the script: ${error?.message ?? error}`))
      return
    }
    const send = message => {
      try { child.send(message) } catch {}
    }
    child.on('message', async (message) => {
      // Messages already queued when the run ended still arrive; none may act.
      if (settled) return
      if (message?.type === 'done') {
        if (typeof message.error === 'string') end(reject, new Error(message.error))
        else if (typeof message.answer === 'string' || message.answer === null) end(resolve, message.answer)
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
    child.on('exit', (code, exitSignal) => end(reject, new Error(`Script stopped before it finished (${exitSignal ?? `exit ${code}`}).`)))
    send({ type: 'start', body, names: Object.keys(helpers), wait: timeout })
  })
}
