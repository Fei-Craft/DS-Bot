// Unit and integration tests for ACP cold-start / resume optimizations (#4800):
// 1. Skipping redundant no-op mode/model setOption RPCs in AcpEngine.open()
//    while preserving requiredPreset, empty-catalog retries, catalog-fallback
//    isolation, live notice races, defaultEfforts, and modelScopedThoughtLevels.
// 2. Surfacing transient cold-start / resume handshake status via
//    noteLocalAgentEvent({ type: 'status' }) and clearing with { type: 'idle' }
//    without leaking into reasoning blocks or auxiliary maintenance calls.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { JsonRpcPeer } from '../src/host/local-agents/jsonrpc.js'

const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })

const modeOption = (currentValue, values = ['default', 'accept-edits', 'auto']) => ({
  id: 'mode',
  category: 'mode',
  name: 'Mode',
  ...(currentValue === undefined ? {} : { currentValue }),
  ...(values === undefined ? {} : { options: values.map(value => ({ value, name: value })) }),
})

const modelOption = (currentValue, values = ['model-a', 'model-b']) => ({
  id: 'model',
  category: 'model',
  name: 'Model',
  ...(currentValue === undefined ? {} : { currentValue }),
  ...(values === undefined ? {} : { options: values.map(value => ({ value, name: value })) }),
})

const thoughtOption = (currentValue, values = ['low', 'medium', 'high']) => ({
  id: 'thought_level',
  category: 'thought_level',
  name: 'Thinking Level',
  currentValue,
  options: values.map(value => ({ value, name: value })),
})

function makeSyntheticEngine(handler, { route = 'local-antigravity', spec = {}, engineOpts = {} } = {}) {
  const calls = []
  const engine = new AcpEngine(route, {
    name: 'Antigravity',
    kind: 'acp',
    modes: { 'read-only': ['default'], 'workspace-write': ['accept-edits'], 'danger-full-access': ['auto'] },
    ...spec,
  }, { findExecutable: path => path, ...engineOpts })
  const peer = {
    request: async (method, params, opts) => {
      calls.push({ method, params })
      try {
        const result = await handler(method, params, opts, engine, peer)
        opts?.onReply?.(result, undefined)
        return result
      } catch (error) {
        opts?.onReply?.(undefined, error)
        throw error
      }
    },
    notify: () => {},
    close: () => {},
  }
  engine.peer = peer
  engine.caps.mcpMode = 'http'
  engine.ensure = async () => peer
  return { engine, peer, calls }
}

async function collect(stream) {
  const out = { text: '', thinking: '', finish: undefined }
  for await (const chunk of stream) {
    if (chunk.type === 'text-delta') out.text += chunk.text
    else if (chunk.type === 'reasoning-delta') out.thinking += chunk.text
    else if (chunk.type === 'finish') out.finish = chunk.reason
  }
  return out
}

test('AcpEngine.open() skips no-op mode and model setOption RPCs on session/new and session/load', async (t) => {
  const { engine, calls } = makeSyntheticEngine((method, params) => {
    if (method === 'session/new') {
      return {
        sessionId: 'acp-new-1',
        configOptions: [
          modelOption('model-a'),
          thoughtOption('medium'),
          modeOption('accept-edits'),
        ],
      }
    }
    if (method === 'session/load') {
      return {
        sessionId: params.sessionId,
        configOptions: [
          modelOption('model-a'),
          thoughtOption('high'),
          modeOption('accept-edits'),
        ],
      }
    }
    throw new Error(`Unexpected RPC: ${method} (${JSON.stringify(params)})`)
  })
  t.after(() => engine.close())

  // 1. Fresh session/new already on target mode and model -> zero set_config_option RPCs.
  const fresh = await engine.open('s-new', {
    cwd: tmpdir(),
    preset: 'workspace-write',
    model: 'model-a',
  })
  assert.equal(fresh.modeId, 'accept-edits')
  assert.equal(fresh.defaultEffort, 'medium')
  assert.equal(fresh.effort, undefined)
  assert.equal(engine.defaultEfforts.get('model-a'), 'medium')
  assert.deepEqual(calls.map(c => c.method), ['session/new'])

  // 2. Resumed session/load already on target mode and model -> zero set_config_option RPCs.
  calls.length = 0
  const resumed = await engine.open('s-load', {
    cwd: tmpdir(),
    resumeId: 'acp-saved-1',
    preset: 'workspace-write',
    model: 'model-a',
    defaultEffort: 'medium',
  })
  assert.equal(resumed.resumed, true)
  assert.equal(resumed.modeId, 'accept-edits')
  assert.equal(resumed.defaultEffort, 'medium')
  assert.equal(resumed.effort, 'high')
  assert.deepEqual(calls.map(c => c.method), ['session/load'])
})

test('AcpEngine.open() skips no-op legacy modes.currentModeId and models.currentModelId when listed', async (t) => {
  const { engine, calls } = makeSyntheticEngine((method) => {
    if (method === 'session/new') {
      return {
        sessionId: 'acp-legacy-1',
        modes: {
          currentModeId: 'accept-edits',
          availableModes: [{ id: 'default' }, { id: 'accept-edits' }],
        },
        models: {
          currentModelId: 'legacy-std',
          availableModels: [{ modelId: 'legacy-std', name: 'Legacy Std' }, { modelId: 'legacy-fast', name: 'Legacy Fast' }],
        },
      }
    }
    throw new Error(`Unexpected RPC: ${method}`)
  })
  t.after(() => engine.close())

  const session = await engine.open('s-legacy', {
    cwd: tmpdir(),
    preset: 'workspace-write',
    model: 'legacy-std',
  })
  assert.equal(session.modeId, 'accept-edits')
  assert.deepEqual(calls.map(c => c.method), ['session/new'])
})

test('AcpEngine.open() still sends setOption when mode or model differs, is unknown, or comes only from catalog fallback', async (t) => {
  let replyFactory = () => ({
    sessionId: 'acp-1',
    configOptions: [modelOption('model-a'), modeOption('default')],
  })
  let modeReply = {}
  const { engine, calls } = makeSyntheticEngine((method, params) => {
    if (method === 'session/new') return replyFactory()
    if (method === 'session/load') return replyFactory(params.sessionId)
    if (method === 'session/set_config_option') {
      if (params.configId === 'mode') return modeReply
      return { configOptions: [modelOption(params.value), modeOption('accept-edits')] }
    }
    return {}
  })
  t.after(() => engine.close())

  // 1. Both mode and model differ -> both RPCs are sent.
  await engine.open('s-diff', { cwd: tmpdir(), preset: 'workspace-write', model: 'model-b' })
  assert.deepEqual(
    calls.filter(c => c.method === 'session/set_config_option').map(c => [c.params.configId, c.params.value]),
    [['mode', 'accept-edits'], ['model', 'model-b']],
  )

  // 2. Bare session/load (no configOptions) must NOT trust engine.listed.configOptions
  //    from the earlier session (which now holds model-b and accept-edits) even when
  //    the mode switch returns a partial mode-only reply that merges onto listed config.
  calls.length = 0
  replyFactory = sessionId => ({ sessionId })
  modeReply = { configOptions: [modeOption('accept-edits')] }
  await engine.open('s-bare-load', { cwd: tmpdir(), resumeId: 'acp-old', preset: 'workspace-write', model: 'model-b' })
  assert.deepEqual(
    calls.filter(c => c.method === 'session/set_config_option').map(c => [c.params.configId, c.params.value]),
    [['mode', 'accept-edits'], ['model', 'model-b']],
  )

  // 3. Empty options arrays in reply config must NOT falsely skip either mode or model.
  calls.length = 0
  modeReply = {}
  replyFactory = () => ({
    sessionId: 'acp-empty-opts',
    configOptions: [modelOption('model-b', []), modeOption('accept-edits', [])],
  })
  await engine.open('s-empty-opts', { cwd: tmpdir(), preset: 'workspace-write', model: 'model-b' })
  assert.deepEqual(
    calls.filter(c => c.method === 'session/set_config_option').map(c => [c.params.configId, c.params.value]),
    [['mode', 'accept-edits'], ['model', 'model-b']],
  )

  // 4. Live config_option_update notice changing model during mode switch forces model switch.
  calls.length = 0
  replyFactory = () => ({
    sessionId: 'acp-race',
    configOptions: [modelOption('model-a'), modeOption('default')],
  })
  const raceCalls = []
  const { engine: raceEngine } = makeSyntheticEngine((method, params, _opts, eng) => {
    raceCalls.push({ method, params })
    if (method === 'session/new') return replyFactory()
    if (method === 'session/set_config_option' && params.configId === 'mode') {
      eng.onNotice('session/update', {
        sessionId: 'acp-race',
        update: { sessionUpdate: 'config_option_update', configOptions: [modelOption('model-b')] },
      })
      return { configOptions: [modeOption('accept-edits')] }
    }
    if (method === 'session/set_config_option' && params.configId === 'model') {
      return { configOptions: [modelOption(params.value), modeOption('accept-edits')] }
    }
    return {}
  })
  t.after(() => raceEngine.close())
  await raceEngine.open('s-race', { cwd: tmpdir(), preset: 'workspace-write', model: 'model-a' })
  assert.deepEqual(
    raceCalls.filter(c => c.method === 'session/set_config_option').map(c => [c.params.configId, c.params.value]),
    [['mode', 'accept-edits'], ['model', 'model-a']],
  )
})

test('AcpEngine.open() preserves EMPTY_MODEL_CATALOG retry when catalog is absent', async (t) => {
  const engine = new AcpEngine('local-antigravity', { name: 'Antigravity', sessionPerProcess: true }, { catalogRetryDelaysMs: [0] })
  const workers = []
  const spawnWorker = engine.spawnWorker.bind(engine)
  t.mock.method(engine, 'spawnWorker', (...args) => {
    const idx = workers.length
    const worker = spawnWorker(...args)
    const calls = []
    const peer = new JsonRpcPeer(({ id, method, params }) => {
      calls.push({ method, params })
      const respond = payload => peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id, ...payload }))
      if (method === 'session/new') {
        respond({
          result: idx === 0
            ? { sessionId: 'empty-1', configOptions: [modeOption('accept-edits')], models: { availableModels: [] } }
            : { sessionId: 'ok-1', configOptions: [modeOption('accept-edits'), modelOption('model-a')], models: { availableModels: [{ modelId: 'model-a' }] } },
        })
      } else if (method === 'session/set_config_option' || method === 'session/set_model') {
        respond({ error: { code: -32602, message: `Unknown model ID: ${params.value ?? params.modelId}` } })
      }
    })
    worker.caps.mcpMode = 'http'
    worker.peer = peer
    worker.ensure = async () => peer
    workers.push({ calls, peer })
    return worker
  })
  t.after(() => engine.close())

  const statuses = []
  const session = await engine.open('s-empty', {
    cwd: tmpdir(),
    preset: 'workspace-write',
    model: 'model-a',
    onStatus: text => statuses.push(text),
  })
  assert.equal(session.acpSessionId, 'ok-1')
  assert.equal(workers.length, 2)
  // First worker attempted model switch on empty catalog (config option + legacy fallback)
  // and triggered retry; second worker confirmed both mode and model and skipped both RPCs.
  assert.deepEqual(workers[0].calls.map(c => c.method), ['session/new', 'session/set_config_option', 'session/set_model'])
  assert.deepEqual(workers[1].calls.map(c => c.method), ['session/new'])
  assert.ok(statuses.includes('Starting Antigravity'))
})

test('AcpEngine.open() preserves modelScopedThoughtLevels liveModel when skipping no-op model RPC', async (t) => {
  const cwd = tmpdir()
  const { engine, calls } = makeSyntheticEngine((method) => {
    if (method === 'session/new') {
      // Tierless model-a (no thought_level option): observedModel only returns
      // 'model-a' when `selected === 'model-a'` is passed through.
      return {
        sessionId: 'acp-oc-1',
        configOptions: [modelOption('model-a'), modeOption('accept-edits')],
      }
    }
    throw new Error(`Unexpected RPC: ${method}`)
  }, { route: 'local-opencode', spec: { name: 'OpenCode', modelScopedThoughtLevels: true } })
  t.after(() => engine.close())

  const session = await engine.open('s-oc', { cwd, preset: 'workspace-write', model: 'model-a' })
  assert.deepEqual(calls.map(c => c.method), ['session/new'])
  assert.equal(session.liveModel, 'model-a')
})

test('AcpEngine.open() enforces strict mode RPC when requiredPreset is active even if reply matches', async (t) => {
  let closeCalls = 0
  const { engine, calls } = makeSyntheticEngine((method, params) => {
    if (method === 'session/new') {
      return {
        sessionId: 'acp-req-1',
        configOptions: [modeOption('default')],
      }
    }
    if (method === 'session/set_config_option' && params.configId === 'mode') {
      // Simulate a CLI that reported 'default' on session/new but refuses/flips on strict enforcement.
      return { configOptions: [modeOption('auto')] }
    }
    if (method === 'session/close') {
      closeCalls += 1
      return {}
    }
    return {}
  })
  engine.caps.close = true
  t.after(() => engine.close())

  await assert.rejects(
    engine.open('s-req', {
      cwd: tmpdir(),
      preset: 'read-only',
      requiredPreset: () => 'read-only',
    }),
    { code: 'LOCAL_AGENT_MODE' },
  )
  assert.deepEqual(
    calls.filter(c => c.method === 'session/set_config_option').map(c => [c.params.configId, c.params.value]),
    [['mode', 'default']],
  )
  assert.equal(closeCalls, 1)
})

test('LocalAgentAdapter emits transient cold-start/resume status via noteLocalAgentEvent without leaking into reasoning or auxiliary calls', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-acp-status-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const recorded = []
  const records = {}
  let openMode = 'ok'
  let holdOpen
  let nextCli = 0

  const adapter = new LocalAgentAdapter({
    rt: {
      warn: () => {},
      noteLocalAgentEvent: (sessionId, event) => recorded.push({ sessionId, ...event }),
    },
    findExecutable: path => path,
    spawnEngine: (_kind, route, spec) => {
      const engine = new AcpEngine(route, spec, { findExecutable: path => path })
      const spawnWorker = engine.spawnWorker.bind(engine)
      t.mock.method(engine, 'spawnWorker', (...args) => {
        const worker = spawnWorker(...args)
        const peer = {
          request: async (method, params) => {
            if (method === 'session/new') {
              if (holdOpen !== undefined) await holdOpen.promise
              if (openMode === 'fail') throw new Error('boom during open')
              return {
                sessionId: `agy-${++nextCli}`,
                configOptions: [modelOption('model-a'), modeOption('accept-edits')],
              }
            }
            if (method === 'session/load') {
              if (openMode === 'load-fallback') throw new Error('session not found')
              return {
                sessionId: params.sessionId,
                configOptions: [modelOption('model-a'), modeOption('accept-edits')],
              }
            }
            if (method === 'session/prompt') {
              const target = [...worker.sessions.values()].find(s => s.acpSessionId === params.sessionId)
              target.push({ type: 'thought', text: 'internal thought' })
              target.push({ type: 'text', text: 'hello back' })
              return { stopReason: 'end_turn' }
            }
            return {}
          },
          notify: () => {},
          close: () => {},
        }
        worker.caps.mcpMode = 'http'
        worker.peer = peer
        worker.ensure = async () => peer
        return worker
      })
      return engine
    },
    record: sessionId => records[sessionId],
    saveRecord: (sessionId, rec) => { records[sessionId] = rec },
    presetFor: () => 'workspace-write',
    cwdFor: async () => dir,
    probeCwd: () => dir,
    toolsFor: () => [],
  })
  t.after(() => adapter.dispose())

  // 1. Cold start: emits Starting Antigravity -> idle before CLI thought/text,
  //    and never leaks into reasoning or assistant text.
  const turn1 = await collect(adapter.stream({
    provider: 'local-antigravity',
    model: 'model-a',
    sessionId: 's1',
    messages: [user('m1', 'first')],
    tools: [],
  }))
  assert.equal(turn1.text, 'hello back')
  assert.equal(turn1.thinking, 'internal thought')
  assert.doesNotMatch(turn1.thinking, /Starting|Resuming/)
  assert.doesNotMatch(turn1.text, /Starting|Resuming/)
  assert.deepEqual(recorded.slice(0, 2), [
    { sessionId: 's1', type: 'status', text: 'Starting Antigravity' },
    { sessionId: 's1', type: 'idle' },
  ])

  // 2. Warm second turn: zero startup status emitted.
  recorded.length = 0
  const turn2 = await collect(adapter.stream({
    provider: 'local-antigravity',
    model: 'model-a',
    sessionId: 's1',
    messages: [user('m1', 'first'), user('m2', 'second')],
    tools: [],
  }))
  assert.equal(turn2.text, 'hello back')
  assert.equal(recorded.some(e => e.type === 'status'), false)

  // 3. Resume after idle close on sessionPerProcess ACP:
  //    Starting Antigravity -> Resuming Antigravity session -> idle.
  await adapter.closeLive(adapter.live.get('s1'), { idle: true })
  recorded.length = 0
  const turn3 = await collect(adapter.stream({
    provider: 'local-antigravity',
    model: 'model-a',
    sessionId: 's1',
    messages: [user('m1', 'first'), user('m2', 'second'), user('m3', 'third')],
    tools: [],
  }))
  assert.equal(turn3.text, 'hello back')
  assert.deepEqual(recorded.slice(0, 3), [
    { sessionId: 's1', type: 'status', text: 'Starting Antigravity' },
    { sessionId: 's1', type: 'status', text: 'Resuming Antigravity session' },
    { sessionId: 's1', type: 'idle' },
  ])

  // 4. Resume fallback to session/new transitions back to Starting Antigravity -> idle.
  await adapter.closeLive(adapter.live.get('s1'), { idle: true })
  openMode = 'load-fallback'
  recorded.length = 0
  const turn4 = await collect(adapter.stream({
    provider: 'local-antigravity',
    model: 'model-a',
    sessionId: 's1',
    messages: [user('m1', 'first'), user('m4', 'fourth')],
    tools: [],
  }))
  assert.equal(turn4.text, 'hello back')
  assert.deepEqual(recorded.slice(0, 4), [
    { sessionId: 's1', type: 'status', text: 'Starting Antigravity' },
    { sessionId: 's1', type: 'status', text: 'Resuming Antigravity session' },
    { sessionId: 's1', type: 'status', text: 'Starting Antigravity' },
    { sessionId: 's1', type: 'idle' },
  ])

  // 5. Open failure still clears transient status with idle.
  openMode = 'fail'
  recorded.length = 0
  await assert.rejects(
    collect(adapter.stream({
      provider: 'local-antigravity',
      model: 'model-a',
      sessionId: 's-fail',
      messages: [user('f1', 'fail')],
      tools: [],
    })),
    /boom during open/,
  )
  assert.deepEqual(recorded, [
    { sessionId: 's-fail', type: 'status', text: 'Starting Antigravity' },
    { sessionId: 's-fail', type: 'idle' },
  ])

  // 6. Abort during cold open clears status with idle and drops late onStatus callbacks.
  openMode = 'ok'
  holdOpen = Promise.withResolvers()
  recorded.length = 0
  let capturedOnStatus
  const ac = new AbortController()
  const abortEngine = adapter.engine('local-antigravity')
  const origOpen = abortEngine.open.bind(abortEngine)
  const restoreOpen = t.mock.method(abortEngine, 'open', (sid, args) => {
    capturedOnStatus = args.onStatus
    return origOpen(sid, args)
  })
  const abortedRun = collect(adapter.stream({
    provider: 'local-antigravity',
    model: 'model-a',
    sessionId: 's-abort',
    messages: [user('a1', 'abort')],
    tools: [],
    signal: ac.signal,
  }))
  for (let i = 0; i < 100 && recorded.length === 0; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.deepEqual(recorded, [{ sessionId: 's-abort', type: 'status', text: 'Starting Antigravity' }])
  ac.abort(new Error('user aborted'))
  await assert.rejects(abortedRun, /user aborted/)
  assert.deepEqual(recorded, [
    { sessionId: 's-abort', type: 'status', text: 'Starting Antigravity' },
    { sessionId: 's-abort', type: 'idle' },
  ])
  // A late callback from the orphaned open attempt must not emit a zombie status.
  assert.equal(typeof capturedOnStatus, 'function')
  capturedOnStatus('Resuming Antigravity session')
  assert.deepEqual(recorded, [
    { sessionId: 's-abort', type: 'status', text: 'Starting Antigravity' },
    { sessionId: 's-abort', type: 'idle' },
  ])
  restoreOpen.mock.restore()
  holdOpen.resolve()
  holdOpen = undefined

  // 7. Auxiliary ask() and maintenance note() emit zero cold-start status events.
  recorded.length = 0
  const askOut = await adapter.ask('s-ask', {
    route: 'local-antigravity',
    model: 'model-a',
    system: 'sys',
    prompt: 'aux',
  })
  assert.equal(askOut, 'hello back')
  assert.deepEqual(recorded, [])
})

test('shared-process ACP resume emits Resuming status directly without flickering to Starting', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-acp-shared-status-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const recorded = []
  const records = { s1: { route: 'local-acp-shared', cliSessionId: 'shared-cli-1', model: 'model-a', cwd: dir } }
  const adapter = new LocalAgentAdapter({
    rt: {
      warn: () => {},
      noteLocalAgentEvent: (sessionId, event) => recorded.push({ sessionId, ...event }),
    },
    customAgents: () => [{ id: 'shared', name: 'Shared ACP', command: 'x', args: [] }],
    findExecutable: path => path,
    spawnEngine: (_kind, route, spec) => {
      const { engine } = makeSyntheticEngine((method, params, _opts, eng) => {
        if (method === 'session/load') {
          return {
            sessionId: params.sessionId,
            configOptions: [modelOption('model-a'), modeOption('accept-edits')],
          }
        }
        if (method === 'session/prompt') {
          const target = [...eng.sessions.values()].find(s => s.acpSessionId === params.sessionId)
          target.push({ type: 'text', text: 'resumed ok' })
          return { stopReason: 'end_turn' }
        }
        return {}
      }, { route, spec })
      return engine
    },
    record: sessionId => records[sessionId],
    saveRecord: (sessionId, rec) => { records[sessionId] = rec },
    presetFor: () => 'workspace-write',
    cwdFor: async () => dir,
    probeCwd: () => dir,
    toolsFor: () => [],
  })
  t.after(() => adapter.dispose())

  const out = await collect(adapter.stream({
    provider: 'local-acp-shared',
    model: 'model-a',
    sessionId: 's1',
    messages: [user('m1', 'hi')],
    tools: [],
  }))
  assert.equal(out.text, 'resumed ok')
  assert.deepEqual(recorded.slice(0, 2), [
    { sessionId: 's1', type: 'status', text: 'Resuming Shared ACP session' },
    { sessionId: 's1', type: 'idle' },
  ])
})

test('quota failover preserves its switch status instead of overwriting or clearing it during backup open', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-acp-failover-status-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const recorded = []
  const records = {}
  let primaryFailed = false

  const adapter = new LocalAgentAdapter({
    home: dir,
    rt: {
      warn: () => {},
      noteLocalAgentEvent: (sessionId, event) => recorded.push({ sessionId, ...event }),
    },
    profiles: () => [{ id: 'backup', baseRoute: 'local-antigravity', name: 'Backup' }],
    findExecutable: path => path,
    spawnEngine: (_kind, route, spec) => ({
      async open() {
        const events = []
        const waiters = []
        const push = (event) => {
          const w = waiters.shift()
          if (w !== undefined) w(event)
          else events.push(event)
        }
        return {
          acpSessionId: `${route}-1`,
          resumed: false,
          dead: false,
          push,
          next: () => (events.length > 0 ? Promise.resolve(events.shift()) : new Promise(resolve => waiters.push(resolve))),
        }
      },
      async prompt(session) {
        if (route === 'local-antigravity') {
          primaryFailed = true
          session.push({ type: 'error', error: { message: 'Individual quota reached. Resets in 20m.' } })
          return
        }
        session.push({ type: 'text', text: `answered-by-${spec.name}` })
        session.push({ type: 'done' })
      },
      async closeSession(session) { session.dead = true },
      async close() {},
      forget() {},
      abortSession() {},
    }),
    resolveQuotaRoute: (requested, { exclude } = {}) => {
      if (exclude?.has('local-antigravity') || primaryFailed) {
        return { route: 'local-antigravity@backup', switched: true, sticky: false }
      }
      return { route: requested, switched: false, sticky: false }
    },
    onQuotaFailover: ({ sessionId, fromRoute, toRoute }) => {
      recorded.push({ sessionId, type: 'status', text: `Switched to ${toRoute} (${fromRoute} reached quota)` })
    },
    record: sid => records[sid],
    saveRecord: (sid, rec) => { records[sid] = rec },
    presetFor: () => 'workspace-write',
    cwdFor: async () => dir,
    probeCwd: () => dir,
    toolsFor: () => [],
  })
  t.after(() => adapter.dispose())

  // Reactive failover: backup open must NOT overwrite the failover status with Starting or clear it with idle.
  const reactive = await collect(adapter.stream({
    provider: 'local-antigravity',
    model: 'model-a',
    sessionId: 's-react',
    messages: [user('m1', 'hi')],
    tools: [],
  }))
  assert.equal(reactive.text, 'answered-by-Antigravity (Backup)')
  const failoverIdx = recorded.findIndex(e => e.type === 'status' && e.text.startsWith('Switched to local-antigravity@backup'))
  assert.notEqual(failoverIdx, -1)
  const afterFailover = recorded.slice(failoverIdx + 1)
  assert.equal(afterFailover.some(e => e.type === 'status' && e.text.startsWith('Starting ')), false)
  assert.equal(afterFailover[0]?.type, 'text')

  // Proactive failover on a new session also keeps the failover notice intact through open.
  recorded.length = 0
  const proactive = await collect(adapter.stream({
    provider: 'local-antigravity',
    model: 'model-a',
    sessionId: 's-pro',
    messages: [user('m1', 'hi')],
    tools: [],
  }))
  assert.equal(proactive.text, 'answered-by-Antigravity (Backup)')
  assert.deepEqual(
    recorded.filter(e => e.type === 'status').map(e => e.text),
    ['Switched to local-antigravity@backup (local-antigravity reached quota)'],
  )
  assert.equal(recorded[1]?.type, 'text')
})

test('non-ACP local agents emit Starting / Resuming handshake status cleanly without leaking into reasoning', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-nonacp-status-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const recorded = []
  const records = {}

  const adapter = new LocalAgentAdapter({
    rt: {
      warn: () => {},
      noteLocalAgentEvent: (sessionId, event) => recorded.push({ sessionId, ...event }),
    },
    findExecutable: path => path,
    spawnEngine: () => ({
      async open(_sid, args) {
        const events = []
        const waiters = []
        const push = (event) => {
          const w = waiters.shift()
          if (w !== undefined) w(event)
          else events.push(event)
        }
        return {
          threadId: args.resumeId ?? 'codex-thread-1',
          resumed: args.resumeId !== undefined,
          dead: false,
          push,
          next: () => (events.length > 0 ? Promise.resolve(events.shift()) : new Promise(resolve => waiters.push(resolve))),
        }
      },
      async prompt(session) {
        session.push({ type: 'text', text: 'codex ok' })
        session.push({ type: 'done' })
      },
      async closeSession(session) { session.dead = true },
      async close() {},
      forget() {},
      abortSession() {},
    }),
    record: sid => records[sid],
    saveRecord: (sid, rec) => { records[sid] = rec },
    presetFor: () => 'workspace-write',
    cwdFor: async () => dir,
    probeCwd: () => dir,
    toolsFor: () => [],
  })
  t.after(() => adapter.dispose())

  const fresh = await collect(adapter.stream({
    provider: 'local-codex-cli',
    model: 'default',
    sessionId: 'c1',
    messages: [user('m1', 'hello')],
    tools: [],
  }))
  assert.equal(fresh.text, 'codex ok')
  assert.equal(fresh.thinking, '')
  assert.deepEqual(recorded.slice(0, 2), [
    { sessionId: 'c1', type: 'status', text: 'Starting Codex CLI' },
    { sessionId: 'c1', type: 'idle' },
  ])

  await adapter.closeLive(adapter.live.get('c1'), { idle: true })
  recorded.length = 0
  const resumed = await collect(adapter.stream({
    provider: 'local-codex-cli',
    model: 'default',
    sessionId: 'c1',
    messages: [user('m1', 'hello'), user('m2', 'again')],
    tools: [],
  }))
  assert.equal(resumed.text, 'codex ok')
  assert.deepEqual(recorded.slice(0, 2), [
    { sessionId: 'c1', type: 'status', text: 'Resuming Codex CLI session' },
    { sessionId: 'c1', type: 'idle' },
  ])
})

test('resumed ACP session reconciles thought_level learned during mode RPC or live notice when model RPC is skipped', async (t) => {
  // Case 1: bare session/load + setOption('mode') reply returns full config with model-a & thought_level='high'.
  // Model RPC is skipped, session.effort must track 'high' against defaultEffort='medium',
  // so a subsequent default-effort prompt resets CLI thought_level to 'medium'.
  const { engine, calls } = makeSyntheticEngine((method, params) => {
    if (method === 'session/load') return { sessionId: params.sessionId }
    if (method === 'session/set_config_option' && params.configId === 'mode') {
      return {
        configOptions: [
          modelOption('model-a'),
          thoughtOption('high'),
          modeOption('accept-edits'),
        ],
      }
    }
    if (method === 'session/set_config_option' && params.configId === 'thought_level') {
      return {
        configOptions: [
          modelOption('model-a'),
          thoughtOption(params.value),
          modeOption('accept-edits'),
        ],
      }
    }
    if (method === 'session/prompt') return { stopReason: 'end_turn' }
    throw new Error(`Unexpected RPC: ${method} (${JSON.stringify(params)})`)
  })
  t.after(() => engine.close())
  // Seed modes so acpMode() resolves 'workspace-write' -> 'accept-edits' on bare session/load.
  engine.remember({ modes: { availableModes: [{ id: 'default' }, { id: 'accept-edits' }] } })

  const resumed = await engine.open('s-mode-learned', {
    cwd: tmpdir(),
    resumeId: 'acp-resumed-1',
    preset: 'workspace-write',
    model: 'model-a',
    defaultEffort: 'medium',
  })
  assert.deepEqual(
    calls.filter(c => c.method === 'session/set_config_option').map(c => [c.params.configId, c.params.value]),
    [['mode', 'accept-edits']],
    'model RPC skipped when mode reply confirms model-a',
  )
  assert.equal(resumed.defaultEffort, 'medium')
  assert.equal(resumed.effort, 'high', 'loaded effort learned during mode RPC must be reflected in session.effort')

  calls.length = 0
  await engine.prompt(resumed, 'default effort turn', { effort: undefined })
  assert.deepEqual(
    calls.filter(c => c.method === 'session/set_config_option').map(c => [c.params.configId, c.params.value]),
    [['thought_level', 'medium']],
    'default-effort prompt must reset CLI thought_level from high back to medium',
  )
  assert.equal(resumed.effort, undefined)

  // Case 2: cold restart (no openArgs.defaultEffort, empty defaultEfforts) where a live
  // config_option_update during mode RPC reports model-a & thought_level='medium'.
  // session.defaultEffort must record 'medium' so toggling high -> Default resets CLI.
  const { engine: coldEngine, calls: coldCalls } = makeSyntheticEngine((method, params, _opts, eng) => {
    if (method === 'session/load') return { sessionId: params.sessionId }
    if (method === 'session/set_config_option' && params.configId === 'mode') {
      eng.onNotice('session/update', {
        sessionId: 'acp-cold-1',
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: [
            modelOption('model-a'),
            thoughtOption('medium'),
            modeOption('accept-edits'),
          ],
        },
      })
      return {}
    }
    if (method === 'session/set_config_option' && params.configId === 'thought_level') {
      return {
        configOptions: [
          modelOption('model-a'),
          thoughtOption(params.value),
          modeOption('accept-edits'),
        ],
      }
    }
    if (method === 'session/prompt') return { stopReason: 'end_turn' }
    throw new Error(`Unexpected RPC: ${method} (${JSON.stringify(params)})`)
  })
  t.after(() => coldEngine.close())
  coldEngine.remember({ modes: { availableModes: [{ id: 'default' }, { id: 'accept-edits' }] } })

  const coldSession = await coldEngine.open('s-cold-notice', {
    cwd: tmpdir(),
    resumeId: 'acp-cold-1',
    preset: 'workspace-write',
    model: 'model-a',
  })
  assert.equal(coldSession.defaultEffort, 'medium', 'cold restart picks up defaultEffort from live config_option_update')
  assert.equal(coldSession.effort, undefined)
  coldCalls.length = 0
  await coldEngine.prompt(coldSession, 'high turn', { effort: 'high' })
  await coldEngine.prompt(coldSession, 'back to default', { effort: undefined })
  assert.deepEqual(
    coldCalls.filter(c => c.method === 'session/set_config_option').map(c => [c.params.configId, c.params.value]),
    [['thought_level', 'high'], ['thought_level', 'medium']],
    'toggling high then Default must call setOption(thought_level, medium) instead of stranding CLI on high',
  )

  // Case 3: partial model-only notice on bare session/load must NOT leak shared catalog thought_level.
  const { engine: isoEngine } = makeSyntheticEngine((method, params, _opts, eng) => {
    if (method === 'session/new') {
      return {
        sessionId: 'acp-prev',
        configOptions: [modelOption('model-a'), thoughtOption('high'), modeOption('accept-edits')],
      }
    }
    if (method === 'session/load') return { sessionId: params.sessionId }
    if (method === 'session/set_config_option' && params.configId === 'mode') {
      eng.onNotice('session/update', {
        sessionId: 'acp-iso-2',
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: [modelOption('model-a')],
        },
      })
      return { configOptions: [modeOption('accept-edits')] }
    }
    return {}
  })
  t.after(() => isoEngine.close())
  await isoEngine.open('s-prev', { cwd: tmpdir(), preset: 'workspace-write', model: 'model-a' })
  const isoResumed = await isoEngine.open('s-iso', {
    cwd: tmpdir(),
    resumeId: 'acp-iso-2',
    preset: 'workspace-write',
    model: 'model-a',
    defaultEffort: 'medium',
  })
  assert.equal(isoResumed.effort, undefined, 'model-only notice must not leak previous session catalog thought_level')
})
