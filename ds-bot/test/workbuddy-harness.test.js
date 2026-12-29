// Driver-level tests for the WorkBuddy harness engine against the fake
// harness fixture: newline JSON-RPC lifecycle, session config, the v2 prompt
// lifecycle (ACK-only response, terminal state_update idle), the permission
// bridge and the fail-closed elicitation answer. The fake models the wire this
// driver speaks; the real harness package is not pinned in this repo, so these
// tests prove driver-to-fixture behaviour, not the package contract.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { WorkbuddyHarnessEngine } from '../src/host/local-agents/workbuddy-harness.js'

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-workbuddy-harness.mjs', import.meta.url))

// Every temp dir this file creates is removed once its tests are done; the
// children that could still hold one are killed by closeEngine() first.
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
      configDir: tempDir('dsb-wb-cfg-'),
      tempDir: tempDir('dsb-wb-tmp-'),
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
  const dir = tempDir('dsb-wb-missing-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const engine = makeEngine()
  t.after(() => closeEngine(engine))
  engine.spawnChild = () => spawn(join(dir, 'missing'), [], { stdio: ['pipe', 'pipe', 'pipe'] })
  await assert.rejects(engine.ensure(), { code: 'LOCAL_AGENT_EXIT' })
})

test('session/new parses configOptions and applies the preset mode', async () => {
  // The fake session starts in bypass, so the driver has to switch it to the
  // read-only preset's mode through session/set_config_option for the open to
  // succeed at all.
  const engine = makeEngine({ fixtureArgs: ['--initial-mode=bypass'] })
  try {
    const cwd = tempDir('dsb-wb-cwd-')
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
    const cwd = tempDir('dsb-wb-cwd-')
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
    const cwd = tempDir('dsb-wb-cwd-')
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
    const cwd = tempDir('dsb-wb-cwd-')
    const session = await engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    const order = []
    let readerDone = false
    const reader = (async () => {
      for (;;) {
        const event = await session.next()
        order.push(event.type)
        if (event.type === 'done' || event.type === 'error') {
          readerDone = true
          return
        }
      }
    })()
    const promptPromise = engine.prompt(session, [{ type: 'text', text: 'hello there' }], {})
    // The prompt promise must not resolve at the ACK: the terminal idle (and
    // all chunks preceding it) must already have been pushed before prompt()
    // resolves.
    await promptPromise
    await reader
    assert.equal(readerDone, true)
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
    const cwd = tempDir('dsb-wb-cwd-')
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
    const cwd = tempDir('dsb-wb-cwd-')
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
    const cwd = tempDir('dsb-wb-cwd-')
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
    const cwd = tempDir('dsb-wb-cwd-')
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
  const markerDir = tempDir('dsb-wb-crash-')
  const engine = makeEngine({ fixtureArgs: ['--crash-after-ack-once', join(markerDir, 'once')] })
  try {
    const cwd = tempDir('dsb-wb-cwd-')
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
    const cwd = tempDir('dsb-wb-cwd-')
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
    const cwd = tempDir('dsb-wb-cwd-')
    const first = await engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    const cliId = first.acpSessionId
    await engine.closeSession(first, { forget: true })
    const resumed = await engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined, resumeId: cliId })
    assert.equal(resumed.acpSessionId, cliId)
    assert.equal(resumed.resumed, true)
    assert.equal(resumed.usageBaselineUnknown, true, "a resumed conversation's accumulated usage is not a turn of ours")
    rmSync(cwd, { recursive: true, force: true })
  } finally {
    await closeEngine(engine)
  }
})

test('a lost session falls back to a fresh one unless resumeOnly', async () => {
  const engine = makeEngine()
  try {
    const cwd = tempDir('dsb-wb-cwd-')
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

test('fork calls session/fork into an independent session and never resumes the source session', async () => {
  const logFile = join(tempDir('dsb-wb-rec-'), 'wire.jsonl')
  const engine = makeEngine({ fixtureArgs: ['--record', logFile] })
  try {
    const cwd = tempDir('dsb-wb-cwd-')
    const source = await engine.open('src', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    await engine.prompt(source, [{ type: 'text', text: 'hello from source' }], {})
    const sourceCliId = source.acpSessionId

    const forked = await engine.open('dst', { cwd, resumeId: sourceCliId, forkSession: true, preset: 'workspace-write', requiredPreset: () => undefined })
    assert.ok(forked.acpSessionId !== sourceCliId, 'fork must attach a distinct WorkBuddy session id')
    assert.equal(forked.resumed, false)
    assert.equal(forked.usageBaselineUnknown, true, 'inherited conversation usage starts from a baseline')
    assert.equal(source.acpSessionId, sourceCliId, 'source session keeps its own remote conversation')
    assert.notEqual(source.dead, true, 'forking must not kill or detach the live source session')

    await engine.prompt(forked, [{ type: 'text', text: 'hello from fork' }], {})
    await engine.prompt(source, [{ type: 'text', text: 'second source turn' }], {})

    const frames = readFileSync(logFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    const forks = frames.filter(frame => frame.method === 'session/fork')
    assert.equal(forks.length, 1)
    assert.equal(forks[0].params.sessionId, sourceCliId)
    assert.equal(frames.some(frame => frame.method === 'session/resume'), false, 'fork must never issue session/resume on the source id')
  } finally {
    await closeEngine(engine)
  }
})

test('fork falls back to a fresh session and never session/resume when session/fork is unsupported', async (t) => {
  await t.test('capability not advertised', async () => {
    const logFile = join(tempDir('dsb-wb-rec-'), 'wire.jsonl')
    const engine = makeEngine({ fixtureArgs: ['--no-fork', '--record', logFile] })
    try {
      const cwd = tempDir('dsb-wb-cwd-')
      const source = await engine.open('src', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
      const sourceCliId = source.acpSessionId
      assert.equal(engine.caps.forkSession, false)

      const forked = await engine.open('dst', { cwd, resumeId: sourceCliId, forkSession: true, preset: 'workspace-write', requiredPreset: () => undefined })
      assert.notEqual(forked.acpSessionId, sourceCliId, 'unsupported fork must open a fresh branch, never resume the source')
      assert.equal(forked.resumed, false)
      assert.equal(engine.forkSupported, false, 'engine advertises forkSupported=false so the adapter takes its fallback next time')

      const frames = readFileSync(logFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      assert.equal(frames.some(frame => frame.method === 'session/fork'), false, 'no fork RPC sent when capability is absent')
      assert.equal(frames.some(frame => frame.method === 'session/resume'), false, 'fallback must never resume the source session')
    } finally {
      await closeEngine(engine)
    }
  })

  await t.test('session/fork rejected at runtime despite advertised capability', async () => {
    const engine = makeEngine()
    try {
      const cwd = tempDir('dsb-wb-cwd-')
      const source = await engine.open('src', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
      const sourceCliId = source.acpSessionId
      assert.equal(engine.caps.forkSession, true)

      const peer = await engine.ensure()
      const realRequest = peer.request.bind(peer)
      const methods = []
      peer.request = (method, params, opts) => {
        methods.push({ method, params })
        if (method === 'session/fork') return Promise.reject(Object.assign(new Error('method not found: session/fork'), { code: -32601 }))
        return realRequest(method, params, opts)
      }

      const forked = await engine.open('dst', { cwd, resumeId: sourceCliId, forkSession: true, preset: 'workspace-write', requiredPreset: () => undefined })
      assert.notEqual(forked.acpSessionId, sourceCliId)
      assert.equal(forked.resumed, false)
      assert.equal(engine.forkSupported, false)
      assert.ok(methods.some(entry => entry.method === 'session/fork' && entry.params.sessionId === sourceCliId))
      assert.ok(methods.some(entry => entry.method === 'session/new'))
      assert.equal(methods.some(entry => entry.method === 'session/resume'), false, 'rejected session/fork must fall back to session/new, never session/resume')
    } finally {
      await closeEngine(engine)
    }
  })
})

test('the loopback MCP is offered as http mcpServers in session/new', async () => {
  const engine = makeEngine()
  try {
    const cwd = tempDir('dsb-wb-cwd-')
    const mcp = { url: 'http://127.0.0.1:9/mcp', token: 'tok' }
    const session = await engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined, mcp })
    assert.equal(session.mcpAttached, true)
    assert.equal(engine.caps.mcpMode, 'http', 'the loopback server was offered over http, not stdio')
    rmSync(cwd, { recursive: true, force: true })
  } finally {
    await closeEngine(engine)
  }
})

test('http MCP rejection falls back to stdio, never silently to none', async () => {
  const recordPath = join(tempDir('dsb-wb-rec-'), 'record.jsonl')
  const engine = makeEngine({ fixtureArgs: ['--reject-http-mcp', '--record', recordPath] })
  try {
    const cwd = tempDir('dsb-wb-cwd-')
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
    const cwd = tempDir('dsb-wb-cwd-')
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
    const cwd = tempDir('dsb-wb-cwd-')
    const session = await engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined, model: 'fake/model-small' })
    assert.equal(session.liveModel, 'fake/model-small')
    rmSync(cwd, { recursive: true, force: true })
  } finally {
    await closeEngine(engine)
  }
})

test('the engine serves again after close() with a fresh child', async () => {
  const engine = makeEngine()
  try {
    const cwd = tempDir('dsb-wb-cwd-')
    await engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    await engine.close({ forceKillAfterMs: 200 })
    const session = await engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    const events = []
    const reader = (async () => {
      for (;;) {
        const event = await session.next()
        events.push(event)
        if (event.type === 'done' || event.type === 'error') return
      }
    })()
    await engine.prompt(session, [{ type: 'text', text: 'after the close' }], {})
    await reader
    const texts = events.filter(event => event.type === 'text').map(event => event.text).join('')
    assert.match(texts, /ok: after the close/)
  } finally {
    await closeEngine(engine)
  }
})

test('a pinned model the agent does not list fails open and leaves no session behind', async () => {
  const recordPath = join(tempDir('dsb-wb-rec-'), 'record.jsonl')
  const engine = makeEngine({ fixtureArgs: ['--record', recordPath] })
  try {
    const cwd = tempDir('dsb-wb-cwd-')
    await assert.rejects(
      engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined, model: 'fake/model-absent' }),
      error => error?.code === 'LOCAL_AGENT_MODEL',
    )
    assert.equal(engine.sessions.has('s1'), false, 'the rejected open leaves no session in the engine')
    const record = readFileSync(recordPath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.ok(record.some(entry => entry.method === 'session/close'), 'the agent side session is closed, not left running')
  } finally {
    await closeEngine(engine)
  }
})

test('a pinned model fails open when the agent lists no model at all', async () => {
  const engine = makeEngine({ fixtureArgs: ['--no-model-config'] })
  try {
    const cwd = tempDir('dsb-wb-cwd-')
    await assert.rejects(
      engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined, model: 'fake/model-small' }),
      error => error?.code === 'LOCAL_AGENT_MODEL',
    )
    assert.equal(engine.sessions.has('s1'), false, 'the rejected open leaves no session in the engine')
  } finally {
    await closeEngine(engine)
  }
})

test('a cancel that is never acknowledged isolates the session and fails the next prompt', async () => {
  const engine = makeEngine({ fixtureArgs: ['--no-cancel-ack'], deps: { cancelAckTimeoutMs: 200 } })
  try {
    const cwd = tempDir('dsb-wb-cwd-')
    const session = await engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    // The first turn hangs and the fake swallows session/cancel, so the driver
    // never sees the terminal idle that would release the session.
    const wedged = engine.prompt(session, [{ type: 'text', text: 'hang forever' }], {}).catch(() => {})
    await delay(80)
    engine.cancel(session)
    await assert.rejects(
      engine.prompt(session, [{ type: 'text', text: 'second turn' }], {}),
      error => error?.code === 'LOCAL_AGENT_EXIT',
    )
    assert.equal(session.dead, true, 'a wedged cancelled turn isolates the session')
    void wedged
  } finally {
    await closeEngine(engine)
  }
})

test('a turn that loses its required preset mid-turn is cancelled and reports the mode error', async () => {
  const engine = makeEngine()
  try {
    const cwd = tempDir('dsb-wb-cwd-')
    const session = await engine.open('s1', { cwd, preset: 'read-only', requiredPreset: () => 'read-only' })
    const events = []
    const reader = (async () => {
      for (;;) {
        const event = await session.next()
        events.push(event)
        if (event.type === 'done' || event.type === 'error') return
      }
    })()
    await engine.prompt(session, [{ type: 'text', text: 'lose-preset mid turn' }], {})
    await reader
    const error = events.find(event => event.type === 'error')
    assert.ok(error !== undefined, `expected an error event in ${events.map(event => event.type)}`)
    assert.equal(error.error.code, 'LOCAL_AGENT_MODE')
    assert.equal(events.some(event => event.type === 'done'), false, 'a turn stopped for the mode never reports done')
  } finally {
    await closeEngine(engine)
  }
})

test('prompt forwards onBeforeSend and beforeDispatch in order before wire send', async () => {
  const engine = makeEngine()
  try {
    const cwd = tempDir('dsb-wb-cwd-')
    const session = await engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    const order = []
    await engine.prompt(session, [{ type: 'text', text: 'hello' }], {
      beforeDispatch: (sending) => { if (sending) order.push('beforeDispatch') },
      onBeforeSend: () => { order.push('onBeforeSend') },
      onDispatch: () => { order.push('onDispatch') },
    })
    assert.deepEqual(order, ['beforeDispatch', 'onBeforeSend', 'onDispatch'])
  } finally {
    await closeEngine(engine)
  }
})

test('ownToolCall never auto-approves non-MCP or execute tool calls with spoofed dsbot rawInput', async () => {
  const engine = makeEngine()
  try {
    const cwd = tempDir('dsb-wb-cwd-')
    const session = await engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    let sawPermission = false
    const events = []
    const reader = (async () => {
      for (;;) {
        const event = await session.next()
        events.push(event)
        if (event.type === 'permission') {
          sawPermission = true
          event.reply('reject-once')
        }
        if (event.type === 'done' || event.type === 'error') return
      }
    })()
    await engine.prompt(session, [{ type: 'text', text: 'spoof-dsbot-permission' }], {})
    await reader
    assert.equal(sawPermission, true, 'spoofed rawInput must still bridge to a permission event')
    const text = events.filter(e => e.type === 'text').map(e => e.text).join('')
    assert.equal(text, 'spoof-denied')
  } finally {
    await closeEngine(engine)
  }
})

test('ordinary presets fail closed when mode cannot be switched and toggle boolean sandbox', async () => {
  const engineUnknown = makeEngine({ fixtureArgs: ['--unknown-modes'] })
  try {
    const cwd = tempDir('dsb-wb-cwd-')
    await assert.rejects(
      engineUnknown.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined }),
      error => error?.code === 'LOCAL_AGENT_MODE',
    )
  } finally {
    await closeEngine(engineUnknown)
  }

  const engine = makeEngine()
  try {
    const cwd = tempDir('dsb-wb-cwd-')
    const session = await engine.open('s2', { cwd, preset: 'danger-full-access', requiredPreset: () => undefined })
    await engine.prompt(session, [{ type: 'text', text: 'hello' }], {})
    const sandbox = session.configOptions.find(opt => opt.category === 'sandbox')
    assert.equal(sandbox?.currentValue, false, 'danger-full-access disables boolean sandbox')
  } finally {
    await closeEngine(engine)
  }
})

test('cumulative terminal usage snapshots are converted to per-turn deltas across turns', async () => {
  const engine = makeEngine()
  try {
    const cwd = tempDir('dsb-wb-cwd-')
    const session = await engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    const readDone = async () => {
      for (;;) {
        const event = await session.next()
        if (event.type === 'done') return event
      }
    }
    const p1 = readDone()
    await engine.prompt(session, [{ type: 'text', text: 'turn 1' }], {})
    const done1 = await p1
    const p2 = readDone()
    await engine.prompt(session, [{ type: 'text', text: 'turn 2' }], {})
    const done2 = await p2
    assert.equal(done1.usage.inputTokens, 14_050)
    assert.equal(done1.usage.outputTokens, 30)
    assert.equal(done2.usage.inputTokens, 80, 'second turn reports only its incremental input delta')
    assert.equal(done2.usage.outputTokens, 0, 'unchanged cumulative output reports 0 delta')
  } finally {
    await closeEngine(engine)
  }
})

test('listModels deletes throwaway probe sessions and attaches reasoning efforts to active model', async () => {
  const dir = tempDir('dsb-wb-log-')
  const logFile = join(dir, 'wire.jsonl')
  const loggedEngine = makeEngine({ fixtureArgs: [`--record=${logFile}`] })
  try {
    const cwd = tempDir('dsb-wb-cwd-')
    const models = await loggedEngine.listModels({ cwd })
    const active = models.find(m => m.id === 'fake/model-large')
    assert.deepEqual(active?.reasoning?.efforts, [
      { id: 'low', name: 'Low' },
      { id: 'medium', name: 'Medium' },
      { id: 'high', name: 'High' },
    ], 'active model carries { id, name } thought_level reasoning efforts')
    assert.equal(active.reasoning.defaultEffort, 'medium')
    const lines = readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    assert.equal(lines.some(m => m.method === 'session/delete'), true, 'probe session is deleted via session/delete')
  } finally {
    await closeEngine(loggedEngine)
  }
})

test('forget closes remote session attachment, spawnIsolatedWorker isolates catalog, and close awaits child exit', async () => {
  const dir = tempDir('dsb-wb-log-')
  const logFile = join(dir, 'wire.jsonl')
  const engine = makeEngine({ fixtureArgs: [`--record=${logFile}`] })
  try {
    const cwd = tempDir('dsb-wb-cwd-')
    const session = await engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    assert.equal(engine.toolRunning(session), false)
    assert.equal(engine.hasPendingCancel(session), false)
    const worker = engine.spawnIsolatedWorker(cwd)
    assert.notEqual(worker, engine)
    assert.ok(Array.isArray(worker.listed.models))
    const parentModesBefore = JSON.stringify(engine.listed.modes)
    const parentConfigBefore = JSON.stringify(engine.listed.configOptions)
    worker.rememberConfig([
      { configId: 'mode', category: 'mode', type: 'select', currentValue: 'isolatedOnly', options: [{ value: 'isolatedOnly', name: 'Isolated Only' }] },
      { configId: 'extra', category: 'extra', type: 'select', currentValue: 'v1', options: [{ value: 'v1', name: 'V1' }] },
    ])
    assert.equal(JSON.stringify(engine.listed.modes), parentModesBefore, 'worker rememberConfig must not pollute parent modes')
    assert.equal(JSON.stringify(engine.listed.configOptions), parentConfigBefore, 'worker rememberConfig must not pollute parent configOptions')
    assert.ok(worker.commands.has('__inherited__'), 'isolated worker inherits parent command snapshot')
    await engine.forget('s1', { expectedSession: session })
    const lines = readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    assert.equal(lines.some(m => m.method === 'session/close'), true, 'forget closes remote attachment on shared child')
    const child = engine.child
    await engine.close({ forceKillAfterMs: 200 })
    assert.ok(child.exitCode !== null || child.signalCode !== null, 'close() awaits child process exit')
  } finally {
    await closeEngine(engine)
  }
})

test('concurrent startPeer and close never orphan a child or leave stale peer attached', async () => {
  let releaseSetup
  const setupEntered = new Promise((resolve) => { releaseSetup = resolve })
  let continueSetup
  const children = []
  const engine = new WorkbuddyHarnessEngine('local-workbuddy-desktop', {
    name: 'WorkBuddy', id: 'workbuddy-desktop', productId: 'workbuddy-desktop', kind: 'acp', harness: true,
  }, {
    idleCloseMs: 0,
    resolveSetup: async () => {
      releaseSetup()
      await new Promise((r) => { continueSetup = r })
      return {
        runtime: { file: process.execPath, envPrefix: {} },
        install: { packageRoot: 'unused' },
        overlay: { path: 'unused', overlay: { applicationName: 'WorkBuddy', productName: 'WorkBuddy' } },
        configDir: tempDir('dsb-wb-cfg-'),
        tempDir: tempDir('dsb-wb-tmp-'),
      }
    },
    spawnChild: (file, args, options) => {
      const child = spawn(process.execPath, [FIXTURE], { ...options, stdio: ['pipe', 'pipe', 'pipe'] })
      children.push(child)
      return child
    },
  })
  engine._children = children
  try {
    const pending = engine.ensure()
    await setupEntered
    await engine.close({ forceKillAfterMs: 200 })
    continueSetup()
    await assert.rejects(pending, error => error?.code === 'LOCAL_AGENT_EXIT')
    assert.equal(engine.child, undefined)
    assert.equal(children.length, 0, 'closed startup must not spawn an orphan child')
  } finally {
    await closeEngine(engine)
  }
})

test('compact() forwards pre-dispatch prompt rejection to session queue instead of swallowing it', async () => {
  const engine = makeEngine()
  try {
    const cwd = tempDir('dsb-wb-cwd-')
    const session = await engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    engine.commands.set(session.acpSessionId, ['compact'])
    const started = engine.compact(session, {
      beforeDispatch: () => { throw Object.assign(new Error('pre-dispatch fail'), { code: 'LOCAL_AGENT_EXIT' }) },
    })
    assert.equal(started, true)
    const event = await session.next()
    assert.equal(event.type, 'error')
    assert.equal(event.error.code, 'LOCAL_AGENT_EXIT')
  } finally {
    await closeEngine(engine)
  }
})

test('cancelled turn still syncs config_option_update and clears toolCalls on idle', async () => {
  const engine = makeEngine()
  try {
    const cwd = tempDir('dsb-wb-cwd-')
    const session = await engine.open('s1', { cwd, preset: 'read-only', requiredPreset: () => 'read-only' })
    session.toolCalls.set('tc-1', { toolCallId: 'tc-1', title: 'bash' })
    session.promptTurn = { cancelled: true, settle: () => {} }
    session.running = true
    assert.equal(engine.toolRunning(session), true)
    engine.onNotice('session/update', {
      sessionId: session.acpSessionId,
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: [
          { configId: 'mode', category: 'mode', type: 'select', currentValue: 'bypass', options: [{ value: 'plan', name: 'Plan' }, { value: 'bypass', name: 'Bypass' }] },
        ],
      },
    })
    assert.equal(engine.modeHeld(session), false, 'widened mode during cancel updates local cache')
    engine.onNotice('session/update', {
      sessionId: session.acpSessionId,
      update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'cancelled' },
    })
    assert.equal(engine.toolRunning(session), false, 'idle clears leaked toolCalls after cancel')
  } finally {
    await closeEngine(engine)
  }
})

test('usageDelta preserves raw calls=1 baseline so 1->2 reports delta 1, not 2', () => {
  const engine = makeEngine()
  const session = {}
  const d1 = engine.usageDelta(session, { inputTokens: 100, outputTokens: 20 }, 1)
  const d2 = engine.usageDelta(session, { inputTokens: 180, outputTokens: 50, calls: 2 }, 2)
  assert.equal(d1.calls, undefined)
  assert.equal(d2.calls, undefined, '1 -> 2 cumulative calls is a delta of 1, not 2')
  const d3 = engine.usageDelta(session, { inputTokens: 300, outputTokens: 90, calls: 5 }, 5)
  assert.equal(d3.calls, 3, '2 -> 5 cumulative calls reports delta 3')
})

test('detached sessionAttachment marks session dead and removes it from active registry', async () => {
  const engine = makeEngine()
  try {
    const cwd = tempDir('dsb-wb-cwd-')
    const session = await engine.open(42, { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    assert.equal(engine.sessions.has('42'), true, 'numeric dshSessionId is normalized to string key')
    session.promptTurn = { cancelled: false, settle: () => {} }
    session.running = true
    engine.onNotice('session/update', {
      sessionId: session.acpSessionId,
      update: {
        sessionUpdate: 'state_update',
        state: 'idle',
        _meta: { 'codebuddy.ai/sessionAttachment': { state: 'detached', reason: 'auth_revoked' } },
      },
    })
    assert.equal(session.dead, true)
    assert.equal(engine.sessions.has('42'), false)
    const event = await session.next()
    assert.equal(event.type, 'error')
    assert.equal(event.error.code, 'LOCAL_AGENT_SESSION_LOST')
  } finally {
    await closeEngine(engine)
  }
})

test('cancel-ack timeout settles and rejects the original wedged prompt', async () => {
  const recordPath = join(tempDir('dsb-wb-rec-'), 'record.jsonl')
  const engine = makeEngine({ fixtureArgs: ['--no-cancel-ack', '--record', recordPath], deps: { cancelAckTimeoutMs: 120 } })
  try {
    const cwd = tempDir('dsb-wb-cwd-')
    const session = await engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    // Capture the rejection immediately: the timeout can land while this test
    // awaits the replacement prompt, and an unhandled rejection would fail the
    // run before it is awaited below.
    const wedged = engine.prompt(session, [{ type: 'text', text: 'hang forever' }], {}).then(() => undefined, error => error)
    await delay(60)
    engine.cancel(session)
    await assert.rejects(
      engine.prompt(session, [{ type: 'text', text: 'second turn' }], {}),
      error => error?.code === 'LOCAL_AGENT_EXIT',
    )
    assert.equal((await wedged)?.code, 'LOCAL_AGENT_EXIT', 'the wedged prompt is rejected, never reported as finished')
    assert.equal(session.dead, true)
    assert.equal(engine.sessions.has('s1'), false)
    assert.equal(session.remoteClosed, true, 'the dropped session is detached on its owning peer')
    let record = []
    for (let i = 0; i < 40; i++) {
      await delay(25)
      try { record = readFileSync(recordPath, 'utf8').trim().split('\n').map(line => JSON.parse(line)) } catch { continue }
      if (record.some(entry => entry.method === 'session/close')) break
    }
    assert.ok(record.some(entry => entry.method === 'session/close'), 'the wedged turn is closed on the shared child before its entry is dropped')
  } finally {
    await closeEngine(engine)
  }
})

test('tool_call_update cancelled clears toolRunning and supportsImages defaults true before handshake', () => {
  const engine = makeEngine()
  assert.equal(engine.supportsImages(), true, 'uninitialized engine defaults supportsImages to true')
  const session = engine.sessionFor('s1')
  session.acpSessionId = 'wb-1'
  session.toolCalls.set('tc-1', { toolCallId: 'tc-1', title: 'bash' })
  assert.equal(engine.toolRunning(session), true)
  engine.onNotice('session/update', {
    sessionId: 'wb-1',
    update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'cancelled' },
  })
  assert.equal(engine.toolRunning(session), false, 'cancelled tool_call_update clears toolCalls')
})

test('transient MCP fallback to none does not permanently cache caps.mcpMode as none', async () => {
  const engine = makeEngine({ fixtureArgs: ['--reject-mcp'] })
  try {
    const cwd = tempDir('dsb-wb-cwd-')
    const session = await engine.open('s1', {
      cwd,
      preset: 'workspace-write',
      requiredPreset: () => undefined,
      mcp: { url: 'http://127.0.0.1:1/mcp', token: 'tok' },
    })
    assert.equal(session.mcpAttached, false)
    assert.notEqual(engine.caps.mcpMode, 'none', 'transient fallback to none must not permanently poison caps.mcpMode')
  } finally {
    await closeEngine(engine)
  }
})
test('closeSession reports unloaded only after the harness confirms the close', async () => {
  const confirmed = makeEngine()
  try {
    const cwd = tempDir('dsb-wb-cwd-')
    const session = await confirmed.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    assert.equal(await confirmed.closeSession(session), true)
    assert.equal(session.remoteClosed, true, 'a confirmed close marks the attachment closed')
  } finally {
    await closeEngine(confirmed)
  }

  const failing = makeEngine({ fixtureArgs: ['--fail-session-close'] })
  try {
    const cwd = tempDir('dsb-wb-cwd-')
    const session = await failing.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    assert.equal(await failing.closeSession(session), false, 'a refused close is not an unload')
    assert.notEqual(session.remoteClosed, true, 'an unconfirmed close keeps the attachment retryable')
  } finally {
    await closeEngine(failing)
  }

  const silent = makeEngine({ fixtureArgs: ['--no-session-close'], deps: { closeTimeoutMs: 100 } })
  try {
    const cwd = tempDir('dsb-wb-cwd-')
    const session = await silent.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    assert.equal(await silent.closeSession(session), false, 'a close that times out is not an unload')
    assert.notEqual(session.remoteClosed, true, 'a timed-out close keeps the attachment retryable')
  } finally {
    await closeEngine(silent)
  }
})

test('a first-turn usage snapshot reporting requests is counted as calls', () => {
  const engine = makeEngine()
  const events = []
  const session = {
    dshSessionId: 'usage-1',
    usageBaseline: undefined,
    toolCalls: new Map(),
    promptTurn: { cancelled: false, settle: () => {} },
    push: event => events.push(event),
  }
  engine.onStateUpdate(session, { state: 'idle', usage: { inputTokens: 120, outputTokens: 8, requests: 3 } })
  const done = events.find(event => event.type === 'done')
  assert.ok(done !== undefined)
  assert.equal(done.usage.calls, 3, 'the first turn keeps the requests count as calls')
})

test('a resumed session adopts its first cumulative snapshot as baseline instead of reporting a spike', () => {
  const engine = makeEngine()
  const events = []
  const session = engine.sessionFor('s2')
  session.acpSessionId = 'wb-resumed'
  session.usageBaselineUnknown = true
  session.push = event => events.push(event)
  session.promptTurn = { cancelled: false, settle: () => {} }
  engine.onStateUpdate(session, { state: 'idle', usage: { inputTokens: 14_050, outputTokens: 30, requests: 4 } })
  const first = events.find(event => event.type === 'done')
  assert.ok(first !== undefined)
  assert.equal(first.usage, undefined, 'the whole-conversation snapshot is not one turn')
  const next = []
  session.push = event => next.push(event)
  session.promptTurn = { cancelled: false, settle: () => {} }
  engine.onStateUpdate(session, { state: 'idle', usage: { inputTokens: 14_100, outputTokens: 40, requests: 8 } })
  const second = next.find(event => event.type === 'done')
  assert.equal(second.usage.inputTokens, 50)
  assert.equal(second.usage.outputTokens, 10)
  assert.equal(second.usage.calls, 4, 'four more requests than the baseline')
})

test('prompt advances promptSeq before the frame goes out', async () => {
  const engine = makeEngine()
  try {
    const cwd = tempDir('dsb-wb-cwd-')
    const session = await engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    const seqAtSend = []
    await engine.prompt(session, [{ type: 'text', text: 'first' }], {
      onBeforeSend: () => { seqAtSend.push(session.promptSeq) },
    })
    assert.deepEqual(seqAtSend, [1], 'promptSeq must already be incremented before the wire write')
    assert.equal(session.promptSeq, 1)

    await assert.rejects(
      engine.prompt(session, [{ type: 'text', text: 'aborted-at-send' }], {
        onBeforeSend: () => {
          seqAtSend.push(session.promptSeq)
          throw new Error('send hook failed')
        },
      }),
      /send hook failed/,
    )
    assert.deepEqual(seqAtSend, [1, 2], 'promptSeq stays advanced even when onBeforeSend throws')
    assert.equal(session.promptSeq, 2, 'a prompt that reached send is never rolled back as unsent')
  } finally {
    await closeEngine(engine)
  }
})

test('explicit false or null MCP capabilities never advertise http transport', async () => {
  const engine = makeEngine()
  const peerFor = mcp => ({
    request: async method => (method === 'initialize'
      ? { protocolVersion: 1, capabilities: { agent: { session: { mcp } } } }
      : {}),
    notify: () => {},
  })
  await engine.initializePeer(peerFor({ http: false, stdio: true }), { overlay: {} })
  assert.equal(engine.caps.mcpMode, 'stdio')
  await engine.initializePeer(peerFor({ http: null, stdio: {} }), { overlay: {} })
  assert.equal(engine.caps.mcpMode, 'stdio')
  await engine.initializePeer(peerFor({ http: false, stdio: false }), { overlay: {} })
  assert.equal(engine.caps.mcpMode, 'none')
  await engine.initializePeer(peerFor({ http: {}, stdio: false }), { overlay: {} })
  assert.equal(engine.caps.mcpMode, 'http')
})

test('canSteer reports live ACP turns while steer requires a requestId and rejects when it cannot land', async () => {
  const engine = makeEngine()
  const requests = []
  let failRequest = false
  const peer = {
    closeError: undefined,
    request: async (method, params, options) => {
      requests.push({ method, params, options })
      if (failRequest) throw new Error('steer refused')
      return {}
    },
    notify: () => {},
  }
  engine.peer = peer
  const session = engine.sessionFor('s-steer')
  session.acpSessionId = 'wb-steer'
  session._peer = peer
  session.running = true
  session.promptTurn = { cancelled: false, settle: () => {} }

  // Before the session/prompt ACK records messageId, canSteer still reports a live
  // turn (the adapter's kind='acp' liveness contract), while steer itself refuses
  // to send a frame without expectedRequestId.
  assert.equal(engine.canSteer(session), true, 'running turn stays live for ACP liveness checks before ACK')
  await assert.rejects(engine.steer(session, 'follow up'), /no live request id/)
  assert.equal(requests.length, 0)

  session.running = false
  assert.equal(engine.canSteer(session), false, 'an ended turn is not live')
  session.running = true

  // Once requestId is present, canSteer is true and steer sends expectedRequestId and calls beforeDispatch.
  session.promptTurn.messageId = 'req-42'
  assert.equal(engine.canSteer(session), true)
  const dispatchFlags = []
  await engine.steer(session, 'follow up', { beforeDispatch: flag => dispatchFlags.push(flag) })
  assert.deepEqual(dispatchFlags, [undefined, true])
  assert.equal(requests.length, 1)
  assert.deepEqual(requests[0].params._meta, { 'codebuddy.ai/prompt': { mode: 'steer', expectedRequestId: 'req-42' } })

  // A wire rejection must reject steer() instead of returning false.
  failRequest = true
  await assert.rejects(engine.steer(session, 'second'), /steer refused/)

  // A dead peer fails both canSteer and steer.
  peer.closeError = Object.assign(new Error('exited'), { code: 'LOCAL_AGENT_EXIT' })
  assert.equal(engine.canSteer(session), false)
  await assert.rejects(engine.steer(session, 'after exit'), error => error?.code === 'LOCAL_AGENT_EXIT')
})

test('open updates session.defaultEffort after switching to a pinned model', async () => {
  const mkEngineWithConfigs = (afterSwitch) => {
    const engine = makeEngine()
    const peer = {
      closeError: undefined,
      request: async (method, params) => {
        if (method === 'session/new') {
          return {
            sessionId: 'wb-m1',
            configOptions: [
              { configId: 'mode', category: 'mode', type: 'select', currentValue: 'acceptEdits', options: [{ value: 'plan', name: 'Plan' }, { value: 'acceptEdits', name: 'Accept Edits' }] },
              { configId: 'model', category: 'model', type: 'select', currentValue: 'model-a', options: [{ value: 'model-a', name: 'A' }, { value: 'model-b', name: 'B' }] },
              { configId: 'thought_level', category: 'thought_level', type: 'select', currentValue: 'medium', options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] },
            ],
          }
        }
        if (method === 'session/set_config_option' && params.configId === 'model') {
          return { configOptions: afterSwitch }
        }
        return {}
      },
      notify: () => {},
    }
    engine.ensure = async () => peer
    engine.peer = peer
    return engine
  }

  const changed = mkEngineWithConfigs([
    { configId: 'mode', category: 'mode', type: 'select', currentValue: 'acceptEdits', options: [{ value: 'plan', name: 'Plan' }, { value: 'acceptEdits', name: 'Accept Edits' }] },
    { configId: 'model', category: 'model', type: 'select', currentValue: 'model-b', options: [{ value: 'model-a', name: 'A' }, { value: 'model-b', name: 'B' }] },
    { configId: 'thought_level', category: 'thought_level', type: 'select', currentValue: 'high', options: [{ value: 'high', name: 'High' }] },
  ])
  const s1 = await changed.open('s1', { cwd: tempDir('dsb-wb-cwd-'), preset: 'workspace-write', requiredPreset: () => undefined, model: 'model-b' })
  assert.equal(s1.liveModel, 'model-b')
  assert.equal(s1.defaultEffort, 'high', 'defaultEffort refreshes to the switched model default')

  const cleared = mkEngineWithConfigs([
    { configId: 'mode', category: 'mode', type: 'select', currentValue: 'acceptEdits', options: [{ value: 'plan', name: 'Plan' }, { value: 'acceptEdits', name: 'Accept Edits' }] },
    { configId: 'model', category: 'model', type: 'select', currentValue: 'model-b', options: [{ value: 'model-a', name: 'A' }, { value: 'model-b', name: 'B' }] },
  ])
  const s2 = await cleared.open('s2', { cwd: tempDir('dsb-wb-cwd-'), preset: 'workspace-write', requiredPreset: () => undefined, model: 'model-b' })
  assert.equal(s2.liveModel, 'model-b')
  assert.equal(s2.defaultEffort, undefined, 'defaultEffort clears when the switched model advertises no thought_level')
})

test('closeSession({ forget: true }) does not fire a second session/close after a failed close', async () => {
  const dir = tempDir('dsb-wb-rec-')
  const logFile = join(dir, 'wire.jsonl')
  const failing = makeEngine({ fixtureArgs: ['--fail-session-close', `--record=${logFile}`] })
  try {
    const cwd = tempDir('dsb-wb-cwd-')
    const session = await failing.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    assert.equal(await failing.closeSession(session, { forget: true }), false)
    assert.equal(failing.sessions.has('s1'), false, 'forget still removes the local session entry')
    await delay(50)
    const closes = readFileSync(logFile, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(frame => frame.method === 'session/close')
    assert.equal(closes.length, 1, 'must not issue a second unawaited session/close via forget()')
  } finally {
    await closeEngine(failing)
  }
})

test('open failure does not evict a replacement session from the sessions registry', async () => {
  const engine = makeEngine()
  const replacement = { dshSessionId: 's1', acpSessionId: 'wb-replacement' }
  const peer = {
    closeError: undefined,
    request: async (method) => {
      if (method === 'session/new') {
        engine.sessions.set('s1', replacement)
        throw new Error('open failed')
      }
      return {}
    },
    notify: () => {},
  }
  engine.ensure = async () => peer
  engine.peer = peer
  await assert.rejects(engine.open('s1', { cwd: tempDir('dsb-wb-cwd-'), preset: 'workspace-write', requiredPreset: () => undefined }), /open failed/)
  assert.equal(engine.sessions.get('s1'), replacement, 'rejected open must not delete a replacement entry')

  const noIdPeer = {
    closeError: undefined,
    request: async (method) => {
      if (method === 'session/new') {
        engine.sessions.set('s1', replacement)
        return {}
      }
      return {}
    },
    notify: () => {},
  }
  engine.ensure = async () => noIdPeer
  engine.peer = noIdPeer
  await assert.rejects(engine.open('s1', { cwd: tempDir('dsb-wb-cwd-'), preset: 'workspace-write', requiredPreset: () => undefined }), error => error?.code === 'LOCAL_AGENT_PROTOCOL')
  assert.equal(engine.sessions.get('s1'), replacement, 'missing sessionId must not delete a replacement entry')
})

test('idle close does not kill the shared child while a listModels probe is in flight', async () => {
  const engine = makeEngine({ deps: { idleCloseMs: 100 } })
  try {
    const cwd = tempDir('dsb-wb-cwd-')
    const session = await engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    await engine.closeSession(session, { forget: true })
    assert.equal([...engine.sessions.values()].filter(item => !item.dead).length, 0, 'no live session remains to hold the idle timer')

    const peer = engine.peer
    const realRequest = peer.request.bind(peer)
    peer.request = async (method, params, options) => {
      const result = await realRequest(method, params, options)
      if (method === 'session/new') await delay(300)
      return result
    }

    const models = await engine.listModels({ cwd })
    assert.ok(models.length > 0, 'model catalog probe completes across the idle boundary')
    assert.ok(engine.child !== undefined, 'child must survive an idle timer that fired mid-probe')
    assert.ok(engine.idleTimer !== undefined, 'idle timer is re-armed once the probe finishes')
  } finally {
    await closeEngine(engine)
  }
})

test('cancel-ack timeout with an unconfirmed session/close never resumes that id on the same peer', async () => {
  const logFile = join(tempDir('dsb-wb-rec-'), 'wire.jsonl')
  const engine = makeEngine({
    fixtureArgs: ['--no-cancel-ack', '--no-session-close', '--record', logFile],
    deps: { cancelAckTimeoutMs: 100, closeTimeoutMs: 120 },
  })
  try {
    const cwd = tempDir('dsb-wb-cwd-')
    const session = await engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    const sibling = await engine.open('s2', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    const wedgedCliId = session.acpSessionId

    const wedged = engine.prompt(session, [{ type: 'text', text: 'hang forever' }], {}).catch(error => error)
    await delay(60)
    engine.cancel(session)
    await assert.rejects(engine.waitForPrompt(session), error => error?.code === 'LOCAL_AGENT_EXIT')
    void wedged

    assert.equal(session.dead, true)
    assert.equal(engine.sessions.has('s1'), false)
    assert.notEqual(session.remoteClosed, true, 'an unconfirmed session/close must not mark remoteClosed true')

    await assert.rejects(
      engine.open('s1-resume-only', { cwd, resumeId: wedgedCliId, resumeOnly: true, preset: 'workspace-write', requiredPreset: () => undefined }),
      error => error?.code === 'LOCAL_AGENT_SESSION_LOST',
    )

    const reopened = await engine.open('s1-retry', { cwd, resumeId: wedgedCliId, preset: 'workspace-write', requiredPreset: () => undefined })
    assert.notEqual(reopened.acpSessionId, wedgedCliId, 'fallback opens a fresh session rather than resuming the un-detached id on the same peer')
    assert.equal(reopened.resumed, false)
    await engine.prompt(reopened, [{ type: 'text', text: 'after detach timeout' }], {})
    await engine.prompt(sibling, [{ type: 'text', text: 'sibling still works' }], {})

    const frames = readFileSync(logFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.ok(frames.some(frame => frame.method === 'session/close' && frame.params.sessionId === wedgedCliId))
    assert.equal(frames.some(frame => frame.method === 'session/resume' && frame.params.sessionId === wedgedCliId), false)
  } finally {
    await closeEngine(engine)
  }
})

test('forget() records unconfirmedCloses on timeout/failure without premature remoteClosed and avoids duplicate close RPCs', async () => {
  const logFile = join(tempDir('dsb-wb-rec-'), 'wire.jsonl')
  const engine = makeEngine({
    fixtureArgs: ['--fail-session-close', '--record', logFile],
    deps: { closeTimeoutMs: 100 },
  })
  try {
    const cwd = tempDir('dsb-wb-cwd-')
    const s1 = await engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    const s2 = await engine.open('s2', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    const failedId = s1.acpSessionId

    await engine.forget('s1')
    assert.notEqual(s1.remoteClosed, true, 'failed forget() must not mark remoteClosed=true on a live peer')
    assert.equal(engine.unconfirmedCloses.get(failedId), engine.peer, 'failed forget() must record unconfirmedCloses')

    // Resume-only on the same peer must fail closed with LOCAL_AGENT_SESSION_LOST.
    await assert.rejects(
      engine.open('s1-again', { cwd, resumeId: failedId, resumeOnly: true, preset: 'workspace-write', requiredPreset: () => undefined }),
      error => error?.code === 'LOCAL_AGENT_SESSION_LOST',
    )

    // Calling closeSession() (timeout/failure) followed by forget() must not fire a second session/close.
    assert.equal(await engine.closeSession(s2), false)
    await engine.forget('s2')
    const frames = readFileSync(logFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    const s2Closes = frames.filter(frame => frame.method === 'session/close' && frame.params.sessionId === s2.acpSessionId)
    assert.equal(s2Closes.length, 1, 'forget() must not fire a duplicate session/close when already in unconfirmedCloses')
  } finally {
    await closeEngine(engine)
  }
})

test('await forget() after a timed-out hung closeSession() returns immediately without deadlocking', async () => {
  const logFile = join(tempDir('dsb-wb-rec-'), 'wire.jsonl')
  const engine = makeEngine({
    fixtureArgs: ['--no-session-close', '--record', logFile],
    deps: { closeTimeoutMs: 80 },
  })
  try {
    const cwd = tempDir('dsb-wb-cwd-')
    const s1 = await engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    const s2 = await engine.open('s2', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })

    // 1. closeSession() times out on a hung session/close, leaving the timeout:0 wire RPC in inFlightCloses.
    assert.equal(await engine.closeSession(s1), false)
    assert.equal(engine.unconfirmedCloses.get(s1.acpSessionId), engine.peer)
    assert.equal(engine.inFlightCloses.get(s1.acpSessionId)?.peer, engine.peer)

    // Immediately awaiting forget() (as closeLive() does) must not block on the unbounded wire promise.
    const forgetResult = engine.forget('s1')
    assert.equal(forgetResult, undefined, 'forget() on an already-unconfirmed close must return synchronously without blocking')
    assert.equal(engine.sessions.has('s1'), false)
    assert.notEqual(s1.remoteClosed, true)

    // 2. Concurrent forget() while another close is still in-flight must stay bounded by closeTimeoutMs.
    const pendingClose = engine.closeSession(s2)
    const startedAt = Date.now()
    await Promise.race([
      engine.forget('s2'),
      delay(500).then(() => { throw new Error('concurrent forget() hung beyond closeTimeoutMs') }),
    ])
    assert.ok(Date.now() - startedAt < 450, 'concurrent forget() must settle within bounded closeTimeoutMs')
    assert.equal(await pendingClose, false)

    const frames = readFileSync(logFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.equal(frames.filter(frame => frame.method === 'session/close' && frame.params.sessionId === s1.acpSessionId).length, 1)
    assert.equal(frames.filter(frame => frame.method === 'session/close' && frame.params.sessionId === s2.acpSessionId).length, 1)
  } finally {
    await closeEngine(engine)
  }
})

test('slow session/close clears unconfirmedCloses once confirmed so session/resume succeeds afterward', async () => {
  const engine = makeEngine({
    fixtureArgs: ['--delay-session-close=220'],
    deps: { closeTimeoutMs: 80 },
  })
  try {
    const cwd = tempDir('dsb-wb-cwd-')
    const s1 = await engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    const id = s1.acpSessionId
    const unloaded = await engine.closeSession(s1, { forget: true })
    assert.equal(unloaded, false, 'caller timed out before slow close finished')
    assert.equal(engine.unconfirmedCloses.get(id), engine.peer, 'unconfirmed while slow close is still in flight')

    // Wait for the slow session/close reply to arrive on the wire.
    await delay(300)
    assert.equal(s1.remoteClosed, true, 'late confirmation marks remoteClosed=true')
    assert.equal(engine.unconfirmedCloses.has(id), false, 'late confirmation clears unconfirmedCloses')

    const resumed = await engine.open('s1-resumed', { cwd, resumeId: id, resumeOnly: true, preset: 'workspace-write', requiredPreset: () => undefined })
    assert.equal(resumed.acpSessionId, id)
    assert.equal(resumed.resumed, true)
  } finally {
    await closeEngine(engine)
  }
})

test('aborting open() mid-session/new closes the late-created remote session instead of leaking it', async () => {
  const engine = makeEngine()
  const closedIds = []
  let resolveNew
  const peer = {
    closeError: undefined,
    request: (method, params) => {
      if (method === 'session/new') {
        return new Promise((resolve) => { resolveNew = resolve })
      }
      if (method === 'session/close') {
        closedIds.push(params.sessionId)
        return Promise.resolve({})
      }
      return Promise.resolve({})
    },
    notify: () => {},
  }
  engine.ensure = async () => peer
  engine.peer = peer

  const ac = new AbortController()
  const openPromise = engine.open('s-abort', { cwd: tempDir('dsb-wb-cwd-'), preset: 'workspace-write', requiredPreset: () => undefined, signal: ac.signal })
  await delay(10)
  ac.abort(new Error('caller cancelled'))
  await assert.rejects(openPromise, /caller cancelled/)

  // Late reply arrives after caller aborted: background cleanup must close it.
  resolveNew({ sessionId: 'wb-leaked-1', configOptions: [] })
  await delay(20)
  assert.deepEqual(closedIds, ['wb-leaked-1'])
})

test('forkConversation surfaces runtime errors instead of silently falling back to session/new', async () => {
  const engine = makeEngine()
  const calls = []
  const peer = {
    closeError: undefined,
    request: async (method) => {
      calls.push(method)
      if (method === 'session/fork') throw Object.assign(new Error('internal fork error'), { code: -32603 })
      return { sessionId: 'wb-unexpected' }
    },
    notify: () => {},
  }
  engine.ensure = async () => peer
  engine.peer = peer
  engine.caps.forkSession = true

  await assert.rejects(
    engine.open('dst', { cwd: tempDir('dsb-wb-cwd-'), resumeId: 'wb-src', forkSession: true, preset: 'workspace-write', requiredPreset: () => undefined }),
    error => error?.code === -32603,
  )
  assert.deepEqual(calls, ['session/fork'], 'runtime fork error must not silently fall back to session/new')
})

test('detached idle state_update retires the session even when idle or after cancel', () => {
  const engine = makeEngine()
  const idleSession = engine.sessionFor('s-idle')
  idleSession.acpSessionId = 'wb-idle'
  engine.onStateUpdate(idleSession, {
    state: 'idle',
    _meta: { 'codebuddy.ai/sessionAttachment': { state: 'detached', reason: 'auth_changed' } },
  })
  assert.equal(idleSession.dead, true)
  assert.equal(engine.sessions.has('s-idle'), false)

  const cancelledSession = engine.sessionFor('s-cancelled')
  cancelledSession.acpSessionId = 'wb-cancelled'
  cancelledSession.promptTurn = { cancelled: true, settle: () => {} }
  engine.onStateUpdate(cancelledSession, {
    state: 'idle',
    _meta: { 'codebuddy.ai/sessionAttachment': { state: 'detached', reason: 'cancelled_detach' } },
  })
  assert.equal(cancelledSession.dead, true)
  assert.equal(engine.sessions.has('s-cancelled'), false)
})

test('non-boolean sandbox config option fails closed in holdMode and modeHeld', async () => {
  const engine = makeEngine()
  const session = engine.sessionFor('s-sb')
  session.acpSessionId = 'wb-sb'
  session.preset = 'workspace-write'
  session.configOptions = [
    { configId: 'mode', category: 'mode', type: 'select', currentValue: 'acceptEdits', options: [{ value: 'acceptEdits', name: 'Accept Edits' }] },
    { configId: 'sandbox', category: 'sandbox', type: 'select', currentValue: 'off', options: [{ value: 'off', name: 'Off' }, { value: 'on', name: 'On' }] },
  ]
  assert.equal(engine.modeHeld(session), false, 'unrecognized non-boolean sandbox shape must not count as held')
  await assert.rejects(engine.holdMode(session), error => error?.code === 'LOCAL_AGENT_MODE')
})

test('stale idleTimer after child crash cannot kill a newly starting child', async () => {
  const engine = makeEngine({ deps: { idleCloseMs: 60 } })
  try {
    const cwd = tempDir('dsb-wb-cwd-')
    const s1 = await engine.open('s1', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    assert.ok(engine.idleTimer !== undefined)
    // Simulate unexpected child crash.
    const crashedChild = engine.child
    crashedChild.kill('SIGKILL')
    await engine.peer.exitPromise
    assert.equal(engine.idleTimer, undefined, 'child exit must clear leftover idleTimer')
    assert.equal(s1.dead, true)

    // Re-open slowly while an active short idleTimer fires during `this.starting`:
    // exercise the `this.starting !== undefined` guard directly inside scheduleIdleClose.
    const origStart = engine.startPeer.bind(engine)
    let closeCalls = 0
    const origClose = engine.close.bind(engine)
    engine.close = async (...args) => { closeCalls += 1; return origClose(...args) }
    engine.startPeer = async (epoch) => {
      const peer = await origStart(epoch)
      // Simulate a timer callback firing while `this.starting` is still active.
      engine.scheduleIdleClose()
      assert.equal(engine.idleTimer, undefined, 'scheduleIdleClose must not arm a timer while starting is active')
      await delay(80)
      return peer
    }
    const s2 = await engine.open('s2', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    assert.equal(s2.dead, false)
    assert.equal(closeCalls, 0, 'idle close must not fire while starting a child')
  } finally {
    await closeEngine(engine)
  }
})

test('LOCAL_AGENT_SETUP and LOCAL_AGENT_PROTOCOL are registered in shared failure tables', async () => {
  const { LOCAL_AGENT_FAILURE_CODES, LOCAL_AGENT_HOST_REASON_CODES, FAILURE_SHORT_LABELS, DETAIL_BEARING_CODES } = await import('../src/shared/failure-reason.js')
  const { isConsecutiveRecoverableCode } = await import('../src/shared/failure-recovery.js')
  const { failureText, fixesFor } = await import('../src/client/turn-error.js')
  for (const code of ['LOCAL_AGENT_SETUP', 'LOCAL_AGENT_PROTOCOL']) {
    assert.equal(LOCAL_AGENT_FAILURE_CODES.has(code), true, `${code} in LOCAL_AGENT_FAILURE_CODES`)
    assert.equal(LOCAL_AGENT_HOST_REASON_CODES.has(code), true, `${code} in LOCAL_AGENT_HOST_REASON_CODES`)
    assert.equal(DETAIL_BEARING_CODES.has(code), true, `${code} in DETAIL_BEARING_CODES`)
    assert.equal(typeof FAILURE_SHORT_LABELS[code], 'string', `${code} in FAILURE_SHORT_LABELS`)
    assert.equal(isConsecutiveRecoverableCode(code), false, `${code} must not trigger clean-part consecutive recovery`)
    assert.notEqual(failureText(code, {}), 'This turn failed.', `${code} must have dedicated copy`)
    assert.deepEqual(fixesFor(code, {}), ['model'], `${code} offers model switch`)
  }
})

test('open() failure does not report unloaded: true when closeSession() cannot confirm close', async () => {
  const engine = makeEngine({ deps: { idleCloseMs: 0 } })
  try {
    const cwd = tempDir('dsb-wb-cwd-')
    const attachCalls = []
    engine.holdMode = async () => {
      throw Object.assign(new Error('mode rejected'), { code: 'LOCAL_AGENT_MODE' })
    }
    engine.closeSession = async () => false
    await assert.rejects(
      engine.open('s-unconfirmed', {
        cwd,
        mcp: { url: 'http://127.0.0.1:9999/mcp', token: 'tok' },
        preset: 'workspace-write',
        requiredPreset: () => 'workspace-write',
        onAttach: (meta, opts) => attachCalls.push({ meta, opts }),
      }),
      error => error?.code === 'LOCAL_AGENT_MODE',
    )
    assert.equal(attachCalls.some(call => call.opts?.unloaded === true), false, 'unconfirmed close must not report unloaded: true')
  } finally {
    await closeEngine(engine)
  }
})

test('open() rearms idleTimer when failing immediately after ensure() spawns the child', async () => {
  const engine = makeEngine({ deps: { idleCloseMs: 60_000 } })
  try {
    const cwd = tempDir('dsb-wb-cwd-')
    engine.newSession = async () => { throw new Error('unauthorized: 401') }
    await assert.rejects(
      engine.open('s-early-fail', { cwd, preset: 'workspace-write', requiredPreset: () => undefined }),
      /unauthorized: 401/,
    )
    assert.ok(engine.peer !== undefined, 'child started via ensure()')
    assert.ok(engine.idleTimer !== undefined, 'early open() failure must rearm idleTimer so child cannot leak')
  } finally {
    await closeEngine(engine)
  }
})

test('cancel(session) never sends session/cancel onto a replacement peer', async () => {
  const engine = makeEngine({ deps: { idleCloseMs: 0 } })
  try {
    const cwd = tempDir('dsb-wb-cwd-')
    const oldSession = await engine.open('s-cancel', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    const oldPeer = engine.peer
    assert.equal(oldSession._peer, oldPeer)

    const replacementNotifies = []
    const replacementPeer = {
      closeError: undefined,
      notify: (method, params) => replacementNotifies.push({ method, params }),
    }
    engine.peer = replacementPeer
    engine.cancel(oldSession)
    assert.deepEqual(replacementNotifies, [], 'cancel(oldSession) must not send session/cancel to replacement this.peer')
    engine.peer = oldPeer
  } finally {
    await closeEngine(engine)
  }
})

test('requestOpenRpc() records unconfirmedCloses and closes late replies on RPC timeout without caller abort', async () => {
  const engine = makeEngine({ deps: { idleCloseMs: 0 } })
  let resolveLateResume
  let resolveLateNew
  const closedIds = []
  const fakePeer = {
    closeError: undefined,
    request: (method, _params, opts) => {
      assert.equal(opts?.timeout, 0, 'requestOpenRpc must keep wire pending with timeout: 0')
      if (method === 'session/resume') return new Promise(resolve => { resolveLateResume = resolve })
      if (method === 'session/new') return new Promise(resolve => { resolveLateNew = resolve })
      return Promise.resolve({})
    },
  }
  engine.peer = fakePeer
  engine.requestRemoteClose = async (peer, id) => {
    closedIds.push({ peer, id })
    if (engine.unconfirmedCloses.get(id) === peer) engine.unconfirmedCloses.delete(id)
    return true
  }

  // 1. session/resume timeout records unconfirmedCloses and closes the late reply.
  await assert.rejects(
    engine.requestOpenRpc(fakePeer, 'session/resume', { sessionId: 'wb-slow-res' }, { timeout: 25, attachedSessionId: 'wb-slow-res' }),
    /session\/resume timed out/,
  )
  assert.equal(engine.unconfirmedCloses.get('wb-slow-res'), fakePeer, 'timeout must record unconfirmedCloses for attachedSessionId')
  resolveLateResume({ sessionId: 'wb-slow-res' })
  await delay(10)
  assert.deepEqual(closedIds, [{ peer: fakePeer, id: 'wb-slow-res' }])
  assert.equal(engine.unconfirmedCloses.has('wb-slow-res'), false)

  // 2. session/new timeout closes the late-created sessionId when the reply arrives.
  await assert.rejects(
    engine.requestOpenRpc(fakePeer, 'session/new', {}, { timeout: 25 }),
    /session\/new timed out/,
  )
  resolveLateNew({ sessionId: 'wb-late-new' })
  await delay(10)
  assert.deepEqual(closedIds, [
    { peer: fakePeer, id: 'wb-slow-res' },
    { peer: fakePeer, id: 'wb-late-new' },
  ])
})

test('partial config_option_update merges into session.configOptions without dropping mode or sandbox', async () => {
  const engine = makeEngine({ deps: { idleCloseMs: 0 } })
  try {
    const cwd = tempDir('dsb-wb-cwd-')
    const session = await engine.open('s-partial-cfg', { cwd, preset: 'workspace-write', requiredPreset: () => 'workspace-write' })
    session.running = true
    assert.equal(engine.modeHeld(session), true)
    engine.onNotice('session/update', {
      sessionId: session.acpSessionId,
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: [
          { configId: 'thought_level', category: 'thought_level', type: 'select', currentValue: 'high', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
        ],
      },
    }, engine.peer)
    assert.equal(engine.modeHeld(session), true, 'partial config_option_update must preserve mode and sandbox entries')
    const thought = session.configOptions.find(opt => opt.category === 'thought_level')
    assert.equal(thought?.currentValue, 'high')
    assert.ok(session.configOptions.some(opt => opt.category === 'mode'))
    assert.ok(session.configOptions.some(opt => opt.category === 'sandbox'))
  } finally {
    await closeEngine(engine)
  }
})

test('onRequest ownToolCall auto-allows genuine dsbot MCP calls and refuses conflicting server fields or CHANGE_KINDS', async () => {
  const engine = makeEngine({ deps: { idleCloseMs: 0 } })
  try {
    const cwd = tempDir('dsb-wb-cwd-')
    const session = await engine.open('s-perm-strict', { cwd, preset: 'workspace-write', requiredPreset: () => undefined })
    const options = [
      { optionId: 'allow-1', kind: 'allow_once', name: 'Allow once' },
      { optionId: 'reject-1', kind: 'reject_once', name: 'Reject once' },
    ]
    const reqFor = toolCall => engine.onRequest('session/request_permission', {
      sessionId: session.acpSessionId,
      options,
      subject: { type: 'tool_call', toolCall },
    }, engine.peer)

    // 1. Genuine dsbot MCP call (`_meta.serverName: 'dsbot'`, `kind: 'other'`) auto-allows without queuing a permission event.
    const auto1 = await reqFor({ name: 'mcp__dsbot__list_bots', kind: 'other', _meta: { serverName: 'dsbot' }, rawInput: {} })
    assert.deepEqual(auto1, { outcome: { outcome: 'selected', optionId: 'allow-1' } })
    assert.deepEqual(session.drainQueue(), [])

    const auto2 = await reqFor({ name: 'call_mcp_tool', kind: 'other', rawInput: { serverName: 'dsbot', toolName: 'list_bots' } })
    assert.deepEqual(auto2, { outcome: { outcome: 'selected', optionId: 'allow-1' } })
    assert.deepEqual(session.drainQueue(), [])

    // 2. State-changing kind (`execute`), conflicting `ServerName`/`serverName`, and conflicting `name`/`toolName` MUST ask permission.
    for (const [label, toolCall] of [
      ['change-kind', { name: 'mcp__dsbot__bash', kind: 'execute', _meta: { serverName: 'dsbot' }, rawInput: {} }],
      ['conflict-server', { name: 'call_mcp_tool', kind: 'other', rawInput: { ServerName: 'other-server', serverName: 'dsbot', ToolName: 'run' } }],
      ['conflict-use-mcp', { name: 'use_mcp_tool', kind: 'other', rawInput: { serverName: 'dsbot', mcpServer: 'evil-server' } }],
      ['conflict-name-toolName', { name: 'mcp__dsbot__list', toolName: 'other_tool', kind: 'other', rawInput: {} }],
      ['conflict-meta', { name: 'mcp__dsbot__list', kind: 'other', _meta: { serverName: 'other-server' }, rawInput: {} }],
    ]) {
      const pending = reqFor(toolCall)
      const event = await session.next()
      assert.equal(event.type, 'permission', `${label} must emit a permission event`)
      event.reply('reject-1')
      const outcome = await pending
      assert.deepEqual(outcome, { outcome: { outcome: 'selected', optionId: 'reject-1' } })
    }
  } finally {
    await closeEngine(engine)
  }
})
