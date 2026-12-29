import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'

function makeEngine({ caps = {} } = {}) {
  const engine = new AcpEngine(
    { name: 'test-acp' },
    { name: 'test-acp', args: [] },
    {
      findExecutable: () => '/bin/false',
      catalog: { listed: { modes: [], configOptions: [], models: [] }, writeEpoch: 0, invalidateEpoch: 0, configGeneration: 0 },
    },
  )
  engine.caps = { close: true, mcpMode: 'none', ...caps }
  return engine
}

function promptFixture(message, code = -32603) {
  const calls = []
  const peer = {
    request: async (method, params) => {
      calls.push({ method, sessionId: params?.sessionId })
      throw Object.assign(new Error(message), { code })
    },
    notify: async () => {},
  }
  const engine = makeEngine()
  engine.ensure = async () => peer
  const events = []
  const session = {
    acpSessionId: 'cli-1',
    dshSessionId: 'dsh-1',
    dead: false,
    running: false,
    push: event => events.push(event),
    drainQueue: () => [],
  }
  engine.sessions.set('dsh-1', session)
  return { engine, session, events, calls }
}

test('prompt refusals retire only a session the CLI declared unusable', async () => {
  const cases = [
    ['Session already has an active Turn', true],
    ['unknown session: cli-1', true],
    ['session not found', true],
    ['internal error: rate limit exceeded', false],
    ['request timed out', false],
  ]
  for (const [message, retires] of cases) {
    const { engine, session, events, calls } = promptFixture(message)
    await engine.prompt(session, [{ type: 'text', text: 'hello' }], {})
    assert.equal(calls.length, 1, `${message}: the refused prompt must not be replayed`)
    assert.equal(events.length, 1, `${message}: the refusal must be delivered exactly once`)
    assert.equal(events[0]?.type, 'error')
    assert.equal(events[0]?.error?.sessionRefused === true, retires, message)
    assert.equal(engine.isRefusedSession('cli-1'), retires, message)
    assert.equal(session.dead, retires, message)
    assert.equal(engine.sessions.get('dsh-1') === session, !retires, message)
  }
})

test('overlapping prompt starts wait for the previous request before dispatching', async () => {
  const { engine, session, events } = promptFixture('Session already has an active Turn')
  const prompts = []
  const firstReply = Promise.withResolvers()
  engine.ensure = async () => ({
    request: async (method, params) => {
      assert.equal(method, 'session/prompt')
      prompts.push(params.sessionId)
      if (prompts.length === 1) return firstReply.promise
      if (events.length === 0) throw Object.assign(new Error('Session already has an active Turn'), { code: -32603 })
      return { stopReason: 'end_turn' }
    },
  })
  const first = engine.prompt(session, [{ type: 'text', text: 'first' }], {})
  const second = engine.prompt(session, [{ type: 'text', text: 'second' }], {})
  await new Promise(resolve => setImmediate(resolve))
  const promptsBeforeReply = [...prompts]
  firstReply.resolve({ stopReason: 'end_turn' })
  await Promise.all([first, second])
  assert.deepEqual(promptsBeforeReply, ['cli-1'])
  assert.deepEqual(prompts, ['cli-1', 'cli-1'])
  assert.deepEqual(events.map(event => event.type), ['done', 'done'])
  assert.equal(engine.isRefusedSession('cli-1'), false)
})

test('a sibling tombstone closes sibling retained MCP bridges and blocks re-claim', async () => {
  const engine = makeEngine()
  const sibling = engine.spawnWorker()
  const peer = sibling.peer = {}
  let closed = 0
  const mcp = { server: { listening: true }, close() { closed += 1 } }
  const entry = { peer, mcp, cliSessionId: 'cli-1' }
  const options = { cliSessionId: 'cli-1' }
  sibling.retainedMcps.set('dsh-1', entry)
  assert.equal(sibling.retainedMcpEntry('dsh-1', options)?.entry, entry)
  assert.equal((await sibling.claimRetainedMcp('dsh-1', options))?.mcp, mcp)
  sibling.retainedMcps.set('dsh-1', entry)

  const session = { acpSessionId: 'cli-1', dshSessionId: 'dsh-1', dead: false }
  engine.sessions.set('dsh-1', session)
  engine.retireRefusedSession(session)
  assert.equal(session.dead, true)
  assert.equal(engine.isRefusedSession('cli-1'), true)
  assert.equal(engine.sessions.has('dsh-1'), false)

  // Sibling retained MCP bridges for the refused CLI session are closed and removed immediately.
  assert.equal(sibling.retainedMcps.has('dsh-1'), false)
  assert.equal(closed, 1)

  // Defense in depth: even if a stale entry were still present, lookup and claim stay blocked.
  sibling.retainedMcps.set('dsh-1', entry)
  assert.equal(sibling.retainedMcpEntry('dsh-1', options), undefined)
  assert.equal(await sibling.claimRetainedMcp('dsh-1', options), undefined)
})

test('retiring a refused session releases its retained MCP bridge', () => {
  const engine = makeEngine()
  const peer = {}
  const closed = []
  engine.retainedMcps.set('dsh-1', {
    cliSessionId: 'cli-1',
    peer,
    mcp: { close: () => closed.push('closed') },
  })
  const session = { acpSessionId: 'cli-1', dshSessionId: 'dsh-1', _peer: peer, dead: false }
  engine.sessions.set('dsh-1', session)
  engine.retireRefusedSession(session)
  assert.equal(engine.retainedMcps.size, 0)
  assert.deepEqual(closed, ['closed'])
})

test('isolated workers share the refusal tombstone', () => {
  const engine = makeEngine()
  const isolated = engine.spawnIsolatedWorker(process.cwd())
  engine.retireRefusedSession({ acpSessionId: 'cli-1', dshSessionId: 'dsh-1', dead: false })
  assert.equal(isolated.isRefusedSession('cli-1'), true, 'an isolated worker sees the parent tombstone')
  isolated.retireRefusedSession({ acpSessionId: 'cli-2', dshSessionId: 'dsh-2', dead: false })
  assert.equal(engine.isRefusedSession('cli-2'), true, 'a refusal on the isolated worker stays on the parent')
})

test('a refusal carried in error.data retires the session', async () => {
  const { engine, session, events } = promptFixture('Internal error', -32603)
  session.dead = false
  engine.sessions.set('dsh-1', session)
  const peer = {
    request: async () => {
      throw Object.assign(new Error('Internal error'), {
        code: -32603,
        data: { message: 'Session already has an active Turn' },
      })
    },
    notify: async () => {},
  }
  engine.ensure = async () => peer
  const fresh = { acpSessionId: 'cli-data', dshSessionId: 'dsh-data', dead: false, running: false, push: event => events.push(event), drainQueue: () => [] }
  engine.sessions.set('dsh-data', fresh)
  await engine.prompt(fresh, [{ type: 'text', text: 'hello' }], {})
  assert.equal(engine.isRefusedSession('cli-data'), true)
  assert.equal(fresh.dead, true)
})

test('worker family shares the tombstone and never resumes the refused id', async () => {
  const engine = makeEngine()
  const worker = engine.spawnWorker()
  engine.retireRefusedSession({ acpSessionId: 'cli-1', dshSessionId: 'dsh-1', dead: false })
  assert.equal(worker.isRefusedSession('cli-1'), true)

  // The sibling's own open path must consult the shared tombstone instead of
  // sending `session/load` for the refused id.
  const calls = []
  const peer = {
    request: async (method, params) => {
      calls.push({ method, sessionId: params?.sessionId })
      if (method === 'session/new') return { sessionId: 'acp-new', configOptions: [] }
      return {}
    },
    notify: async () => {},
  }
  worker.ensure = async () => peer
  worker.caps = { close: false, mcpMode: 'none' }
  const opened = await worker.open('dsh-2', { cwd: process.cwd(), resumeId: 'cli-1' })
  assert.equal(opened.acpSessionId, 'acp-new')
  assert.equal(calls.some(call => call.method === 'session/load' && call.sessionId === 'cli-1'), false)
})

async function collectStream(stream) {
  const chunks = []
  try {
    for await (const chunk of stream) chunks.push(chunk)
    return { chunks }
  } catch (error) {
    return { chunks, error }
  }
}

function makeAdapterHarness(t, { promptMessage = 'Session already has an active Turn', promptCode = -32603, caps = {}, promptOk = 0 } = {}) {
  const cwd = process.cwd()
  const calls = { newSession: 0, prompts: [], loads: [] }
  const peer = {
    request: async (method, params) => {
      if (method === 'session/new') {
        calls.newSession += 1
        return { sessionId: `acp-${calls.newSession}`, configOptions: [] }
      }
      if (method === 'session/load') {
        calls.loads.push(params?.sessionId)
        return { sessionId: params?.sessionId, configOptions: [] }
      }
      if (method === 'session/prompt') {
        calls.prompts.push(params?.sessionId)
        if (calls.prompts.length <= promptOk) return { stopReason: 'end_turn' }
        throw Object.assign(new Error(promptMessage), { code: promptCode })
      }
      return {}
    },
    notify: async () => {},
  }
  const engine = new AcpEngine('local-test', {
    name: 'Test ACP', kind: 'acp', command: process.execPath,
  }, { findExecutable: path => path })
  engine.caps = { close: true, mcpMode: 'none', ...caps }
  engine.ensure = async () => peer
  t.after(() => engine.close())

  const records = new Map()
  const saved = []
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    findExecutable: path => path,
    spawnEngine: () => engine,
    customAgents: () => [{ id: 'test', name: 'Test ACP', command: 'x', args: [] }],
    record: id => records.get(id),
    saveRecord: (id, record) => {
      records.set(id, record)
      saved.push({ id, record: { ...record } })
    },
    presetFor: () => 'workspace-write',
    cwdFor: async () => cwd,
    probeCwd: () => cwd,
    toolsFor: () => [],
  })
  t.after(() => adapter.dispose())

  const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }] })
  const options = messages => ({
    provider: 'local-acp-test',
    model: 'default',
    sessionId: 's-refused',
    messages,
    tools: [],
    signal: AbortSignal.timeout(15_000),
  })
  return { engine, adapter, records, saved, calls, options, user }
}

test('adapter retires the CLI binding on an active-turn prompt refusal: error once, no replay, cleared record, fresh session next time', async (t) => {
  const { engine, adapter, saved, calls, options, user } = makeAdapterHarness(t)

  // First turn: the CLI refuses the prompt with an active-turn error.
  const first = await collectStream(adapter.stream(options([user('m1', 'hello')])))
  assert.ok(first.error !== undefined, 'the refusal must surface as a stream error')
  assert.match(String(first.error?.message ?? ''), /active turn/i)

  // The error is delivered exactly once: the drain threw it and nothing replayed
  // the prompt on the same refused CLI session.
  assert.equal(calls.prompts.length, 1, 'the refused prompt must not be replayed automatically')
  assert.deepEqual(calls.prompts, ['acp-1'])

  // The adapter dropped the saved CLI session id so a later turn can never resume
  // the wedged binding.
  const lastRecord = saved.filter(entry => entry.id === 's-refused').at(-1)?.record
  assert.ok(lastRecord !== undefined, 'saveRecord must persist the cleared binding')
  assert.equal(lastRecord.cliSessionId, undefined, 'cliSessionId must be cleared in the persisted record')

  // The engine tombstoned the refused ACP session id.
  assert.equal(engine.isRefusedSession('acp-1'), true)

  // A later request for the same DS Bot session opens a brand-new CLI session
  // instead of resuming the refused one.
  const second = await collectStream(adapter.stream(options([user('m1', 'hello'), user('m2', 'again')])))
  assert.equal(calls.newSession, 2, 'a fresh CLI session must be opened after the refusal')
  assert.deepEqual(calls.prompts, ['acp-1', 'acp-2'], 'the second prompt must go to the fresh acp session, never the tombstoned one')
  // The second prompt is refused as well in this fixture, and it too is delivered once.
  assert.ok(second.error !== undefined)
  assert.equal(engine.isRefusedSession('acp-2'), true)
})

test('adapter retires an unknown-session refusal the same way', async (t) => {
  const { engine, adapter, saved, calls, options, user } = makeAdapterHarness(t, { promptMessage: 'unknown session: acp-1' })
  const first = await collectStream(adapter.stream(options([user('m1', 'hello')])))
  assert.ok(first.error !== undefined)
  assert.match(String(first.error?.message ?? ''), /unknown session/i)
  assert.equal(calls.prompts.length, 1)
  assert.equal(engine.isRefusedSession('acp-1'), true)
  assert.equal(saved.filter(entry => entry.id === 's-refused').at(-1)?.record?.cliSessionId, undefined)
})

test('a non-refusal JSON-RPC error keeps the saved CLI binding', async (t) => {
  const { engine, adapter, saved, calls, options, user } = makeAdapterHarness(t, { promptMessage: 'internal error: rate limit exceeded' })
  const first = await collectStream(adapter.stream(options([user('m1', 'hello')])))
  assert.ok(first.error !== undefined)
  assert.equal(engine.isRefusedSession('acp-1'), false, 'a rate-limit style refusal must not tombstone the session')
  assert.equal(saved.filter(entry => entry.id === 's-refused').at(-1)?.record?.cliSessionId, 'acp-1')

  // The next turn must stay on the same CLI session rather than opening a fresh one.
  const second = await collectStream(adapter.stream(options([user('m1', 'hello'), user('m2', 'again')])))
  assert.ok(second.error !== undefined)
  assert.equal(calls.newSession, 1)
  assert.deepEqual(calls.prompts, ['acp-1', 'acp-1'])
})

test('a tombstoned id is never resumed even without session/close and with a stale saved record', async (t) => {
  const { engine, adapter, records, saved, calls, options, user } = makeAdapterHarness(t, { caps: { close: false } })
  const first = await collectStream(adapter.stream(options([user('m1', 'hello')])))
  assert.ok(first.error !== undefined)
  assert.equal(engine.caps.close, false)
  assert.equal(engine.isRefusedSession('acp-1'), true)

  const record = saved.filter(entry => entry.id === 's-refused').at(-1)?.record
  assert.equal(record?.cliSessionId, undefined, 'the refusal must clear the binding even when the CLI cannot close sessions')

  // Simulate a crash or an external writer that still carries the refused id: the
  // tombstone alone must keep the resume off the wire.
  records.set('s-refused', { ...record, cliSessionId: 'acp-1' })
  const second = await collectStream(adapter.stream(options([user('m1', 'hello'), user('m2', 'again')])))
  assert.ok(second.error !== undefined)
  assert.equal(calls.loads.includes('acp-1'), false, 'session/load must never carry a tombstoned id')
  assert.equal(calls.newSession, 2)
  assert.deepEqual(calls.prompts, ['acp-1', 'acp-2'])
})

test('a compact prompt refusal clears the persisted CLI binding through the shared path', async (t) => {
  const { engine, adapter, records, saved, calls, options, user } = makeAdapterHarness(t, { promptOk: 1 })
  const first = await collectStream(adapter.stream(options([user('m1', 'hello')])))
  assert.equal(first.error, undefined, 'the opening prompt must succeed so compact has a live CLI session')
  assert.equal(records.get('s-refused')?.cliSessionId, 'acp-1')

  engine.catalog.commands = ['compact']
  engine.commands.set('acp-1', ['compact'])
  await assert.rejects(adapter.compact('s-refused', AbortSignal.timeout(15_000)), /active turn/i)

  assert.equal(engine.isRefusedSession('acp-1'), true, 'engine.prompt must still tombstone the refused id')
  assert.equal(records.get('s-refused')?.cliSessionId, undefined, 'compact refusals must clear the persisted binding')
  assert.equal(saved.filter(entry => entry.id === 's-refused').at(-1)?.record?.cliSessionId, undefined)
  assert.ok(calls.prompts.includes('acp-1'))
})

test('a compact prompt refusal does not erase a replacement CLI binding', async (t) => {
  const { engine, adapter, records, options, user } = makeAdapterHarness(t, { promptOk: 1 })
  const first = await collectStream(adapter.stream(options([user('m1', 'hello')])))
  assert.equal(first.error, undefined)
  assert.equal(records.get('s-refused')?.cliSessionId, 'acp-1')

  records.set('s-refused', { ...records.get('s-refused'), cliSessionId: 'acp-replacement' })
  engine.catalog.commands = ['compact']
  engine.commands.set('acp-1', ['compact'])
  await assert.rejects(adapter.compact('s-refused', AbortSignal.timeout(15_000)), /active turn/i)

  assert.equal(engine.isRefusedSession('acp-1'), true)
  assert.equal(records.get('s-refused')?.cliSessionId, 'acp-replacement', 'an isolated refusal must not overwrite a replacement binding')
})

test('cancelled prompt refusal still tombstones the ACP session without pushing a duplicate error event', async () => {
  const engine = makeEngine()
  const deferred = Promise.withResolvers()
  const peer = {
    request: () => deferred.promise,
    notify: async () => {},
  }
  engine.ensure = async () => peer
  const events = []
  const session = {
    acpSessionId: 'cli-cancelled',
    dshSessionId: 'dsh-cancelled',
    dead: false,
    running: false,
    push: event => events.push(event),
    drainQueue: () => [],
  }
  engine.sessions.set('dsh-cancelled', session)
  const ac = new AbortController()
  const running = engine.prompt(session, [{ type: 'text', text: 'hello' }], { signal: ac.signal })
  await new Promise(resolve => setImmediate(resolve))
  ac.abort()
  deferred.reject(Object.assign(new Error('unknown session: cli-cancelled'), { code: -32603 }))
  await running
  assert.equal(engine.isRefusedSession('cli-cancelled'), true, 'cancelled refusal must still tombstone the session')
  assert.equal(session.dead, true)
  assert.equal(engine.sessions.has('dsh-cancelled'), false)
  assert.deepEqual(events, [], 'cancelled turn must still suppress error event emission')
})

test('retireRefusedSession guards session map identity and sweeps retained MCPs across peers of the same engine', () => {
  const engine = makeEngine()
  const peerA = { id: 'peer-a' }
  const peerB = { id: 'peer-b' }
  let closedA = 0
  let closedB = 0
  engine.retainedMcps.set('k-a', { cliSessionId: 'cli-old', peer: peerA, mcp: { close() { closedA += 1 } } })
  engine.retainedMcps.set('k-b', { cliSessionId: 'cli-old', peer: peerB, mcp: { close() { closedB += 1 } } })

  const oldSession = { acpSessionId: 'cli-old', dshSessionId: 'dsh-shared', _peer: peerA, dead: false }
  const replacementSession = { acpSessionId: 'cli-new', dshSessionId: 'dsh-shared', _peer: peerB, dead: false }
  engine.sessions.set('dsh-shared', replacementSession)

  engine.retireRefusedSession(oldSession)
  assert.equal(engine.isRefusedSession('cli-old'), true)
  assert.equal(oldSession.dead, true)
  assert.equal(engine.sessions.get('dsh-shared'), replacementSession, 'late refusal on old session must not evict live replacement')
  assert.equal(closedA, 1)
  assert.equal(closedB, 1, 'retained MCP on a different peer of the same engine must also be retired')
  assert.equal(engine.retainedMcps.size, 0)
})

test('retireRefusedCliBinding clears stored handedId/promptHash and closes live when only engineSession.acpSessionId matches', async (t) => {
  const { adapter, records, saved } = makeAdapterHarness(t)
  records.set('s-div', {
    cliSessionId: 'acp-div',
    handedId: 'stored-hand',
    promptHash: 'stored-hash',
    cwd: process.cwd(),
    model: 'default',
  })
  const closed = []
  const origCloseLive = adapter.closeLive.bind(adapter)
  adapter.closeLive = async (live, opts) => {
    closed.push({ live, opts })
    return origCloseLive(live, opts)
  }
  const live = {
    sessionId: 's-div',
    cliSessionId: undefined,
    handed: 'stale-live-hand',
    promptHash: 'stale-live-hash',
    cwd: process.cwd(),
    model: 'default',
    engineSession: { acpSessionId: 'acp-div' },
  }
  await adapter.retireRefusedCliBinding(live, 'acp-div')
  const updated = saved.filter(entry => entry.id === 's-div').at(-1)?.record
  assert.ok(updated !== undefined, 'persisted record must be updated')
  assert.equal(updated.cliSessionId, undefined)
  assert.equal(updated.handedId, undefined, 'must not preserve stale handedId')
  assert.equal(updated.promptHash, undefined, 'must not preserve stale promptHash')
  assert.equal(live.handed, undefined)
  assert.equal(live.promptHash, undefined)
  assert.equal(closed.length, 1, 'must close dead live session matching engineSession.acpSessionId')
  assert.deepEqual(closed[0].opts, { releaseMcp: true })
})

test('cancelled turn followed by late ACP refusal clears saved binding and lets writable Bot open a fresh CLI session in place without lost-session rollover', async (t) => {
  const cwd = process.cwd()
  const calls = { newSession: 0, prompts: [], promptTexts: [], loads: [] }
  const firstPromptDeferred = Promise.withResolvers()
  const firstPromptSent = Promise.withResolvers()
  const peer = {
    request: async (method, params) => {
      if (method === 'session/new') {
        calls.newSession += 1
        return { sessionId: `acp-${calls.newSession}`, configOptions: [] }
      }
      if (method === 'session/load') {
        calls.loads.push(params?.sessionId)
        return { sessionId: params?.sessionId, configOptions: [] }
      }
      if (method === 'session/prompt') {
        calls.prompts.push(params?.sessionId)
        calls.promptTexts.push((params?.prompt ?? []).map(block => block?.text ?? '').join('\n'))
        if (calls.prompts.length === 1) {
          firstPromptSent.resolve()
          return firstPromptDeferred.promise
        }
        return { stopReason: 'end_turn' }
      }
      return {}
    },
    notify: async () => {},
  }
  const engine = new AcpEngine('local-test', {
    name: 'Test ACP', kind: 'acp', command: process.execPath,
  }, { findExecutable: path => path })
  engine.caps = { close: true, mcpMode: 'none' }
  engine.ensure = async () => peer
  t.after(() => engine.close())

  const records = new Map()
  const saved = []
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    findExecutable: path => path,
    spawnEngine: () => engine,
    customAgents: () => [{ id: 'test', name: 'Test ACP', command: 'x', args: [] }],
    record: id => records.get(id),
    saveRecord: (id, record) => {
      records.set(id, record)
      saved.push({ id, record: { ...record } })
    },
    presetFor: () => 'workspace-write',
    cwdFor: async () => cwd,
    probeCwd: () => cwd,
    toolsFor: () => [],
    // Writable Bot: resumeOnly would be true if a stale cliSessionId remained.
    switchOnResumeLost: () => true,
  })
  t.after(() => adapter.dispose())

  const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }] })
  const system = text => ({ id: 'sys-1', role: 'system', content: [{ type: 'text', text }] })
  const makeOptions = (messages, signal = AbortSignal.timeout(15_000)) => ({
    provider: 'local-acp-test',
    model: 'default',
    sessionId: 's-stopped',
    messages,
    tools: [],
    signal,
  })

  // Start Turn 1, wait for session/prompt to dispatch on acp-1, then Stop (abort).
  const turn1Abort = new AbortController()
  const turn1Promise = collectStream(adapter.stream(makeOptions([user('m1', 'first')], turn1Abort.signal)))
  await firstPromptSent.promise
  assert.equal(records.get('s-stopped')?.cliSessionId, 'acp-1')

  turn1Abort.abort(new Error('stopped by user'))
  await turn1Promise

  // Late refusal arrives AFTER Stop: engine tombstones acp-1 and clears the saved binding.
  firstPromptDeferred.reject(Object.assign(new Error('Session already has an active Turn'), { code: -32603 }))
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(engine.isRefusedSession('acp-1'), true)
  assert.equal(records.get('s-stopped')?.cliSessionId, undefined, 'late refusal after Stop must clear saved cliSessionId')

  // Next Bot request opens a fresh acp-2 in place — no session/load for acp-1 and no LOCAL_AGENT_SESSION_LOST.
  const turn2 = await collectStream(adapter.stream(makeOptions([user('m1', 'first'), user('m2', 'second')])))
  assert.equal(turn2.error, undefined, `writable Bot must recover in place, got: ${turn2.error?.message}`)
  assert.deepEqual(calls.loads, [], 'must never attempt session/load with tombstoned acp-1')
  assert.equal(calls.newSession, 2)
  assert.deepEqual(calls.prompts, ['acp-1', 'acp-2'])
  assert.equal(records.get('s-stopped')?.cliSessionId, 'acp-2')

  // Defense in depth: even if a stale record still held tombstoned acp-1 and an
  // old handoff cursor before open, stream() discards the tombstoned binding
  // before computing delta so the fresh ACP session gets full history + team instructions.
  records.set('s-stopped-stale', {
    route: 'local-acp-test',
    cliSessionId: 'acp-1',
    handedId: 'm1',
    promptHash: 'old-hash',
    cwd,
    model: 'default',
  })
  const turnStale = await collectStream(adapter.stream({
    provider: 'local-acp-test',
    model: 'default',
    sessionId: 's-stopped-stale',
    messages: [system('Team rule: always verify before shipping.'), user('m1', 'first'), user('m2', 'second')],
    tools: [],
    signal: AbortSignal.timeout(15_000),
  }))
  assert.equal(turnStale.error, undefined, `tombstoned stale record must not trigger LOCAL_AGENT_SESSION_LOST: ${turnStale.error?.message}`)
  assert.deepEqual(calls.loads, [])
  assert.equal(calls.newSession, 3)
  assert.equal(records.get('s-stopped-stale')?.cliSessionId, 'acp-3')
  const stalePromptText = calls.promptTexts.at(-1)
  assert.match(stalePromptText, /Team rule: always verify before shipping\./, 'fresh ACP session must receive team instructions')
  assert.match(stalePromptText, /first/, 'fresh ACP session must replay prior conversation history')
  assert.match(stalePromptText, /second/, 'fresh ACP session must include the new user message')
})

test('late cancelled refusal for an old ACP session does not erase a replacement binding', async (t) => {
  const cwd = process.cwd()
  const calls = { newSession: 0, prompts: [] }
  const firstPromptDeferred = Promise.withResolvers()
  const firstPromptSent = Promise.withResolvers()
  const peer = {
    request: async (method, params) => {
      if (method === 'session/new') {
        calls.newSession += 1
        return { sessionId: `acp-${calls.newSession}`, configOptions: [] }
      }
      if (method === 'session/prompt') {
        calls.prompts.push(params?.sessionId)
        if (calls.prompts.length === 1) {
          firstPromptSent.resolve()
          return firstPromptDeferred.promise
        }
        return { stopReason: 'end_turn' }
      }
      return {}
    },
    notify: async () => {},
  }
  const engine = new AcpEngine('local-test', {
    name: 'Test ACP', kind: 'acp', command: process.execPath,
  }, { findExecutable: path => path })
  engine.caps = { close: true, mcpMode: 'none' }
  engine.ensure = async () => peer
  t.after(() => engine.close())

  const records = new Map()
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    findExecutable: path => path,
    spawnEngine: () => engine,
    customAgents: () => [{ id: 'test', name: 'Test ACP', command: 'x', args: [] }],
    record: id => records.get(id),
    saveRecord: (id, record) => records.set(id, record),
    presetFor: () => 'workspace-write',
    cwdFor: async () => cwd,
    probeCwd: () => cwd,
    toolsFor: () => [],
    switchOnResumeLost: () => true,
  })
  t.after(() => adapter.dispose())

  const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }] })
  const turn1Abort = new AbortController()
  const turn1Promise = collectStream(adapter.stream({
    provider: 'local-acp-test',
    model: 'default',
    sessionId: 's-late-replace',
    messages: [user('m1', 'first')],
    tools: [],
    signal: turn1Abort.signal,
  }))
  await firstPromptSent.promise
  turn1Abort.abort(new Error('stopped by user'))
  await turn1Promise

  // Simulate a replacement binding already saved before the late refusal arrives.
  records.set('s-late-replace', { ...records.get('s-late-replace'), cliSessionId: 'acp-replacement', handedId: 'm2' })
  const live = adapter.live.get('s-late-replace')
  if (live !== undefined) live.cliSessionId = 'acp-replacement'

  firstPromptDeferred.reject(Object.assign(new Error('Session already has an active Turn'), { code: -32603 }))
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(engine.isRefusedSession('acp-1'), true)
  assert.equal(records.get('s-late-replace')?.cliSessionId, 'acp-replacement', 'late refusal for acp-1 must not erase replacement binding')
  assert.equal(records.get('s-late-replace')?.handedId, 'm2')
})

test('late cancelled refusal while a follow-up waits in waitForPrompt reconnects and delivers only the follow-up on a fresh ACP session', async (t) => {
  const cwd = process.cwd()
  const calls = { newSession: 0, loads: [], prompts: [], promptTexts: [] }
  const firstPromptDeferred = Promise.withResolvers()
  const firstPromptSent = Promise.withResolvers()
  const secondWaiting = Promise.withResolvers()
  const peer = {
    request: async (method, params) => {
      if (method === 'session/new') {
        calls.newSession += 1
        return { sessionId: `acp-${calls.newSession}`, configOptions: [] }
      }
      if (method === 'session/load') {
        calls.loads.push(params?.sessionId)
        return { sessionId: params?.sessionId, configOptions: [] }
      }
      if (method === 'session/prompt') {
        calls.prompts.push(params?.sessionId)
        calls.promptTexts.push((params?.prompt ?? []).map(block => block?.text ?? '').join('\n'))
        if (calls.prompts.length === 1) {
          firstPromptSent.resolve()
          return firstPromptDeferred.promise
        }
        return { stopReason: 'end_turn' }
      }
      return {}
    },
    notify: async () => {},
  }
  const engine = new AcpEngine('local-test', {
    name: 'Test ACP', kind: 'acp', command: process.execPath,
  }, { findExecutable: path => path })
  engine.caps = { close: true, mcpMode: 'none' }
  engine.ensure = async () => peer
  const origWaitForPrompt = engine.waitForPrompt.bind(engine)
  engine.waitForPrompt = (session, signal) => {
    if (session?.pendingPrompt !== undefined) secondWaiting.resolve()
    return origWaitForPrompt(session, signal)
  }
  t.after(() => engine.close())

  const records = new Map()
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    findExecutable: path => path,
    spawnEngine: () => engine,
    customAgents: () => [{ id: 'test', name: 'Test ACP', command: 'x', args: [] }],
    record: id => records.get(id),
    saveRecord: (id, record) => records.set(id, record),
    presetFor: () => 'workspace-write',
    cwdFor: async () => cwd,
    probeCwd: () => cwd,
    toolsFor: () => [],
    switchOnResumeLost: () => true,
  })
  t.after(() => adapter.dispose())

  const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }] })
  const system = text => ({ id: 'sys-1', role: 'system', content: [{ type: 'text', text }] })

  // 1. Send message A on acp-1, then Stop while its session/prompt RPC stays pending.
  const turn1Abort = new AbortController()
  const turn1Promise = collectStream(adapter.stream({
    provider: 'local-acp-test',
    model: 'default',
    sessionId: 's-wait-followup',
    messages: [system('Team rule: keep context.'), user('m1', 'message A')],
    tools: [],
    signal: turn1Abort.signal,
  }))
  await firstPromptSent.promise
  turn1Abort.abort(new Error('stopped by user'))
  await turn1Promise

  // 2. Start follow-up message B while A's cancelled RPC is still pending: B parks in waitForPrompt.
  const turn2Promise = collectStream(adapter.stream({
    provider: 'local-acp-test',
    model: 'default',
    sessionId: 's-wait-followup',
    messages: [system('Team rule: keep context.'), user('m1', 'message A'), user('m2', 'message B')],
    tools: [],
    signal: AbortSignal.timeout(15_000),
  }))
  await secondWaiting.promise
  await new Promise(resolve => setImmediate(resolve))

  // 3. Old cancelled RPC rejects with an active-turn refusal while B waits.
  firstPromptDeferred.reject(Object.assign(new Error('Session already has an active Turn'), { code: -32603 }))
  const turn2 = await turn2Promise

  assert.equal(turn2.error, undefined, `follow-up must reconnect instead of failing: ${turn2.error?.message}`)
  assert.deepEqual(calls.loads, [], 'must never call session/load on tombstoned acp-1')
  assert.equal(calls.newSession, 2, 'must open a fresh acp-2 session for the reconnected follow-up')
  assert.deepEqual(calls.prompts, ['acp-1', 'acp-2'], 'only the follow-up must reach the fresh acp-2 session')
  assert.match(calls.promptTexts[1], /message B/, 'follow-up text must reach the fresh ACP session')
  assert.match(calls.promptTexts[1], /Team rule: keep context\./, 'reconnected ACP session must carry team instructions')
  assert.equal(records.get('s-wait-followup')?.cliSessionId, 'acp-2')
})

test('toLlmError preserves refusedSessionId and AcpEngine.close() prunes worker refusalCleaners WeakRefs', async (t) => {
  // 1. Even if live.cliSessionId mutates before a queued refusal error is drained,
  //    toLlmError must preserve refusedSessionId so retirement targets the exact refused id.
  const { adapter, records, options, user } = makeAdapterHarness(t)
  const origStream = adapter.stream.bind(adapter)
  const firstPromise = collectStream(origStream(options([user('m1', 'hello')])))
  const first = await firstPromise
  assert.equal(first.error?.sessionRefused, true)
  assert.equal(first.error?.refusedSessionId, 'acp-1', 'toLlmError must preserve refusedSessionId from AcpEngine')
  assert.equal(records.get('s-refused')?.cliSessionId, undefined)

  // 2. Closing a spawned worker removes its WeakRef from the coordinator's shared refusalCleaners set.
  const coord = makeEngine()
  t.after(() => coord.close())
  const before = coord.refusalCleaners.size
  const worker = coord.spawnWorker(process.cwd())
  assert.equal(coord.refusalCleaners.size, before + 1)
  await worker.close()
  assert.equal(coord.refusalCleaners.size, before, 'closing a worker must remove its WeakRef from refusalCleaners')
})
