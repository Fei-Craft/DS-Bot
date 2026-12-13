// Driver-level tests for the WorkBuddy harness engine against the fake
// harness fixture: newline JSON-RPC lifecycle, session config, the v2 prompt
// lifecycle (ACK-only response, terminal state_update idle), the permission
// bridge and the fail-closed elicitation answer. The fake is calibrated
// against the pinned beta's bundled ACP v2 schema and the 5.12.3 transcripts.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { WorkbuddyHarnessEngine } from '../src/host/local-agents/workbuddy-harness.js'

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-workbuddy-harness.mjs', import.meta.url))

// An engine whose child is the fixture instead of the production child host.
// Everything downstream of the spawn — framing, handshake, session lifecycle —
// is the real driver.
function makeEngine({ fixtureArgs = [], spec = {}, deps = {} } = {}) {
  const children = []
  const engine = new WorkbuddyHarnessEngine('local-workbuddy-desktop', {
    name: 'WorkBuddy', id: 'workbuddy-desktop', productId: 'workbuddy-desktop', kind: 'acp', harness: true,
    ...spec,
  }, {
    idleCloseMs: 0,
    ...deps,
    setup: {
      runtime: { file: process.execPath, envPrefix: {} },
      install: { packageRoot: 'unused' },
      overlay: { path: 'unused', overlay: { applicationName: 'WorkBuddy', productName: 'WorkBuddy' } },
      configDir: mkdtempSync(join(tmpdir(), 'dsb-wb-cfg-')),
      tempDir: mkdtempSync(join(tmpdir(), 'dsb-wb-tmp-')),
      ...(deps.setup ?? {}),
    },
    spawnChild: (file, args, options) => {
      const child = spawn(process.execPath, [FIXTURE, ...fixtureArgs], { ...options, stdio: ['pipe', 'pipe', 'pipe'] })
      children.push(child)
      return child
    },
  })
  engine._children = children
  return engine
}

async function closeEngine(engine) {
  await engine.close({ forceKillAfterMs: 200 }).catch(() => {})
  for (const child of engine._children ?? []) {
    try { child.kill('SIGKILL') } catch {}
  }
}

test('initialize negotiates Harness Protocol v1 and reads capabilities', async () => {
  const engine = makeEngine()
  try {
    const peer = await engine.ensure()
    assert.ok(peer !== undefined)
    assert.equal(engine.caps.mcpMode, 'http')
    assert.equal(engine.caps.image, true)
    assert.equal(engine.authMethods.length, 1)
    assert.equal(engine.authMethods[0].methodId, 'workbuddy-desktop')
  } finally {
    await closeEngine(engine)
  }
})

test('initialize rejects a protocol that is not Harness v1', async () => {
  const engine = makeEngine({ fixtureArgs: ['--wrong-protocol'] })
  try {
    const calls = [engine.ensure(), engine.ensure()]
    assert.deepEqual((await Promise.allSettled(calls)).map(result => result.reason?.code), ['LOCAL_AGENT_PROTOCOL', 'LOCAL_AGENT_PROTOCOL'])
    assert.equal(engine._children.length, 1)
    assert.equal(engine.caps.image, undefined)
    await assert.rejects(engine.ensure(), { code: 'LOCAL_AGENT_PROTOCOL' })
    assert.equal(engine._children.length, 2, 'a rejected peer cannot be reused')
  } finally {
    await closeEngine(engine)
  }
})

test('a missing child executable rejects startup instead of crashing the host', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-wb-missing-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const engine = makeEngine()
  t.after(() => closeEngine(engine))
  engine.spawnChild = () => spawn(join(dir, 'missing'), [], { stdio: ['pipe', 'pipe', 'pipe'] })
  await assert.rejects(engine.ensure(), { code: 'LOCAL_AGENT_EXIT' })
})

test('session/new parses configOptions and applies the preset mode', async () => {
  const engine = makeEngine()
  try {
    const cwd = mkdtempSync(join(tmpdir(), 'dsb-wb-cwd-'))
    const session = await engine.open('s1', { cwd, preset: 'read-only', requiredPreset: () => 'read-only', signal: undefined })
    assert.ok(typeof session.acpSessionId === 'string' && session.acpSessionId.startsWith('wb-'))
    assert.equal(session.modesAdvertised, true)
    // read-only maps to 'plan' (first matching vocabulary entry); the open
    // applied it through session/set_config_option.
    const modeEntry = (session.configOptions ?? []).find(entry => entry.category === 'mode')
    assert.equal(modeEntry?.currentValue, 'plan')
    assert.equal(engine.modeHeld(session), true)
    engine.onNotice('session/update', {
      sessionId: session.acpSessionId,
      update: { sessionUpdate: 'config_option_update', configOptions: session.configOptions.map(entry => entry === modeEntry ? { ...entry, currentValue: 'auto' } : entry) },
    })
    assert.equal(engine.modeHeld(session), false)
    await engine.holdMode(session)
    assert.equal(engine.modeHeld(session), true)
    rmSync(cwd, { recursive: true, force: true })
  } finally {
    await closeEngine(engine)
  }
})

test('a required preset the agent cannot hold fails open', async () => {
  const engine = makeEngine({ fixtureArgs: ['--unknown-modes'] })
  try {
    const cwd = mkdtempSync(join(tmpdir(), 'dsb-wb-cwd-'))
    await assert.rejects(
      engine.open('s1', { cwd, preset: 'read-only', requiredPreset: () => 'read-only' }),
      error => error?.code === 'LOCAL_AGENT_MODE',
    )
    rmSync(cwd, { recursive: true, force: true })
  } finally {
    await closeEngine(engine)
  }
})

test('a custom-typed mode surface fails closed instead of being guessed', async () => {
  const engine = makeEngine({ fixtureArgs: ['--wrong-mode-type'] })
  try {
    const cwd = mkdtempSync(join(tmpdir(), 'dsb-wb-cwd-'))
    await assert.rejects(
      engine.open('s1', { cwd, preset: 'read-only', requiredPreset: () => 'read-only' }),
      error => error?.code === 'LOCAL_AGENT_MODE',
    )
    rmSync(cwd, { recursive: true, force: true })
  } finally {
    await closeEngine(engine)
  }
})

test('prompt resolves at the terminal idle, after chunks arrived in order', async () => {
  const engine = makeEngine()
  try {
    const cwd = mkdtempSync(join(tmpdir(), 'dsb-wb-cwd-'))
    const session = await engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    const order = []
    const reader = (async () => {
      for (;;) {
        const event = await session.next()
        order.push(event.type)
        if (event.type === 'done' || event.type === 'error') return
      }
    })()
    const promptPromise = engine.prompt(session, [{ type: 'text', text: 'hello there' }], {})
    // The prompt promise must not resolve at the ACK: the events before idle
    // are what the adapter drains, and they must already be queued.
    await promptPromise
    await reader
    const thoughtAt = order.indexOf('thought')
    const activityAt = order.indexOf('activity')
    const doneAt = order.indexOf('done')
    assert.ok(thoughtAt !== -1 && doneAt !== -1, `expected thought and done in ${order}`)
    assert.ok(doneAt > thoughtAt, 'done must follow the streamed events')
    assert.ok(activityAt !== -1, `expected tool activity in ${order}`)
    rmSync(cwd, { recursive: true, force: true })
  } finally {
    await closeEngine(engine)
  }
})

test('turn usage arrives with done as one snapshot, never summed frames', async () => {
  const engine = makeEngine()
  try {
    const cwd = mkdtempSync(join(tmpdir(), 'dsb-wb-cwd-'))
    const session = await engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    const reader = (async () => {
      const events = []
      for (;;) {
        const event = await session.next()
        events.push(event)
        if (event.type === 'done' || event.type === 'error') return events
      }
    })()
    await engine.prompt(session, [{ type: 'text', text: 'hello' }], {})
    const events = await reader
    const usageEvents = events.filter(event => event.type === 'usage')
    assert.equal(usageEvents.length, 0, 'no mid-turn usage events may be emitted')
    const done = events.find(event => event.type === 'done')
    assert.ok(done !== undefined)
    assert.ok(done.usage !== undefined, 'terminal usage rides the done event')
    assert.equal(typeof done.usage.inputTokens, 'number')
    rmSync(cwd, { recursive: true, force: true })
  } finally {
    await closeEngine(engine)
  }
})

test('permission requests bridge to approval events and answer the agent', async () => {
  const engine = makeEngine()
  try {
    const cwd = mkdtempSync(join(tmpdir(), 'dsb-wb-cwd-'))
    const session = await engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    const reader = (async () => {
      const events = []
      for (;;) {
        const event = await session.next()
        events.push(event)
        if (event.type === 'permission') event.reply('allow-once')
        if (event.type === 'done' || event.type === 'error') return events
      }
    })()
    await engine.prompt(session, [{ type: 'text', text: 'please ask-permission now' }], {})
    const events = await reader
    const permission = events.find(event => event.type === 'permission')
    assert.ok(permission !== undefined, `expected a permission event in ${events.map(e => e.type)}`)
    assert.equal(permission.action, 'rm -rf scratch')
    assert.ok(permission.options.some(option => option.kind === 'allow_once'))
    assert.equal(permission.changes, true)
    const done = events.find(event => event.type === 'done')
    assert.ok(done !== undefined)
    const texts = events.filter(event => event.type === 'text').map(event => event.text).join('')
    assert.ok(texts.includes('allowed via allow-once'), `unexpected text: ${texts}`)
    rmSync(cwd, { recursive: true, force: true })
  } finally {
    await closeEngine(engine)
  }
})

test('elicitation is answered with an explicit cancel', async () => {
  const elicitations = []
  const engine = makeEngine({ deps: { onElicitation: params => elicitations.push(params) } })
  try {
    const cwd = mkdtempSync(join(tmpdir(), 'dsb-wb-cwd-'))
    const session = await engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    const reader = (async () => {
      const events = []
      for (;;) {
        const event = await session.next()
        events.push(event)
        if (event.type === 'done' || event.type === 'error') return events
      }
    })()
    await engine.prompt(session, [{ type: 'text', text: 'trigger elicitation-form' }], {})
    const events = await reader
    assert.equal(elicitations.length, 1)
    assert.equal(elicitations[0].mode, 'form')
    const texts = events.filter(event => event.type === 'text').map(event => event.text).join('')
    // The fixture reports the cancel it received; an accept would prove the
    // driver silently granted input the user never gave.
    assert.ok(texts.includes('elicitation cancel'), `unexpected text: ${texts}`)
    rmSync(cwd, { recursive: true, force: true })
  } finally {
    await closeEngine(engine)
  }
})

test('a requires_action state never settles the turn; only terminal idle does', async () => {
  const engine = makeEngine()
  try {
    const cwd = mkdtempSync(join(tmpdir(), 'dsb-wb-cwd-'))
    const session = await engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    const reader = (async () => {
      const events = []
      for (;;) {
        const event = await session.next()
        events.push(event)
        if (event.type === 'done' || event.type === 'error') return events
      }
    })()
    const promptPromise = engine.prompt(session, [{ type: 'text', text: 'requires-action-then-idle' }], {})
    // The fixture emits requires_action at once, then finishes 40ms later. If
    // the driver mistook requires_action for a terminal state, the prompt
    // would resolve before the final text arrived.
    await promptPromise
    const events = await reader
    const texts = events.filter(event => event.type === 'text').map(event => event.text).join('')
    assert.ok(texts.includes('required action resolved'), `the finish after requires_action must reach the stream: ${texts}`)
    const done = events.find(event => event.type === 'done')
    assert.ok(done !== undefined)
    rmSync(cwd, { recursive: true, force: true })
  } finally {
    await closeEngine(engine)
  }
})

test('a crash after the ACK ends the turn in error and the prompt is never resent', async () => {
  const markerDir = mkdtempSync(join(tmpdir(), 'dsb-wb-crash-'))
  const engine = makeEngine({ fixtureArgs: ['--crash-after-ack-once', join(markerDir, 'once')] })
  try {
    const cwd = mkdtempSync(join(tmpdir(), 'dsb-wb-cwd-'))
    const session = await engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    const reader = (async () => {
      const events = []
      for (;;) {
        const event = await session.next()
        events.push(event)
        if (event.type === 'done' || event.type === 'error') return events
      }
    })()
    const promptPromise = engine.prompt(session, [{ type: 'text', text: 'boom crash-after-ack' }], {})
    // The wire dies after the ACK: the outcome is unknowable, so the driver
    // must surface the exit as an error and resolve without any re-send.
    const resolution = await Promise.race([promptPromise.then(() => 'resolved'), delay(4000).then(() => 'stuck')])
    assert.equal(resolution, 'resolved', 'the prompt must resolve through the wire death, not hang')
    const events = await reader
    assert.ok(events.some(event => event.type === 'error'), `expected an error event in ${events.map(e => e.type)}`)
    assert.ok(!events.some(event => event.type === 'done'), 'a crashed turn never reports done')
    assert.equal(session.dead, true, 'the session is dead after its only wire died')
    rmSync(cwd, { recursive: true, force: true })
  } finally {
    await closeEngine(engine)
  }
})

test('cancel settles the turn through terminal idle cancelled', async () => {
  const engine = makeEngine()
  try {
    const cwd = mkdtempSync(join(tmpdir(), 'dsb-wb-cwd-'))
    const session = await engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    const events = []
    const reader = (async () => {
      for (;;) {
        const event = await session.next()
        events.push(event)
        if (event.type === 'done' || event.type === 'error') return
      }
    })()
    const promptPromise = engine.prompt(session, [{ type: 'text', text: 'hang forever' }], {})
    await delay(60)
    engine.cancel(session)
    const resolution = await Promise.race([promptPromise.then(() => 'resolved'), delay(3000).then(() => 'stuck')])
    assert.equal(resolution, 'resolved', 'the prompt must settle once idle cancelled arrives')
    // A cancelled turn pushes no terminal event at all — the adapter's abort
    // path owns the finish — so the reader never completes; give the stream a
    // moment to surface anything unexpected, then check nothing arrived.
    await delay(120)
    assert.ok(!events.some(event => event.type === 'done'), 'no done is pushed for a cancelled turn')
    void reader
    rmSync(cwd, { recursive: true, force: true })
  } finally {
    await closeEngine(engine)
  }
})

test('resume uses session/resume without replayFrom', async () => {
  const engine = makeEngine()
  try {
    const cwd = mkdtempSync(join(tmpdir(), 'dsb-wb-cwd-'))
    const first = await engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    const cliId = first.acpSessionId
    await engine.closeSession(first, { forget: true })
    const resumed = await engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined, resumeId: cliId })
    assert.equal(resumed.acpSessionId, cliId)
    assert.equal(resumed.resumed, true)
    rmSync(cwd, { recursive: true, force: true })
  } finally {
    await closeEngine(engine)
  }
})

test('a lost session falls back to a fresh one unless resumeOnly', async () => {
  const engine = makeEngine()
  try {
    const cwd = mkdtempSync(join(tmpdir(), 'dsb-wb-cwd-'))
    const session = await engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined, resumeId: 'wb-never-existed' })
    assert.notEqual(session.acpSessionId, 'wb-never-existed')
    assert.equal(session.resumed, false)
    await assert.rejects(
      engine.open('s2', { cwd, preset: 'workspace-write', requiredPreset: () => undefined, resumeId: 'wb-never-existed', resumeOnly: true }),
      error => error?.code === 'LOCAL_AGENT_SESSION_LOST',
    )
    rmSync(cwd, { recursive: true, force: true })
  } finally {
    await closeEngine(engine)
  }
})

test('the loopback MCP is offered as http mcpServers in session/new', async () => {
  const engine = makeEngine()
  try {
    const cwd = mkdtempSync(join(tmpdir(), 'dsb-wb-cwd-'))
    const mcp = { url: 'http://127.0.0.1:9/mcp', token: 'tok' }
    const session = await engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined, mcp })
    assert.equal(session.mcpAttached, true)
    rmSync(cwd, { recursive: true, force: true })
  } finally {
    await closeEngine(engine)
  }
})

test('http MCP rejection falls back to stdio, never silently to none', async () => {
  const recordPath = join(mkdtempSync(join(tmpdir(), 'dsb-wb-rec-')), 'record.jsonl')
  const engine = makeEngine({ fixtureArgs: ['--reject-http-mcp', '--record', recordPath] })
  try {
    const cwd = mkdtempSync(join(tmpdir(), 'dsb-wb-cwd-'))
    const mcp = { url: 'http://127.0.0.1:9/mcp', token: 'tok' }
    const session = await engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined, mcp })
    // The fixture accepted the retry over stdio (it only rejects http):
    // the session reports the MCP attached, and the engine learned the mode.
    assert.equal(session.mcpAttached, true)
    assert.equal(engine.caps.mcpMode, 'stdio')
    const record = readFileSync(recordPath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    const news = record.filter(entry => entry.method === 'session/new')
    assert.ok(news.length >= 2, `expected the http attempt and the stdio retry in the record, got ${news.length}`)
    const stdioAttempt = news.find(entry => (entry.params?.mcpServers ?? []).some(server => server.type === 'stdio' || (server.command !== undefined && server.type === undefined)))
    assert.ok(stdioAttempt !== undefined, 'the retry must carry the stdio bridge server')
    const server = (stdioAttempt.params.mcpServers ?? []).find(entry => entry.name === 'dsbot')
    assert.ok(server !== undefined)
    assert.ok(isAbsolute(server.command ?? ''), 'the stdio bridge command must be an absolute path')
    assert.ok((server.env ?? []).some(entry => entry.name === 'DSBOT_MCP_URL'), 'the bridge inherits the loopback address')
    rmSync(cwd, { recursive: true, force: true })
  } finally {
    await closeEngine(engine)
  }
})

test('listModels reads the model config of a throwaway session', async () => {
  const engine = makeEngine()
  try {
    const cwd = mkdtempSync(join(tmpdir(), 'dsb-wb-cwd-'))
    const models = await engine.listModels({ cwd })
    assert.deepEqual(models.map(model => model.id), ['fake/model-large', 'fake/model-small'])
    rmSync(cwd, { recursive: true, force: true })
  } finally {
    await closeEngine(engine)
  }
})

test('a pinned model is switched at open and verified', async () => {
  const engine = makeEngine()
  try {
    const cwd = mkdtempSync(join(tmpdir(), 'dsb-wb-cwd-'))
    const session = await engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined, model: 'fake/model-small' })
    assert.equal(session.liveModel, 'fake/model-small')
    rmSync(cwd, { recursive: true, force: true })
  } finally {
    await closeEngine(engine)
  }
})
