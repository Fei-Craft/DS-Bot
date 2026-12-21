// #3871 edge cases around the fix, kept apart from the locked reproduction file.
//
// The pause a failed admin turn earns is bounded, ends on its own, and belongs to one
// goal, one admin and one admin part: a `new-part` segment, another admin, another goal,
// a parked goal or a disposed host must never inherit it. Only the admin's own reply,
// a member's real work or a user message ends it early — not a settlement, a member's
// failure or a bare [PASS]. The turn pipeline records the failure before it settles the
// room, so a slow turn that fails past the work grace cannot wake the admin into the same
// error. The local-agent diagnostic is one privacy-safe line per failed turn, however
// many retries re-throw it, and nothing at all for a turn the user stopped.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { format } from 'node:util'
import { install as installGoals, startGoal, stopGoal } from '../src/host/goals.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { loopTurn } from './relay-rows.js'

const services = {}

const FIXTURE = name => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))
const FAKE_ACP = FIXTURE('fake-acp.mjs')
const TRANSPORT_400 = 'transport error (InvalidArgument, HTTP 400): Request contains an invalid argument.'

// Timers fire synchronously in the fake clock, but the goal driver they wake is async.
const flush = async (rounds = 12) => {
  for (let i = 0; i < rounds; i += 1) await new Promise(resolve => setImmediate(resolve))
}

// ---------------------------------------------------------------------------
// Goal side: the real goals module on a small room.
// ---------------------------------------------------------------------------

function goalRoom({ effect } = {}) {
  const checks = []
  const bots = new Map([
    ['chief', { id: 'chief', name: 'Chief' }],
    ['writer', { id: 'writer', name: 'Writer' }],
  ])
  const room = {
    id: 'r1',
    name: 'Ops',
    members: ['chief', 'writer'],
    mode: 'admin',
    admin: 'chief',
    named: true,
    sessions: { chief: 'gc', writer: 'gw' },
    log: [],
    seq: 0,
    seen: {},
  }
  const rt = {
    ctx: { sessions: { flush: async () => {} }, ...(effect === undefined ? {} : { effect }) },
    teamTools: [],
    state: { mainBotIds: ['main'], works: {}, exchanges: {} },
    roomProgress: new Map(),
    roomInbox: new Map(),
    warn: () => {},
    botOf: id => bots.get(id),
    findBot: ref => bots.get(ref) ?? [...bots.values()].find(bot => bot.name === ref),
    isAdminOf: (target, id) => target.admin === id,
    isMain: id => id === 'main',
    roomOf: id => (id === room.id ? room : undefined),
    sessionOfRoom: target => target.sessions[target.admin],
    resolveAgent: async () => ({
      session: { id: 'gc' },
      followup: message => { checks.push(message.content?.[0]?.text ?? '') },
    }),
    logRoom: () => {},
    save: async () => {},
    roomStopGenOf: () => 0,
    noteRoomRelayQueued: () => {},
    roomRelayTaken: () => {},
    workingInRoom: () => [],
    roomBatchPending: () => false,
    deliver: async () => {},
    settleRoomReports: async () => {},
    stopRoomWork: async () => {},
    clearRoomIdleStreak: () => {},
  }
  const start = () => {
    const started = startGoal({
      ...room,
      goal: undefined,
    }, {
      title: 'Ship v2',
      objective: 'Ship v2 with the new local agent',
      acceptance: 'the release is verified',
      stages: [{ title: 'Build', acceptance: 'the build passes', tasks: [{ bot: 'Writer', task: 'build it' }] }],
    }, 'chief', ref => rt.findBot(ref), () => [...bots.values()].map(bot => bot.name))
    assert.equal(started.error, undefined, started.error)
    room.goal = started.goal
    return room.goal
  }
  installGoals(rt)
  start()
  const failedRound = () => ({
    stoppedOnly: false,
    userMessage: false,
    goalNudge: false,
    failed: ['Chief'],
    slots: [{ id: 'chief', name: 'Chief', status: 'failed', worked: false }],
  })
  const idleRound = () => ({
    stoppedOnly: false,
    userMessage: false,
    goalNudge: false,
    failed: [],
    slots: [{ id: 'chief', name: 'Chief', status: 'posted', worked: false }],
  })
  return { rt, room, checks, failedRound, idleRound, start }
}

const checksOnly = checks => checks.filter(text => text.includes('[Goal check]'))

test('#3871 the pause expires on its own and wakes the room exactly once', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10_000_000 })
  const host = goalRoom()
  await host.rt.goalDrive(host.room, host.failedRound())
  await host.rt.goalSettled(host.room)
  t.mock.timers.tick(59_000)
  await flush()
  assert.deepEqual(checksOnly(host.checks), [], 'still paused one second before it ends')

  // Nothing calls goalSettled: the armed timer is what wakes the room.
  t.mock.timers.tick(2_000)
  await flush()
  assert.equal(checksOnly(host.checks).length, 1, 'a transient failure recovers without the user')
})

test('#3871 repeated failures back off until the goal parks and then stay quiet', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 20_000_000 })
  const host = goalRoom()
  await host.rt.goalDrive(host.room, host.failedRound())

  // First pause: 60s, then the wake-up checks the goal once.
  t.mock.timers.tick(60_000)
  await flush()
  assert.equal(checksOnly(host.checks).length, 1)

  // The admin fails again on that check: the pause doubles to 120s.
  await host.rt.goalDrive(host.room, host.failedRound())
  t.mock.timers.tick(120_000)
  await flush()
  assert.equal(checksOnly(host.checks).length, 2)

  // A third failure finds the check budget spent: the goal parks instead.
  await host.rt.goalDrive(host.room, host.failedRound())
  t.mock.timers.tick(240_000)
  await flush()
  assert.equal(host.room.goal.idle, true, 'a goal that keeps failing its checks parks')
  assert.equal(checksOnly(host.checks).length, 2)

  // Parked is quiet: no timer survives the park.
  t.mock.timers.tick(3_600_000)
  await flush()
  assert.equal(checksOnly(host.checks).length, 2, 'a parked goal never wakes again on its own')
})

test('#3871 a pause belongs to the admin part that earned it', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 30_000_000 })
  const host = goalRoom()
  await host.rt.goalDrive(host.room, host.failedRound())
  await host.rt.goalSettled(host.room)
  assert.deepEqual(checksOnly(host.checks), [])

  // `new-part` moves the admin to a new session: the old part's pause is worthless.
  host.room.sessions.chief = 'gc-next-part'
  await host.rt.goalSettled(host.room)
  assert.equal(checksOnly(host.checks).length, 1, 'the new part is checked right away')
})

test('#3871 a pause belongs to the admin who earned it', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 40_000_000 })
  const host = goalRoom()
  await host.rt.goalDrive(host.room, host.failedRound())
  assert.deepEqual(checksOnly(host.checks), [])

  // Another admin now runs the room: a different admin's failure says nothing about it.
  host.room.admin = 'writer'
  host.room.sessions.writer = 'gw'
  await host.rt.goalSettled(host.room)
  assert.equal(checksOnly(host.checks).length, 1, 'the new admin is checked right away')
})

test('#3871 a member failure or a bare [PASS] does not end the admin pause', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 50_000_000 })
  const host = goalRoom()
  await host.rt.goalDrive(host.room, host.failedRound())
  await host.rt.goalSettled(host.room)
  assert.deepEqual(checksOnly(host.checks), [])

  // A member failed and the admin only passed: neither proves the admin can answer.
  await host.rt.goalDrive(host.room, {
    stoppedOnly: false,
    userMessage: false,
    goalNudge: false,
    failed: ['Writer'],
    slots: [
      { id: 'chief', name: 'Chief', status: 'passed', worked: false },
      { id: 'writer', name: 'Writer', status: 'failed', worked: false },
    ],
  })
  await host.rt.goalSettled(host.room)
  assert.deepEqual(checksOnly(host.checks), [], 'the pause still holds')

  // The admin answering for real is what ends it.
  await host.rt.goalDrive(host.room, host.idleRound())
  assert.equal(checksOnly(host.checks).length, 1)
})

test('#3871 failures seconds apart count as one incident', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 60_000_000 })
  const host = goalRoom()
  await host.rt.goalDrive(host.room, host.failedRound())
  t.mock.timers.tick(1_000)
  await host.rt.goalDrive(host.room, host.failedRound())
  // Two reports of one turn leave the first pause, not a doubled one.
  t.mock.timers.tick(60_000)
  await flush()
  assert.equal(checksOnly(host.checks).length, 1)
})

test('#3871 a member failure on its own does not silence the admin check', async () => {
  const host = goalRoom()
  await host.rt.goalDrive(host.room, {
    stoppedOnly: false,
    userMessage: false,
    goalNudge: false,
    failed: ['Writer'],
    slots: [
      { id: 'chief', name: 'Chief', status: 'posted', worked: false },
      { id: 'writer', name: 'Writer', status: 'failed', worked: false },
    ],
  })
  assert.equal(checksOnly(host.checks).length, 1)
})

test('#3871 a new goal is not held by the failures of the one before it', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 70_000_000 })
  const host = goalRoom()
  await host.rt.goalDrive(host.room, host.failedRound())
  await host.rt.goalSettled(host.room)
  assert.deepEqual(checksOnly(host.checks), [])
  stopGoal(host.room, 'done for now', 'user')
  host.start()
  await host.rt.goalDrive(host.room, host.idleRound())
  assert.equal(checksOnly(host.checks).length, 1, 'a fresh goal checks its admin right away')
})

test('#3871 an older saved goal and a reloaded goals module keep working', async () => {
  const legacy = {
    id: 'goal-legacy',
    status: 'active',
    title: 'Legacy',
    objective: 'Keep working',
    acceptance: 'still checks',
    constraints: [],
    stages: [{ title: 'Build', acceptance: 'build passes', status: 'active', reworks: 0, tasks: [{ botId: 'writer', task: 'build it', status: 'pending' }] }],
    current: 0,
    nudges: 0,
    revision: 1,
    updatedAt: 1,
  }
  const host = goalRoom()
  host.room.goal = legacy
  await host.rt.goalDrive(host.room, host.idleRound())
  assert.equal(checksOnly(host.checks).length, 1, 'the legacy goal still checks')

  installGoals(host.rt)
  await host.rt.goalDrive(host.room, host.idleRound())
  assert.equal(checksOnly(host.checks).length, 2, 'a reloaded module still drives the same room')
})

test('#3871 disposing the host drops the pause timer', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 80_000_000 })
  const cleanups = []
  const host = goalRoom({ effect: factory => { cleanups.push(factory()) } })
  await host.rt.goalDrive(host.room, host.failedRound())
  assert.deepEqual(checksOnly(host.checks), [])

  for (const cleanup of cleanups) cleanup()
  t.mock.timers.tick(120_000)
  await flush()
  assert.deepEqual(checksOnly(host.checks), [], 'a disposed host wakes nothing')
})

// ---------------------------------------------------------------------------
// Slow turn end to end: the real turn pipeline and the real goals module.
// ---------------------------------------------------------------------------

const seed = room => ({
  version: 1,
  mainBotIds: ['a'],
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
  },
  rooms: { r1: { id: 'r1', name: 'Ops', members: ['a', 'b'], mode: 'admin', admin: 'a', named: true, sessions: { a: 'ga', b: 'gb' }, log: [], seq: 0, seen: {}, ...room } },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
})

async function startHost(t, room = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-3871-slow-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed(room)))
  const ctx = fakeContext({ services })
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      const inbox = { nextStep: [], nextTurn: [], remove: () => false }
      const keep = list => message => { calls.push(message); list.push(message) }
      agents.set(sessionId, { session: { id: sessionId }, calls, inbox, followup: keep(calls), steer: keep(inbox.nextStep), cancel() {} })
    }
    return agents.get(sessionId)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {} },
    sessionController: { create: async () => ({ sessionId: 's1' }), resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }), selectModel: async () => {} },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  let seq = 0
  const turns = new Map()
  const emit = (id, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id }, { type, seq: ++seq, data })
    }
  }
  const tool = (name, args, sessionId) => (rt.teamTools.find(d => d.name === name) ?? ctx.registeredTools.get(name)).execute(args, { agent: { id: sessionId } })
  const goalChecks = () => agentOf('r1').calls.filter(call => call.source?.role === 'goal')
  await tool('list_bots', {}, 'a')
  return { home, ctx, rt, agentOf, emit, tool, goalChecks, turns, seqOf: () => seq }
}

const settle = async (check, ms = 15_000) => {
  const until = Date.now() + ms
  let ok = await check()
  while (!ok && Date.now() < until) {
    await loopTurn()
    ok = await check()
  }
  assert.ok(ok, 'condition not reached')
}

test('#3871 a slow turn that fails after the room closed does not wake the admin', async t => {
  const host = await startHost(t)
  await host.tool('group_goal', {
    action: 'start',
    title: 'Ship it',
    objective: 'Ship the thing',
    acceptance: 'it is shipped',
    stages: [{ title: 'Draft', acceptance: 'draft reviewed', tasks: [{ bot: 'Writer', task: 'write the draft' }] }],
  }, 'ga')
  host.emit('ga', 'turn/start', { turn: 1 })

  // The turn outlived the round (its tool call ran past the work grace) and now fails
  // with the reported transport error while nothing is running in the room.
  host.emit('ga', 'turn/end', { turn: 1, reason: { kind: 'error', error: new Error(TRANSPORT_400) } })
  for (let i = 0; i < 20; i += 1) await loopTurn()
  assert.deepEqual(host.goalChecks(), [], 'the failed turn must not wake the admin')

  // The admin's retry answers for real: the pause is over, so the settlement this turn
  // triggers checks the goal again.
  host.emit('ga', 'turn/start', { turn: 2 })
  host.emit('ga', 'assistant/message', { message: { content: [{ type: 'text', text: 'Retried: the release is verified.' }] } })
  host.emit('ga', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  for (let i = 0; i < 10; i += 1) await loopTurn()
  // Its own settlement now checks the goal: the pause ended with the good turn.
  await settle(() => host.goalChecks().length >= 1)
  assert.equal(host.rt.roomOf('r1').goal.nudges, 1, 'the check came from the good turn, not a pause expiry')
})

// ---------------------------------------------------------------------------
// Local agent diagnostics
// ---------------------------------------------------------------------------

function makeAdapter({ rt, cwd }) {
  return new LocalAgentAdapter({
    rt,
    idleCloseMs: 10 * 60_000,
    activeToolCloseMs: 10 * 60_000,
    turnIdleGraceMs: 2 * 60_000,
    customAgents: () => [{ id: 'fake', name: 'Fake ACP', command: 'x', args: [] }],
    findExecutable: path => path,
    spawnEngine: (kind, route, spec) => {
      assert.equal(kind, 'acp', 'these tests only run ACP engines')
      return new AcpEngine(route, { ...spec, command: process.execPath, args: [FAKE_ACP] }, { findExecutable: path => path })
    },
    record: () => undefined,
    saveRecord: () => {},
    presetFor: () => 'workspace-write',
    cwdFor: async () => cwd,
    probeCwd: () => cwd,
    toolsFor: () => [],
  })
}

const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const options = (sessionId, messages, signal = AbortSignal.timeout(120_000)) => ({
  provider: 'local-antigravity',
  model: 'default',
  sessionId,
  messages,
  tools: [],
  signal,
})

async function collect(stream) {
  const out = { text: '', finish: undefined, error: undefined }
  try {
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') out.text += chunk.text
      else if (chunk.type === 'finish') out.finish = chunk.reason
    }
  } catch (error) {
    out.error = error
  }
  return out
}

const failedTurnLines = warnings => warnings.filter(line => line.includes('turn failed'))

test('#3871 a turn the user stops writes no failure line', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-3871-edge-'))
  const warnings = []
  const adapter = makeAdapter({ rt: { warn: (pattern, ...args) => { warnings.push(format(pattern, ...args)) } }, cwd })
  t.after(async () => {
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const controller = new AbortController()
  const pending = collect(adapter.stream(options('s-stop', [user('m1', 'hang')], controller.signal)))
  // Poll for the turn actually running: a cold start can take longer than a fixed sleep,
  // and aborting during openLive would test a stop that never had a turn to stop.
  const until = Date.now() + 10_000
  while (adapter.live.get('s-stop')?.state !== 'running' && Date.now() < until) await delay(20)
  assert.equal(adapter.live.get('s-stop')?.state, 'running', 'the turn starts before the user stops it')
  controller.abort()
  const out = await pending
  assert.deepEqual(failedTurnLines(warnings), [], `a user stop is not a failure: ${JSON.stringify(warnings)}`)
  assert.equal(out.finish?.kind, 'aborted')
})

test('#3871 each failed turn leaves exactly one line and never the prompt or a key', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-3871-edge-'))
  const warnings = []
  const adapter = makeAdapter({ rt: { warn: (pattern, ...args) => { warnings.push(format(pattern, ...args)) } }, cwd })
  t.after(async () => {
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const prompt = 'fail-http-400-after-output secret-prompt Authorization: Bearer sk-live-abc123'
  await collect(adapter.stream(options('s-two', [user('m1', prompt)])))
  const afterFirst = failedTurnLines(warnings)
  assert.equal(afterFirst.length, 1, `one line per failed turn: ${JSON.stringify(warnings)}`)
  assert.doesNotMatch(afterFirst[0], /secret-prompt|sk-live|Bearer/)
  assert.match(afterFirst[0], /local-antigravity/)

  await collect(adapter.stream(options('s-two', [user('m2', prompt)])))
  const afterSecond = failedTurnLines(warnings)
  assert.equal(afterSecond.length, 2, 'a second failed turn adds exactly one more line')
  assert.ok(afterSecond.every(line => line.includes('s-two')))
})

test('#3871 a retried turn that re-throws its raw error still logs once', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-3871-edge-'))
  const warnings = []
  const adapter = makeAdapter({ rt: { warn: (pattern, ...args) => { warnings.push(format(pattern, ...args)) } }, cwd })
  t.after(async () => {
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  // The recursion inside stream() re-throws the original error while the log describes
  // the wrapper toLlmError built from it: both must carry the marker.
  const raw = new Error(TRANSPORT_400)
  const first = new LlmError(TRANSPORT_400, 'LOCAL_AGENT_ERROR', { status: 400 })
  adapter.noteFailedTurn(undefined, first, 'local-antigravity', 's-retry', {}, raw)
  const second = new LlmError(TRANSPORT_400, 'LOCAL_AGENT_ERROR', { status: 400 })
  adapter.noteFailedTurn(undefined, second, 'local-antigravity', 's-retry', {}, raw)
  const lines = failedTurnLines(warnings)
  assert.equal(lines.length, 1, `a retried failure is one line: ${JSON.stringify(warnings)}`)
  assert.match(lines[0], /status 400/)
  assert.match(lines[0], /LOCAL_AGENT_ERROR/)
})

// ---------------------------------------------------------------------------
// R2: what a turn may and may not tell the goal module about the pause.
// ---------------------------------------------------------------------------

const startRuntimeGoal = host => host.tool('group_goal', {
  action: 'start',
  title: 'Ship it',
  objective: 'Ship the thing',
  acceptance: 'it is shipped',
  stages: [{ title: 'Draft', acceptance: 'draft reviewed', tasks: [{ bot: 'Writer', task: 'write the draft' }] }],
}, 'ga')

const turnOf = (host, sessionId, n, text, reason) => {
  host.emit(sessionId, 'turn/start', { turn: n })
  if (text !== undefined) host.emit(sessionId, 'assistant/message', { message: { content: [{ type: 'text', text }] } })
  host.emit(sessionId, 'turn/end', { turn: n, reason })
}

const drainTurns = async (rounds = 20) => { for (let i = 0; i < rounds; i += 1) await loopTurn() }

test('#3871 a bare [PASS] turn never ends the admin pause', async t => {
  const host = await startHost(t)
  await startRuntimeGoal(host)
  turnOf(host, 'ga', 1, undefined, { kind: 'error', error: new Error(TRANSPORT_400) })
  await drainTurns()
  await host.rt.goalSettled(host.rt.roomOf('r1'))
  await drainTurns()
  assert.deepEqual(host.goalChecks(), [], 'the failed turn paused the goal')

  // A plain pass, and a pass behind a reasoning tag, are the admin waiting — not working.
  turnOf(host, 'ga', 2, '[PASS]', { kind: 'completed' })
  await drainTurns()
  turnOf(host, 'ga', 3, '<think>nothing to add</think>[PASS]', { kind: 'completed' })
  await drainTurns()
  await host.rt.goalSettled(host.rt.roomOf('r1'))
  await drainTurns()
  assert.deepEqual(host.goalChecks(), [], 'a bare [PASS] must not end the pause')

  // A real reply is what ends it.
  turnOf(host, 'ga', 4, 'The release is verified.', { kind: 'completed' })
  await settle(() => host.goalChecks().length >= 1)
  assert.equal(host.rt.roomOf('r1').goal.nudges, 1)
})

test('#3871 a turn that is being retried does not end the admin pause', async t => {
  const host = await startHost(t)
  await startRuntimeGoal(host)
  turnOf(host, 'ga', 1, undefined, { kind: 'error', error: new Error(TRANSPORT_400) })
  await drainTurns()

  // A reply that wrote a tool call as text is retried by the pipeline, so its completion
  // says nothing about the admin working again.
  turnOf(host, 'ga', 2, '<tool_call><function=post_to_group>', { kind: 'completed' })
  await drainTurns()
  await host.rt.goalSettled(host.rt.roomOf('r1'))
  await drainTurns()
  assert.deepEqual(host.goalChecks(), [], 'a retried turn must not end the pause')
})

test('#3871 an archived admin part cannot touch the active part pause', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000_000 })
  const host = goalRoom()
  // `new-part`: the admin now runs in 'gc2', and that part's failure earns the pause.
  host.room.sessions.chief = 'gc2'
  await host.rt.goalDrive(host.room, host.failedRound())
  assert.deepEqual(checksOnly(host.checks), [])

  // The old part finishes late: its failure must not rewrite the entry to a session the
  // room no longer serves, which would drop the active part's pause on the next check.
  host.rt.noteGoalTurnFailure('r1', { by: 'chief', sessionId: 'gc' })
  await host.rt.goalSettled(host.room)
  assert.deepEqual(checksOnly(host.checks), [], 'an archived part must not steal the pause')

  // The same for a late success: it cannot clear what it did not earn.
  host.rt.clearGoalTurnFailures('r1', { by: 'chief', sessionId: 'gc' })
  await host.rt.goalSettled(host.room)
  assert.deepEqual(checksOnly(host.checks), [], 'an archived part must not clear the pause')

  // The serving part's own successful turn still ends it.
  host.rt.clearGoalTurnFailures('r1', { by: 'chief', sessionId: 'gc2' })
  await host.rt.goalSettled(host.room)
  assert.equal(checksOnly(host.checks).length, 1, 'the serving part ends its own pause')
})

test('#3871 deleting the room releases the pause timer', async t => {
  const host = await startHost(t)
  await startRuntimeGoal(host)
  turnOf(host, 'ga', 1, undefined, { kind: 'error', error: new Error(TRANSPORT_400) })
  await drainTurns()

  const cleared = []
  const real = host.rt.clearGoalTurnFailures
  host.rt.clearGoalTurnFailures = (roomId, options) => {
    cleared.push([roomId, options])
    return real(roomId, options)
  }
  await host.rt.deleteRoom('r1')
  assert.ok(cleared.some(([roomId]) => roomId === 'r1'), 'deleting a room releases its goal pause')
  assert.equal(host.rt.roomOf('r1'), undefined)
})

test('#3871 a dead pause entry dies with its timer', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 90_000_000 })
  const host = goalRoom()
  await host.rt.goalDrive(host.room, host.failedRound())

  // The admin changes before the pause expires: the timer finds the entry stale and the
  // entry goes with it instead of waiting for the next failure to notice.
  host.room.admin = 'writer'
  t.mock.timers.tick(60_000)
  await flush()
  assert.deepEqual(checksOnly(host.checks), [])

  // The original admin is back and fails again: a fresh pause counts from one.
  host.room.admin = 'chief'
  await host.rt.goalDrive(host.room, host.failedRound())
  t.mock.timers.tick(59_000)
  await flush()
  assert.deepEqual(checksOnly(host.checks), [], 'a leaked entry would have doubled the pause')
  t.mock.timers.tick(2_000)
  await flush()
  assert.equal(checksOnly(host.checks).length, 1, 'the pause is a fresh one')
})

// ---------------------------------------------------------------------------
// R3: the admin failure pause is keyed by the failed turn, not by names or time.
// ---------------------------------------------------------------------------

test('#3871 a stale failure notice posted during a new round does not hold the goal', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 110_000_000 })
  const host = goalRoom()
  await host.rt.goalDrive(host.room, host.failedRound())
  await host.rt.goalSettled(host.room)
  assert.deepEqual(checksOnly(host.checks), [], 'the failed turn paused the goal')

  // R2: the admin answered for real; a late failure notice from R1 was posted while R2
  // ran, so round.failed names the admin even though its slot in R2 is not failed.
  await host.rt.goalDrive(host.room, {
    stoppedOnly: false,
    userMessage: false,
    goalNudge: false,
    failed: ['Chief'],
    slots: [{ id: 'chief', name: 'Chief', status: 'posted', worked: false }],
  })
  assert.equal(checksOnly(host.checks).length, 1, 'the stale notice must not re-hold the goal')
})

test('#3871 one failed turn counts once however late its round closes', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 120_000_000 })
  const host = goalRoom()
  // The turn's own end reports the failure with its exchange id.
  host.rt.noteGoalTurnFailure('r1', { by: 'chief', sessionId: 'gc', failureId: 'ex-1' })
  t.mock.timers.tick(20_000) // the round closes well past the old 5s window
  await host.rt.goalDrive(host.room, {
    stoppedOnly: false,
    userMessage: false,
    goalNudge: false,
    failed: ['Chief'],
    slots: [{ id: 'chief', name: 'Chief', status: 'failed', worked: false, exchangeId: 'ex-1' }],
  })
  t.mock.timers.tick(59_000)
  await flush()
  assert.deepEqual(checksOnly(host.checks), [], 'still paused just before the first 60s ends')
  t.mock.timers.tick(2_000)
  await flush()
  assert.equal(checksOnly(host.checks).length, 1, 'the same turn is one 60s pause, not 120s')
})

test('#3871 two distinct failed turns still back off to 120s', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 130_000_000 })
  const host = goalRoom()
  host.rt.noteGoalTurnFailure('r1', { by: 'chief', sessionId: 'gc', failureId: 'ex-a' })
  t.mock.timers.tick(10_000)
  host.rt.noteGoalTurnFailure('r1', { by: 'chief', sessionId: 'gc', failureId: 'ex-b' })
  t.mock.timers.tick(119_000)
  await flush()
  assert.deepEqual(checksOnly(host.checks), [], 'the second failure doubles the pause')
  t.mock.timers.tick(2_000)
  await flush()
  assert.equal(checksOnly(host.checks).length, 1)
})

test('#3871 member progress beside an admin failure clears the pause and resets the idle budget', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 140_000_000 })
  const host = goalRoom()
  await host.rt.goalDrive(host.room, host.failedRound())
  await host.rt.goalSettled(host.room)
  assert.deepEqual(checksOnly(host.checks), [])
  host.room.goal.nudges = 3

  // The admin's slot failed, but Writer did real work in the same round.
  await host.rt.goalDrive(host.room, {
    stoppedOnly: false,
    userMessage: false,
    goalNudge: false,
    failed: ['Chief'],
    slots: [
      { id: 'chief', name: 'Chief', status: 'failed', worked: false },
      { id: 'writer', name: 'Writer', status: 'posted', worked: true },
    ],
  })
  // The progress resets the budget and this round still gets its check: clearing the
  // pause must not leave the active goal with no timer and no check to wake it.
  assert.equal(host.room.goal.nudges, 1, 'the round progress resets the budget and queues one check')
  assert.equal(checksOnly(host.checks).length, 1, 'the progress ends the pause and the check is queued now')

  // The failure did not count: the next failed round starts at a fresh 60s pause.
  await host.rt.goalDrive(host.room, host.failedRound())
  t.mock.timers.tick(59_000)
  await flush()
  assert.equal(checksOnly(host.checks).length, 1, 'no second check before a fresh 60s pause ends')
  t.mock.timers.tick(2_000)
  await flush()
  assert.equal(checksOnly(host.checks).length, 2, 'a fresh failure is 60s, not a doubled one')
})

test('#3871 a Main Bot goal action from its own chat clears the admin pause', async t => {
  const cases = [
    ['pass', { action: 'pass', evidence: 'the stage is done' }],
    ['revise', { action: 'revise', reason: 'the user corrected the goal' }],
    ['rework', { action: 'rework', reason: 'the stage falls short' }],
  ]
  for (const [label, args] of cases) {
    const host = await startHost(t)
    await startRuntimeGoal(host)
    turnOf(host, 'ga', 1, undefined, { kind: 'error', error: new Error(TRANSPORT_400) })
    await drainTurns()
    await host.rt.goalSettled(host.rt.roomOf('r1'))
    await drainTurns()
    assert.deepEqual(host.goalChecks(), [], `${label}: the failed turn paused the goal`)

    const result = await host.tool('group_goal', { group: 'Ops', ...args }, 'a')
    assert.equal(typeof result, 'string', `${label}: the tool answers`)
    assert.ok(!String(result).includes('Only'), `${label}: the action is allowed for the Main Bot`)
    assert.ok(!String(result).includes('is required'), `${label}: the action args are accepted: ${String(result).slice(0, 120)}`)
    await host.rt.goalSettled(host.rt.roomOf('r1'))
    await drainTurns()
    await settle(() => host.goalChecks().length >= 1, 3_000)
    assert.equal(host.rt.roomOf('r1').goal.nudges, 1, `${label}: the hold ended and the check ran`)
  }
})

test('#3871 a late max-tokens truncation with real output clears the admin pause', async t => {
  const host = await startHost(t)
  await startRuntimeGoal(host)
  turnOf(host, 'ga', 1, undefined, { kind: 'error', error: new Error(TRANSPORT_400) })
  await drainTurns()
  await host.rt.goalSettled(host.rt.roomOf('r1'))
  await drainTurns()
  assert.deepEqual(host.goalChecks(), [], 'the failed turn paused the goal')

  // The admin's next turn is cut off at max-tokens after producing real text: that is
  // the same proof of work as an in-round truncated reply, so it ends the pause.
  turnOf(host, 'ga', 2, 'Truncated but real work output.', { kind: 'max-tokens' })
  await settle(() => host.goalChecks().length >= 1, 3_000)
  assert.equal(host.rt.roomOf('r1').goal.nudges, 1)
})
