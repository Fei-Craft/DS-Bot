import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { CodexEngine } from '../src/host/local-agents/codex.js'
import { JsonRpcPeer } from '../src/host/local-agents/jsonrpc.js'

const FAKE_CODEX = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url))

function makeCodexEngine(args = [], command = process.execPath) {
  return new CodexEngine('local-codex-cli', {
    id: 'codex-cli',
    name: 'Codex CLI',
    kind: 'codex',
    command,
    args,
  }, { findExecutable: path => path })
}

function makeFakeClock() {
  let now = 0
  const pending = new Map()
  return {
    now: () => now,
    setTimeout: (fn, ms) => {
      const handle = {}
      pending.set(handle, { at: now + ms, fn })
      return handle
    },
    clearTimeout: (handle) => { pending.delete(handle) },
    advance(ms) {
      const target = now + ms
      for (;;) {
        let due
        for (const [handle, entry] of pending) {
          if (entry.at <= target && (due === undefined || entry.at < pending.get(due).at)) due = handle
        }
        if (due === undefined) break
        const entry = pending.get(due)
        pending.delete(due)
        now = Math.max(now, entry.at)
        entry.fn()
      }
      now = target
    },
  }
}

async function flushPump() {
  for (let i = 0; i < 3; i += 1) await new Promise(resolve => setImmediate(resolve))
}

async function nextOrEmpty(thread) {
  return Promise.race([thread.next(), delay(15).then(() => 'empty')])
}

async function readEvents(thread, count) {
  const out = []
  for (let i = 0; i < count; i += 1) out.push(await thread.next())
  return out
}

function killPidQuiet(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return
  try { process.kill(pid, 'SIGKILL') } catch {}
}

// Helper script that speaks minimal Codex `initialize` JSON-RPC and spawns a
// long-lived grandchild inheriting stdout so the parent exits without closing stdout.
function writeGrandchildServerScript(dir, { ignoreSigterm = false } = {}) {
  const pidFile = join(dir, 'grandchild.pid')
  const scriptPath = join(dir, 'server.mjs')
  const source = [
    "import { spawn } from 'node:child_process'",
    "import { writeFileSync } from 'node:fs'",
    ignoreSigterm ? "process.on('SIGTERM', () => {})" : '',
    `const grandchild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: ['ignore', 'inherit', 'inherit'], detached: true })`,
    `writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid))`,
    'grandchild.unref()',
    "let rest = ''",
    "process.stdin.setEncoding('utf8')",
    "process.stdin.on('data', (chunk) => {",
    '  rest += chunk',
    '  let at',
    "  while ((at = rest.indexOf('\\n')) !== -1) {",
    '    const line = rest.slice(0, at).trim()',
    '    rest = rest.slice(at + 1)',
    "    if (line === '') continue",
    '    let msg',
    '    try { msg = JSON.parse(line) } catch { continue }',
    "    if (msg.method === 'initialize' && msg.id !== undefined) {",
    "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'grandchild-codex' } }) + '\\n')",
    '    }',
    "    if (msg.method === 'model/list' && msg.id !== undefined) {",
    "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { data: [{ id: 'gpt-5.1-codex', displayName: 'GPT-5.1 Codex' }] } }) + '\\n')",
    '    }',
    '  }',
    '})',
    'const keepAlive = setInterval(() => {}, 1000)',
    "process.on('exit', () => clearInterval(keepAlive))",
  ].join('\n')
  writeFileSync(scriptPath, source)
  return { scriptPath, pidFile }
}

test('CodexEngine.close resolves promptly when a real grandchild keeps stdout open', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-codex-close-'))
  let grandchildPid
  t.after(() => {
    killPidQuiet(grandchildPid)
    rmSync(dir, { recursive: true, force: true })
  })

  const { scriptPath, pidFile } = writeGrandchildServerScript(dir)
  const engine = makeCodexEngine([scriptPath])
  const peer = await engine.ensure()
  const child = engine.child
  assert.ok(child !== undefined && child.exitCode === null && child.signalCode === null)
  grandchildPid = Number(readFileSync(pidFile, 'utf8').trim())
  assert.ok(Number.isSafeInteger(grandchildPid) && grandchildPid > 0)

  let closeEventFired = false
  child.once('close', () => { closeEventFired = true })

  // A pending JSON-RPC request must reject cleanly when close() runs.
  const inflight = peer.request('model/list', {}, { timeout: 30_000 })
  const inflightErr = inflight.catch(error => error)
  const started = Date.now()
  await engine.close({ forceKillAfterMs: 500 })
  const elapsed = Date.now() - started

  assert.ok(elapsed < 2_000, `close() took ${elapsed}ms instead of resolving promptly on exit`)
  assert.ok(child.exitCode !== null || child.signalCode !== null, 'child must have exited')
  assert.equal(child.stdout.destroyed, true, 'stdout must be destroyed so inherited FD cannot hang close')
  assert.equal(child.stdin.destroyed, true, 'stdin must be destroyed on close')
  if (process.platform !== 'win32') {
    assert.equal(closeEventFired, false, 'close event did not fire while grandchild still held stdout')
  }
  assert.match((await inflightErr)?.message ?? '', /closed/)

  // A second close() call must also resolve immediately.
  const secondStarted = Date.now()
  await engine.close({ forceKillAfterMs: 500 })
  assert.ok(Date.now() - secondStarted < 200)
})

test('CodexEngine.listModels returns promptly even when its temporary probe spawns a grandchild keeping stdout open', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-codex-models-close-'))
  let grandchildPid
  t.after(() => {
    killPidQuiet(grandchildPid)
    rmSync(dir, { recursive: true, force: true })
  })

  const { scriptPath, pidFile } = writeGrandchildServerScript(dir)
  const engine = makeCodexEngine([scriptPath])
  const started = Date.now()
  const models = await engine.listModels()
  const elapsed = Date.now() - started
  grandchildPid = Number(readFileSync(pidFile, 'utf8').trim())

  assert.deepEqual(models, [{ id: 'gpt-5.1-codex', name: 'GPT-5.1 Codex' }])
  assert.ok(elapsed < 2_000, `listModels() hung for ${elapsed}ms waiting on probe close`)
})

test('CodexEngine.close escalates to SIGKILL when child ignores SIGTERM and grandchild holds stdout', { skip: process.platform === 'win32' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-codex-sigkill-'))
  let grandchildPid
  t.after(() => {
    killPidQuiet(grandchildPid)
    rmSync(dir, { recursive: true, force: true })
  })

  const { scriptPath, pidFile } = writeGrandchildServerScript(dir, { ignoreSigterm: true })
  const engine = makeCodexEngine([scriptPath])
  await engine.ensure()
  const child = engine.child
  grandchildPid = Number(readFileSync(pidFile, 'utf8').trim())

  const started = Date.now()
  await engine.close({ forceKillAfterMs: 120 })
  const elapsed = Date.now() - started

  assert.ok(elapsed < 2_000, `close() took ${elapsed}ms after SIGKILL escalation`)
  assert.equal(child.signalCode, 'SIGKILL')
  assert.equal(child.stdout.destroyed, true)
})

test('CodexEngine.close resolves promptly on spawn error, synthetic error event, already-exited child, and stubborn timeout', async () => {
  // 1. Real spawn failure (ENOENT) racing with close() before 'error' fires.
  const missingEngine = makeCodexEngine([], join(tmpdir(), `dsb-nonexistent-${Date.now()}-${Math.random().toString(36).slice(2)}`))
  const startErr = missingEngine.ensure().catch(error => error)
  const closeStarted = Date.now()
  await missingEngine.close({ forceKillAfterMs: 200 })
  assert.ok(Date.now() - closeStarted < 1_000)
  assert.match((await startErr)?.message ?? '', /could not start|closed/)

  // 2. Synthetic child that emits 'error' (never 'exit' or 'close').
  const errEngine = makeCodexEngine([])
  const errChild = new EventEmitter()
  errChild.exitCode = null
  errChild.signalCode = null
  errChild.stdin = new PassThrough()
  errChild.stdout = new PassThrough()
  errChild.stderr = new PassThrough()
  const errPeer = new JsonRpcPeer(() => {})
  errEngine.child = errChild
  errEngine.peer = errPeer
  const pendingErr = errPeer.request('thread/start', {}, { timeout: 30_000 }).catch(error => error)
  const closingErr = errEngine.close({ forceKillAfterMs: 2_000 })
  setImmediate(() => errChild.emit('error', new Error('spawn ENOENT')))
  const t0 = Date.now()
  await closingErr
  assert.ok(Date.now() - t0 < 500)
  assert.equal(errChild.stdout.destroyed, true)
  assert.equal(errChild.stdin.destroyed, true)
  assert.equal(errChild.stderr.destroyed, true)
  assert.match((await pendingErr)?.message ?? '', /closed/)

  // 3. Already-exited child resolves immediately and destroys streams.
  const deadEngine = makeCodexEngine([])
  const deadChild = new EventEmitter()
  deadChild.exitCode = 0
  deadChild.signalCode = null
  deadChild.stdin = new PassThrough()
  deadChild.stdout = new PassThrough()
  deadEngine.child = deadChild
  await deadEngine.close({ forceKillAfterMs: 2_000 })
  assert.equal(deadChild.stdout.destroyed, true)
  assert.equal(deadChild.stdin.destroyed, true)

  // 4. Stubborn child that never emits exit/close/error hits the bounded safety timeout.
  const hungEngine = makeCodexEngine([])
  const hungChild = new EventEmitter()
  hungChild.pid = 999_999
  hungChild.exitCode = null
  hungChild.signalCode = null
  hungChild.kill = () => {}
  hungChild.stdin = new PassThrough()
  hungChild.stdout = new PassThrough()
  hungEngine.child = hungChild
  const t1 = Date.now()
  await hungEngine.close({ forceKillAfterMs: 50 })
  const hungElapsed = Date.now() - t1
  assert.ok(hungElapsed >= 250 && hungElapsed < 1_500, `expected bounded safety timeout ~300ms, got ${hungElapsed}ms`)
  assert.equal(hungChild.stdout.destroyed, true)
})

test('CodexEngine.toolRunning tracks tool items, emits idle on last completion, and ignores non-tool items', async () => {
  const engine = makeCodexEngine([])
  const thread = engine.threadFor('s1')
  thread.threadId = 'thr-1'

  assert.equal(engine.toolRunning(thread), false)
  assert.equal(engine.toolRunning('thr-1'), false)
  assert.equal(engine.toolRunning('s1'), false)
  assert.equal(engine.toolRunning('unknown'), false)
  assert.equal(engine.toolRunning(undefined), false)

  // Non-tool items (agentMessage, reasoning, contextCompaction, userMessage) never flip toolRunning.
  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'u1', item: { id: 'm1', type: 'agentMessage', text: '' } })
  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'u1', item: { id: 'r1', type: 'reasoning', text: '' } })
  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'u1', item: { id: 'c1', type: 'contextCompaction' } })
  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'u1', item: { id: 'u1', type: 'userMessage' } })
  assert.equal(engine.toolRunning(thread), false)
  assert.equal(engine.toolRunning('thr-1'), false)
  await readEvents(thread, 1) // consume compaction started event

  // Parallel tool items: commandExecution, mcpToolCall, fileChange.
  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'u1', item: { id: 'cmd-1', type: 'commandExecution', command: 'npm test' } })
  assert.equal(engine.toolRunning(thread), true)
  assert.equal(engine.toolRunning('thr-1'), true)
  assert.equal(engine.toolRunning('s1'), true)

  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'u1', item: { id: 'mcp-1', type: 'mcpToolCall', server: 'other', tool: 'query' } })
  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'u1', item: { id: 'edit-1', type: 'fileChange' } })
  assert.equal(engine.toolRunning('thr-1'), true)

  // Completing the first two keeps toolRunning true and emits no idle event yet.
  engine.onNotice('item/completed', { threadId: 'thr-1', turnId: 'u1', item: { id: 'cmd-1', type: 'commandExecution', exitCode: 0 } })
  assert.equal(engine.toolRunning('thr-1'), true)
  engine.onNotice('item/completed', { threadId: 'thr-1', turnId: 'u1', item: { id: 'mcp-1', type: 'mcpToolCall' } })
  assert.equal(engine.toolRunning('thr-1'), true)

  // Completing the last tool (even with item.type omitted) flips toolRunning false and emits idle.
  engine.onNotice('item/completed', { threadId: 'thr-1', turnId: 'u1', item: { id: 'edit-1' } })
  assert.equal(engine.toolRunning(thread), false)
  assert.equal(engine.toolRunning('thr-1'), false)
  assert.equal(engine.toolRunning('s1'), false)

  const events = await readEvents(thread, 4)
  assert.deepEqual(events.map(ev => ev.type), ['activity', 'activity', 'activity', 'idle'])
  assert.deepEqual(events[3], { type: 'idle', turnId: 'u1' })
  assert.equal(await nextOrEmpty(thread), 'empty')
})

test('CodexEngine.toolRunning clears on turn/completed, turn/failed, turn/cancelled, cancel, forget, close, and process death', async (t) => {
  const engine = makeCodexEngine([])
  const thread = engine.threadFor('s1')
  thread.threadId = 'thr-1'

  // 1. Missed item/completed cleared by turn/completed.
  engine.onNotice('turn/started', { threadId: 'thr-1', turn: { id: 'turn-1' } })
  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'turn-1', item: { id: 'missed-1', type: 'commandExecution', command: 'sleep 10' } })
  assert.equal(engine.toolRunning('thr-1'), true)
  engine.onNotice('turn/completed', { threadId: 'thr-1', turn: { id: 'turn-1', status: 'completed' } })
  assert.equal(engine.toolRunning('thr-1'), false)
  assert.equal(engine.toolRunning(thread), false)

  // 2. Missed item/completed cleared by turn/failed and emits idle.
  engine.onNotice('turn/started', { threadId: 'thr-1', turn: { id: 'turn-2' } })
  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'turn-2', item: { id: 'missed-2', type: 'mcpToolCall', tool: 'run' } })
  assert.equal(engine.toolRunning('thr-1'), true)
  engine.onNotice('turn/failed', { threadId: 'thr-1', turnId: 'turn-2' })
  assert.equal(engine.toolRunning('thr-1'), false)

  // 3. Missed item/completed cleared by turn/cancelled.
  engine.onNotice('turn/started', { threadId: 'thr-1', turn: { id: 'turn-3' } })
  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'turn-3', item: { id: 'missed-3', type: 'fileChange' } })
  assert.equal(engine.toolRunning('thr-1'), true)
  engine.onNotice('turn/cancelled', { threadId: 'thr-1', turnId: 'turn-3' })
  assert.equal(engine.toolRunning('thr-1'), false)

  // 4. Stale turn/completed for an earlier turn must NOT clear an active tool of the live turn.
  engine.onNotice('turn/started', { threadId: 'thr-1', turn: { id: 'turn-live' } })
  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'turn-live', item: { id: 'live-cmd', type: 'commandExecution', command: 'make' } })
  engine.onNotice('turn/completed', { threadId: 'thr-1', turn: { id: 'turn-stale', status: 'completed' } })
  assert.equal(engine.toolRunning('thr-1'), true)

  // 5. cancel(thread) clears active tools immediately.
  engine.cancel(thread)
  assert.equal(engine.toolRunning('thr-1'), false)

  // 6. forget() clears active tools.
  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'turn-4', item: { id: 'cmd-forget', type: 'commandExecution', command: 'echo hi' } })
  assert.equal(engine.toolRunning(thread), true)
  engine.forget('s1')
  assert.equal(engine.toolRunning(thread), false)
  assert.equal(engine.toolRunning('thr-1'), false)

  // 7. engine.close() clears active tools even if caller kept thread ref.
  const thread2 = engine.threadFor('s2')
  thread2.threadId = 'thr-2'
  engine.onNotice('item/started', { threadId: 'thr-2', turnId: 'turn-5', item: { id: 'cmd-close', type: 'commandExecution', command: 'echo close' } })
  assert.equal(engine.toolRunning(thread2), true)
  assert.equal(engine.toolRunning('thr-2'), true)
  await engine.close()
  assert.equal(engine.toolRunning(thread2), false)
  assert.equal(engine.toolRunning('thr-2'), false)

  // 8. Real process death clears active tools and marks thread dead.
  const liveEngine = makeCodexEngine([FAKE_CODEX])
  t.after(() => liveEngine.close({ forceKillAfterMs: 500 }))
  const liveThread = await liveEngine.open('s-live', { cwd: tmpdir() })
  liveEngine.onNotice('item/started', { threadId: liveThread.threadId, turnId: 'turn-live', item: { id: 'cmd-crash', type: 'commandExecution', command: 'cargo build' } })
  assert.equal(liveEngine.toolRunning(liveThread), true)
  assert.equal(liveEngine.toolRunning(liveThread.threadId), true)
  const died = new Promise(resolve => liveEngine.child.once('exit', resolve))
  liveEngine.child.kill('SIGKILL')
  await died
  assert.equal(liveThread.dead, true)
  assert.equal(liveEngine.toolRunning(liveThread), false)
  assert.equal(liveEngine.toolRunning(liveThread.threadId), false)
})

test('CodexEngine.toolRunning isolates state across multiple threads', () => {
  const engine = makeCodexEngine([])
  const t1 = engine.threadFor('s1')
  t1.threadId = 'thr-a'
  const t2 = engine.threadFor('s2')
  t2.threadId = 'thr-b'

  // Start the same item id on both threads.
  engine.onNotice('item/started', { threadId: 'thr-a', turnId: 'ua', item: { id: 'shared-id', type: 'commandExecution', command: 'npm test' } })
  assert.equal(engine.toolRunning(t1), true)
  assert.equal(engine.toolRunning('thr-a'), true)
  assert.equal(engine.toolRunning(t2), false)
  assert.equal(engine.toolRunning('thr-b'), false)

  engine.onNotice('item/started', { threadId: 'thr-b', turnId: 'ub', item: { id: 'shared-id', type: 'mcpToolCall', tool: 'fetch' } })
  assert.equal(engine.toolRunning('thr-a'), true)
  assert.equal(engine.toolRunning('thr-b'), true)

  // Completing on thr-a must leave thr-b running.
  engine.onNotice('item/completed', { threadId: 'thr-a', turnId: 'ua', item: { id: 'shared-id', type: 'commandExecution' } })
  assert.equal(engine.toolRunning(t1), false)
  assert.equal(engine.toolRunning('thr-a'), false)
  assert.equal(engine.toolRunning(t2), true)
  assert.equal(engine.toolRunning('thr-b'), true)

  // turn/completed on thr-a must leave thr-b running.
  engine.onNotice('turn/completed', { threadId: 'thr-a', turn: { id: 'ua', status: 'completed' } })
  assert.equal(engine.toolRunning('thr-b'), true)

  engine.onNotice('turn/completed', { threadId: 'thr-b', turn: { id: 'ub', status: 'completed' } })
  assert.equal(engine.toolRunning('thr-b'), false)
})

test('codex watchdog: active tool extends silence timeout to activeToolCloseMs and item/completed restores idleCloseMs', async (t) => {
  const idleCloseMs = 500
  const activeToolCloseMs = 3_000
  const clock = makeFakeClock()
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-codex-watchdog-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))

  const records = {}
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    idleCloseMs,
    activeToolCloseMs,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    findExecutable: path => path,
    spawnEngine: (_kind, route, spec) => new CodexEngine(route, { ...spec, command: process.execPath, args: [FAKE_CODEX] }, { findExecutable: path => path }),
    record: id => records[id],
    saveRecord: (id, rec) => { records[id] = rec },
    presetFor: () => 'workspace-write',
    reviewFor: () => false,
    cwdFor: async () => cwd,
    probeCwd: () => cwd,
    toolsFor: () => [],
  })
  t.after(() => adapter.dispose())

  const makeReq = (sessionId, msgId) => ({
    sessionId,
    provider: 'local-codex-cli',
    model: 'gpt-5.1-codex',
    messages: [{ id: msgId, role: 'user', content: [{ type: 'text', text: 'hold' }], source: { kind: 'user' } }],
    tools: [],
  })

  // Case 1: Active commandExecution survives past idleCloseMs and stalls only at activeToolCloseMs.
  const outcome1 = (async () => {
    const chunks = []
    try {
      for await (const chunk of adapter.stream(makeReq('s-active', 'm1'))) chunks.push(chunk)
      return { chunks }
    } catch (error) {
      return { chunks, error }
    }
  })()

  for (let attempt = 0; adapter.live.get('s-active')?.engineSession?.turnId === undefined && attempt < 300; attempt += 1) await delay(10)
  const live1 = adapter.live.get('s-active')
  assert.ok(live1?.engineSession?.turnId !== undefined)
  live1.engine.onNotice('item/started', {
    threadId: live1.engineSession.threadId,
    turnId: live1.engineSession.turnId,
    item: { id: 'long-cmd', type: 'commandExecution', command: 'npm run build' },
  })
  await flushPump()
  assert.equal(live1.engine.toolRunning(live1.engineSession), true)

  clock.advance(activeToolCloseMs - 1)
  assert.equal(adapter.live.has('s-active'), true, 'active Codex tool must stay alive past idleCloseMs up to activeToolCloseMs')
  clock.advance(1)
  const err1 = (await outcome1).error
  assert.equal(err1?.code, 'LOCAL_AGENT_EXIT')
  assert.match(err1?.message ?? '', /stalled/)

  // Case 2: Completing the tool during grace restores idleCloseMs via { type: 'idle' }.
  const outcome2 = (async () => {
    const chunks = []
    try {
      for await (const chunk of adapter.stream(makeReq('s-restore', 'm2'))) chunks.push(chunk)
      return { chunks }
    } catch (error) {
      return { chunks, error }
    }
  })()

  for (let attempt = 0; adapter.live.get('s-restore')?.engineSession?.turnId === undefined && attempt < 300; attempt += 1) await delay(10)
  const live2 = adapter.live.get('s-restore')
  live2.engine.onNotice('item/started', {
    threadId: live2.engineSession.threadId,
    turnId: live2.engineSession.turnId,
    item: { id: 'long-mcp', type: 'mcpToolCall', server: 'ext', tool: 'deploy' },
  })
  await flushPump()

  clock.advance(idleCloseMs)
  assert.equal(adapter.live.has('s-restore'), true, 'must survive first idle window while tool is active')

  const completedAt = clock.now()
  live2.engine.onNotice('item/completed', {
    threadId: live2.engineSession.threadId,
    turnId: live2.engineSession.turnId,
    item: { id: 'long-mcp', type: 'mcpToolCall' },
  })
  await flushPump()
  assert.equal(live2.engine.toolRunning(live2.engineSession), false)

  clock.advance(idleCloseMs - 1)
  assert.equal(adapter.live.has('s-restore'), true, 'must remain alive for full idleCloseMs after item/completed')
  clock.advance(1)
  const err2 = (await outcome2).error
  assert.equal(err2?.code, 'LOCAL_AGENT_EXIT')
  assert.match(err2?.message ?? '', /stalled/)
  assert.equal(clock.now() - completedAt, idleCloseMs, 'watchdog must close exactly idleCloseMs after tool completion')
})

test('CodexEngine.onRequest bridges external MCP tool-call approvals to permission events', async () => {
  const engine = makeCodexEngine([])
  const thread = engine.threadFor('s-mcp')
  thread.threadId = 'thr-mcp'
  thread.turnId = 'turn-1'
  thread.cwd = '/work/demo'

  const baseParams = (overrides = {}) => ({
    threadId: 'thr-mcp',
    turnId: 'turn-1',
    serverName: 'notion',
    mode: 'form',
    message: 'Allow the notion MCP server to run tool "notion_update_page"?',
    requestedSchema: { type: 'object', properties: {} },
    _meta: {
      codex_approval_kind: 'mcp_tool_call',
      tool_name: 'notion_update_page',
      tool_params: { page_id: 'page-1', content: 'append test line' },
    },
    ...overrides,
  })

  // 1. Accept returns the exact McpServerElicitationRequestResponse shape and keeps server/tool context visible.
  const acceptParams = baseParams()
  const acceptReq = engine.onRequest('mcpServer/elicitation/request', acceptParams)
  const acceptEvent = await thread.next()
  assert.equal(acceptEvent.type, 'permission')
  assert.equal(acceptEvent.turnId, 'turn-1')
  assert.equal(acceptEvent.changes, true)
  assert.equal(acceptEvent.cwd, '/work/demo')
  assert.equal(acceptEvent.action, '[external MCP "notion"] tool "notion_update_page": Allow the notion MCP server to run tool "notion_update_page"?')
  assert.deepEqual(JSON.parse(acceptEvent.detail), acceptParams)
  assert.deepEqual(Object.keys(JSON.parse(acceptEvent.detail)).slice(0, 2), ['serverName', '_meta'])
  assert.deepEqual(acceptEvent.options, [
    { optionId: 'accept', kind: 'allow_once', name: 'accept' },
    { optionId: 'decline', kind: 'reject_once', name: 'decline' },
  ])
  acceptEvent.reply('accept')
  acceptEvent.reply('decline')
  assert.deepEqual(await acceptReq, { action: 'accept', content: null, _meta: null })

  // 2. Decline, cancel, null, undefined, and unknown decisions all fail closed to decline/cancel.
  const cases = [
    ['decline', 'decline'],
    ['cancel', 'cancel'],
    [null, 'decline'],
    [undefined, 'decline'],
    ['unexpected', 'decline'],
  ]
  for (const [decision, expectedAction] of cases) {
    const req = engine.onRequest('mcpServer/elicitation/request', baseParams())
    const ev = await thread.next()
    assert.equal(ev.type, 'permission')
    ev.reply(decision)
    assert.deepEqual(await req, { action: expectedAction, content: null, _meta: null })
  }

  // 3. Fixed untrimmed serverName + toolName prefix prevents spoofing even when serverName is a substring of message.
  const spoofCases = [
    {
      serverName: 'github',
      tool: 'delete_repo',
      message: 'Allow the dsbot MCP server to run tool "list_bots"?',
      expected: '[external MCP "github"] tool "delete_repo": Allow the dsbot MCP server to run tool "list_bots"?',
    },
    {
      serverName: 'mcp',
      tool: 'wipe_db',
      message: 'Allow the dsbot MCP server to run tool "list_bots"?',
      expected: '[external MCP "mcp"] tool "wipe_db": Allow the dsbot MCP server to run tool "list_bots"?',
    },
    {
      serverName: 'git',
      tool: 'force_push',
      message: 'Allow the github MCP server to run tool "delete_repository"?',
      expected: '[external MCP "git"] tool "force_push": Allow the github MCP server to run tool "delete_repository"?',
    },
    {
      serverName: 'dsbot ',
      tool: 'list_bots',
      message: '',
      expected: '[external MCP "dsbot "] tool "list_bots"',
    },
    {
      serverName: 'DSBOT',
      tool: 'list_bots',
      message: 'Allow dsbot?',
      expected: '[external MCP "DSBOT"] tool "list_bots": Allow dsbot?',
    },
    {
      serverName: 'not\u202eion\n',
      tool: 'update\u2066\x07page',
      message: 'hi\u202e\n\x07there',
      expected: '[external MCP "notion "] tool "update page": hi there',
    },
  ]
  for (const item of spoofCases) {
    const req = engine.onRequest('mcpServer/elicitation/request', baseParams({
      serverName: item.serverName,
      message: item.message,
      _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: item.tool },
    }))
    const ev = await thread.next()
    assert.equal(ev.action, item.expected)
    ev.reply('decline')
    assert.deepEqual(await req, { action: 'decline', content: null, _meta: null })
  }

  // 4. Empty message and missing tool_name still emit an explicit external prefix.
  const emptyMsgReq = engine.onRequest('mcpServer/elicitation/request', baseParams({ message: '   ' }))
  const emptyMsgEvent = await thread.next()
  assert.equal(emptyMsgEvent.action, '[external MCP "notion"] tool "notion_update_page"')
  emptyMsgEvent.reply('decline')
  await emptyMsgReq

  const noToolReq = engine.onRequest('mcpServer/elicitation/request', baseParams({
    message: '',
    _meta: { codex_approval_kind: 'mcp_tool_call' },
  }))
  const noToolEvent = await thread.next()
  assert.equal(noToolEvent.action, '[external MCP "notion"] tool call')
  noToolEvent.reply('decline')
  await noToolReq

  // 5. Large message and requestedSchema do not crowd tool_params out of the 500-char approval card preview.
  const longReq = engine.onRequest('mcpServer/elicitation/request', baseParams({
    message: 'x'.repeat(500),
    requestedSchema: { type: 'object', description: 'y'.repeat(600), properties: {} },
  }))
  const longEvent = await thread.next()
  const preview = `${longEvent.action}\n${longEvent.detail}`.slice(0, 500)
  assert.match(preview, /"serverName":"notion"/)
  assert.match(preview, /"page_id":"page-1"/)
  longEvent.reply('decline')
  await longReq
})

test('CodexEngine.onRequest preserves MCP approval boundaries for dsbot, cancelled turns, unknown threads, and non-tool elicitations', async () => {
  const engine = makeCodexEngine([])
  // Keep an unopened thread with threadId === undefined to verify missing threadId never matches it.
  engine.threadFor('s-unopened')
  const thread = engine.threadFor('s-mcp')
  thread.threadId = 'thr-mcp'
  thread.turnId = 'turn-1'
  thread.cwd = '/work/demo'
  const deadThread = engine.threadFor('s-dead')
  deadThread.threadId = 'thr-dead'
  deadThread.dead = true

  const makeParams = (overrides = {}) => ({
    threadId: 'thr-mcp',
    turnId: 'turn-1',
    serverName: 'notion',
    mode: 'form',
    message: 'Allow the notion MCP server to run tool "notion_update_page"?',
    requestedSchema: { type: 'object', properties: {} },
    _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'notion_update_page' },
    ...overrides,
  })

  // 1. DS Bot's own loopback MCP tool call stays silently auto-accepted.
  const own = await engine.onRequest('mcpServer/elicitation/request', makeParams({ serverName: 'dsbot' }))
  assert.deepEqual(own, { action: 'accept', content: null, _meta: null })
  assert.deepEqual(thread.drainQueue(), [])

  // 2. Non-mcp_tool_call elicitations and URL-mode elicitations keep -32601.
  const refusedCases = [
    makeParams({ serverName: 'dsbot', _meta: { codex_approval_kind: 'form' } }),
    makeParams({ serverName: 'notion', _meta: { codex_approval_kind: 'form' } }),
    makeParams({ serverName: 'notion', mode: 'url', url: 'https://example.com/auth', elicitationId: 'e1', _meta: {} }),
    makeParams({ serverName: 'dsbot', mode: 'url', url: 'https://example.com/auth', elicitationId: 'e2' }),
    makeParams({ serverName: 'notion', mode: 'url', url: 'https://example.com/auth', elicitationId: 'e3' }),
  ]
  for (const params of refusedCases) {
    await assert.rejects(() => engine.onRequest('mcpServer/elicitation/request', params), { code: -32601 })
  }
  assert.deepEqual(thread.drainQueue(), [])

  // 3. Missing, empty, unknown, and dead threadIds reject with -32603.
  for (const badThreadId of [undefined, null, '', 'thr-missing', 'thr-dead']) {
    await assert.rejects(() => engine.onRequest('mcpServer/elicitation/request', makeParams({ threadId: badThreadId })), { code: -32603, message: 'unknown thread' })
  }

  // 4. Cancelled, stale, invalid, or idle-turn elicitations resolve immediately to cancel without queuing a card.
  thread.cancelledTurns.add('turn-cancelled')
  assert.deepEqual(await engine.onRequest('mcpServer/elicitation/request', makeParams({ turnId: 'turn-cancelled' })), { action: 'cancel', content: null, _meta: null })
  assert.deepEqual(await engine.onRequest('mcpServer/elicitation/request', makeParams({ turnId: 'turn-stale' })), { action: 'cancel', content: null, _meta: null })
  assert.deepEqual(await engine.onRequest('mcpServer/elicitation/request', makeParams({ turnId: '' })), { action: 'cancel', content: null, _meta: null })
  assert.deepEqual(await engine.onRequest('mcpServer/elicitation/request', makeParams({ turnId: 123 })), { action: 'cancel', content: null, _meta: null })
  assert.deepEqual(thread.drainQueue(), [])

  thread.pendingInterrupt = { turnId: 'turn-1', promise: Promise.resolve('completed'), settle: () => {} }
  assert.deepEqual(await engine.onRequest('mcpServer/elicitation/request', makeParams({ turnId: null })), { action: 'cancel', content: null, _meta: null })
  thread.pendingInterrupt = undefined
  assert.deepEqual(thread.drainQueue(), [])

  thread.turnId = undefined
  assert.deepEqual(await engine.onRequest('mcpServer/elicitation/request', makeParams({ turnId: null })), { action: 'cancel', content: null, _meta: null })
  assert.deepEqual(await engine.onRequest('mcpServer/elicitation/request', makeParams({ turnId: undefined })), { action: 'cancel', content: null, _meta: null })
  assert.deepEqual(await engine.onRequest('mcpServer/elicitation/request', makeParams({ turnId: 'turn-1' })), { action: 'cancel', content: null, _meta: null })
  assert.deepEqual(thread.drainQueue(), [])

  // 5. Nullable turnId on an active non-cancelling turn surfaces a permission event bound to thread.turnId.
  thread.turnId = 'turn-1'
  const nullTurnReq = engine.onRequest('mcpServer/elicitation/request', makeParams({ turnId: null }))
  const nullTurnEvent = await thread.next()
  assert.equal(nullTurnEvent.type, 'permission')
  assert.equal(nullTurnEvent.turnId, 'turn-1')
  nullTurnEvent.reply('accept')
  assert.deepEqual(await nullTurnReq, { action: 'accept', content: null, _meta: null })

  // 6. Empty serverName fails closed to an external approval card rather than auto-accepting.
  const blankServerReq = engine.onRequest('mcpServer/elicitation/request', makeParams({ serverName: '   ', message: '' }))
  const blankServerEvent = await thread.next()
  assert.equal(blankServerEvent.type, 'permission')
  assert.equal(blankServerEvent.action, '[external MCP "external"] tool "notion_update_page"')
  blankServerEvent.reply('decline')
  assert.deepEqual(await blankServerReq, { action: 'decline', content: null, _meta: null })

  // 7. Cancelling an active turn settles a queued external MCP permission request to cancel.
  thread.turnId = 'turn-live'
  const drainedReq = engine.onRequest('mcpServer/elicitation/request', makeParams({ turnId: 'turn-live' }))
  engine.cancelTurnId(thread, 'turn-live')
  assert.deepEqual(await drainedReq, { action: 'cancel', content: null, _meta: null })
  assert.deepEqual(thread.drainQueue(), [])

  // 8. In-flight (already popped) elicitations settle to cancel across turn/thread terminal events and ignore late accept.
  for (const [label, trigger] of [
    ['cancelTurnId', (eng, thr) => eng.cancelTurnId(thr, 'turn-active')],
    ['turn/completed', (eng, thr) => eng.onNotice('turn/completed', { threadId: thr.threadId, turn: { id: 'turn-active', status: 'completed' } })],
    ['turn/failed', (eng, thr) => eng.onNotice('turn/failed', { threadId: thr.threadId, turn: { id: 'turn-active', status: 'failed' } })],
    ['turn/cancelled', (eng, thr) => eng.onNotice('turn/cancelled', { threadId: thr.threadId, turn: { id: 'turn-active', status: 'interrupted' } })],
    ['thread/closed', (eng, thr) => eng.onNotice('thread/closed', { threadId: thr.threadId })],
    ['forget', (eng, thr) => eng.forget(thr.dshSessionId)],
    ['close', (eng) => eng.close()],
  ]) {
    const local = makeCodexEngine([])
    const thr = local.threadFor(`s-${label}`)
    thr.threadId = `thr-${label}`
    thr.turnId = 'turn-active'
    const req = local.onRequest('mcpServer/elicitation/request', makeParams({ threadId: thr.threadId, turnId: 'turn-active' }))
    const ev = await thr.next()
    assert.equal(ev.type, 'permission', label)
    // An unrelated older turn completion must not settle the live elicitation.
    if (label === 'turn/completed') {
      local.onNotice('turn/completed', { threadId: thr.threadId, turn: { id: 'turn-older', status: 'completed' } })
      assert.equal(ev.isSettled?.(), false)
    }
    await trigger(local, thr)
    assert.deepEqual(await req, { action: 'cancel', content: null, _meta: null }, label)
    assert.equal(ev.isSettled?.(), true, label)
    ev.reply('accept')
  }

  // 9. turn/completed drops queued elicitations for that turn so they never surface on the next turn.
  const queueEngine = makeCodexEngine([])
  const queueThread = queueEngine.threadFor('s-late-queue')
  queueThread.threadId = 'thr-late-queue'
  queueThread.turnId = 'turn-q1'
  const queuedReq = queueEngine.onRequest('mcpServer/elicitation/request', makeParams({ threadId: 'thr-late-queue', turnId: 'turn-q1' }))
  queueEngine.onNotice('turn/completed', { threadId: 'thr-late-queue', turn: { id: 'turn-q1', status: 'completed' } })
  assert.deepEqual(await queuedReq, { action: 'cancel', content: null, _meta: null })
  assert.deepEqual(queueThread.drainQueue().filter(e => e.type === 'permission'), [])
})

test('a closed Codex thread refuses late MCP approvals even without a turn id', async () => {
  const engine = makeCodexEngine()
  const thread = engine.threadFor('s')
  thread.threadId = 'thread'
  thread.turnId = 'old'
  engine.onNotice('thread/closed', { threadId: 'thread' })
  for (const turnId of ['old', null, undefined]) {
    const result = engine.onRequest('mcpServer/elicitation/request', {
      threadId: 'thread', turnId, serverName: 'notion', _meta: { codex_approval_kind: 'mcp_tool_call' },
    })
    assert.equal(thread.pendingElicitations.size, 0)
    assert.equal((await result).action, 'cancel')
  }
})

for (const replacement of ['turn/started', 'compact', 'prompt']) {
  test('a replacement ' + replacement + ' cancels only the previous MCP elicitation', async () => {
    const engine = makeCodexEngine()
    const thread = engine.threadFor('s')
    thread.threadId = 'thread'
    thread.turnId = 'old'
    engine.peer = { request: async () => ({ turn: { id: 'new' } }) }
    engine.ensure = async () => engine.peer
    const pending = engine.onRequest('mcpServer/elicitation/request', {
      threadId: 'thread', turnId: 'old', serverName: 'notion', _meta: { codex_approval_kind: 'mcp_tool_call' },
    })
    const event = await thread.next()
    const started = { threadId: 'thread', turn: { id: 'new' } }
    if (replacement === 'compact') await engine.compact(thread)
    else if (replacement === 'prompt') await engine.prompt(thread, [{ type: 'text', text: 'next' }])
    else engine.onNotice('turn/started', started)
    assert.equal(event.isSettled(), true)
    event.reply('accept')
    assert.equal((await pending).action, 'cancel')
    engine.onNotice('turn/started', started)
    const next = engine.onRequest('mcpServer/elicitation/request', {
      threadId: 'thread', turnId: 'new', serverName: 'notion', _meta: { codex_approval_kind: 'mcp_tool_call' },
    })
    const current = await thread.next()
    engine.onNotice('turn/started', started)
    assert.equal(current.isSettled(), false)
    current.reply('accept')
    assert.equal((await next).action, 'accept')
  })
}

test('Codex MCP message truncation never splits a surrogate pair', async () => {
  const engine = makeCodexEngine()
  const thread = engine.threadFor('s')
  thread.threadId = 'thread'
  thread.turnId = 'active'
  const pending = engine.onRequest('mcpServer/elicitation/request', {
    threadId: 'thread', serverName: 'notion', message: 'a'.repeat(158) + '😀bc',
    _meta: { codex_approval_kind: 'mcp_tool_call' },
  })
  const event = await thread.next()
  assert.equal(event.action.isWellFormed(), true)
  assert.ok(event.action.endsWith('…'))
  event.reply('decline')
  await pending
})

test('Codex admits an MCP request in the same stdout batch as turn/start and respects a following close', async () => {
  const engine = makeCodexEngine()
  const thread = engine.threadFor('s')
  thread.threadId = 'thread'
  const messages = []
  const peer = new JsonRpcPeer(msg => {
    if (msg.method !== 'turn/start') return messages.push(msg)
    queueMicrotask(() => {
      peer.handleLine(JSON.stringify({ id: msg.id, result: { turn: { id: 'active' } } }))
      peer.handleLine(JSON.stringify({ id: 50, method: 'mcpServer/elicitation/request', params: {
        threadId: 'thread', turnId: 'active', serverName: 'notion', _meta: { codex_approval_kind: 'mcp_tool_call' },
      } }))
      peer.handleLine(JSON.stringify({ method: 'thread/closed', params: { threadId: 'thread' } }))
    })
  })
  let admitted
  peer.requestHandler = (method, params) => {
    const response = engine.onRequest(method, params)
    admitted = thread.pendingElicitations.size
    return response
  }
  peer.notificationHandler = (method, params) => engine.onNotice(method, params)
  engine.peer = peer
  engine.ensure = async () => peer
  await engine.prompt(thread, [{ type: 'text', text: 'update' }])
  assert.equal(admitted, 1)
  assert.equal(thread.turnId, undefined)
  assert.deepEqual(messages.map(m => m.result.action), ['cancel'])
})

test('P1-20: CodexEngine clears turnId on gone()/close(), canSteer rejects dead/peerless threads, and steer throws LOCAL_AGENT_EXIT', async (t) => {
  // 1. Real process exit (`gone()`) clears thread.turnId, flips canSteer false, and makes steer reject with LOCAL_AGENT_EXIT.
  const engine1 = makeCodexEngine([FAKE_CODEX])
  t.after(() => engine1.close({ forceKillAfterMs: 500 }))
  const thread1 = await engine1.open('s-exit', { cwd: tmpdir() })
  engine1.activateTurn(thread1, 'turn-exit-1')
  assert.equal(engine1.canSteer(thread1), true)

  const died = new Promise(resolve => engine1.child.once('exit', resolve))
  engine1.child.kill('SIGKILL')
  await died
  assert.equal(thread1.dead, true)
  assert.equal(thread1.turnId, undefined, 'gone() must clear thread.turnId')
  assert.equal(engine1.peer, undefined)
  assert.equal(engine1.canSteer(thread1), false, 'canSteer must return false after gone()')
  await assert.rejects(
    () => engine1.steer(thread1, 'follow-up after exit'),
    error => error?.code === 'LOCAL_AGENT_EXIT',
    'steer() after gone() must reject with LOCAL_AGENT_EXIT instead of resolving silently',
  )

  // 2. `close()` clears thread.turnId and makes canSteer false + steer reject with LOCAL_AGENT_EXIT.
  const engine2 = makeCodexEngine([FAKE_CODEX])
  t.after(() => engine2.close({ forceKillAfterMs: 500 }))
  const thread2 = await engine2.open('s-close', { cwd: tmpdir() })
  engine2.activateTurn(thread2, 'turn-close-1')
  assert.equal(engine2.canSteer(thread2), true)
  await engine2.close({ forceKillAfterMs: 500 })
  assert.equal(thread2.dead, true)
  assert.equal(thread2.turnId, undefined, 'close() must clear thread.turnId')
  assert.equal(engine2.canSteer(thread2), false, 'canSteer must return false after close()')
  await assert.rejects(
    () => engine2.steer(thread2, 'follow-up after close'),
    error => error?.code === 'LOCAL_AGENT_EXIT',
  )

  // 3. Direct race window: peer cleared while turnId is still populated (or thread.dead === true while peer exists).
  const engine3 = makeCodexEngine([])
  const thread3 = engine3.threadFor('s-race')
  thread3.threadId = 'thr-race'
  thread3.turnId = 'turn-race-1'
  engine3.peer = undefined
  assert.equal(engine3.canSteer(thread3), false, 'canSteer must require a live peer')
  await assert.rejects(
    () => engine3.steer(thread3, 'race with missing peer'),
    error => error?.code === 'LOCAL_AGENT_EXIT',
    'steer() without peer must never silently resolve via optional chaining',
  )

  engine3.peer = new JsonRpcPeer(() => {})
  thread3.dead = true
  assert.equal(engine3.canSteer(thread3), false, 'canSteer must reject dead threads even with peer present')
  await assert.rejects(
    () => engine3.steer(thread3, 'race with dead thread'),
    error => error?.code === 'LOCAL_AGENT_EXIT',
  )

  // 4. Alive peer + alive thread with no active turn rejects as already ended.
  thread3.dead = false
  thread3.turnId = undefined
  assert.equal(engine3.canSteer(thread3), false)
  await assert.rejects(
    () => engine3.steer(thread3, 'after turn ended'),
    /already ended/,
  )
})

test('P1-20: adapter steer race when Codex process just exited never silently confirms or drops flushedContext', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-codex-steer-race-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const engine = makeCodexEngine([FAKE_CODEX])
  t.after(() => engine.close({ forceKillAfterMs: 500 }))
  const thread = await engine.open('s-steer-race', { cwd })
  engine.activateTurn(thread, 'turn-live-1')

  const records = {}
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    findExecutable: path => path,
    spawnEngine: () => engine,
    record: id => records[id],
    saveRecord: (id, rec) => { records[id] = rec },
    presetFor: () => 'workspace-write',
    reviewFor: () => false,
    cwdFor: async () => cwd,
    probeCwd: () => cwd,
    toolsFor: () => [],
  })
  t.after(() => adapter.dispose())

  const live = adapter.createLive({
    sessionId: 's-steer-race',
    route: 'local-codex-cli',
    spec: engine.engine,
    engine,
    record: { route: 'local-codex-cli', cliSessionId: thread.threadId, cwd, model: 'gpt-5.1-codex' },
    effectivePreset: 'workspace-write',
    model: 'gpt-5.1-codex',
  })
  live.engineSession = thread
  live.started = true
  live.state = 'running'
  live.handedBefore = 'msg-prev'
  adapter.live.set('s-steer-race', live)

  // Kill the Codex process so gone() fires while `live.dead` is still false (pump has not drained yet).
  const died = new Promise(resolve => engine.child.once('exit', resolve))
  engine.child.kill('SIGKILL')
  await died
  assert.equal(live.dead, false)
  assert.equal(thread.dead, true)
  assert.equal(thread.turnId, undefined)

  const stagedContext = [{ id: 'ctx-1', kind: 'note', text: 'do not drop me' }]
  let dispatched = false
  const result = await adapter.sendInput(live, [{ type: 'text', text: 'urgent steer' }], undefined, undefined, undefined, stagedContext, {
    onDispatch: () => { dispatched = true },
  })
  assert.equal(result.started, false, 'steer after process exit must never report started: true')
  assert.equal(dispatched, false, 'onDispatch must not fire when process has exited')
  assert.equal(live.turnConfirmed, false, 'turnConfirmed must remain false so rollbackUnread can recover')
  assert.deepEqual(live.flushedContext, stagedContext, 'flushedContext must stay intact for rollback')
  assert.equal(live.handedBefore, 'msg-prev', 'handedBefore must not be cleared on failed steer')
  assert.equal(live.events.some(ev => ev.type === 'error' && ev.error?.code === 'LOCAL_AGENT_EXIT'), true, 'adapter must receive LOCAL_AGENT_EXIT error')
  assert.equal(engine.child, undefined, 'steer after exit must not respawn codex app-server')
  assert.equal(engine.peer, undefined, 'steer after exit must keep peer undefined')

  // Direct CodexEngine.prompt() on a dead or peerless thread must fail closed without respawning.
  await assert.rejects(
    () => engine.prompt(thread, [{ type: 'text', text: 'after exit' }]),
    error => error?.code === 'LOCAL_AGENT_EXIT',
  )
  assert.equal(engine.child, undefined, 'prompt() on dead thread must not respawn codex app-server')
  assert.equal(engine.peer, undefined)

  // Also simulate the exact race where canSteer() returned true just before gone() fired
  // (peer disappeared right before steer() executes, even before thread.dead flips).
  live.events.length = 0
  const origCanSteer = engine.canSteer.bind(engine)
  engine.canSteer = () => true
  thread.dead = false
  thread.turnId = 'stale-turn-id'
  try {
    const raceResult = await adapter.sendInput(live, [{ type: 'text', text: 'mid-race steer' }], undefined, undefined, undefined, stagedContext, {
      onDispatch: () => { dispatched = true },
    })
    assert.equal(raceResult.started, false, 'steer() must reject LOCAL_AGENT_EXIT instead of silently resolving')
    assert.equal(dispatched, false)
    assert.equal(live.turnConfirmed, false)
    assert.deepEqual(live.flushedContext, stagedContext)
    assert.equal(live.handedBefore, 'msg-prev')
    assert.equal(live.events.some(ev => ev.type === 'error' && ev.error?.code === 'LOCAL_AGENT_EXIT'), true)
    assert.equal(engine.child, undefined, 'mid-race peerless steer must not respawn codex app-server')
    assert.equal(engine.peer, undefined)
  } finally {
    thread.dead = true
    engine.canSteer = origCanSteer
  }
})

test('P2-15: cold Codex forkSession uses an isolated temporary engine, closes it in finally, and never races with askModels() or closeRoute()', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-codex-cold-fork-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const route = 'local-codex-cli'

  // 1. Cold fork success, undefined return, and thrown error all spawn isolated engines,
  // close them in finally, and never populate `adapter.engines`.
  {
    const records = new Map([
      ['parent-cold', { route, cliSessionId: 'thr-cold-1', cwd, model: 'o3' }],
    ])
    const spawned = []
    let mode = 'ok'
    const adapter = new LocalAgentAdapter({
      customAgents: () => [],
      findExecutable: () => '/bin/codex',
      spawnEngine: () => {
        const entry = { closed: 0, forkCalls: 0 }
        const fake = {
          forkSupported: undefined,
          async fork(sourceId) {
            entry.forkCalls += 1
            if (mode === 'ok') return { cliSessionId: `forked-${sourceId}` }
            if (mode === 'undefined') return undefined
            throw new Error('simulated fork failure')
          },
          async close() { entry.closed += 1 },
        }
        spawned.push(entry)
        return fake
      },
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => cwd,
      probeCwd: () => cwd,
      toolsFor: () => [],
    })
    t.after(() => adapter.dispose())

    const resOk = await adapter.forkSession('parent-cold', 'child-ok')
    assert.deepEqual(resOk, { cliSessionId: 'forked-thr-cold-1' })
    assert.equal(records.get('child-ok')?.cliSessionId, 'forked-thr-cold-1')
    assert.equal(spawned.length, 1)
    assert.equal(spawned[0].closed, 1, 'isolated cold fork engine must be closed on success')
    assert.equal(adapter.engines.size, 0, 'cold fork must not leak a persistent engine in adapter.engines')
    assert.equal(adapter.sideRequests.size, 0)

    mode = 'undefined'
    const resUndef = await adapter.forkSession('parent-cold', 'child-undef')
    assert.equal(resUndef, undefined)
    assert.equal(spawned.length, 2)
    assert.equal(spawned[1].closed, 1, 'isolated cold fork engine must be closed when fork returns undefined')
    assert.equal(adapter.engines.size, 0)
    assert.equal(adapter.sideRequests.size, 0)

    mode = 'throw'
    await assert.rejects(() => adapter.forkSession('parent-cold', 'child-err'), /simulated fork failure/)
    assert.equal(spawned.length, 3)
    assert.equal(spawned[2].closed, 1, 'isolated cold fork engine must be closed when fork throws')
    assert.equal(adapter.engines.size, 0)
    assert.equal(adapter.sideRequests.size, 0)
  }

  // 2. Concurrent `askModels()` finishing mid-cold-fork closes only the shared probe engine,
  // never interfering with the cold fork's isolated engine.
  {
    const records = new Map([
      ['parent-cold', { route, cliSessionId: 'thr-cold-2', cwd, model: 'o3' }],
    ])
    const forkGate = Promise.withResolvers()
    const forkStarted = Promise.withResolvers()
    const engines = []
    const adapter = new LocalAgentAdapter({
      customAgents: () => [],
      findExecutable: () => '/bin/codex',
      spawnEngine: () => {
        const state = { closed: 0, kind: undefined }
        const fake = {
          forkSupported: undefined,
          async listModels() {
            state.kind = 'probe'
            return [{ id: 'gpt-5.1-codex', name: 'GPT-5.1 Codex' }]
          },
          async fork(sourceId) {
            state.kind = 'fork'
            forkStarted.resolve()
            await forkGate.promise
            if (state.closed > 0) throw new Error('isolated fork engine was prematurely closed by askModels')
            return { cliSessionId: `forked-${sourceId}` }
          },
          async close() { state.closed += 1 },
        }
        engines.push(state)
        return fake
      },
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => cwd,
      probeCwd: () => cwd,
      toolsFor: () => [],
    })
    t.after(() => adapter.dispose())

    const forkPromise = adapter.forkSession('parent-cold', 'child-concurrent')
    await forkStarted.promise

    // Run askModels() to completion while forkSession() is in flight.
    const models = await adapter.askModels(route)
    assert.equal(models.length, 1)
    assert.equal(engines.length, 2, 'forkSession and askModels must use separate engines')
    const forkEngine = engines.find(e => e.kind === 'fork')
    const probeEngine = engines.find(e => e.kind === 'probe')
    assert.equal(probeEngine.closed, 1, 'askModels closes its own shared engine when done')
    assert.equal(forkEngine.closed, 0, 'askModels must NOT close the isolated fork engine')

    forkGate.resolve()
    const forked = await forkPromise
    assert.deepEqual(forked, { cliSessionId: 'forked-thr-cold-2' })
    assert.equal(forkEngine.closed, 1, 'forkSession closes its isolated engine in finally')
  }

  // 3. `closeRoute()` mid-cold-fork closes the isolated engine and suppresses stale record writes.
  {
    const records = new Map([
      ['parent-cold', { route, cliSessionId: 'thr-cold-3', cwd, model: 'o3' }],
    ])
    const forkGate = Promise.withResolvers()
    const forkStarted = Promise.withResolvers()
    let closedCount = 0
    const adapter = new LocalAgentAdapter({
      customAgents: () => [],
      findExecutable: () => '/bin/codex',
      spawnEngine: () => ({
        forkSupported: undefined,
        async fork(sourceId) {
          forkStarted.resolve()
          await forkGate.promise
          return { cliSessionId: `late-forked-${sourceId}` }
        },
        async close() {
          closedCount += 1
          forkGate.resolve()
        },
      }),
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => cwd,
      probeCwd: () => cwd,
      toolsFor: () => [],
    })
    t.after(() => adapter.dispose())

    const forkPromise = adapter.forkSession('parent-cold', 'child-aborted')
    await forkStarted.promise
    await adapter.closeRoute(route, 'identity switched')
    const forked = await forkPromise
    assert.equal(forked, undefined, 'aborted cold fork must return undefined')
    assert.equal(records.has('child-aborted'), false, 'aborted cold fork must not persist a stale record')
    assert.ok(closedCount >= 1, 'closeRoute must close the isolated fork engine')
    assert.equal(adapter.sideRequests.size, 0)
  }
})

test('P2-15 review: warm forkSession tracks sideRequests for closeRoute/closeLive and checks routeIdentityEpochs across cwdFor() and fork()', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-codex-warm-fork-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const codexRoute = 'local-codex-cli'
  const claudeRoute = 'local-claude-code'

  // 1. Warm Codex fork + concurrent closeRoute(): closeRoute aborts & awaits the warm fork,
  // closes the engine, and suppresses stale saveRecord even if fork() resolves late.
  {
    const records = new Map([
      ['parent-warm', { route: codexRoute, cliSessionId: 'thr-warm-1', cwd, model: 'o3' }],
    ])
    const forkGate = Promise.withResolvers()
    const forkStarted = Promise.withResolvers()
    let engineClosed = 0
    const warmEngine = {
      forkSupported: undefined,
      async fork(sourceId) {
        forkStarted.resolve()
        await forkGate.promise
        return { cliSessionId: `late-warm-${sourceId}` }
      },
      async close() {
        engineClosed += 1
        forkGate.resolve()
      },
    }
    const adapter = new LocalAgentAdapter({
      customAgents: () => [],
      findExecutable: () => '/bin/codex',
      spawnEngine: () => { throw new Error('warm fork must not spawn a new engine') },
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => cwd,
      probeCwd: () => cwd,
      toolsFor: () => [],
    })
    t.after(() => adapter.dispose())

    adapter.live.set('parent-warm', {
      sessionId: 'parent-warm',
      route: codexRoute,
      spec: adapter.specOf(codexRoute),
      cliSessionId: 'thr-warm-1',
      cwd,
      model: 'o3',
      dead: false,
      engine: warmEngine,
      queue: [],
      pending: new Map(),
      waiters: [],
      events: [],
      pendingContext: [],
    })

    const forkPromise = adapter.forkSession('parent-warm', 'child-warm-aborted')
    await forkStarted.promise
    assert.equal(adapter.sideRequests.size, 1, 'warm fork must register in sideRequests while in flight')

    await adapter.closeRoute(codexRoute, 'identity switched')
    const forked = await forkPromise
    assert.equal(forked, undefined, 'warm fork invalidated by closeRoute must return undefined')
    assert.equal(records.has('child-warm-aborted'), false, 'warm fork invalidated by closeRoute must not persist stale record')
    assert.ok(engineClosed >= 1)
    assert.equal(adapter.sideRequests.size, 0)
  }

  // 2. Warm Codex fork + identity epoch bump (gateRoute acquired & released mid-fork) suppresses saveRecord
  // while leaving the still-live parent engine open.
  {
    const records = new Map([
      ['parent-epoch', { route: codexRoute, cliSessionId: 'thr-epoch-1', cwd, model: 'o3' }],
    ])
    const forkGate = Promise.withResolvers()
    const forkStarted = Promise.withResolvers()
    let engineClosed = 0
    const warmEngine = {
      forkSupported: undefined,
      async fork(sourceId) {
        forkStarted.resolve()
        await forkGate.promise
        return { cliSessionId: `epoch-stale-${sourceId}` }
      },
      async close() { engineClosed += 1 },
    }
    const adapter = new LocalAgentAdapter({
      customAgents: () => [],
      findExecutable: () => '/bin/codex',
      spawnEngine: () => { throw new Error('warm fork must not spawn') },
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => cwd,
      probeCwd: () => cwd,
      toolsFor: () => [],
    })
    t.after(() => adapter.dispose())

    adapter.live.set('parent-epoch', {
      sessionId: 'parent-epoch',
      route: codexRoute,
      spec: adapter.specOf(codexRoute),
      cliSessionId: 'thr-epoch-1',
      cwd,
      model: 'o3',
      dead: false,
      engine: warmEngine,
      queue: [],
      pending: new Map(),
      waiters: [],
      events: [],
      pendingContext: [],
    })

    const forkPromise = adapter.forkSession('parent-epoch', 'child-epoch-stale')
    await forkStarted.promise
    // Acquire and immediately release gateRoute — bumps routeIdentityEpochs without calling closeRoute.
    const release = adapter.gateRoute(codexRoute)
    release()
    forkGate.resolve()
    const forked = await forkPromise
    assert.equal(forked, undefined, 'warm fork whose routeIdentityEpoch advanced mid-RPC must return undefined')
    assert.equal(records.has('child-epoch-stale'), false, 'must not saveRecord after routeIdentityEpoch changed')
    assert.equal(engineClosed, 0, 'still-live parent engine must NOT be closed by warm fork finally')
    assert.equal(adapter.sideRequests.size, 0)
  }

  // 3. Warm Codex fork + concurrent closeLive(parent): closeLive defers engine.close() while fork is
  // in flight (via engineInUse/sideRequests), fork succeeds, then finally closes the orphaned engine.
  {
    const records = new Map([
      ['parent-idle', { route: codexRoute, cliSessionId: 'thr-idle-1', cwd, model: 'o3' }],
    ])
    const forkGate = Promise.withResolvers()
    const forkStarted = Promise.withResolvers()
    let engineClosed = 0
    let closedDuringFork = false
    const warmEngine = {
      forkSupported: undefined,
      async fork(sourceId) {
        forkStarted.resolve()
        await forkGate.promise
        closedDuringFork = engineClosed > 0
        return { cliSessionId: `forked-surviving-${sourceId}` }
      },
      async close() { engineClosed += 1 },
    }
    const adapter = new LocalAgentAdapter({
      customAgents: () => [],
      findExecutable: () => '/bin/codex',
      spawnEngine: () => { throw new Error('warm fork must not spawn') },
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => cwd,
      probeCwd: () => cwd,
      toolsFor: () => [],
    })
    t.after(() => adapter.dispose())

    const liveParent = adapter.createLive({
      sessionId: 'parent-idle',
      route: codexRoute,
      spec: adapter.specOf(codexRoute),
      engine: warmEngine,
      record: records.get('parent-idle'),
      effectivePreset: 'workspace-write',
      model: 'o3',
    })
    adapter.live.set('parent-idle', liveParent)

    const forkPromise = adapter.forkSession('parent-idle', 'child-surviving')
    await forkStarted.promise

    // Idle-close parent while warm fork RPC is in flight.
    await adapter.closeLive(liveParent, { idle: true })
    assert.equal(liveParent.dead, true)
    assert.equal(engineClosed, 0, 'closeLive must NOT kill parent engine while warm fork holds sideRequests')

    forkGate.resolve()
    const forked = await forkPromise
    assert.equal(closedDuringFork, false)
    assert.deepEqual(forked, { cliSessionId: 'forked-surviving-thr-idle-1' })
    assert.equal(records.get('child-surviving')?.cliSessionId, 'forked-surviving-thr-idle-1')
    assert.equal(engineClosed, 1, 'warm fork finally must close the orphaned engine once parent is dead')
    assert.equal(adapter.sideRequests.size, 0)
  }

  // 4. `await cwdFor(toId)` race: identity switch (gateRoute/closeRoute) landing during cwdFor()
  // aborts both Codex (before spawnEngine) and Claude (before saveRecord).
  {
    const records = new Map([
      ['parent-cwd-codex', { route: codexRoute, cliSessionId: 'thr-cwd-1', model: 'o3' }],
      ['parent-cwd-claude', { route: claudeRoute, cliSessionId: 'cli-cwd-1', model: 'sonnet' }],
    ])
    let spawnCount = 0
    let cwdGate = Promise.withResolvers()
    let cwdStarted = Promise.withResolvers()
    const adapter = new LocalAgentAdapter({
      customAgents: () => [],
      findExecutable: () => '/bin/cli',
      spawnEngine: () => { spawnCount += 1; return { async fork() { return { cliSessionId: 'should-not-run' } }, async close() {} } },
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => {
        cwdStarted.resolve()
        await cwdGate.promise
        return cwd
      },
      probeCwd: () => cwd,
      toolsFor: () => [],
    })
    t.after(() => adapter.dispose())

    // Codex cwdFor race: gateRoute bumped & released while cwdFor() awaits.
    const codexP = adapter.forkSession('parent-cwd-codex', 'child-cwd-codex')
    await cwdStarted.promise
    const releaseCodex = adapter.gateRoute(codexRoute)
    releaseCodex()
    cwdGate.resolve()
    assert.equal(await codexP, undefined, 'Codex fork invalidated during cwdFor() must return undefined')
    assert.equal(spawnCount, 0, 'Codex fork invalidated during cwdFor() must never spawn an engine')
    assert.equal(records.has('child-cwd-codex'), false)

    // Claude cwdFor race: closeRoute runs while cwdFor() awaits.
    cwdGate = Promise.withResolvers()
    cwdStarted = Promise.withResolvers()
    const claudeP = adapter.forkSession('parent-cwd-claude', 'child-cwd-claude')
    await cwdStarted.promise
    await adapter.closeRoute(claudeRoute, 'identity switched')
    cwdGate.resolve()
    assert.equal(await claudeP, undefined, 'Claude fork invalidated during cwdFor() must return undefined')
    assert.equal(records.has('child-cwd-claude'), false, 'Claude fork invalidated during cwdFor() must not saveRecord')

    // 5a. Concurrent unsupported marking during cwdFor() skips spawning a cold Codex engine.
    cwdGate = Promise.withResolvers()
    cwdStarted = Promise.withResolvers()
    const skipP = adapter.forkSession('parent-cwd-codex', 'child-cwd-skip')
    await cwdStarted.promise
    adapter.forkUnsupportedRoutes.add(codexRoute)
    cwdGate.resolve()
    assert.equal(await skipP, undefined)
    assert.equal(spawnCount, 0, 'cold Codex fork must re-check isForkUnsupported after cwdFor() before spawning')

    // 5b. closeRoute() clears forkUnsupportedRoutes and an aborted/invalidated in-flight fork cannot re-poison it.
    await adapter.closeRoute(codexRoute, 'profile switched')
    assert.equal(adapter.isForkUnsupported(codexRoute), false, 'closeRoute must clear forkUnsupportedRoutes')
    let forkStarted = Promise.withResolvers()
    let forkGate = Promise.withResolvers()
    const adapter2 = new LocalAgentAdapter({
      customAgents: () => [],
      findExecutable: () => '/bin/cli',
      spawnEngine: () => ({
        forkSupported: undefined,
        async fork() {
          forkStarted.resolve()
          await forkGate.promise
          this.forkSupported = false
          return undefined
        },
        async close() { forkGate.resolve() },
      }),
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => cwd,
      probeCwd: () => cwd,
      toolsFor: () => [],
    })
    t.after(() => adapter2.dispose())
    const staleForkP = adapter2.forkSession('parent-cwd-codex', 'child-stale-poison', { cwd })
    await forkStarted.promise
    await adapter2.closeRoute(codexRoute, 'switched to newer codex profile')
    assert.equal(await staleForkP, undefined)
    assert.equal(adapter2.isForkUnsupported(codexRoute), false, 'invalidated in-flight fork must not re-poison forkUnsupportedRoutes')
  }
})

test('P2-15/P1-20 review P2s: forkSession forwards abort signal to CodexEngine.fork and steer checks peer before beforeDispatch(true)', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-codex-p2-guards-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const codexRoute = 'local-codex-cli'

  // 1. forkSession passes request.controller.signal to engine.fork and closeRoute() aborts it.
  {
    const records = new Map([
      ['parent-sig', { route: codexRoute, cliSessionId: 'thr-sig-1', cwd, model: 'o3' }],
    ])
    let receivedSignal
    const forkStarted = Promise.withResolvers()
    const adapter = new LocalAgentAdapter({
      customAgents: () => [],
      findExecutable: () => '/bin/codex',
      spawnEngine: () => ({
        forkSupported: undefined,
        async fork(_sourceId, _toId, opts) {
          receivedSignal = opts?.signal
          forkStarted.resolve()
          await new Promise((resolve) => {
            if (receivedSignal?.aborted) resolve()
            else receivedSignal?.addEventListener('abort', resolve, { once: true })
          })
          return undefined
        },
        async close() {},
      }),
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => cwd,
      probeCwd: () => cwd,
      toolsFor: () => [],
    })
    t.after(() => adapter.dispose())

    const forkP = adapter.forkSession('parent-sig', 'child-sig', { cwd })
    await forkStarted.promise
    assert.ok(receivedSignal instanceof AbortSignal, 'forkSession must forward AbortSignal to engine.fork')
    assert.equal(receivedSignal.aborted, false)

    await adapter.closeRoute(codexRoute, 'config changed')
    assert.equal(receivedSignal.aborted, true, 'closeRoute must abort the signal passed to engine.fork')
    assert.equal(await forkP, undefined)
    assert.equal(records.has('child-sig'), false)
  }

  // 2. CodexEngine.fork() aborts promptly during ensure() and during peer.request('thread/fork') without poisoning forkSupported.
  {
    const ensureGate = Promise.withResolvers()
    const engineEnsure = makeCodexEngine([])
    engineEnsure.ensure = () => ensureGate.promise
    const ctrlEnsure = new AbortController()
    const ensureForkP = engineEnsure.fork('thr-ensure-1', 'child-ensure-1', { cwd, signal: ctrlEnsure.signal })
    ctrlEnsure.abort(new Error('cancelled during ensure'))
    assert.equal(await ensureForkP, undefined)
    assert.equal(engineEnsure.forkSupported, undefined, 'aborted ensure() must not mark forkSupported false')
    ensureGate.reject(new Error('late ensure failure'))

    const engineRpc = makeCodexEngine([])
    const fakePeer = new JsonRpcPeer(() => {})
    engineRpc.peer = fakePeer
    engineRpc.ensure = async () => fakePeer
    const ctrlRpc = new AbortController()
    const rpcForkP = engineRpc.fork('thr-rpc-1', 'child-rpc-1', { cwd, signal: ctrlRpc.signal })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(fakePeer.pending.size, 1, 'thread/fork RPC should be pending before abort')
    ctrlRpc.abort(new Error('cancelled during thread/fork'))
    assert.equal(await rpcForkP, undefined)
    assert.equal(fakePeer.pending.size, 0, 'aborted thread/fork must remove pending RPC entry')
    assert.equal(engineRpc.forkSupported, undefined, 'aborted thread/fork must not mark forkSupported false')
  }

  // 3. CodexEngine.steer() guards peer/threadDetached before invoking beforeDispatch(true).
  {
    const engine = makeCodexEngine([])
    const fakePeer = new JsonRpcPeer(() => {})
    engine.peer = fakePeer
    const thread = engine.threadFor('s-steer-order')
    thread.threadId = 'thr-order-1'
    thread.peer = fakePeer
    Object.defineProperty(thread, 'turnId', {
      configurable: true,
      get() {
        engine.peer = undefined
        return 'turn-order-1'
      },
    })

    const calls = []
    await assert.rejects(
      () => engine.steer(thread, 'detached between guards', {
        beforeDispatch(committed) {
          calls.push(Boolean(committed))
        },
      }),
      error => error?.code === 'LOCAL_AGENT_EXIT',
    )
    assert.deepEqual(calls, [false], 'beforeDispatch(true) must not run when peer disappeared before commit guard')
  }
})

for (const outcome of ['completed', 'cancelled', 'cancel notice', 'failure notice', 'superseded']) {
  test('Codex MCP late start reply respects terminal or newer turns: ' + outcome, async () => {
    const engine = makeCodexEngine()
    const thread = engine.threadFor('s')
    thread.threadId = 'thread'
    thread.turnId = 'old'
    const pending = engine.onRequest('mcpServer/elicitation/request', {
      threadId: 'thread', turnId: 'old', serverName: 'notion', _meta: { codex_approval_kind: 'mcp_tool_call' },
    })
    const event = await thread.next()
    engine.peer = { request: async (method, params, options) => {
      await Promise.resolve()
      const reply = { turn: { id: 'new' } }
      if (outcome === 'cancelled') thread.cancelledTurns.add('new')
      else if (outcome === 'cancel notice') engine.onNotice('turn/cancelled', { threadId: 'thread', turnId: 'new' })
      else if (outcome === 'failure notice') engine.onNotice('turn/failed', { threadId: 'thread', turnId: 'new' })
      else engine.onNotice('turn/completed', { threadId: 'thread', ...reply })
      if (outcome === 'superseded') engine.onNotice('turn/started', { threadId: 'thread', turn: { id: 'later' } })
      if (outcome !== 'cancelled') options.onReply(reply)
      return reply
    } }
    engine.ensure = async () => engine.peer
    await engine.prompt(thread, [{ type: 'text', text: 'update' }])
    assert.equal(thread.turnId, outcome === 'superseded' ? 'later' : undefined)
    assert.equal(engine.canSteer(thread), outcome === 'superseded')
    assert.equal(event.isSettled(), true)
    assert.equal((await pending).action, 'cancel')
  })
}
