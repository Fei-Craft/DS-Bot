// #3871 edge cases around the fix, kept apart from the locked reproduction file:
// the pause a failed admin turn earns is bounded and grows with repeated failures,
// only the admin's own failure holds it, a new goal starts clean, an old goal object
// from a previous release and a hot reload of the goals module keep working, and the
// local-agent diagnostic is one privacy-safe line per failed turn that never fires
// for a turn the user stopped.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { format } from 'node:util'
import { install as installGoals, startGoal, stopGoal } from '../src/host/goals.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'

const FIXTURE = name => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))
const FAKE_ACP = FIXTURE('fake-acp.mjs')

function goalRoom({ goal } = {}) {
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
    ctx: { sessions: { flush: async () => {} } },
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
    // startGoal mutates the object it is handed; the real room is the one the rt serves.
    room.goal = started.goal
    return room.goal
  }
  installGoals(rt)
  if (goal === undefined) start()
  else room.goal = goal
  const failedRound = () => ({
    stoppedOnly: false,
    userMessage: false,
    goalNudge: false,
    failed: ['Chief'],
    slots: [{ id: 'chief', name: 'Chief', status: 'failed', worked: false }],
  })
  const memberFailedRound = () => ({
    stoppedOnly: false,
    userMessage: false,
    goalNudge: false,
    failed: ['Writer'],
    slots: [
      { id: 'chief', name: 'Chief', status: 'posted', worked: false },
      { id: 'writer', name: 'Writer', status: 'failed', worked: false },
    ],
  })
  const idleRound = () => ({
    stoppedOnly: false,
    userMessage: false,
    goalNudge: false,
    failed: [],
    slots: [{ id: 'chief', name: 'Chief', status: 'posted', worked: false }],
  })
  return { rt, room, checks, failedRound, memberFailedRound, idleRound, start }
}

const checksOnly = checks => checks.filter(text => text.includes('[Goal check]'))

test('#3871 the pause after a failed turn ends on its own', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const host = goalRoom()
  await host.rt.goalDrive(host.room, host.failedRound())
  await host.rt.goalSettled(host.room)
  assert.deepEqual(checksOnly(host.checks), [], 'no check while the pause holds')

  t.mock.timers.tick(59_000)
  await host.rt.goalSettled(host.room)
  assert.deepEqual(checksOnly(host.checks), [], 'still held a second before it ends')

  t.mock.timers.tick(2_000)
  await host.rt.goalSettled(host.room)
  assert.equal(checksOnly(host.checks).length, 1, 'a transient failure recovers without the user')
})

test('#3871 repeated failed turns lengthen the pause instead of hammering the admin', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 2_000_000 })
  const host = goalRoom()
  await host.rt.goalDrive(host.room, host.failedRound())
  t.mock.timers.tick(10_000)
  await host.rt.goalDrive(host.room, host.failedRound())

  // Two failures: the second pause is twice the first.
  t.mock.timers.tick(100_000)
  await host.rt.goalSettled(host.room)
  assert.deepEqual(checksOnly(host.checks), [], 'the doubled pause still holds after 100s')

  t.mock.timers.tick(30_000)
  await host.rt.goalSettled(host.room)
  assert.equal(checksOnly(host.checks).length, 1, 'and still ends')
})

test('#3871 failures seconds apart count as one incident', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 3_000_000 })
  const host = goalRoom()
  // The round's close and the turn's own settlement report the same failure seconds apart.
  await host.rt.goalDrive(host.room, host.failedRound())
  t.mock.timers.tick(1_000)
  await host.rt.goalDrive(host.room, host.failedRound())
  t.mock.timers.tick(61_000)
  await host.rt.goalSettled(host.room)
  assert.equal(checksOnly(host.checks).length, 1, 'one incident earns one pause, not a doubled one')
})

test('#3871 a member failure does not silence the admin goal check', async () => {
  const host = goalRoom()
  await host.rt.goalDrive(host.room, host.memberFailedRound())
  assert.equal(checksOnly(host.checks).length, 1, 'only the admin failing holds the check')
})

test('#3871 a failed round followed by real member work still checks the goal', async () => {
  const host = goalRoom()
  await host.rt.goalDrive(host.room, host.failedRound())
  await host.rt.goalSettled(host.room)
  assert.deepEqual(checksOnly(host.checks), [])
  // A member's own work is progress, so it clears the pause even before the admin answers.
  await host.rt.goalDrive(host.room, {
    stoppedOnly: false,
    userMessage: false,
    goalNudge: false,
    failed: [],
    slots: [{ id: 'writer', name: 'Writer', status: 'posted', worked: true }],
  })
  assert.equal(checksOnly(host.checks).length, 1)
})

test('#3871 a new goal is not held by the failures of the one before it', async () => {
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
  // A goal written by a release without any of this: no new fields exist to migrate.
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
  const host = goalRoom({ goal: legacy })
  await host.rt.goalDrive(host.room, host.idleRound())
  assert.equal(checksOnly(host.checks).length, 1, 'the legacy goal still checks')

  // Reloading the host installs the goals module over the same runtime.
  installGoals(host.rt)
  await host.rt.goalDrive(host.room, host.idleRound())
  assert.equal(checksOnly(host.checks).length, 2, 'a reloaded module still drives the same room')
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
  await delay(300)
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
