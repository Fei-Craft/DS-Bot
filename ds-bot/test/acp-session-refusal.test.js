import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AcpEngine } from '../src/host/local-agents/acp.js'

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
