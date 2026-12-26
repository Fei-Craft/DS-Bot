// #3871 / PR #3894 R2 regression tests: expiry wake mutual exclusion between the
// room timer and hydration microtasks (onLoad/onAdopted/onRefresh), plus corrupt
// far-future persisted `at` clamping.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install as installGoals, startGoal } from '../src/host/goals.js'

const flush = async (rounds = 16) => {
  for (let i = 0; i < rounds; i += 1) await new Promise(resolve => setImmediate(resolve))
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function withManualTimers(t, startNow) {
  let now = startNow
  let nextId = 1
  const timers = new Map()
  const origNow = Date.now
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout

  Date.now = () => now
  globalThis.setTimeout = (fn, ms = 0) => {
    const id = nextId++
    const handle = {
      id,
      fn,
      ms,
      cleared: false,
      unref() { return handle },
    }
    timers.set(id, handle)
    return handle
  }
  globalThis.clearTimeout = (handle) => {
    if (!handle) return
    handle.cleared = true
    timers.delete(handle.id)
  }
  t.after(() => {
    Date.now = origNow
    globalThis.setTimeout = origSetTimeout
    globalThis.clearTimeout = origClearTimeout
  })

  return {
    get now() { return now },
    advance(ms) { now += ms },
    live() { return [...timers.values()] },
    fire(handle) {
      if (!handle || handle.cleared) return false
      timers.delete(handle.id)
      handle.fn()
      return true
    },
  }
}

function makeHarness({ failureHold, saveImpl } = {}) {
  const followups = []
  const hooks = { load: [], adopted: [], refresh: [] }
  const cleanups = []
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
    ctx: {
      sessions: { flush: async () => {} },
      effect: (factory) => { cleanups.push(factory()) },
    },
    teamTools: [],
    state: { mainBotIds: ['main'], rooms: { r1: room }, works: {}, exchanges: {} },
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
      session: { id: 'r1' },
      followup: message => { followups.push(message) },
    }),
    logRoom: () => {},
    save: (...args) => (saveImpl ? saveImpl(...args) : Promise.resolve()),
    onLoad: fn => { hooks.load.push(fn); return () => {} },
    onAdopted: fn => { hooks.adopted.push(fn); return () => {} },
    onRefresh: fn => { hooks.refresh.push(fn); return () => {} },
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
  const started = startGoal({ ...room, goal: undefined }, {
    title: 'Ship v2',
    objective: 'Ship v2 cleanly',
    acceptance: 'verified',
    stages: [{ title: 'Build', acceptance: 'passes', tasks: [{ bot: 'Writer', task: 'build' }] }],
  }, 'chief', ref => rt.findBot(ref), () => [...bots.values()].map(bot => bot.name))
  assert.equal(started.error, undefined, started.error)
  room.goal = started.goal
  if (failureHold !== undefined) room.goal.failureHold = failureHold
  installGoals(rt)
  const trigger = name => { for (const fn of hooks[name]) fn() }
  const cleanup = () => { for (const fn of cleanups) fn?.() }
  const goalChecks = () => followups.filter(m => m.source?.role === 'goal')
  return { rt, room, followups, goalChecks, trigger, cleanup }
}

test('#3871 M1-A: onRefresh during in-flight timer wake save does not duplicate Goal check or prematurely park', async t => {
  const clock = withManualTimers(t, 100_000_000)
  let saveCalls = 0
  let gate = deferred()
  const host = makeHarness({
    saveImpl: () => {
      saveCalls += 1
      // Pause only the goalDrive save (after noteGoalTurnFailure's save).
      return saveCalls >= 2 ? gate.promise : Promise.resolve()
    },
  })
  t.after(host.cleanup)

  host.rt.noteGoalTurnFailure('r1', { by: 'chief', sessionId: 'gc', failureId: 'ex-a' })
  const [timer] = clock.live()
  assert.ok(timer, 'failure hold arms a single room timer')

  // Timer expires and enters goalDrive, suspending at await rt.save() before woke is set.
  clock.advance(60_000)
  clock.fire(timer)
  await flush(6)
  assert.equal(host.room.goal.nudges, 1, 'timer wake incremented nudges once')

  // Hydration fires while goalDrive is still awaiting rt.save().
  host.trigger('refresh')
  await flush(6)
  gate.resolve()
  await flush(20)

  assert.equal(host.goalChecks().length, 1, 'exactly one [Goal check] sent across timer + refresh overlap')
  assert.equal(host.room.goal.nudges, 1, 'nudges stays 1, not double-incremented to 2')
  assert.equal(host.room.goal.idle, undefined, 'goal stays active after first check')

  // Next ordinary settlement sends check #2 rather than immediately parking.
  gate = deferred()
  gate.resolve()
  await host.rt.goalSettled(host.room)
  await flush(10)
  assert.equal(host.goalChecks().length, 2, 'second ordinary check still fires instead of parking')
  assert.equal(host.room.goal.idle, undefined, 'goal does not prematurely park on the next settlement')
})

test('#3871 M1-B: late timer after onRefresh expired wake does not duplicate Goal check or prematurely park', async t => {
  const clock = withManualTimers(t, 200_000_000)
  let saveCalls = 0
  let gate = deferred()
  const host = makeHarness({
    saveImpl: () => {
      saveCalls += 1
      return saveCalls >= 2 ? gate.promise : Promise.resolve()
    },
  })
  t.after(host.cleanup)

  host.rt.noteGoalTurnFailure('r1', { by: 'chief', sessionId: 'gc', failureId: 'ex-b' })
  const [timer] = clock.live()
  assert.ok(timer, 'failure hold arms a single room timer')

  // Time passed dueAt before the macrotask callback ran; onRefresh hydrates first.
  clock.advance(65_000)
  host.trigger('refresh')
  await flush(6)
  assert.equal(timer.cleared, true, 'scheduleExpiredWake cancels the stale armed timer')

  // Even if a delayed timer callback still runs while microtask wake awaits rt.save(), it must not double-wake.
  clock.fire(timer)
  await flush(6)
  gate.resolve()
  await flush(20)

  assert.equal(host.goalChecks().length, 1, 'exactly one [Goal check] sent across refresh + late timer overlap')
  assert.equal(host.room.goal.nudges, 1, 'nudges stays 1, not double-incremented to 2')
  assert.equal(host.room.goal.idle, undefined, 'goal stays active after first check')

  // Next ordinary settlement sends check #2 rather than immediately parking.
  gate = deferred()
  gate.resolve()
  await host.rt.goalSettled(host.room)
  await flush(10)
  assert.equal(host.goalChecks().length, 2, 'second ordinary check still fires instead of parking')
  assert.equal(host.room.goal.idle, undefined, 'goal does not prematurely park on the next settlement')
})

test('#3871 Nit-1: corrupt far-future persisted `at` clamps dueAt to now + holdMs and wakes once', async t => {
  const clock = withManualTimers(t, 500_000_000)
  const host = makeHarness()
  t.after(host.cleanup)
  host.room.goal.failureHold = {
    goalId: host.room.goal.id,
    adminId: 'chief',
    sessionId: 'gc',
    count: 1,
    at: 1e15,
    dueAt: 9e15,
  }

  host.trigger('adopted')
  const [timer] = clock.live()
  assert.ok(timer, 'clamped hold arms a room timer')
  assert.equal(timer.ms, 60_000, 'remaining delay is bounded by holdMs from now')

  clock.advance(60_000)
  clock.fire(timer)
  await flush(20)

  assert.equal(host.goalChecks().length, 1, 'clamped far-future hold wakes once instead of re-arming forever')
  assert.equal(host.room.goal.nudges, 1)
  assert.equal(clock.live().length, 0, 'no infinite re-arm timer left behind')
})

test('#3871 R2: refresh keeps the first deadline for a future failure timestamp', async t => {
  const start = 600_000_000
  const clock = withManualTimers(t, start)
  let saves = 0
  const host = makeHarness({ saveImpl: async () => { saves += 1 } })
  t.after(host.cleanup)
  const { goal } = host.room
  goal.failureHold = {
    goalId: goal.id, adminId: 'chief', sessionId: 'gc', count: 1,
    at: start + 600_000, dueAt: start + 660_000,
  }
  host.trigger('adopted')
  const [timer] = clock.live()
  for (let i = 0; i < 3; i += 1) {
    clock.advance(15_000)
    host.trigger('refresh')
  }
  assert.equal(clock.live()[0], timer, 'refresh must not restart the hold')
  assert.equal(goal.failureHold.at, start)
  assert.equal(goal.failureHold.dueAt, start + 60_000)
  assert.equal(saves, 1, 'persist the corrected timestamps only once')
  clock.advance(15_000)
  clock.fire(timer)
  await flush()
  host.trigger('refresh')
  await flush()
  assert.equal(host.goalChecks().length, 1)
  assert.equal(clock.live().length, 0)
})

test('#3871 R2: an interim working round preserves backoff until the slow admin turn fails', async t => {
  const clock = withManualTimers(t, 700_000_000)
  const host = makeHarness()
  t.after(host.cleanup)
  const { rt, room } = host
  rt.noteGoalTurnFailure(room.id, { by: 'chief', sessionId: 'gc', failureId: 'first' })
  clock.advance(60_000)
  clock.fire(clock.live()[0])
  await flush()
  assert.equal(host.goalChecks().length, 1)
  rt.workingInRoom = () => ['chief']
  clock.advance(16_000)
  await rt.goalDrive(room, { slots: [{ id: 'chief', status: 'working', worked: true }] })
  assert.equal(room.goal.failureHold?.count, 1)
  rt.noteGoalTurnFailure(room.id, { by: 'chief', sessionId: 'gc', failureId: 'second' })
  const hold = room.goal.failureHold
  assert.equal(hold.count, 2)
  assert.equal(hold.dueAt - hold.at, 120_000)
  assert.equal(clock.live()[0].ms, 120_000)
})

test('#3871 R2: an ordinary expiry drive excludes refresh and concurrent settlement during save', async t => {
  const clock = withManualTimers(t, 800_000_000)
  const gate = deferred()
  const host = makeHarness()
  t.after(host.cleanup)
  const { rt, room } = host
  rt.noteGoalTurnFailure(room.id, { by: 'chief', sessionId: 'gc', failureId: 'ex-c' })
  clock.advance(60_000)
  rt.save = () => gate.promise
  const drive = rt.goalDrive(room, { slots: [{ id: 'writer', status: 'passed' }] })
  assert.equal(room.goal.nudges, 1)
  host.trigger('refresh')
  await flush()
  const concurrent = rt.goalSettled(room)
  gate.resolve()
  await Promise.all([drive, concurrent])
  await flush()
  assert.equal(host.goalChecks().length, 1)
  assert.equal(room.goal.nudges, 1)
  assert.equal(room.goal.idle, undefined)
  assert.equal(room.goal.failureHold.woke, true)
})
