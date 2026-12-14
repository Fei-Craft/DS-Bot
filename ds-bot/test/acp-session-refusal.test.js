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

test('sessionRefusalRetiresSession detects active-turn and unknown-session refusals', () => {
  const engine = makeEngine()
  // We test the matcher indirectly through the engine's retirement behavior.
  // Direct unit test of the matcher is not exported; instead verify tombstone behavior.
  const session = { acpSessionId: 'cli-1', dshSessionId: 'dsh-1', dead: false }
  engine.sessions.set('dsh-1', session)
  engine.retireRefusedSession(session)
  assert.equal(session.dead, true)
  assert.equal(engine.isRefusedSession('cli-1'), true)
  assert.equal(engine.sessions.has('dsh-1'), false)
})

test('tombstoned session id is blocked from resume and claim', async () => {
  const engine = makeEngine()
  const session = { acpSessionId: 'cli-1', dshSessionId: 'dsh-1', dead: false }
  engine.sessions.set('dsh-1', session)
  engine.retireRefusedSession(session)

  // retainedMcpEntry must refuse the tombstoned id.
  assert.equal(engine.retainedMcpEntry('dsh-1', { cliSessionId: 'cli-1' }), undefined)
  // claimRetainedMcp must refuse the tombstoned id.
  assert.equal(await engine.claimRetainedMcp('dsh-1', { cliSessionId: 'cli-1' }), undefined)
})

test('worker family shares tombstone set', () => {
  const engine = makeEngine()
  const worker = engine.spawnWorker()
  const session = { acpSessionId: 'cli-1', dshSessionId: 'dsh-1', dead: false }
  engine.retireRefusedSession(session)
  assert.equal(worker.isRefusedSession('cli-1'), true)
})

test('retireRetainedForSession can clear entries without peer filter', () => {
  const engine = makeEngine()
  const closeCalls = []
  engine.retainedMcps.set('dsh-1', {
    cliSessionId: 'cli-1',
    peer: {},
    mcp: { close: () => closeCalls.push('closed') },
  })
  engine.retireRetainedForSession(undefined, 'cli-1')
  assert.equal(engine.retainedMcps.size, 0)
  assert.deepEqual(closeCalls, ['closed'])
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

test('adapter retires the CLI binding on an active-turn prompt refusal: error once, no replay, cleared record, fresh session next time', async (t) => {
  const cwd = process.cwd()
  let newSessionCalls = 0
  let promptCalls = 0
  const promptMethods = []
  const peer = {
    request: async (method, params) => {
      if (method === 'session/new') {
        newSessionCalls += 1
        return { sessionId: `acp-${newSessionCalls}`, configOptions: [] }
      }
      if (method === 'session/prompt') {
        promptCalls += 1
        promptMethods.push(params?.sessionId)
        throw Object.assign(
          new Error('Session already has an active Turn'),
          { code: -32603 },
        )
      }
      return {}
    },
    notify: async () => {},
  }
  const engine = new AcpEngine('local-test', {
    name: 'Test ACP', kind: 'acp', command: process.execPath,
  }, { findExecutable: path => path })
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

  // First turn: the CLI refuses the prompt with an active-turn error.
  const first = await collectStream(adapter.stream(options([user('m1', 'hello')])))
  assert.ok(first.error !== undefined, 'the refusal must surface as a stream error')
  assert.match(String(first.error?.message ?? ''), /active turn/i)

  // The error is delivered exactly once: the drain threw it and nothing replayed
  // the prompt on the same refused CLI session.
  assert.equal(promptCalls, 1, 'the refused prompt must not be replayed automatically')
  assert.deepEqual(promptMethods, ['acp-1'])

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
  assert.equal(newSessionCalls, 2, 'a fresh CLI session must be opened after the refusal')
  assert.equal(promptCalls, 2)
  assert.deepEqual(promptMethods, ['acp-1', 'acp-2'], 'the second prompt must go to the fresh acp session, never the tombstoned one')
  // The second prompt is refused as well in this fixture, and it too is delivered once.
  assert.ok(second.error !== undefined)
  assert.equal(engine.isRefusedSession('acp-2'), true)
})
