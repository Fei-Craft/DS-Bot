// Adapter-level integration for the WorkBuddy harness route: the full local
// agent path — provider dispatch, engine spawn through the harness branch,
// session open, prompt turn, streamed answer — ends at the fake harness
// fixture with the same evidence a v1 CLI route produces. The engine is the
// real driver; only the child is swapped for the fixture, exactly as in
// workbuddy-harness.test.js.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { WorkbuddyHarnessEngine } from '../src/host/local-agents/workbuddy-harness.js'
import { ENGINES } from '../src/host/local-agents/engines.js'

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-workbuddy-harness.mjs', import.meta.url))

// Every temp dir the adapter creates is removed once the file's tests are
// done; the children that could still hold one are killed by finish() first.
const tempDirs = []
const tempDir = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
after(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

function harnessSpec() {
  const spec = ENGINES['local-workbuddy-desktop']
  assert.ok(spec !== undefined && spec.harness === true, 'the catalog must carry the harness route')
  return spec
}

function makeAdapter(ctx, records = {}, { fixtureArgs = [], ...deps } = {}) {
  const children = []
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {}, ctx },
    customAgents: () => [],
    findExecutable: path => path,
    spawnEngine: (kind, route, spec) => {
      assert.equal(spec.harness, true, 'the harness route must not reach a CLI engine')
      return new WorkbuddyHarnessEngine(route, spec, {
        idleCloseMs: 0,
        setup: {
          runtime: { file: process.execPath, envPrefix: {} },
          install: { packageRoot: 'unused' },
          overlay: { path: 'unused', overlay: { applicationName: 'WorkBuddy', productName: 'WorkBuddy' } },
          configDir: tempDir('dsb-wba-cfg-'),
          tempDir: tempDir('dsb-wba-tmp-'),
        },
        spawnChild: (file, args, options) => {
          const child = spawn(process.execPath, [FIXTURE, ...fixtureArgs], { ...options, stdio: ['pipe', 'pipe', 'pipe'] })
          children.push(child)
          return child
        },
      })
    },
    record: sessionId => records[sessionId],
    saveRecord: (sessionId, record) => { records[sessionId] = record },
    presetFor: () => 'workspace-write',
    cwdFor: async () => tempDir('dsb-wba-cwd-'),
    probeCwd: () => tempDir('dsb-wba-probe-'),
    toolsFor: () => [],
    ...deps,
  })
  adapter._children = children
  return adapter
}

async function boot(options = {}) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const adapter = makeAdapter(ctx, {}, options)
  ctx.llm.registerAdapter(['local-workbuddy-desktop'], adapter)
  await mountAgentLoopTestHarness(ctx)
  const agent = await ctx.agentLoop.create(SessionId('s1'), { provider: 'local-workbuddy-desktop', model: 'default' })
  return { ctx, agent, adapter }
}

async function finish(ctx, adapter) {
  for (const engine of adapter.engines?.values?.() ?? []) {
    await engine.close?.({ forceKillAfterMs: 200 }).catch(() => {})
  }
  for (const child of adapter._children ?? []) {
    try { child.kill('SIGKILL') } catch {}
  }
  await ctx.fiber.dispose().catch(() => {})
}

const send = (agent, text) => agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))

function waitForIdle(ctx, agent) {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') { dispose(); resolve() }
    })
  })
}

const texts = agent => agent.session.snapshotEvents()
  .filter(event => event.type === 'assistant/message')
  .map(event => (event.data.message.content ?? []).map(block => block.text ?? '').join('')).join('\n')

const recorded = file => readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line))

test('the adapter drives the harness with the wire contract the route promises', async (t) => {
  const record = join(tempDir('dsb-wba-rec-'), 'traffic.jsonl')
  const { ctx, agent, adapter } = await boot({ fixtureArgs: ['--strict-initialized', '--record', record] })
  t.after(() => finish(ctx, adapter))
  const idle = waitForIdle(ctx, agent)
  await send(agent, 'wire check')
  await idle

  const frames = recorded(record)
  // --strict-initialized makes the fixture refuse session/new until the
  // `initialized` notification arrived, so a recorded session/new proves the
  // whole handshake went out. The fixture logs every inbound method before it
  // answers, so a method the driver must never send would show up here too.
  const newSession = frames.find(frame => frame.method === 'session/new')
  assert.ok(newSession !== undefined, `session/new must reach the harness: ${frames.map(f => f.method).join(',')}`)
  assert.ok(isAbsolute(newSession.params.cwd), `cwd must be absolute, got ${newSession.params.cwd}`)
  assert.ok(Array.isArray(newSession.params.mcpServers), 'session/new must carry the mcpServers array')
  const prompt = frames.find(frame => frame.method === 'session/prompt')
  assert.ok(prompt !== undefined, 'session/prompt must reach the harness')
  // Nothing the adapter sends may carry CLI-style session/set_mode or the v1
  // session/load — the harness does not speak them.
  assert.equal(frames.some(frame => frame.method === 'session/set_mode'), false)
  assert.equal(frames.some(frame => frame.method === 'session/load'), false)
  const answer = texts(agent)
  assert.ok(answer.length > 0, 'the turn still settles through the loop')
})

test('forkFrom open passes forkSession through to engine fork and persists a distinct cliSessionId', async (t) => {
  const recordFile = join(tempDir('dsb-wba-fork-'), 'wire.jsonl')
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const records = {}
  const adapter = makeAdapter(ctx, records, { fixtureArgs: ['--record', recordFile] })
  t.after(() => finish(ctx, adapter))

  const sourceLive = await adapter.liveFor({ sessionId: 'source', provider: 'local-workbuddy-desktop', model: 'default' })
  await adapter.openLiveSession(sourceLive, 'source', { provider: 'local-workbuddy-desktop', model: 'default', messages: [] }, { allowFork: true })
  const sourceCliId = sourceLive.cliSessionId
  assert.ok(sourceCliId)
  const sourceRecord = { ...records.source }

  // Stage a fork on a child session the way a deferred fork record does.
  records.child = { ...sourceRecord, cliSessionId: sourceCliId, forkFrom: true, compactions: 0 }
  const childLive = await adapter.liveFor({ sessionId: 'child', provider: 'local-workbuddy-desktop', model: 'default' })
  assert.equal(childLive.forkFrom, true)
  await adapter.openLiveSession(childLive, 'child', { provider: 'local-workbuddy-desktop', model: 'default', messages: [] }, { allowFork: true })

  assert.notEqual(childLive.engineSession.acpSessionId, sourceCliId, 'child must attach an independent forked session')
  assert.equal(childLive.cliSessionId, childLive.engineSession.acpSessionId)
  assert.equal(childLive.forkFrom, false)
  assert.equal(records.child.cliSessionId, childLive.engineSession.acpSessionId)
  assert.equal(records.child.forkFrom, undefined)
  assert.equal(records.source.cliSessionId, sourceCliId, 'source session record must not be polluted by the fork')
  assert.equal(sourceLive.cliSessionId, sourceCliId)
  assert.notEqual(sourceLive.engineSession.acpSessionId, childLive.engineSession.acpSessionId)

  const frames = recorded(recordFile)
  assert.ok(frames.some(frame => frame.method === 'session/fork' && frame.params.sessionId === sourceCliId), 'wire must carry session/fork for the source id')
  assert.equal(frames.some(frame => frame.method === 'session/resume'), false, 'fork open must never resume the source session')
  await adapter.dispose()
})

test('the harness catalog entry is exactly what the adapter must spawn', async () => {
  const spec = harnessSpec()
  assert.equal(spec.kind, 'acp', 'the adapter treats it as an ACP family route')
  assert.equal(spec.productId, 'workbuddy-desktop')
  assert.equal(Object.hasOwn(spec, 'version'), false, 'no CLI version probe exists for a harness route')
  assert.equal(spec.version, undefined)
})

test('a user turn streams through the harness engine into the agent loop', async (t) => {
  const { ctx, agent, adapter } = await boot()
  t.after(() => finish(ctx, adapter))
  const idle = waitForIdle(ctx, agent)
  await send(agent, 'hello workbuddy')
  await idle
  const answer = texts(agent)
  assert.ok(answer.length > 0, 'the fake harness answer must reach the agent loop as assistant text')
})

test('LOCAL_AGENT_SIGNIN error on a harness route omits generic CLI login hint', async (t) => {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const adapter = makeAdapter(ctx, {}, {
    spawnEngine: (_kind, _route, spec) => ({
      spec,
      open: async () => { throw new Error('unauthorized: login required') },
      close: async () => {},
    }),
  })
  ctx.llm.registerAdapter(['local-workbuddy-desktop'], adapter)
  t.after(() => finish(ctx, adapter))
  let caught
  const chunks = []
  try {
    for await (const chunk of adapter.stream({
      provider: 'local-workbuddy-desktop',
      model: 'default',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      sessionId: 's-auth',
    })) chunks.push(chunk)
  } catch (error) {
    caught = error
  }
  assert.deepEqual(chunks, [])
  assert.equal(caught?.code, 'LOCAL_AGENT_SIGNIN')
  assert.equal(caught.message.includes('Sign in with:'), false, `unexpected CLI login hint in: ${caught.message}`)
})
