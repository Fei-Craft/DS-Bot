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
    save: async ({ stage, commit } = {}) => {
      const revert = stage?.()
      let snapshot
      try { snapshot = structuredClone(room.goal) } finally { revert?.() }
      await saveImpl?.(snapshot)
      commit?.()
    },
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
  const trigger = name => {
    for (const fn of hooks[name]) fn()
    return hooks[name].length
  }
  const cleanup = () => { for (const fn of cleanups) fn?.() }
  const goalChecks = () => followups.filter(m => m.source?.role === 'goal')
  return { rt, room, followups, goalChecks, trigger, cleanup }
}

test('#3871 M1-A: onRefresh during in-flight timer wake save does not duplicate Goal check or prematurely park', async t => {
  const clock = withManualTimers(t, 100_000_000)
  let staged
  let saveCalls = 0
  let gate = deferred()
  const host = makeHarness({
    saveImpl: snapshot => {
      staged = snapshot
      saveCalls += 1
      // Pause only the goalDrive save (after noteGoalTurnFailure's save).
      return saveCalls >= 2 ? gate.promise : Promise.resolve()
    },
  })
  t.after(host.cleanup)

  host.rt.noteGoalTurnFailure('r1', { by: 'chief', sessionId: 'gc', failureId: 'ex-a' })
  const [timer] = clock.live()
  assert.ok(timer, 'failure hold arms a single room timer')

  // Timer expires and enters goalDrive, suspending at await rt.save() before dispatch.
  clock.advance(60_000)
  clock.fire(timer)
  await flush(6)
  assert.equal(staged.nudges, 1, 'timer wake stages one check')
  assert.equal(host.room.goal.nudges, 0, 'the uncommitted check stays private')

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
  timer.fn()
  await flush(6)
  assert.equal(saveCalls, 2, 'the late callback did not start a second wake save')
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
  let pendingWrite
  let staged
  const host = makeHarness({ saveImpl: snapshot => { staged = snapshot; return pendingWrite } })
  t.after(host.cleanup)
  const { rt, room } = host
  rt.noteGoalTurnFailure(room.id, { by: 'chief', sessionId: 'gc', failureId: 'ex-c' })
  clock.advance(60_000)
  pendingWrite = gate.promise
  const drive = rt.goalDrive(room, { slots: [{ id: 'writer', status: 'passed' }] })
  assert.equal(staged.nudges, 1)
  assert.equal(room.goal.nudges, 0)
  host.trigger('refresh')
  await flush()
  const concurrent = rt.goalSettled(room)
  assert.equal(host.goalChecks().length, 0)
  assert.equal(room.goal.failureHold.woke, undefined)
  gate.resolve()
  await Promise.all([drive, concurrent])
  await flush()
  assert.equal(host.goalChecks().length, 1)
  assert.equal(room.goal.nudges, 1)
  assert.equal(room.goal.idle, undefined)
  assert.equal(room.goal.failureHold.woke, true)
})

test('#3871 R3: the message starting a failed admin turn cannot clear that new pause', async t => {
  const clock = withManualTimers(t, 900_000_000)
  const host = makeHarness()
  t.after(host.cleanup)
  const { rt, room, goalChecks } = host
  rt.noteGoalTurnFailure(room.id, { by: 'chief', failureId: 'old' })
  rt.goalUserMessage(room.id)
  assert.equal(room.goal.failureHold, undefined)
  rt.noteGoalTurnFailure(room.id, { by: 'chief', sessionId: 'gc', failureId: 'new' })
  await rt.goalDrive(room, { userMessage: true, slots: [{ id: 'chief', status: 'failed', exchangeId: 'new' }] })
  assert.equal(goalChecks().length, 0)
  await rt.goalSettled(room)
  assert.equal(room.goal.nudges, 0)
  assert.equal(room.goal.failureHold.count, 1)
  assert.deepEqual(clock.live().map(timer => timer.ms), [60_000])
  clock.advance(60_000)
  clock.fire(clock.live()[0])
  await flush()
  assert.equal(goalChecks().length, 1)
})

test('#3871 R3: a failed reply to the user still waits when a member also worked', async t => {
  const clock = withManualTimers(t, 905_000_000)
  const host = makeHarness()
  t.after(host.cleanup)
  host.rt.goalUserMessage('r1')
  await host.rt.goalDrive(host.room, {
    userMessage: true,
    slots: [{ id: 'chief', status: 'failed', exchangeId: 'new' }, { id: 'writer', worked: true }],
  })
  assert.equal(host.goalChecks().length, 0)
  assert.equal(host.room.goal.nudges, 0)
  assert.deepEqual(clock.live().map(timer => timer.ms), [60_000])
})

test('#3871 R3: the saved snapshot at relay dispatch cannot wake a second host', async t => {
  const clock = withManualTimers(t, 910_000_000)
  let saved
  const host = makeHarness({ saveImpl: snapshot => { saved = snapshot } })
  t.after(host.cleanup)
  let atDispatch
  host.rt.ctx.sessions.flush = async () => { atDispatch = saved }
  host.rt.noteGoalTurnFailure('r1', { by: 'chief', failureId: 'ex' })
  clock.advance(60_000)
  clock.fire(clock.live()[0])
  await flush()
  assert.equal(host.goalChecks().length, 1)
  const restarted = makeHarness()
  t.after(restarted.cleanup)
  restarted.room.goal = structuredClone(atDispatch)
  assert.equal(restarted.trigger('adopted'), 1, 'restart ran the hydration hook')
  await flush()
  assert.equal(clock.live().length, 0)
  assert.equal(restarted.goalChecks().length, 0)
  assert.equal(atDispatch.failureHold.woke, true)
  assert.equal(atDispatch.nudges, 1)
})

test('#3871 R3: a stale refresh cannot retract the wake of the same hold', async t => {
  const clock = withManualTimers(t, 920_000_000)
  const host = makeHarness()
  t.after(host.cleanup)
  host.rt.noteGoalTurnFailure('r1', { by: 'chief', failureId: 'ex' })
  const stale = structuredClone(host.room.goal.failureHold)
  clock.advance(60_000)
  clock.fire(clock.live()[0])
  await flush()
  host.room.goal.failureHold = stale
  host.trigger('refresh')
  await flush()
  assert.equal(host.goalChecks().length, 1)
  assert.equal(host.room.goal.failureHold.woke, true)
})

test('#3871 R3: a failed save before dispatch parks without spending a check', async t => {
  const clock = withManualTimers(t, 930_000_000)
  let fail = false
  const host = makeHarness({ saveImpl: async () => {
    if (fail) {
      fail = false
      throw new Error('write failed')
    }
  } })
  t.after(host.cleanup)
  host.rt.noteGoalTurnFailure('r1', { by: 'chief', failureId: 'ex' })
  await flush()
  fail = true
  clock.advance(60_000)
  clock.fire(clock.live()[0])
  await flush()
  assert.equal(host.goalChecks().length, 0)
  assert.equal(host.room.goal.nudges, 0)
  assert.equal(host.room.goal.idle, true)
  assert.equal(host.room.goal.failureHold, undefined)
  assert.equal(clock.live().length, 0)
})

test('#3871 R3: late failures cannot write a hold on a read-only or disposed host', () => {
  for (const disposed of [false, true]) {
    const host = makeHarness()
    if (disposed) host.cleanup()
    else host.rt.readOnly = () => 'locked'
    host.rt.noteGoalTurnFailure('r1', { by: 'chief', failureId: 'late' })
    assert.equal(host.room.goal.failureHold, undefined)
    if (!disposed) host.cleanup()
  }
})

test('#3871 R3: missing exchange identity on one signal preserves the known id and one pause', t => {
  withManualTimers(t, 940_000_000)
  for (const pair of [['a', undefined], [undefined, 'a']]) {
    const host = makeHarness()
    t.after(host.cleanup)
    for (const failureId of pair) host.rt.noteGoalTurnFailure('r1', { by: 'chief', failureId })
    assert.equal(host.room.goal.failureHold.count, 1)
    assert.equal(host.room.goal.failureHold.failureId, 'a')
    host.rt.noteGoalTurnFailure('r1', { by: 'chief', failureId: 'b' })
    assert.equal(host.room.goal.failureHold.count, 2)
  }
})

test('#3871 R3: timer parking releases waiting room reports', async t => {
  const clock = withManualTimers(t, 950_000_000)
  const host = makeHarness()
  t.after(host.cleanup)
  const settled = []
  host.rt.settleRoomReports = async id => { settled.push(id) }
  host.room.goal.nudges = 2
  host.rt.noteGoalTurnFailure('r1', { by: 'chief', failureId: 'ex' })
  clock.advance(60_000)
  clock.fire(clock.live()[0])
  await flush()
  assert.equal(host.room.goal.idle, true)
  assert.deepEqual(settled, ['r1'])
})

test('#3871 R3: a quiet round closing after a busy expiry releases only the pending wake', async t => {
  const clock = withManualTimers(t, 960_000_000)
  const host = makeHarness()
  t.after(host.cleanup)
  host.rt.noteGoalTurnFailure('r1', { by: 'chief', failureId: 'ex' })
  host.rt.roomProgress.set('round', { roomId: 'r1' })
  clock.advance(60_000)
  clock.fire(clock.live()[0])
  await flush()
  assert.equal(host.goalChecks().length, 0)
  host.rt.roomProgress.clear()
  await host.rt.goalDrive(host.room, { slots: [] })
  await flush()
  assert.equal(host.goalChecks().length, 1)
  await host.rt.goalDrive(host.room, { slots: [] })
  await flush()
  assert.equal(host.goalChecks().length, 1)
})

async function expiredAdminFailure(t) {
  const clock = withManualTimers(t, 970_000_000)
  const host = makeHarness()
  t.after(host.cleanup)
  const { rt, room } = host
  await rt.goalDrive(room, { slots: [{ id: 'chief', status: 'failed', exchangeId: 'ex' }] })
  assert.equal(host.goalChecks().length, 0, 'a failed admin turn must wait before retrying')
  const [timer] = clock.live()
  clock.advance(60_000)
  return { ...host, clock, timer }
}

for (const when of ['before stage', 'before commit']) {
  test(`#3871 R5: a successful save after adoption ${when} re-arms the replacement without another refresh`, async t => {
    const { rt, room, clock, timer, trigger, goalChecks } = await expiredAdminFailure(t)
    const saved = structuredClone(room.goal)
    const save = rt.save
    rt.save = async ({ stage, commit }) => {
      rt.save = save
      if (when === 'before commit') stage()()
      room.goal = saved
      trigger('adopted')
      if (when === 'before stage') stage()?.()
      commit()
    }
    clock.fire(timer)
    await flush()
    assert.equal(goalChecks().length, 0, 'the old driver cannot dispatch')
    assert.deepEqual(clock.live().map(handle => handle.ms), [0])
    clock.fire(clock.live()[0])
    await flush()
    assert.equal(goalChecks().length, 1)
    assert.equal(room.goal.nudges, 1)
    assert.equal(room.goal.failureHold.woke, true)
    assert.equal(clock.live().length, 0)
  })

  test(`#3871 R5: admin output ${when} preserves the last idle check and revision`, async t => {
    const { rt, room, clock, timer, goalChecks } = await expiredAdminFailure(t)
    const { goal } = room
    goal.nudges = 1
    const budget = () => [goal.nudges, goal.revision, goal.updatedAt]
    const before = budget()
    let visible
    const save = rt.save
    rt.save = async ({ stage, commit }) => {
      rt.save = save
      if (when === 'before commit') stage()()
      visible = budget()
      rt.clearGoalTurnFailures(room.id, { by: 'chief', sessionId: 'gc' })
      if (when === 'before stage') stage()?.()
      commit()
    }
    clock.fire(timer)
    await flush()
    assert.deepEqual(visible, before, 'another queued write must see the original budget')
    assert.deepEqual(budget(), before)
    assert.equal(goal.failureHold, undefined)
    assert.equal(goalChecks().length, 0)
    await rt.goalSettled(room)
    assert.equal(goalChecks().length, 1)
    assert.equal(goal.nudges, 2)
    assert.equal(goal.idle, undefined)
  })
}

for (const failure of ['save', 'relay']) {
  test(`#3871 R5: a failed wake ${failure} reports the saved park once to the Main Bot`, async t => {
    const { rt, room, clock, timer } = await expiredAdminFailure(t)
    rt.state.mainBotIds = ['writer']
    const delivered = t.mock.method(rt, 'deliver')
    const save = rt.save
    const parked = deferred()
    rt.save = async options => {
      if (options?.stage && failure === 'save') throw new Error('write failed')
      if (room.goal.idle) await parked.promise
      await save(options)
    }
    if (failure === 'relay') rt.resolveAgent = async () => { throw new Error('relay failed') }
    clock.fire(timer)
    await flush()
    assert.equal(room.goal.idle, true)
    assert.equal(delivered.mock.callCount(), 0)
    parked.resolve()
    await flush()
    assert.equal(delivered.mock.callCount(), 1)
    const [report] = delivered.mock.calls[0].arguments
    assert.equal(report.toId, 'writer')
    assert.equal(report.note, 'goal parked')
    assert.equal(report.roomId, room.id)
  })
}

test('#3871 R5: a delayed failed slot belongs to the session that started its exchange', async t => {
  const clock = withManualTimers(t, 980_000_000)
  const host = makeHarness()
  t.after(host.cleanup)
  const { rt, room } = host
  const started = [{ botId: 'chief', sessionId: 'gc', exchangeId: 'old' }]
  const slots = [{ id: 'chief', status: 'failed', exchangeId: 'old' }]
  clock.advance(6_000)
  room.sessions.chief = 'next'
  await rt.goalDrive(room, { started, slots })
  assert.equal(host.goalChecks().length, 0)
  assert.equal(room.goal.failureHold, undefined)
  assert.equal(clock.live().length, 0)
})

test('#3871 R5: two signals for the same exchange still count once after the merge window', async t => {
  const clock = withManualTimers(t, 990_000_000)
  const host = makeHarness()
  t.after(host.cleanup)
  const { rt, room } = host
  const started = [{ botId: 'chief', sessionId: 'gc', exchangeId: 'same' }]
  const slots = [{ id: 'chief', status: 'failed', exchangeId: 'same' }]
  rt.noteGoalTurnFailure(room.id, { by: 'chief', sessionId: 'gc', failureId: 'same' })
  clock.advance(6_000)
  await rt.goalDrive(room, { started, slots })
  assert.equal(room.goal.failureHold.count, 1)
  assert.equal(room.goal.failureHold.failureId, 'same')
})

test('#3871 R5: a normal idle check saves its single attempt before dispatch', async t => {
  const saved = []
  const host = makeHarness({ saveImpl: snapshot => saved.push(snapshot) })
  t.after(host.cleanup)
  const { rt, room } = host
  const revision = room.goal.revision
  await rt.goalSettled(room)
  assert.equal(saved.length, 1)
  assert.equal(saved[0].nudges, 1)
  assert.equal(saved[0].revision, revision + 1)
  assert.equal(saved[0].failureHold, undefined)
  assert.equal(host.goalChecks().length, 1)
})

for (const status of ['posted', 'waiting-approval', 'waiting-answer']) {
  test(`#3871 R5b: an admin who recovered with ${status} in the same round stays recovered`, async t => {
    const clock = withManualTimers(t, 990_000_000)
    const host = makeHarness()
    t.after(host.cleanup)
    host.rt.noteGoalTurnFailure('r1', { by: 'chief', sessionId: 'gc', failureId: 'old' })
    await host.rt.goalDrive(host.room, { slots: [
      { id: 'chief', status: 'failed', exchangeId: 'old' },
      { id: 'chief', status, exchangeId: 'new' },
    ] })
    assert.equal(host.room.goal.failureHold, undefined)
    assert.equal(clock.live().length, 0)
    assert.equal(host.goalChecks().length, 1)
  })
}

test('#3871 R5b: a later admin failure wins over earlier recovery and an interim working slot', async t => {
  const clock = withManualTimers(t, 990_000_000)
  const host = makeHarness()
  t.after(host.cleanup)
  await host.rt.goalDrive(host.room, { slots: [
    { id: 'chief', status: 'failed', exchangeId: 'old' },
    { id: 'chief', status: 'posted' },
    { id: 'chief', status: 'failed', exchangeId: 'last' },
    { id: 'chief', status: 'working' },
  ] })
  assert.equal(host.room.goal.failureHold.failureId, 'last')
  assert.deepEqual(clock.live().map(timer => timer.ms), [60_000])
  assert.equal(host.goalChecks().length, 0)
})
