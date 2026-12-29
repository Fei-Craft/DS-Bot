import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { GOAL_IDLE_NUDGES, GOAL_STAGE_REWORK_LIMIT } from '../src/host/constants.js'
import { install as installGoals } from '../src/host/goals.js'
import { fakeContext } from './fake-ctx.js'

const STAGES = [
  { title: 'Draft', acceptance: 'draft reviewed', tasks: [{ bot: 'Writer', task: 'write the draft' }] },
  { title: 'Check', acceptance: 'checks pass', tasks: [{ bot: 'Tester', task: 'run the checks' }] },
]

function makeSeed(goal) {
  return {
    version: 1,
    mainBotIds: ['a'],
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
      b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
      c: { id: 'c', name: 'Tester', role: 'Test', sessionId: 'c', createdAt: 3 },
    },
    rooms: {
      r1: {
        id: 'r1',
        name: 'Ops',
        members: ['a', 'b', 'c'],
        mode: 'admin',
        admin: 'a',
        named: true,
        sessions: { a: 'ga', b: 'gb', c: 'gc' },
        log: [],
        seq: 0,
        seen: {},
        ...(goal !== undefined ? { goal } : {}),
      },
    },
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 0,
  }
}

function makeActiveGoal(overrides = {}) {
  return {
    id: 'goal-active1',
    revision: 3,
    status: 'active',
    title: 'Ship it',
    objective: 'Ship the thing',
    acceptance: 'it is shipped',
    constraints: [],
    stages: [
      {
        id: 's1',
        title: 'Draft',
        acceptance: 'draft reviewed',
        status: 'active',
        tasks: [{ id: 't1', botId: 'b', task: 'write the draft', status: 'pending' }],
        reworks: 0,
      },
      {
        id: 's2',
        title: 'Check',
        acceptance: 'checks pass',
        status: 'pending',
        tasks: [{ id: 't2', botId: 'c', task: 'run the checks', status: 'pending' }],
        reworks: 0,
      },
    ],
    current: 0,
    nudges: 0,
    by: 'a',
    createdAt: 100,
    startedAt: 100,
    updatedAt: 100,
    events: [{ at: 100, kind: 'start', by: 'a' }],
    counter: { stage: 2, task: 2 },
    ...overrides,
  }
}

function makeHostCtx(agents) {
  const ctx = fakeContext()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      const cancelled = []
      agents.set(sessionId, {
        session: { id: sessionId },
        calls,
        cancelled,
        followup(message) { calls.push(message) },
        steer(message) { calls.push(message) },
        cancel(reason) { cancelled.push(reason) },
      })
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
  return { ctx, agentOf }
}

function makeUnitHarness({ goal, pastGoals, readOnlyReason = undefined, omitReadOnly = false } = {}) {
  const bots = {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
    c: { id: 'c', name: 'Tester', role: 'Test', sessionId: 'c', createdAt: 3 },
  }
  const room = {
    id: 'r1',
    name: 'Ops',
    members: ['a', 'b', 'c'],
    mode: 'admin',
    admin: 'a',
    named: true,
    sessions: { a: 'ga', b: 'gb', c: 'gc' },
    log: [],
    seq: 0,
    seen: {},
    ...(goal !== undefined ? { goal: structuredClone(goal) } : {}),
    ...(pastGoals !== undefined ? { pastGoals: structuredClone(pastGoals) } : {}),
  }
  const calls = {
    save: [],
    logRoom: [],
    relay: [],
    stopRoomWork: [],
    stopOtherRoomWork: [],
    stopMemberWork: [],
    deliver: [],
    settleRoomReports: [],
    clearRoomIdleStreak: [],
    warn: [],
  }
  let currentReadOnly = readOnlyReason
  let saveImpl = async () => {}
  let flushImpl = async () => {}
  const rt = {
    ctx: {
      sessions: {
        flush: async session => flushImpl(session),
      },
    },
    state: {
      mainBotIds: ['a'],
      bots,
      rooms: { r1: room },
    },
    teamTools: [],
    groupOwners: new Map([
      ['ga', { botId: 'a', roomId: 'r1' }],
      ['gb', { botId: 'b', roomId: 'r1' }],
      ['gc', { botId: 'c', roomId: 'r1' }],
    ]),
    taskOwners: new Map(),
    roomInbox: new Map(),
    roomProgress: new Map(),
    load: async () => {},
    save: async (opts) => {
      calls.save.push(opts)
      return saveImpl(opts)
    },
    botOf: id => bots[id],
    findBot: ref => Object.values(bots).find(bot => bot.name === ref || bot.id === ref),
    roomOf: id => (id === 'r1' ? room : undefined),
    pickRoom: (name) => (name === 'Ops' ? { room } : { error: `Unknown group chat "${name}".` }),
    selfOf: sessionId => ({ a: 'a', b: 'b', c: 'c', ga: 'a', gb: 'b', gc: 'c' }[sessionId]),
    isMain: id => id === 'a',
    isAdminOf: (r, id) => r.admin === id,
    sessionOfRoom: r => r.id,
    roomStopGenOf: () => 0,
    noteRoomRelayQueued: () => {},
    roomRelayTaken: () => {},
    resolveAgent: async (sessionId) => ({
      session: { id: sessionId },
      followup(message) { calls.relay.push({ sessionId, message }) },
    }),
    logRoom: (r, line) => {
      calls.logRoom.push({ roomId: r.id, line })
      r.seq += 1
      r.log.push({ ...line, seq: r.seq })
    },
    stopRoomWork: async (roomId) => { calls.stopRoomWork.push(roomId) },
    stopOtherRoomWork: async (roomId, self) => { calls.stopOtherRoomWork.push({ roomId, self }) },
    stopMemberWork: async (roomId, id) => { calls.stopMemberWork.push({ roomId, id }) },
    deliver: async (payload) => { calls.deliver.push(payload) },
    settleRoomReports: async (roomId) => { calls.settleRoomReports.push(roomId) },
    clearRoomIdleStreak: (roomId) => { calls.clearRoomIdleStreak.push(roomId) },
    hasRoomReportFor: () => false,
    workingInRoom: () => [],
    roomBatchPending: () => false,
    warn: (...args) => { calls.warn.push(args) },
  }
  if (!omitReadOnly) {
    rt.readOnly = () => currentReadOnly
  }
  installGoals(rt)
  const groupGoalTool = rt.teamTools.find(tool => tool.name === 'group_goal')
  const runTool = (args, sessionId = 'ga') => groupGoalTool.execute(args, { agent: { id: sessionId } })
  const assertNoSideEffects = (label = '') => {
    const prefix = label ? `${label}: ` : ''
    assert.equal(calls.logRoom.length, 0, `${prefix}must not announce`)
    assert.equal(calls.relay.length, 0, `${prefix}must not queue goal relay`)
    assert.equal(calls.stopRoomWork.length, 0, `${prefix}must not call stopRoomWork`)
    assert.equal(calls.stopOtherRoomWork.length, 0, `${prefix}must not call stopOtherRoomWork`)
    assert.equal(calls.stopMemberWork.length, 0, `${prefix}must not call stopMemberWork`)
    assert.equal(calls.deliver.length, 0, `${prefix}must not notify main bot`)
    assert.equal(calls.settleRoomReports.length, 0, `${prefix}must not settle room reports`)
    assert.equal(calls.clearRoomIdleStreak.length, 0, `${prefix}must not clear room idle streak`)
  }
  const resetCalls = () => {
    for (const list of Object.values(calls)) list.length = 0
  }
  return {
    rt,
    room,
    calls,
    runTool,
    assertNoSideEffects,
    resetCalls,
    setReadOnly: reason => { currentReadOnly = reason },
    setSaveImpl: fn => { saveImpl = fn },
    setFlushImpl: fn => { flushImpl = fn },
  }
}

test('real read-only host rejects goal mutations and skips goalDrive/goalSettled while keeping group_goal show readable', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-goal-ro-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(makeSeed(makeActiveGoal())))
  // Another live process holds state.lock before this host boots.
  writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other-host', since: Date.now() }))

  const agents = new Map()
  const { ctx, agentOf } = makeHostCtx(agents)
  const rt = createRuntime(ctx, { home, browserPlugin: false, diagnosticsFile: false, github: false })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  await rt.load()
  const readOnlyReason = rt.readOnly()
  assert.equal(typeof readOnlyReason, 'string', 'host must boot genuinely read-only when another process holds state.lock')
  assert.ok(readOnlyReason.length > 0)

  const diskBefore = readFileSync(join(home, 'state.json'), 'utf8')
  const goalBefore = structuredClone(rt.roomOf('r1').goal)
  const logLenBefore = rt.roomOf('r1').log.length

  const tool = (args, sessionId = 'ga') => rt.teamTools.find(d => d.name === 'group_goal').execute(args, { agent: { id: sessionId } })

  // Read-only `show` stays usable on a read-only host.
  const shown = await tool({ action: 'show' }, 'ga')
  assert.match(shown, /Goal: Ship it/)

  // Direct host mutations reject with bot/read-only and keep memory/log/relays untouched.
  const draftRes = await rt.goalDraft('r1', 'New goal')
  assert.deepEqual(draftRes, { error: readOnlyReason, code: 'bot/read-only' })

  for (const action of ['pause', 'stop']) {
    const controlRes = await rt.goalControl('r1', { goalId: goalBefore.id, action })
    assert.deepEqual(controlRes, { error: readOnlyReason, code: 'bot/read-only' })
  }

  for (const args of [
    { action: 'pause' },
    { action: 'stop', reason: 'no write' },
    { action: 'task', bot: 'Writer', status: 'working' },
    { action: 'revise', reason: 'change', title: 'Changed' },
  ]) {
    await assert.rejects(
      () => tool(args, 'ga'),
      (err) => err?.code === 'bot/read-only' && err?.message === readOnlyReason,
    )
  }

  // Idle drivers and synchronous mutators exit cleanly in read-only mode without nudging, parking, or mutating state.
  await rt.goalDrive(rt.roomOf('r1'), { stoppedOnly: false, slots: [{ id: 'a', worked: false }] })
  await rt.goalSettled(rt.roomOf('r1'))
  assert.equal(rt.goalUserStopped('r1'), undefined)
  rt.goalUserMessage('r1')
  rt.goalTaskWorking('r1', 'b')
  rt.goalTaskReported('r1', 'b')
  rt.goalTaskReset('r1', 'b', 'failed')
  assert.equal(rt.goalAdminCleared(rt.roomOf('r1'), 'test'), false)
  assert.equal(rt.goalMemberRemoved(rt.roomOf('r1'), 'b'), false)

  assert.deepEqual(rt.roomOf('r1').goal, goalBefore)
  assert.equal(rt.roomOf('r1').log.length, logLenBefore)
  assert.equal(agentOf('r1').calls.length, 0)
  assert.equal(agentOf('a').calls.length, 0)
  assert.equal(readFileSync(join(home, 'state.json'), 'utf8'), diskBefore)
})

test('real store lock loss during save({ required: true }) rejects, rolls back room.goal, and suppresses side effects', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-goal-locklost-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(makeSeed(makeActiveGoal())))

  const agents = new Map()
  const { ctx, agentOf } = makeHostCtx(agents)
  const rt = createRuntime(ctx, { home, browserPlugin: false, diagnosticsFile: false, github: false })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  await rt.load()
  assert.equal(rt.readOnly(), undefined, 'host initially owns state.lock')

  const diskBefore = readFileSync(join(home, 'state.json'), 'utf8')
  const goalBefore = structuredClone(rt.roomOf('r1').goal)
  const logLenBefore = rt.roomOf('r1').log.length

  // Another process steals state.lock without rt.refresh() having observed it yet.
  writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'stolen-lock', since: Date.now() }))
  assert.equal(rt.readOnly(), undefined, 'stale readOnly() has not observed lock loss yet')

  await assert.rejects(
    () => rt.goalControl('r1', { goalId: goalBefore.id, action: 'stop' }),
    /lost the state lock|cannot save the Bot team/i,
  )

  assert.deepEqual(rt.roomOf('r1').goal, goalBefore, 'in-memory goal must roll back when real required save loses the lock')
  assert.equal(rt.roomOf('r1').log.length, logLenBefore, 'no goal notice announced when required save failed')
  assert.equal(agentOf('r1').calls.length, 0)
  assert.equal(agentOf('a').calls.length, 0, 'no main bot outcome report sent when required save failed')
  assert.equal(readFileSync(join(home, 'state.json'), 'utf8'), diskBefore)
})

test('read-only guard blocks every mutation path without mutating state or firing side effects', async () => {
  const RO = 'This window is read-only. Close the other DS Bot window to make changes here.'

  // 1) goalDraft on empty room
  {
    const h = makeUnitHarness({ readOnlyReason: RO })
    const res = await h.rt.goalDraft('r1', 'Build v2')
    assert.deepEqual(res, { error: RO, code: 'bot/read-only' })
    assert.equal(h.room.goal, undefined)
    assert.equal(h.calls.save.length, 0)
    h.assertNoSideEffects('goalDraft read-only')
  }

  // 2) goalControl across pause, resume, stop, clear
  for (const [action, status] of [
    ['pause', 'active'],
    ['resume', 'paused'],
    ['stop', 'active'],
    ['clear', 'stopped'],
    ['clear', 'drafting'],
  ]) {
    const initial = makeActiveGoal({ status, ...(status === 'paused' ? { pausedBy: 'user' } : {}) })
    const h = makeUnitHarness({ goal: initial, readOnlyReason: RO })
    const before = structuredClone(h.room.goal)
    const res = await h.rt.goalControl('r1', { goalId: before.id, action, stopWork: true })
    assert.deepEqual(res, { error: RO, code: 'bot/read-only' })
    assert.deepEqual(h.room.goal, before)
    assert.equal(h.room.pastGoals, undefined)
    assert.equal(h.calls.save.length, 0)
    h.assertNoSideEffects(`goalControl(${action}) read-only`)
  }

  // 3) group_goal tool: show succeeds; every mutating action rejects with bot/read-only
  {
    const h = makeUnitHarness({ goal: makeActiveGoal(), readOnlyReason: RO })
    const before = structuredClone(h.room.goal)
    const ledger = await h.runTool({ action: 'show' }, 'ga')
    assert.match(ledger, /Goal: Ship it/)
    assert.equal(h.calls.save.length, 0)

    const mutatingCalls = [
      { action: 'draft', brief: 'new' },
      { action: 'start', objective: 'o', acceptance: 'a', stages: STAGES },
      { action: 'revise', reason: 'r', title: 'T2' },
      { action: 'task', bot: 'Writer', status: 'working' },
      { action: 'pass', evidence: 'ok' },
      { action: 'rework', reason: 'missing' },
      { action: 'complete', evidence: 'ok', summary: 'done' },
      { action: 'pause' },
      { action: 'resume' },
      { action: 'stop', reason: 'halt' },
    ]
    for (const args of mutatingCalls) {
      await assert.rejects(
        () => h.runTool(args, 'ga'),
        (err) => err?.code === 'bot/read-only' && err?.message === RO,
      )
    }
    assert.deepEqual(h.room.goal, before)
    assert.equal(h.calls.save.length, 0)
    h.assertNoSideEffects('group_goal mutating read-only')
  }

  // 4) goalDrive (all branches), goalSettled, goalUserStopped, goalUserMessage, admin/member hooks & task marks exit cleanly in read-only
  {
    const initial = makeActiveGoal({ nudges: GOAL_IDLE_NUDGES })
    initial.stages[0].tasks.push({ id: 't_working', botId: 'b', task: 'in flight', status: 'working' })
    const h = makeUnitHarness({ goal: initial, readOnlyReason: RO })
    const before = structuredClone(h.room.goal)
    await h.rt.goalDrive(h.room, { stoppedOnly: false, goalNudge: true, slots: [{ id: 'a', status: 'passed', worked: false }] })
    await h.rt.goalDrive(h.room, { stoppedOnly: false, userMessage: true, slots: [{ id: 'a', worked: false }] })
    await h.rt.goalDrive(h.room, { stoppedOnly: false, slots: [{ id: 'a', worked: false }] })
    await h.rt.goalSettled(h.room)
    assert.equal(h.rt.goalUserStopped('r1'), undefined)
    h.rt.goalUserMessage('r1')
    h.rt.goalTaskWorking('r1', 'b')
    h.rt.goalTaskReported('r1', 'b')
    h.rt.goalTaskReset('r1', 'b', 'failed')
    assert.equal(h.rt.goalAdminCleared(h.room, 'no admin'), false)
    assert.equal(h.rt.goalMemberRemoved(h.room, 'b'), false)
    assert.deepEqual(h.room.goal, before)
    assert.equal(h.calls.save.length, 0)
    h.assertNoSideEffects('goalDrive/goalSettled/sync mutators read-only')
  }
})

function assertTransactionalRequiredSave(saveCalls, label = '') {
  const prefix = label ? `${label}: ` : ''
  assert.equal(saveCalls.length, 1, `${prefix}expected exactly one transactional required save`)
  const opts = saveCalls[0]
  assert.equal(opts?.required, true, `${prefix}save must pass required: true`)
  assert.equal(opts?.syncRename, true, `${prefix}save must pass syncRename: true`)
  assert.equal(typeof opts?.stage, 'function', `${prefix}save must provide stage()`)
  assert.equal(typeof opts?.commit, 'function', `${prefix}save must provide commit()`)
}

test('goalDraft requires durable save, rolls back memory on save failure, and suppresses announce and relay', async () => {
  // 1) New draft fails on save({ required: true })
  {
    const h = makeUnitHarness()
    const err = Object.assign(new Error('lock lost'), { code: 'ELOCKLOST' })
    h.setSaveImpl(async () => { throw err })
    await assert.rejects(() => h.rt.goalDraft('r1', 'Ship v2'), err)
    assertTransactionalRequiredSave(h.calls.save, 'goalDraft new')
    assert.equal(Object.hasOwn(h.room, 'goal'), false, 'failed draft must roll back room.goal')
    assert.equal(Object.hasOwn(h.room, 'pastGoals'), false)
    h.assertNoSideEffects('goalDraft save failure')
  }

  // 2) Draft over a previous stopped goal rolls back both room.goal and room.pastGoals on save failure
  {
    const stopped = makeActiveGoal({ id: 'goal-old', status: 'stopped', reason: 'done earlier', endedAt: 200 })
    const h = makeUnitHarness({ goal: stopped })
    const beforeGoal = structuredClone(h.room.goal)
    const err = Object.assign(new Error('disk full'), { code: 'ENOSPC' })
    h.setSaveImpl(async () => { throw err })
    await assert.rejects(() => h.rt.goalDraft('r1', 'Next goal'), err)
    assertTransactionalRequiredSave(h.calls.save, 'goalDraft archive')
    assert.deepEqual(h.room.goal, beforeGoal, 'previous stopped goal must be restored')
    assert.equal(Object.hasOwn(h.room, 'pastGoals'), false, 'archived pastGoals entry must be rolled back')
    h.assertNoSideEffects('goalDraft archive save failure')
  }
})

test('goalControl requires durable save across pause/resume/stop/clear and rolls back with zero side effects on failure', async () => {
  const err = Object.assign(new Error('lock lost'), { code: 'ELOCKLOST' })

  // pause (stopWork: true and false)
  for (const stopWork of [true, false]) {
    const h = makeUnitHarness({ goal: makeActiveGoal() })
    const before = structuredClone(h.room.goal)
    h.setSaveImpl(async () => { throw err })
    await assert.rejects(() => h.rt.goalControl('r1', { goalId: before.id, action: 'pause', stopWork }), err)
    assertTransactionalRequiredSave(h.calls.save, `pause stopWork=${stopWork}`)
    assert.deepEqual(h.room.goal, before)
    h.assertNoSideEffects(`goalControl(pause, stopWork=${stopWork})`)
  }

  // resume
  {
    const h = makeUnitHarness({ goal: makeActiveGoal({ status: 'paused', pausedBy: 'user' }) })
    const before = structuredClone(h.room.goal)
    h.setSaveImpl(async () => { throw err })
    await assert.rejects(() => h.rt.goalControl('r1', { goalId: before.id, action: 'resume' }), err)
    assertTransactionalRequiredSave(h.calls.save, 'resume')
    assert.deepEqual(h.room.goal, before)
    h.assertNoSideEffects('goalControl(resume)')
  }

  // stop
  {
    const h = makeUnitHarness({ goal: makeActiveGoal() })
    const before = structuredClone(h.room.goal)
    h.setSaveImpl(async () => { throw err })
    await assert.rejects(() => h.rt.goalControl('r1', { goalId: before.id, action: 'stop' }), err)
    assertTransactionalRequiredSave(h.calls.save, 'stop')
    assert.deepEqual(h.room.goal, before)
    h.assertNoSideEffects('goalControl(stop)')
  }

  // clear (drafting and stopped)
  for (const status of ['drafting', 'stopped']) {
    const h = makeUnitHarness({ goal: makeActiveGoal({ status }) })
    const before = structuredClone(h.room.goal)
    h.setSaveImpl(async () => { throw err })
    await assert.rejects(() => h.rt.goalControl('r1', { goalId: before.id, action: 'clear' }), err)
    assertTransactionalRequiredSave(h.calls.save, `clear ${status}`)
    assert.deepEqual(h.room.goal, before)
    assert.equal(Object.hasOwn(h.room, 'pastGoals'), false)
    h.assertNoSideEffects(`goalControl(clear ${status})`)
  }
})

test('group_goal tool mutations require durable save and roll back state without firing side effects on save failure', async () => {
  const err = Object.assign(new Error('save failed'), { code: 'ELOCKLOST' })

  // 1) start over a stopped goal rolls back goal + pastGoals and skips clearRoomIdleStreak/announce
  {
    const prev = makeActiveGoal({ id: 'goal-prev', status: 'stopped', reason: 'old' })
    const h = makeUnitHarness({ goal: prev })
    const before = structuredClone(h.room.goal)
    h.setSaveImpl(async () => { throw err })
    await assert.rejects(
      () => h.runTool({ action: 'start', title: 'Fresh', objective: 'Do it', acceptance: 'green', stages: STAGES }, 'ga'),
      err,
    )
    assertTransactionalRequiredSave(h.calls.save, 'group_goal start')
    assert.deepEqual(h.room.goal, before)
    assert.equal(Object.hasOwn(h.room, 'pastGoals'), false)
    h.assertNoSideEffects('group_goal start')
  }

  // 2) stop inside room (would call stopOtherRoomWork) and outside room (would call stopRoomWork)
  for (const [label, sessionId, extra] of [
    ['inside room', 'ga', {}],
    ['outside room', 'a', { group: 'Ops' }],
  ]) {
    const h = makeUnitHarness({ goal: makeActiveGoal() })
    const before = structuredClone(h.room.goal)
    h.setSaveImpl(async () => { throw err })
    await assert.rejects(
      () => h.runTool({ action: 'stop', reason: 'abort', ...extra }, sessionId),
      err,
    )
    assertTransactionalRequiredSave(h.calls.save, `group_goal stop ${label}`)
    assert.deepEqual(h.room.goal, before)
    h.assertNoSideEffects(`group_goal stop ${label}`)
  }

  // 3) complete (would announce, notifyMainGoalOutcome, settleRoomReports)
  {
    const passedGoal = makeActiveGoal({
      current: 2,
      stages: makeActiveGoal().stages.map(stage => ({ ...stage, status: 'passed', tasks: stage.tasks.map(t => ({ ...t, status: 'done' })) })),
    })
    const h = makeUnitHarness({ goal: passedGoal })
    const before = structuredClone(h.room.goal)
    h.setSaveImpl(async () => { throw err })
    await assert.rejects(
      () => h.runTool({ action: 'complete', evidence: 'all tests green', summary: 'shipped' }, 'ga'),
      err,
    )
    assertTransactionalRequiredSave(h.calls.save, 'group_goal complete')
    assert.deepEqual(h.room.goal, before)
    h.assertNoSideEffects('group_goal complete')
  }

  // 4) rework hitting auto-pause limit (would announce + settleRoomReports)
  {
    const almostPaused = makeActiveGoal()
    almostPaused.stages[0].reworks = GOAL_STAGE_REWORK_LIMIT - 1
    almostPaused.stages[0].reworksSinceResume = GOAL_STAGE_REWORK_LIMIT - 1
    const h = makeUnitHarness({ goal: almostPaused })
    const before = structuredClone(h.room.goal)
    h.setSaveImpl(async () => { throw err })
    await assert.rejects(
      () => h.runTool({ action: 'rework', reason: 'still broken' }, 'ga'),
      err,
    )
    assertTransactionalRequiredSave(h.calls.save, 'group_goal rework')
    assert.deepEqual(h.room.goal, before)
    h.assertNoSideEffects('group_goal rework auto-pause')
  }

  // 5) task update rolls back status/note on save failure
  {
    const h = makeUnitHarness({ goal: makeActiveGoal() })
    const before = structuredClone(h.room.goal)
    h.setSaveImpl(async () => { throw err })
    await assert.rejects(
      () => h.runTool({ action: 'task', bot: 'Writer', status: 'working', note: 'started' }, 'ga'),
      err,
    )
    assertTransactionalRequiredSave(h.calls.save, 'group_goal task')
    assert.deepEqual(h.room.goal, before)
    h.assertNoSideEffects('group_goal task')
  }
})

test('goalDrive requires durable save on every transition, rolls back on save failure, and withholds relay/park notifications', async () => {
  const err = Object.assign(new Error('save failed'), { code: 'ELOCKLOST' })

  // 1) goalNudge + admin passed -> park
  {
    const h = makeUnitHarness({ goal: makeActiveGoal({ nudges: 1 }) })
    const before = structuredClone(h.room.goal)
    h.setSaveImpl(async () => { throw err })
    await assert.rejects(
      () => h.rt.goalDrive(h.room, { stoppedOnly: false, goalNudge: true, slots: [{ id: 'a', status: 'passed', worked: false }] }),
      err,
    )
    assertTransactionalRequiredSave(h.calls.save, 'goalDrive pass park')
    assert.deepEqual(h.room.goal, before)
    h.assertNoSideEffects('goalDrive admin pass park')
  }

  // 2) nudges >= GOAL_IDLE_NUDGES -> park + notifyMainGoalOutcome must NOT fire when save fails
  {
    const h = makeUnitHarness({ goal: makeActiveGoal({ nudges: GOAL_IDLE_NUDGES }) })
    const before = structuredClone(h.room.goal)
    h.setSaveImpl(async () => { throw err })
    await assert.rejects(
      () => h.rt.goalSettled(h.room),
      err,
    )
    assertTransactionalRequiredSave(h.calls.save, 'goalDrive budget park')
    assert.deepEqual(h.room.goal, before)
    h.assertNoSideEffects('goalDrive budget park')
  }

  // 3) normal nudge increment (with prior nudges reset via userMessage) -> queueGoalRelay must NOT fire when save fails
  {
    const h = makeUnitHarness({ goal: makeActiveGoal({ nudges: 1 }) })
    const before = structuredClone(h.room.goal)
    h.setSaveImpl(async () => { throw err })
    await assert.rejects(
      () => h.rt.goalDrive(h.room, { stoppedOnly: false, userMessage: true, slots: [{ id: 'a', worked: false }] }),
      err,
    )
    assertTransactionalRequiredSave(h.calls.save, 'goalDrive nudge')
    assert.deepEqual(h.room.goal, before, 'nudges reset and increment must both roll back on save failure')
    h.assertNoSideEffects('goalDrive nudge')
  }

  // 4) relay failure fallback park -> if fallback required save fails, roll back idle and do NOT settleRoomReports
  {
    const h = makeUnitHarness({ goal: makeActiveGoal({ nudges: 0 }) })
    let saveAttempt = 0
    h.setSaveImpl(async (opts) => {
      saveAttempt += 1
      assert.equal(opts?.required, true)
      assert.equal(opts?.syncRename, true)
      assert.equal(typeof opts?.stage, 'function')
      assert.equal(typeof opts?.commit, 'function')
      if (saveAttempt === 2) throw err
    })
    h.setFlushImpl(async () => { throw new Error('relay flush failed') })
    await h.rt.goalDrive(h.room, { stoppedOnly: false, slots: [{ id: 'a', worked: false }] })
    assert.equal(saveAttempt, 2)
    assert.equal(h.room.goal.nudges, 1, 'persisted nudge count remains')
    assert.equal(h.room.goal.idle, undefined, 'failed fallback park must roll back idle flag')
    assert.equal(h.calls.settleRoomReports.length, 0, 'must not settle room reports when fallback park save failed')
  }
})

test('concurrent overlapping goal mutations and interleaved sync helpers never leak failed state or clobber valid progress', async (t) => {
  // 1) Real store.js transactional save: overlapping goalControl('pause') + goalControl('stop')
  //    while state.lock is stolen must not expose uncommitted state or leak either failed mutation.
  {
    const home = mkdtempSync(join(tmpdir(), 'ds-bot-goal-concurrent-real-'))
    writeFileSync(join(home, 'state.json'), JSON.stringify(makeSeed(makeActiveGoal())))
    const agents = new Map()
    const { ctx, agentOf } = makeHostCtx(agents)
    const rt = createRuntime(ctx, { home, browserPlugin: false, diagnosticsFile: false, github: false })
    t.after(async () => {
      await ctx.dispose()
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    })
    await rt.load()
    const goalBefore = structuredClone(rt.roomOf('r1').goal)
    const diskBefore = readFileSync(join(home, 'state.json'), 'utf8')

    // Hold the first transactional save so the second mutation overlaps while the first is in flight.
    const realSave = rt.save
    let firstEntered
    const firstEnteredReady = new Promise(resolve => { firstEntered = resolve })
    let releaseFirst
    const firstGate = new Promise(resolve => { releaseFirst = resolve })
    let wrappedCount = 0
    rt.save = async (opts) => {
      wrappedCount += 1
      if (wrappedCount === 1) {
        firstEntered()
        await firstGate
      }
      return realSave(opts)
    }

    const p1 = rt.goalControl('r1', { goalId: goalBefore.id, action: 'pause' })
    await firstEnteredReady
    // While p1 is pending save, concurrent readers must NOT see uncommitted status='paused'.
    assert.equal(rt.roomOf('r1').goal.status, 'active', 'uncommitted pause must not be visible before commit')
    assert.equal(rt.roomOf('r1').goal.revision, goalBefore.revision)

    // Launch overlapping mutation p2 and steal state.lock before releasing p1.
    const p2 = rt.goalControl('r1', { goalId: goalBefore.id, action: 'stop' })
    writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other2', since: Date.now() }))
    releaseFirst()

    const [r1, r2] = await Promise.allSettled([p1, p2])
    assert.equal(r1.status, 'rejected', 'first overlapped mutation must reject on lock loss')
    const secondRejectedOrReadOnly = r2.status === 'rejected'
      || (r2.status === 'fulfilled' && r2.value?.code === 'bot/read-only')
    assert.equal(secondRejectedOrReadOnly, true, 'second overlapped mutation must reject or refuse with bot/read-only')
    assert.deepEqual(rt.roomOf('r1').goal, goalBefore, 'neither failed overlapped mutation may leak into room.goal')
    assert.equal(rt.roomOf('r1').log.length, 0)
    assert.equal(agentOf('r1').calls.length, 0)
    assert.equal(agentOf('a').calls.length, 0)
    assert.equal(readFileSync(join(home, 'state.json'), 'utf8'), diskBefore)
  }

  // 2) Delayed mock save failure interleaved with synchronous goalTaskWorking + goalUserMessage:
  //    failed pause must not leak status='paused' AND must not overwrite the valid sync progress.
  {
    const h = makeUnitHarness({ goal: makeActiveGoal({ nudges: 1 }) })
    const err = Object.assign(new Error('EIO'), { code: 'EIO' })
    let entered
    const enteredReady = new Promise(resolve => { entered = resolve })
    let release
    const gate = new Promise(resolve => { release = resolve })
    h.setSaveImpl(async (opts) => {
      if (opts?.required === true) {
        // Simulate real store.js staging synchronously and reverting before async I/O.
        const revert = opts.stage?.()
        try {
          assert.equal(h.room.goal.status, 'paused', 'staged snapshot sees candidate mutation')
        } finally {
          revert?.()
        }
        assert.equal(h.room.goal.status, 'active', 'room.goal reverted before async I/O')
        entered()
        await gate
        throw err
      }
    })

    const pausePromise = h.rt.goalControl('r1', { goalId: h.room.goal.id, action: 'pause' })
    await enteredReady
    // Interleaved sync helpers advance revision while pause's required save is still pending.
    h.rt.goalTaskWorking('r1', 'b')
    h.rt.goalUserMessage('r1')
    const revAfterSync = h.room.goal.revision
    assert.equal(h.room.goal.status, 'active')
    assert.equal(h.room.goal.stages[0].tasks[0].status, 'working')
    assert.equal(h.room.goal.nudges, 0)

    release()
    await assert.rejects(() => pausePromise, err)
    assert.equal(h.room.goal.status, 'active', 'failed pause must never leak into room.goal')
    assert.equal(h.room.goal.stages[0].tasks[0].status, 'working', 'interleaved goalTaskWorking must survive')
    assert.equal(h.room.goal.nudges, 0, 'interleaved goalUserMessage must survive')
    assert.equal(h.room.goal.revision, revAfterSync, 'interleaved revision must not be clobbered')
    h.assertNoSideEffects('interleaved failed pause')
  }

  // 3) Delayed mock save failure with two concurrent async mutations (pause fails, stop succeeds):
  //    per-room serialization ensures stop runs on clean active state instead of stale uncommitted pause.
  {
    const h = makeUnitHarness({ goal: makeActiveGoal() })
    const err = Object.assign(new Error('transient EIO'), { code: 'EIO' })
    let entered
    const enteredReady = new Promise(resolve => { entered = resolve })
    let release
    const gate = new Promise(resolve => { release = resolve })
    let requiredAttempt = 0
    h.setSaveImpl(async (opts) => {
      if (opts?.required !== true) return
      requiredAttempt += 1
      if (requiredAttempt === 1) {
        entered()
        await gate
        throw err
      }
    })

    const pPause = h.rt.goalControl('r1', { goalId: h.room.goal.id, action: 'pause' })
    await enteredReady
    const pStop = h.rt.goalControl('r1', { goalId: h.room.goal.id, action: 'stop' })
    release()

    await assert.rejects(() => pPause, err)
    assert.deepEqual(await pStop, {})
    assert.equal(h.room.goal.status, 'stopped')
    assert.equal(h.room.goal.pausedBy, undefined, 'failed pause metadata must not leak into subsequent stop')
    assert.equal(h.calls.logRoom.length, 1)
    assert.equal(h.calls.logRoom[0].line.event, 'stop')
    assert.equal(h.calls.stopRoomWork.length, 1)
  }

  // 4) goalDrive park superseded by goalUserMessage during in-flight save must not clobber woken state or notify Main Bot.
  {
    const h = makeUnitHarness({ goal: makeActiveGoal({ nudges: GOAL_IDLE_NUDGES }) })
    let entered
    const enteredReady = new Promise(resolve => { entered = resolve })
    let release
    const gate = new Promise(resolve => { release = resolve })
    h.setSaveImpl(async (opts) => {
      if (opts?.required !== true) return
      entered()
      await gate
      const revert = opts.stage?.()
      revert?.()
      opts.commit?.()
    })

    const drive = h.rt.goalDrive(h.room, { stoppedOnly: false, slots: [{ id: 'a', worked: false }] })
    await enteredReady
    h.rt.goalUserMessage('r1')
    assert.equal(h.room.goal.nudges, 0)
    assert.equal(h.room.goal.idle, undefined)
    release()
    await drive
    assert.equal(h.room.goal.idle, undefined, 'superseded park must not re-park woken goal')
    assert.equal(h.room.goal.nudges, 0)
    assert.equal(h.calls.deliver.length, 0, 'superseded park must not notify Main Bot')
  }
})

test('minimal runtime mocks without rt.readOnly keep working and receive { required: true } on save', async () => {
  const h = makeUnitHarness({ omitReadOnly: true })
  assert.equal(h.rt.readOnly, undefined)

  assert.deepEqual(await h.rt.goalDraft('r1', 'Draft goal'), {})
  assert.equal(h.calls.save[0]?.required, true)
  assert.equal(h.room.goal.status, 'drafting')
  assert.equal(h.calls.relay.length, 1)

  h.resetCalls()
  const started = await h.runTool({ action: 'start', title: 'Go', objective: 'Obj', acceptance: 'Acc', stages: STAGES }, 'ga')
  assert.match(started, /Started\./)
  assert.equal(h.calls.save[0]?.required, true)
  assert.equal(h.room.goal.status, 'active')

  h.resetCalls()
  assert.deepEqual(await h.rt.goalControl('r1', { goalId: h.room.goal.id, action: 'pause' }), {})
  assert.equal(h.calls.save[0]?.required, true)
  assert.equal(h.room.goal.status, 'paused')

  h.resetCalls()
  assert.deepEqual(await h.rt.goalControl('r1', { goalId: h.room.goal.id, action: 'resume' }), {})
  assert.equal(h.calls.save[0]?.required, true)
  assert.equal(h.room.goal.status, 'active')

  h.resetCalls()
  await h.rt.goalDrive(h.room, { stoppedOnly: false, slots: [{ id: 'a', worked: false }] })
  assert.equal(h.calls.save[0]?.required, true)
  assert.equal(h.room.goal.nudges, 1)
  assert.equal(h.calls.relay.length, 1)
})
