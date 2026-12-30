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

test('real store lock loss during save({ required: true }) normalizes read-only takeover or rejects ELOCKLOST, rolls back room.goal, and suppresses side effects', async (t) => {
  // 1) Another live process steals state.lock before save() enters store.js writable():
  //    store.js claimLock() transitions the host to read-only and rejects with an uncoded Error;
  //    commitGoalTransaction must normalize it to bot/read-only without mutating state or firing side effects.
  {
    const home = mkdtempSync(join(tmpdir(), 'ds-bot-goal-locklost-ro-'))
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

    const res = await rt.goalControl('r1', { goalId: goalBefore.id, action: 'stop' })
    assert.equal(res.code, 'bot/read-only', 'writable()/claimLock() takeover must normalize to bot/read-only')
    assert.equal(res.error, rt.readOnly())
    assert.deepEqual(rt.roomOf('r1').goal, goalBefore, 'in-memory goal must stay unchanged on lock takeover')
    assert.equal(rt.roomOf('r1').log.length, logLenBefore, 'no goal notice announced when required save failed')
    assert.equal(agentOf('r1').calls.length, 0)
    assert.equal(agentOf('a').calls.length, 0, 'no main bot outcome report sent when required save failed')
    assert.equal(readFileSync(join(home, 'state.json'), 'utf8'), diskBefore)
  }

  // 2) Lock stolen mid-writeFile (after writable() passed, caught in ensureLock() as ELOCKLOST):
  //    rt.readOnly() is still undefined, so goalControl rejects with ELOCKLOST, rolls back, and suppresses side effects.
  {
    const h = makeRealHost(t, makeActiveGoal())
    await h.rt.load()
    const diskBefore = readFileSync(join(h.home, 'state.json'), 'utf8')
    const goalBefore = structuredClone(h.rt.roomOf('r1').goal)
    const logLenBefore = h.rt.roomOf('r1').log.length

    const restore = h.injectInWriteFileWindow(() => {
      writeFileSync(join(h.home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other-mid', since: Date.now() }))
    })

    await assert.rejects(
      () => h.rt.goalControl('r1', { goalId: goalBefore.id, action: 'stop' }),
      err => err?.code === 'ELOCKLOST',
    )
    assert.equal(restore(), 1)
    assert.deepEqual(h.rt.roomOf('r1').goal, goalBefore, 'in-memory goal must roll back on mid-write ELOCKLOST')
    assert.equal(h.rt.roomOf('r1').log.length, logLenBefore)
    assert.equal(h.agentOf('r1').calls.length, 0)
    assert.equal(h.agentOf('a').calls.length, 0)
    assert.equal(readFileSync(join(h.home, 'state.json'), 'utf8'), diskBefore)
  }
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
  assert.equal(typeof opts?.beforeCommit, 'function', `${prefix}save must provide beforeCommit()`)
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
    const isRejectedOrReadOnly = r => r.status === 'rejected'
      || (r.status === 'fulfilled' && r.value?.code === 'bot/read-only')
    assert.equal(isRejectedOrReadOnly(r1), true, 'first overlapped mutation must reject or refuse with bot/read-only on lock takeover')
    assert.equal(isRejectedOrReadOnly(r2), true, 'second overlapped mutation must reject or refuse with bot/read-only')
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

function makeRealHost(t, goal) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-goal-race-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(makeSeed(goal)))
  const agents = new Map()
  const { ctx, agentOf } = makeHostCtx(agents)
  const warnings = []
  const origWarn = ctx.logger.warn.bind(ctx.logger)
  ctx.logger.warn = (...args) => {
    warnings.push(args.map(String).join(' '))
    return origWarn(...args)
  }
  const rt = createRuntime(ctx, { home, browserPlugin: false, diagnosticsFile: false, github: false })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const tool = (args, sessionId = 'ga') => rt.teamTools.find(d => d.name === 'group_goal').execute(args, { agent: { id: sessionId } })
  const readDiskState = () => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  const injectInWriteFileWindow = (onWriteFileWindow, { maxInjections = 1 } = {}) => {
    const origSave = rt.save
    let injections = 0
    rt.save = function wrappedSave(opts, ...rest) {
      if (typeof opts?.beforeCommit === 'function' && injections < maxInjections) {
        let beforeCommitCalls = 0
        const origBeforeCommit = opts.beforeCommit
        return origSave.call(this, {
          ...opts,
          beforeCommit: () => {
            beforeCommitCalls += 1
            // In real store.js queueWrite, the 2nd ensureLock/beforeCommit call runs
            // immediately after `await writeFile(temp, snapshot, { flush: true })`
            // and before `replaceFile(temp, statePath, ...)`.
            if (beforeCommitCalls === 2 && injections < maxInjections) {
              injections += 1
              onWriteFileWindow(injections)
            }
            return origBeforeCommit()
          },
        }, ...rest)
      }
      return origSave.call(this, opts, ...rest)
    }
    return () => {
      rt.save = origSave
      return injections
    }
  }
  return { home, ctx, rt, agents, agentOf, warnings, tool, readDiskState, injectInWriteFileWindow }
}

test('beforeCommit guards real store.js writeFile window against all unlocked sync goal mutators', async (t) => {
  // 1) goalAdminCleared during writeFile:
  //    - goalDrive (abortIfStale: true) aborts before replaceFile with zero disk overwrite and zero relay
  //    - group_goal pass & goalControl('pause') (abortIfStale: false) retry against live paused state and refuse
  {
    const h = makeRealHost(t, makeActiveGoal())
    await h.rt.load()
    const diskBefore = readFileSync(join(h.home, 'state.json'), 'utf8')
    const restore = h.injectInWriteFileWindow(() => {
      const room = h.rt.roomOf('r1')
      room.admin = null
      h.rt.goalAdminCleared(room, 'admin removed mid-write')
    })
    await h.rt.goalDrive(h.rt.roomOf('r1'), { stoppedOnly: false, slots: [{ id: 'a', worked: false }] })
    assert.equal(restore(), 1)
    assert.equal(h.rt.roomOf('r1').goal.status, 'paused')
    assert.equal(h.rt.roomOf('r1').goal.pausedBy, 'system')
    assert.equal(h.rt.roomOf('r1').goal.nudges, 0)
    assert.equal(readFileSync(join(h.home, 'state.json'), 'utf8'), diskBefore, 'aborted goalDrive must not overwrite state.json on disk')
    assert.equal(h.agentOf('r1').calls.length, 0, 'aborted goalDrive must not queue relay')
    assert.equal(h.warnings.some(msg => msg.includes('state write failed')), false, 'beforeCommit abort must not warn as state write failed')
  }

  {
    const h = makeRealHost(t, makeActiveGoal())
    await h.rt.load()
    const diskBefore = readFileSync(join(h.home, 'state.json'), 'utf8')
    const restore = h.injectInWriteFileWindow(() => {
      const room = h.rt.roomOf('r1')
      room.admin = null
      h.rt.goalAdminCleared(room, 'admin cleared mid-pass')
    })
    const reply = await h.tool({ action: 'pass', evidence: 'looks good' }, 'ga')
    assert.equal(restore(), 1)
    assert.match(reply, /paused/i, 'retried group_goal pass must refuse after concurrent goalAdminCleared')
    assert.equal(h.rt.roomOf('r1').goal.status, 'paused')
    assert.equal(h.rt.roomOf('r1').goal.pausedBy, 'system')
    assert.equal(h.rt.roomOf('r1').goal.current, 0, 'stage must not advance')
    assert.equal(readFileSync(join(h.home, 'state.json'), 'utf8'), diskBefore, 'stale pass snapshot must never hit disk')
    assert.equal(h.warnings.some(msg => msg.includes('state write failed')), false)
  }

  {
    const h = makeRealHost(t, makeActiveGoal())
    await h.rt.load()
    const goalId = h.rt.roomOf('r1').goal.id
    const diskBefore = readFileSync(join(h.home, 'state.json'), 'utf8')
    const restore = h.injectInWriteFileWindow(() => {
      const room = h.rt.roomOf('r1')
      room.admin = null
      h.rt.goalAdminCleared(room, 'admin cleared mid-pause')
    })
    const res = await h.rt.goalControl('r1', { goalId, action: 'pause' })
    assert.equal(restore(), 1)
    assert.match(String(res.error ?? ''), /paused/i, 'retried user pause must refuse instead of overwriting system pause')
    assert.equal(h.rt.roomOf('r1').goal.pausedBy, 'system')
    assert.equal(readFileSync(join(h.home, 'state.json'), 'utf8'), diskBefore)
    assert.equal(h.warnings.some(msg => msg.includes('state write failed')), false)
  }

  // 2) Admin cleared during writeFile while goal is drafting (room.goal itself untouched):
  //    group_goal start must abort in beforeCommit and refuse on retry instead of activating without admin.
  {
    const h = makeRealHost(t, makeActiveGoal({ status: 'drafting', brief: 'Draft plan', stages: [], current: -1 }))
    await h.rt.load()
    const diskBefore = readFileSync(join(h.home, 'state.json'), 'utf8')
    const restore = h.injectInWriteFileWindow(() => {
      h.rt.roomOf('r1').admin = null
    })
    const reply = await h.tool({ action: 'start', title: 'Go', objective: 'Obj', acceptance: 'Acc', stages: STAGES }, 'ga')
    assert.equal(restore(), 1)
    assert.match(reply, /has no admin/i)
    assert.equal(h.rt.roomOf('r1').goal.status, 'drafting')
    assert.equal(readFileSync(join(h.home, 'state.json'), 'utf8'), diskBefore)
    assert.equal(h.warnings.some(msg => msg.includes('state write failed')), false)
  }

  // 3) goalUserStopped during writeFile:
  //    - goalDrive (abortIfStale: true) aborts before replaceFile without clobbering idle=true or nudging
  //    - group_goal task (abortIfStale: false) retries on top of idle=true and preserves idle=true on disk
  {
    const h = makeRealHost(t, makeActiveGoal())
    await h.rt.load()
    let stopParkSave
    const restore = h.injectInWriteFileWindow(() => {
      stopParkSave = h.rt.goalUserStopped('r1')
    })
    await h.rt.goalDrive(h.rt.roomOf('r1'), { stoppedOnly: false, slots: [{ id: 'a', worked: false }] })
    assert.equal(restore(), 1)
    await stopParkSave
    assert.equal(h.rt.roomOf('r1').goal.idle, true)
    assert.equal(h.rt.roomOf('r1').goal.nudges, 0)
    assert.equal(h.readDiskState().rooms.r1.goal.idle, true)
    assert.equal(h.readDiskState().rooms.r1.goal.nudges, 0)
    assert.equal(h.agentOf('r1').calls.length, 0)
    assert.equal(h.warnings.some(msg => msg.includes('state write failed')), false)
  }

  {
    const h = makeRealHost(t, makeActiveGoal())
    await h.rt.load()
    let stopParkSave
    const restore = h.injectInWriteFileWindow(() => {
      stopParkSave = h.rt.goalUserStopped('r1')
    })
    await h.tool({ action: 'task', bot: 'Writer', status: 'working', note: 'drafting' }, 'ga')
    assert.equal(restore(), 1)
    await stopParkSave
    const diskGoal = h.readDiskState().rooms.r1.goal
    assert.equal(h.rt.roomOf('r1').goal.idle, true, 'retried task update must preserve concurrent goalUserStopped idle flag')
    assert.equal(h.rt.roomOf('r1').goal.stages[0].tasks[0].status, 'working')
    assert.equal(diskGoal.idle, true)
    assert.equal(diskGoal.stages[0].tasks[0].status, 'working')
    assert.equal(h.warnings.some(msg => msg.includes('state write failed')), false)
  }

  // 4) goalMemberRemoved during writeFile:
  //    - goalDrive aborts before replaceFile without clobbering member-left note
  //    - group_goal revise assigning the removed member retries and refuses cleanly
  {
    const h = makeRealHost(t, makeActiveGoal())
    await h.rt.load()
    const diskBefore = readFileSync(join(h.home, 'state.json'), 'utf8')
    const restore = h.injectInWriteFileWindow(() => {
      const room = h.rt.roomOf('r1')
      room.members = ['a', 'c']
      h.rt.goalMemberRemoved(room, 'b')
    })
    await h.rt.goalDrive(h.rt.roomOf('r1'), { stoppedOnly: false, slots: [{ id: 'a', worked: false }] })
    assert.equal(restore(), 1)
    assert.match(h.rt.roomOf('r1').goal.stages[0].tasks[0].note ?? '', /Member left the group/i)
    assert.equal(readFileSync(join(h.home, 'state.json'), 'utf8'), diskBefore)
    assert.equal(h.agentOf('r1').calls.length, 0)
  }

  {
    const h = makeRealHost(t, makeActiveGoal())
    await h.rt.load()
    const diskBefore = readFileSync(join(h.home, 'state.json'), 'utf8')
    const restore = h.injectInWriteFileWindow(() => {
      const room = h.rt.roomOf('r1')
      room.members = ['a', 'c']
      h.rt.goalMemberRemoved(room, 'b')
    })
    const reply = await h.tool({ action: 'revise', reason: 'update plan', stages: STAGES }, 'ga')
    assert.equal(restore(), 1)
    assert.match(reply, /Writer is not a member/i, 'retried revise must reject removed member')
    assert.match(h.rt.roomOf('r1').goal.stages[0].tasks[0].note ?? '', /Member left the group/i)
    assert.equal(readFileSync(join(h.home, 'state.json'), 'utf8'), diskBefore)
  }

  // 5) goalTaskReported during writeFile:
  //    - goalDrive aborts before replaceFile without clobbering reported task
  //    - group_goal task on another task retries and persists BOTH reported + updated task to disk
  {
    const goal = makeActiveGoal()
    goal.stages[0].tasks = [
      { id: 't1', botId: 'b', task: 'write the draft', status: 'working' },
      { id: 't2', botId: 'c', task: 'prep checks', status: 'pending' },
    ]
    const h = makeRealHost(t, goal)
    await h.rt.load()
    const restore = h.injectInWriteFileWindow(() => {
      h.rt.goalTaskReported('r1', 'b')
    })
    await h.rt.goalDrive(h.rt.roomOf('r1'), { stoppedOnly: false, slots: [{ id: 'a', worked: false }] })
    assert.equal(restore(), 1)
    assert.equal(h.rt.roomOf('r1').goal.stages[0].tasks[0].status, 'reported')
    assert.equal(h.rt.roomOf('r1').goal.nudges, 0)
    assert.equal(h.agentOf('r1').calls.length, 0)
  }

  {
    const goal = makeActiveGoal()
    goal.stages[0].tasks = [
      { id: 't1', botId: 'b', task: 'write the draft', status: 'working' },
      { id: 't2', botId: 'c', task: 'prep checks', status: 'pending' },
    ]
    const h = makeRealHost(t, goal)
    await h.rt.load()
    const restore = h.injectInWriteFileWindow(() => {
      h.rt.goalTaskReported('r1', 'b')
    })
    await h.tool({ action: 'task', bot: 'Tester', status: 'working', note: 'starting' }, 'ga')
    assert.equal(restore(), 1)
    const diskTasks = h.readDiskState().rooms.r1.goal.stages[0].tasks
    assert.equal(h.rt.roomOf('r1').goal.stages[0].tasks[0].status, 'reported', 'concurrent goalTaskReported must survive retry')
    assert.equal(h.rt.roomOf('r1').goal.stages[0].tasks[1].status, 'working')
    assert.equal(diskTasks[0].status, 'reported')
    assert.equal(diskTasks[1].status, 'working')
    assert.equal(h.warnings.some(msg => msg.includes('state write failed')), false)
  }

  // 6) goalUserMessage during writeFile:
  //    - goalDrive park (nudges >= GOAL_IDLE_NUDGES) aborts before replaceFile: zero disk park, zero Main Bot report
  //    - group_goal rework near rework-limit retries on reset reworksSinceResume=0 and avoids false auto-pause
  {
    const h = makeRealHost(t, makeActiveGoal({ nudges: GOAL_IDLE_NUDGES }))
    await h.rt.load()
    const restore = h.injectInWriteFileWindow(() => {
      h.rt.goalUserMessage('r1')
    })
    await h.rt.goalDrive(h.rt.roomOf('r1'), { stoppedOnly: false, slots: [{ id: 'a', worked: false }] })
    assert.equal(restore(), 1)
    assert.equal(h.rt.roomOf('r1').goal.idle, undefined)
    assert.equal(h.rt.roomOf('r1').goal.nudges, 0)
    assert.equal(h.readDiskState().rooms.r1.goal.idle, undefined, 'stale park must never hit disk')
    assert.equal(h.agentOf('a').calls.length, 0, 'aborted park must not notify Main Bot')
  }

  {
    const almostPaused = makeActiveGoal()
    almostPaused.stages[0].reworks = GOAL_STAGE_REWORK_LIMIT - 1
    almostPaused.stages[0].reworksSinceResume = GOAL_STAGE_REWORK_LIMIT - 1
    const h = makeRealHost(t, almostPaused)
    await h.rt.load()
    const restore = h.injectInWriteFileWindow(() => {
      h.rt.goalUserMessage('r1')
    })
    const reply = await h.tool({ action: 'rework', reason: 'fix edge case' }, 'ga')
    assert.equal(restore(), 1)
    assert.match(reply, /Sent back\./)
    assert.equal(h.rt.roomOf('r1').goal.status, 'active', 'user message reset rework streak so retry must not auto-pause')
    assert.equal(h.rt.roomOf('r1').goal.stages[0].reworksSinceResume, 1)
    assert.equal(h.readDiskState().rooms.r1.goal.status, 'active')
    assert.equal(h.readDiskState().rooms.r1.goal.stages[0].reworksSinceResume, 1)
  }

  // 7) Unbounded conflict loop is bounded and returns a clear stale error without clobbering memory or disk
  {
    const h = makeRealHost(t, makeActiveGoal())
    await h.rt.load()
    const goalId = h.rt.roomOf('r1').goal.id
    const diskBefore = readFileSync(join(h.home, 'state.json'), 'utf8')
    const restore = h.injectInWriteFileWindow(() => {
      h.rt.roomOf('r1').goal.revision += 1
    }, { maxInjections: 10 })
    const res = await h.rt.goalControl('r1', { goalId, action: 'pause' })
    const attempts = restore()
    assert.equal(attempts, 4, 'bounded retry must stop after 4 attempts')
    assert.equal(res.code, 'bot/stale')
    assert.match(String(res.error ?? ''), /concurrently/i)
    assert.equal(h.rt.roomOf('r1').goal.status, 'active', 'exhausted retry must not overwrite memory')
    assert.equal(readFileSync(join(h.home, 'state.json'), 'utf8'), diskBefore, 'exhausted retry must not overwrite disk')
    assert.equal(h.warnings.some(msg => msg.includes('state write failed')), false)
  }
})

test('deleteRoom and store.adopt() during withRoomGoalLock and store.js writing queue reject phantom goal transactions and side effects', async (t) => {
  // 1) Room deleted while queued behind withRoomGoalLock:
  //    group_goal (must NOT fall back to detached `room`), goalControl, goalDraft, and goalDrive all bail cleanly.
  {
    let liveRoom = true
    const h = makeUnitHarness({ goal: makeActiveGoal() })
    h.rt.roomOf = id => (id === 'r1' && liveRoom ? h.room : undefined)
    let firstEntered
    const firstEnteredReady = new Promise(resolve => { firstEntered = resolve })
    let releaseFirst
    const firstGate = new Promise(resolve => { releaseFirst = resolve })
    let saveCount = 0
    h.setSaveImpl(async (opts) => {
      saveCount += 1
      if (saveCount === 1) {
        firstEntered()
        await firstGate
      }
      const revert = opts?.stage?.()
      revert?.()
      opts?.beforeCommit?.()
      opts?.commit?.()
    })

    const blocker = h.rt.goalControl('r1', { goalId: h.room.goal.id, action: 'pause' })
    await firstEnteredReady

    // Enqueue all 4 entry points while room still exists (group_goal resolves `room` before the lock).
    const queuedTool = h.runTool({ action: 'stop', reason: 'should fail after delete' }, 'ga')
    const queuedControl = h.rt.goalControl('r1', { goalId: h.room.goal.id, action: 'stop' })
    const queuedDraft = h.rt.goalDraft('r1', 'New draft after delete')
    const queuedDrive = h.rt.goalDrive(h.room, { stoppedOnly: false, slots: [{ id: 'a', worked: false }] })
    await Promise.resolve()

    // Delete the room while all 4 are waiting on withRoomGoalLock, then release the blocker.
    liveRoom = false
    delete h.rt.state.rooms.r1
    releaseFirst()

    const [resBlocker, resTool, resControl, resDraft] = await Promise.all([
      blocker,
      queuedTool,
      queuedControl,
      queuedDraft,
      queuedDrive,
    ])
    assert.deepEqual(resBlocker, { error: 'Unknown group chat' })
    assert.equal(resTool, 'Unknown group chat', 'group_goal must not fall back to detached room')
    assert.deepEqual(resControl, { error: 'Unknown group chat' })
    assert.deepEqual(resDraft, { error: 'Unknown group chat' })
    assert.equal(saveCount, 1, 'queued operations on deleted room must never enqueue further saves')
    h.assertNoSideEffects('room deleted while queued on withRoomGoalLock')
  }

  // 2) Real deleteRoom queued ahead on store.js `writing`:
  //    goalDraft, goalControl, group_goal, and goalDrive enter while room still exists
  //    (during deleteRoom's real async writeFile window), enqueue behind deleteRoom on
  //    store.js `writing`, then deleteRoom commits deletion before their stage() runs ->
  //    all abort in stage() with zero phantom commits or side effects.
  for (const kind of ['group_goal_complete', 'goalControl_stop', 'goalDraft', 'goalDrive']) {
    const initialGoal = kind === 'goalDraft'
      ? undefined
      : kind === 'group_goal_complete'
        ? makeActiveGoal({
            current: 2,
            stages: makeActiveGoal().stages.map(s => ({ ...s, status: 'passed', tasks: s.tasks.map(tk => ({ ...tk, status: 'done' })) })),
          })
        : makeActiveGoal()
    const h = makeRealHost(t, initialGoal)
    await h.rt.load()
    const detachedRoom = h.rt.roomOf('r1')
    const goalId = detachedRoom.goal?.id

    let opPromise
    let opEnqueuedWhileRoomLive = false
    let deleteCommitted = false
    let opStageSawDeleteCommitted = false
    const origSave = h.rt.save
    let wrappedDelete = false
    h.rt.save = function wrappedOrderSave(opts, ...rest) {
      if (!wrappedDelete && opts?.lease !== undefined && typeof opts?.stage === 'function' && typeof opts?.commit === 'function') {
        wrappedDelete = true
        const origStage = opts.stage
        const origCommit = opts.commit
        return origSave.call(this, {
          ...opts,
          stage: () => {
            const revert = origStage()
            // After store.js's synchronous stage()->JSON.stringify()->revert() completes and
            // before deleteRoom's async mkdir/writeFile finishes, launch the goal operation
            // so it resolves `detachedRoom` as still live and queues strictly behind deleteRoom.
            queueMicrotask(() => {
              if (kind === 'group_goal_complete') {
                opPromise = h.tool({ action: 'complete', evidence: 'done', summary: 'shipped' }, 'ga')
              } else if (kind === 'goalControl_stop') {
                opPromise = h.rt.goalControl('r1', { goalId, action: 'stop' })
              } else if (kind === 'goalDraft') {
                opPromise = h.rt.goalDraft('r1', 'Ghost draft')
              } else {
                opPromise = h.rt.goalDrive(detachedRoom, { stoppedOnly: false, slots: [{ id: 'a', worked: false }] })
              }
            })
            return revert
          },
          commit: () => {
            origCommit()
            deleteCommitted = true
          },
        }, ...rest)
      }
      if (wrappedDelete && typeof opts?.stage === 'function' && typeof opts?.beforeCommit === 'function') {
        opEnqueuedWhileRoomLive = h.rt.roomOf('r1') === detachedRoom && !deleteCommitted
        const origOpStage = opts.stage
        return origSave.call(this, {
          ...opts,
          stage: () => {
            opStageSawDeleteCommitted = deleteCommitted && h.rt.roomOf('r1') === undefined
            return origOpStage()
          },
        }, ...rest)
      }
      return origSave.call(this, opts, ...rest)
    }

    let stopRoomWorkCalls = 0
    const origStopRoomWork = h.rt.stopRoomWork
    h.rt.stopRoomWork = async (...args) => {
      stopRoomWorkCalls += 1
      return origStopRoomWork?.(...args)
    }

    await h.rt.deleteRoom('r1')
    assert.ok(opPromise !== undefined, `${kind}: goal operation must have launched during deleteRoom writeFile`)
    const opResult = await opPromise

    assert.equal(opEnqueuedWhileRoomLive, true, `${kind}: goal tx must have queued on writing while room was still live`)
    assert.equal(opStageSawDeleteCommitted, true, `${kind}: goal tx stage() must run after deleteRoom commit`)
    assert.equal(h.rt.roomOf('r1'), undefined)
    assert.equal(h.readDiskState().rooms.r1, undefined, `${kind}: deleted room must stay deleted on disk`)
    if (kind === 'group_goal_complete') assert.equal(opResult, 'Unknown group chat')
    else if (kind === 'goalControl_stop' || kind === 'goalDraft') assert.deepEqual(opResult, { error: 'Unknown group chat' })
    assert.equal(stopRoomWorkCalls, 0, `${kind}: must not invoke stopRoomWork on deleted room`)
    assert.equal(h.agentOf('r1').calls.length, 0, `${kind}: must not queue goal relay on deleted room`)
    assert.equal(h.agentOf('a').calls.length, 0, `${kind}: must not emit Main Bot outcome for deleted room`)
    assert.equal(h.warnings.some(msg => msg.includes('state write failed')), false, `${kind}: must not warn state write failed`)
  }

  // 3) store.adopt()-style room object replacement (rt.roomOf('r1') returns a fresh object !== detachedRoom):
  //    both goalDrive's main lock and relay-failure fallback lock reject the detached room with zero side effects.
  {
    const h = makeUnitHarness({ goal: makeActiveGoal() })
    const detachedRoom = h.room
    const adoptedRoom = structuredClone(detachedRoom)
    let activeRoom = detachedRoom
    h.rt.roomOf = id => (id === 'r1' ? activeRoom : undefined)

    // Case 3a: room replaced before goalDrive enters stage()
    let entered
    const enteredReady = new Promise(resolve => { entered = resolve })
    let release
    const gate = new Promise(resolve => { release = resolve })
    h.setSaveImpl(async (opts) => {
      entered()
      await gate
      const revert = opts?.stage?.()
      revert?.()
      opts?.beforeCommit?.()
      opts?.commit?.()
    })
    const drive = h.rt.goalDrive(detachedRoom, { stoppedOnly: false, slots: [{ id: 'a', worked: false }] })
    await enteredReady
    activeRoom = adoptedRoom
    h.rt.state.rooms.r1 = adoptedRoom
    release()
    await drive
    assert.equal(adoptedRoom.goal.nudges, 0, 'adopted room must not be mutated')
    assert.equal(detachedRoom.goal.nudges, 0, 'detached room must not commit')
    h.assertNoSideEffects('adopt() replaced room before stage')

    // Case 3b: room replaced while queueGoalRelay is failing -> relay-failure catch lock must NOT park or settle
    activeRoom = detachedRoom
    h.rt.state.rooms.r1 = detachedRoom
    h.resetCalls()
    h.setSaveImpl(async (opts) => {
      const revert = opts?.stage?.()
      revert?.()
      opts?.beforeCommit?.()
      opts?.commit?.()
    })
    h.setFlushImpl(async () => {
      activeRoom = adoptedRoom
      h.rt.state.rooms.r1 = adoptedRoom
      throw new Error('relay failed after adopt')
    })
    await h.rt.goalDrive(detachedRoom, { stoppedOnly: false, slots: [{ id: 'a', worked: false }] })
    assert.equal(adoptedRoom.goal.idle, undefined, 'adopted room must not be parked by stale relay failure')
    assert.equal(detachedRoom.goal.idle, undefined, 'detached room must not be parked after adopt replacement')
    assert.equal(h.calls.settleRoomReports.length, 0, 'must not settle room reports for detached room')
  }

  // 4) Real store.adopt() replacing state.rooms.r1 via external state.json edit + refresh():
  //    a detached pre-adopt room reference passed to goalDrive/goalSettled must never commit or fire relays.
  {
    const h = makeRealHost(t, makeActiveGoal())
    await h.rt.load()
    const preAdoptRoom = h.rt.roomOf('r1')
    assert.ok(preAdoptRoom !== undefined)

    // External host writes a newer state.json and releases lock; refresh() reclaims & runs real store.adopt().
    const externalSeed = makeSeed(makeActiveGoal({ title: 'Adopted external goal', revision: 9 }))
    rmSync(join(h.home, 'state.lock'), { force: true })
    writeFileSync(join(h.home, 'state.json'), JSON.stringify(externalSeed))
    await h.rt.refresh()

    const liveAdoptedRoom = h.rt.roomOf('r1')
    assert.notEqual(liveAdoptedRoom, preAdoptRoom, 'real store.adopt() must replace state.rooms.r1 object')
    assert.equal(liveAdoptedRoom.goal.title, 'Adopted external goal')
    const diskBefore = readFileSync(join(h.home, 'state.json'), 'utf8')

    await h.rt.goalDrive(preAdoptRoom, { stoppedOnly: false, slots: [{ id: 'a', worked: false }] })
    await h.rt.goalSettled(preAdoptRoom)

    assert.equal(preAdoptRoom.goal.nudges, 0, 'detached pre-adopt room must not advance')
    assert.equal(liveAdoptedRoom.goal.nudges, 0, 'live adopted room must remain untouched')
    assert.equal(readFileSync(join(h.home, 'state.json'), 'utf8'), diskBefore, 'detached room must not write disk')
    assert.equal(h.agentOf('r1').calls.length, 0, 'detached room must not emit relay')
    assert.equal(h.agentOf('a').calls.length, 0, 'detached room must not notify Main Bot')
  }
})

test('api/routes.js controlGroupGoal maps mid-request bot/read-only from goalDraft and goalControl to HTTP 503', async (t) => {
  const h = makeRealHost(t, makeActiveGoal())
  h.ctx.llm = { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) }
  await h.rt.load()

  const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const { token } = await h.rt.apiEndpoint('api-token-create', {
    name: 'Goal tester',
    scopes: ['team:manage'],
    confirmHighRisk: true,
    targetScope: 'all_public',
  })
  assert.equal(typeof view.baseUrl, 'string')
  const postGoal = (body) => fetch(`${view.baseUrl}/v1/groups/r1/goal`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  })

  const origReadOnly = h.rt.readOnly
  const origGoalControl = h.rt.goalControl
  const origGoalDraft = h.rt.goalDraft
  const goalId = h.rt.roomOf('r1').goal.id

  // 1) Mid-request read-only during goalControl (passes initial writes() check, flips read-only inside goalControl)
  {
    let injectedReadOnly
    let enteredGoalControl = false
    h.rt.readOnly = () => injectedReadOnly
    h.rt.goalControl = async (...args) => {
      enteredGoalControl = true
      injectedReadOnly = 'Another host acquired state.lock at /secret/path'
      return origGoalControl(...args)
    }
    const res = await postGoal({ action: 'pause', goalId })
    const payload = await res.json()
    h.rt.goalControl = origGoalControl
    assert.equal(enteredGoalControl, true, 'must pass initial writes() check and enter goalControl')
    assert.equal(res.status, 503, 'mid-request bot/read-only from goalControl must return HTTP 503')
    assert.equal(payload.error?.code, 'bot/read-only')
    assert.equal(payload.error?.message, 'Host is read-only')
  }

  // 2) Mid-request read-only during goalDraft
  {
    let injectedReadOnly
    let enteredGoalDraft = false
    h.rt.readOnly = () => injectedReadOnly
    h.rt.goalDraft = async (...args) => {
      enteredGoalDraft = true
      injectedReadOnly = 'Another host acquired state.lock at /secret/path'
      return origGoalDraft(...args)
    }
    const res = await postGoal({ action: 'draft', text: 'New mid-request goal' })
    const payload = await res.json()
    h.rt.goalDraft = origGoalDraft
    assert.equal(enteredGoalDraft, true, 'must pass initial writes() check and enter goalDraft')
    assert.equal(res.status, 503, 'mid-request bot/read-only from goalDraft must return HTTP 503')
    assert.equal(payload.error?.code, 'bot/read-only')
    assert.equal(payload.error?.message, 'Host is read-only')
  }

  // 3) Ordinary domain refusal (stale goalId) stays HTTP 400
  h.rt.readOnly = origReadOnly
  {
    const res = await postGoal({ action: 'pause', goalId: 'goal-wrong' })
    const payload = await res.json()
    assert.equal(res.status, 400)
    assert.equal(payload.error?.code, 'bot/stale')
  }
})

test('uncoded read-only rejection discovered inside store.js save() normalizes to bot/read-only across all callers and HTTP 503', async (t) => {
  const stealLock = (home, token) => {
    writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token, since: Date.now() }))
  }

  // 1) goalDraft
  {
    const h = makeRealHost(t, undefined)
    await h.rt.load()
    const diskBefore = readFileSync(join(h.home, 'state.json'), 'utf8')
    stealLock(h.home, 'other-draft')
    assert.equal(h.rt.readOnly(), undefined, 'cached readOnly() is still undefined before save() probes state.lock')
    const res = await h.rt.goalDraft('r1', 'Should normalize to bot/read-only')
    assert.equal(res.code, 'bot/read-only')
    assert.equal(typeof h.rt.readOnly(), 'string')
    assert.equal(res.error, h.rt.readOnly())
    assert.equal(h.rt.roomOf('r1').goal, undefined)
    assert.equal(h.agentOf('r1').calls.length, 0)
    assert.equal(readFileSync(join(h.home, 'state.json'), 'utf8'), diskBefore)
  }

  // 2) goalControl
  {
    const h = makeRealHost(t, makeActiveGoal())
    await h.rt.load()
    const goalBefore = structuredClone(h.rt.roomOf('r1').goal)
    const diskBefore = readFileSync(join(h.home, 'state.json'), 'utf8')
    stealLock(h.home, 'other-control')
    assert.equal(h.rt.readOnly(), undefined)
    const res = await h.rt.goalControl('r1', { goalId: goalBefore.id, action: 'pause' })
    assert.equal(res.code, 'bot/read-only')
    assert.equal(res.error, h.rt.readOnly())
    assert.deepEqual(h.rt.roomOf('r1').goal, goalBefore)
    assert.equal(readFileSync(join(h.home, 'state.json'), 'utf8'), diskBefore)
  }

  // 3) group_goal tool
  {
    const h = makeRealHost(t, makeActiveGoal())
    await h.rt.load()
    const goalBefore = structuredClone(h.rt.roomOf('r1').goal)
    const diskBefore = readFileSync(join(h.home, 'state.json'), 'utf8')
    stealLock(h.home, 'other-tool')
    assert.equal(h.rt.readOnly(), undefined)
    await assert.rejects(
      () => h.tool({ action: 'pass', evidence: 'ok' }, 'ga'),
      err => err?.code === 'bot/read-only' && err?.message === h.rt.readOnly(),
    )
    assert.deepEqual(h.rt.roomOf('r1').goal, goalBefore)
    assert.equal(readFileSync(join(h.home, 'state.json'), 'utf8'), diskBefore)
  }

  // 4) goalDrive exits silently without throwing or queuing relay
  {
    const h = makeRealHost(t, makeActiveGoal())
    await h.rt.load()
    const goalBefore = structuredClone(h.rt.roomOf('r1').goal)
    const diskBefore = readFileSync(join(h.home, 'state.json'), 'utf8')
    stealLock(h.home, 'other-drive')
    assert.equal(h.rt.readOnly(), undefined)
    await h.rt.goalDrive(h.rt.roomOf('r1'), { stoppedOnly: false, slots: [{ id: 'a', worked: false }] })
    assert.equal(typeof h.rt.readOnly(), 'string')
    assert.deepEqual(h.rt.roomOf('r1').goal, goalBefore)
    assert.equal(h.agentOf('r1').calls.length, 0)
    assert.equal(readFileSync(join(h.home, 'state.json'), 'utf8'), diskBefore)
  }

  // 5) Real HTTP API (POST /v1/groups/r1/goal) returns HTTP 503 (not 500) for both draft and control
  //    when lock takeover happens AFTER onRequest's rt.refresh() and controlGroupGoal's writes() check,
  //    so cached rt.readOnly() is still undefined entering goalDraft/goalControl and is discovered inside real store.js save().
  for (const [label, initialGoal, body] of [
    ['draft', undefined, { action: 'draft', text: 'API draft on lock takeover' }],
    ['control', makeActiveGoal(), { action: 'pause', goalId: 'goal-active1' }],
  ]) {
    const h = makeRealHost(t, initialGoal)
    h.ctx.llm = { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) }
    await h.rt.load()
    const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
    const { token } = await h.rt.apiEndpoint('api-token-create', {
      name: `Takeover ${label}`,
      scopes: ['team:manage'],
      confirmHighRisk: true,
      targetScope: 'all_public',
    })
    const diskBefore = readFileSync(join(h.home, 'state.json'), 'utf8')

    let enteredHandler = false
    let readOnlyAtEntry = 'not-checked'
    const origFn = label === 'draft' ? h.rt.goalDraft : h.rt.goalControl
    const wrapped = async (...args) => {
      enteredHandler = true
      stealLock(h.home, `other-http-${label}`)
      readOnlyAtEntry = h.rt.readOnly()
      return origFn(...args)
    }
    if (label === 'draft') h.rt.goalDraft = wrapped
    else h.rt.goalControl = wrapped

    const res = await fetch(`${view.baseUrl}/v1/groups/r1/goal`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    })
    const payload = await res.json()
    assert.equal(enteredHandler, true, `${label}: must pass refresh() and writes() and enter goal handler`)
    assert.equal(readOnlyAtEntry, undefined, `${label}: cached rt.readOnly() must still be undefined until real store.js save() probes state.lock`)
    assert.equal(res.status, 503, `${label}: uncoded store.js read-only takeover must map to HTTP 503, not 500`)
    assert.equal(payload.error?.code, 'bot/read-only')
    assert.equal(payload.error?.message, 'Host is read-only')
    assert.equal(typeof h.rt.readOnly(), 'string')
    assert.equal(readFileSync(join(h.home, 'state.json'), 'utf8'), diskBefore)
  }
})

test('concurrent stopRoomWork advancing roomStopGen during writeFile aborts resume and start in beforeCommit without activating orphan goals', async (t) => {
  // 1) goalControl('resume') on a paused goal: concurrent stopRoomWork during writeFile bumps roomStopGen
  //    while room.goal is still reverted to 'paused' (so goalUserStopped is a noop).
  //    beforeCommit must abort replaceFile so goal stays 'paused' on memory and disk with zero orphan active state or relay.
  {
    const h = makeRealHost(t, makeActiveGoal({ status: 'paused', pausedBy: 'user' }))
    await h.rt.load()
    const goalBefore = structuredClone(h.rt.roomOf('r1').goal)
    const diskBefore = readFileSync(join(h.home, 'state.json'), 'utf8')
    const stopGenBefore = h.rt.roomStopGenOf('r1')
    let stopPromise
    const restore = h.injectInWriteFileWindow(() => {
      assert.equal(h.rt.roomOf('r1').goal.status, 'paused', 'goal must still be reverted to paused during writeFile')
      stopPromise = h.rt.stopRoomWork('r1')
    })

    const res = await h.rt.goalControl('r1', { goalId: goalBefore.id, action: 'resume' })
    assert.equal(restore(), 1)
    assert.ok(stopPromise !== undefined, 'concurrent stopRoomWork must have fired inside writeFile window')
    await stopPromise

    assert.ok(h.rt.roomStopGenOf('r1') > stopGenBefore, 'stopRoomWork must advance roomStopGen')
    assert.equal(res.code, 'bot/stale')
    assert.match(String(res.error ?? ''), /stopped concurrently/i)
    assert.equal(h.rt.roomOf('r1').goal.status, 'paused', 'aborted resume must keep goal paused in memory')
    assert.equal(h.rt.roomOf('r1').goal.revision, goalBefore.revision)
    assert.equal(h.rt.roomOf('r1').log.length, 0, 'aborted resume must not announce resume notice')
    assert.equal(readFileSync(join(h.home, 'state.json'), 'utf8'), diskBefore, 'aborted resume must not overwrite state.json')
    assert.equal(h.agentOf('r1').calls.length, 0, 'aborted resume must not queue [Goal resumed] relay')
    assert.equal(h.warnings.some(msg => msg.includes('state write failed')), false, 'stopGen abort must not warn as state write failed')
  }

  // 2) group_goal('start') on a drafting goal: concurrent stopRoomWork during writeFile aborts activation in beforeCommit.
  {
    const h = makeRealHost(t, makeActiveGoal({ status: 'drafting', brief: 'Draft plan', stages: [], current: -1 }))
    await h.rt.load()
    const goalBefore = structuredClone(h.rt.roomOf('r1').goal)
    const diskBefore = readFileSync(join(h.home, 'state.json'), 'utf8')
    let stopPromise
    const restore = h.injectInWriteFileWindow(() => {
      assert.equal(h.rt.roomOf('r1').goal.status, 'drafting')
      stopPromise = h.rt.stopRoomWork('r1')
    })

    const reply = await h.tool({ action: 'start', title: 'Go', objective: 'Obj', acceptance: 'Acc', stages: STAGES }, 'ga')
    assert.equal(restore(), 1)
    assert.ok(stopPromise !== undefined)
    await stopPromise

    assert.match(reply, /stopped concurrently/i)
    assert.equal(h.rt.roomOf('r1').goal.status, 'drafting', 'aborted start must keep goal drafting in memory')
    assert.equal(h.rt.roomOf('r1').goal.revision, goalBefore.revision)
    assert.equal(h.rt.roomOf('r1').log.length, 0)
    assert.equal(readFileSync(join(h.home, 'state.json'), 'utf8'), diskBefore, 'aborted start must not overwrite state.json')
    assert.equal(h.warnings.some(msg => msg.includes('state write failed')), false)
  }
})

test('savedRegistry listener clearing room.goal before save settles does not crash notifyMainGoalOutcome', async (t) => {
  const h = makeRealHost(t, makeActiveGoal())
  await h.rt.load()
  const goalId = h.rt.roomOf('r1').goal.id
  const off = h.rt.onSaved(() => {
    delete h.rt.roomOf('r1').goal
  })
  t.after(off)

  const res = await h.rt.goalControl('r1', { goalId, action: 'stop' })
  assert.deepEqual(res, {})
  assert.equal(h.agentOf('a').calls.length, 1, 'committed stop snapshot must still deliver Main Bot outcome without throwing')
})

test('group_goal pass/revise/rework/task abort with bot/stale on concurrent stopRoomWork instead of un-parking or overwriting task resets', async (t) => {
  const cases = [
    ['pass', { action: 'pass', evidence: 'stage 1 verified' }],
    ['revise', { action: 'revise', reason: 'change plan', title: 'Revised title' }],
    ['rework', { action: 'rework', reason: 'needs fixes' }],
    ['task', { action: 'task', bot: 'Writer', status: 'working', note: 'back to work' }],
  ]
  for (const [label, args] of cases) {
    const initialGoal = makeActiveGoal()
    if (label === 'task') initialGoal.stages[0].tasks[0].status = 'working'
    const h = makeRealHost(t, initialGoal)
    await h.rt.load()
    const goalBefore = structuredClone(h.rt.roomOf('r1').goal)
    let stopPromise
    let clearIdleCalls = 0
    const origClearIdle = h.rt.clearRoomIdleStreak
    h.rt.clearRoomIdleStreak = (...a) => {
      clearIdleCalls += 1
      return origClearIdle?.(...a)
    }

    const restore = h.injectInWriteFileWindow(() => {
      stopPromise = h.rt.stopRoomWork('r1')
      if (label === 'task') h.rt.goalTaskReset('r1', 'b', 'Stopped by the user')
    })

    const reply = await h.tool(args, 'ga')
    assert.equal(restore(), 1, `${label}: must inject stopRoomWork inside writeFile window`)
    assert.ok(stopPromise !== undefined)
    await stopPromise

    assert.match(reply, /stopped concurrently/i, `${label}: concurrent stopRoomWork must abort group_goal instead of retrying`)
    const liveGoal = h.rt.roomOf('r1').goal
    const diskGoal = h.readDiskState().rooms.r1.goal
    assert.equal(liveGoal.idle, true, `${label}: user stop park (goal.idle=true) must NOT be deleted by retried tool call`)
    assert.equal(diskGoal.idle, true, `${label}: state.json on disk must preserve user stop park`)
    assert.equal(liveGoal.current, goalBefore.current, `${label}: stage progress must not advance after Stop`)
    assert.equal(liveGoal.title, goalBefore.title, `${label}: title must not change after Stop`)
    if (label === 'task') {
      assert.equal(liveGoal.stages[0].tasks[0].status, 'pending', 'task reset from Stop must not be clobbered back to working')
      assert.equal(liveGoal.stages[0].tasks[0].note, 'Stopped by the user')
      assert.equal(diskGoal.stages[0].tasks[0].status, 'pending')
    }
    assert.equal(clearIdleCalls, 0, `${label}: aborted tool call must not clear room idle streak`)
    assert.equal(h.rt.roomOf('r1').log.length, 0, `${label}: aborted tool call must not announce goal notice`)
    assert.equal(h.warnings.some(msg => msg.includes('state write failed')), false, `${label}: must not log state write failed`)
  }
})

test('goalDrive aborts in beforeCommit on concurrent early-returning goalUserMessage or renewed room activity during writeFile', async (t) => {
  // 1) Admin [PASS] park branch: room.goal is reverted to idle=undefined, nudges=0 during writeFile,
  //    so concurrent goalUserMessage hits its early return without bumping goal.revision;
  //    userMessageGen guard must still abort replaceFile so goal is NOT silently parked.
  {
    const h = makeRealHost(t, makeActiveGoal({ nudges: 0 }))
    await h.rt.load()
    const revBefore = h.rt.roomOf('r1').goal.revision
    const diskBefore = readFileSync(join(h.home, 'state.json'), 'utf8')
    let revAfterUserMsg = -1
    const restore = h.injectInWriteFileWindow(() => {
      h.rt.goalUserMessage('r1')
      revAfterUserMsg = h.rt.roomOf('r1').goal.revision
    })

    await h.rt.goalDrive(h.rt.roomOf('r1'), {
      stoppedOnly: false,
      goalNudge: true,
      slots: [{ id: 'a', status: 'passed', worked: false }],
    })
    assert.equal(restore(), 1)
    assert.equal(revAfterUserMsg, revBefore, 'goalUserMessage must have hit early return without bumping revision')
    assert.equal(h.rt.roomOf('r1').goal.idle, undefined, 'concurrent user message must prevent silent park')
    assert.equal(readFileSync(join(h.home, 'state.json'), 'utf8'), diskBefore, 'aborted park must not touch disk')
    assert.equal(h.warnings.some(msg => msg.includes('state write failed')), false)
  }

  // 2) Normal nudge branch: early-returning goalUserMessage during writeFile aborts nudge & suppresses [Goal check].
  {
    const h = makeRealHost(t, makeActiveGoal({ nudges: 0 }))
    await h.rt.load()
    const revBefore = h.rt.roomOf('r1').goal.revision
    const diskBefore = readFileSync(join(h.home, 'state.json'), 'utf8')
    let revAfterUserMsg = -1
    const restore = h.injectInWriteFileWindow(() => {
      h.rt.goalUserMessage('r1')
      revAfterUserMsg = h.rt.roomOf('r1').goal.revision
    })

    await h.rt.goalDrive(h.rt.roomOf('r1'), {
      stoppedOnly: false,
      slots: [{ id: 'a', worked: false }],
    })
    assert.equal(restore(), 1)
    assert.equal(revAfterUserMsg, revBefore)
    assert.equal(h.rt.roomOf('r1').goal.nudges, 0, 'aborted nudge must not increment nudges')
    assert.equal(readFileSync(join(h.home, 'state.json'), 'utf8'), diskBefore)
    assert.equal(h.agentOf('r1').calls.length, 0, 'aborted nudge must not queue [Goal check]')
    assert.equal(h.warnings.some(msg => msg.includes('state write failed')), false)
  }

  // 3) Renewed room activity during writeFile (roomInbox non-empty) aborts BOTH nudge and unanswered park.
  for (const [label, nudges] of [
    ['nudge', 0],
    ['unanswered-park', GOAL_IDLE_NUDGES],
  ]) {
    const h = makeRealHost(t, makeActiveGoal({ nudges }))
    await h.rt.load()
    const diskBefore = readFileSync(join(h.home, 'state.json'), 'utf8')
    const restore = h.injectInWriteFileWindow(() => {
      h.rt.roomInbox.set('r1', [{ text: 'new work arrived mid-write' }])
    })

    await h.rt.goalDrive(h.rt.roomOf('r1'), {
      stoppedOnly: false,
      slots: [{ id: 'a', worked: false }],
    })
    assert.equal(restore(), 1, `${label}: must inject room activity inside writeFile`)
    assert.equal(h.rt.roomOf('r1').goal.nudges, nudges, `${label}: must not commit nudges when room became active`)
    assert.equal(h.rt.roomOf('r1').goal.idle, undefined, `${label}: must not commit park when room became active`)
    assert.equal(readFileSync(join(h.home, 'state.json'), 'utf8'), diskBefore)
    assert.equal(h.agentOf('r1').calls.length, 0, `${label}: must not queue [Goal check]`)
    assert.equal(h.agentOf('a').calls.length, 0, `${label}: must not notify Main Bot as parked`)
    assert.equal(h.warnings.some(msg => msg.includes('state write failed')), false)
  }
})

test('rolled room.sessionId and canonical room.id share the same withRoomGoalLock and goalParkDurability key', async () => {
  const h = makeUnitHarness({ goal: makeActiveGoal() })
  h.room.sessionId = 'r1-part2'
  h.rt.roomOf = id => (id === 'r1' || id === 'r1-part2' ? h.room : undefined)

  // 1) Concurrent goalControl calls using room.id ('r1') and rolled room.sessionId ('r1-part2')
  //    must strictly serialize on the same canonical room lock.
  const order = []
  let firstInSave
  const firstInSaveReady = new Promise(resolve => { firstInSave = resolve })
  let releaseFirst
  const firstGate = new Promise(resolve => { releaseFirst = resolve })
  let requiredSaves = 0
  h.setSaveImpl(async (opts) => {
    if (opts?.required !== true) return
    requiredSaves += 1
    const idx = requiredSaves
    order.push(`save-${idx}-start`)
    if (idx === 1) {
      firstInSave()
      await firstGate
    }
    const revert = opts.stage?.()
    revert?.()
    opts.beforeCommit?.()
    opts.commit?.()
    order.push(`save-${idx}-end`)
  })

  const goalId = h.room.goal.id
  const pCanonical = h.rt.goalControl('r1', { goalId, action: 'pause' })
  await firstInSaveReady

  const pRolled = h.rt.goalControl('r1-part2', { goalId, action: 'stop' })
  await Promise.resolve()
  await Promise.resolve()
  assert.deepEqual(order, ['save-1-start'], 'rolled sessionId call must wait behind canonical room.id lock')

  releaseFirst()
  const [res1, res2] = await Promise.all([pCanonical, pRolled])
  assert.deepEqual(res1, {})
  assert.deepEqual(res2, {})
  assert.deepEqual(order, ['save-1-start', 'save-1-end', 'save-2-start', 'save-2-end'])
  assert.equal(h.room.goal.status, 'stopped')

  // 2) goalUserStopped('r1-part2') and goalUserMessage('r1') share canonical goalParkDurability key.
  h.room.goal = makeActiveGoal()
  h.resetCalls()
  let parkSaves = 0
  h.setSaveImpl(async (opts) => {
    if (opts?.required === true) parkSaves += 1
  })
  const firstPark = h.rt.goalUserStopped('r1-part2')
  assert.ok(firstPark !== undefined)
  // Duplicate stop via canonical id joins the same in-flight durability entry instead of double-saving.
  const joinedPark = h.rt.goalUserStopped('r1')
  assert.equal(joinedPark, firstPark, 'canonical id and rolled sessionId must share goalParkDurability entry')
  await firstPark
  assert.equal(parkSaves, 1)

  // Waking via rolled sessionId clears durability entry cleanly and allows subsequent park to save again.
  h.rt.goalUserMessage('r1-part2')
  assert.equal(h.room.goal.idle, undefined)
  const secondPark = h.rt.goalUserStopped('r1')
  await secondPark
  assert.equal(parkSaves, 2)
})

test('member added during goalDrive save re-evaluates and schedules one check while deletion, admin removal, and user stop still suppress it', async (t) => {
  // 1) Adding a member during writeFile aborts the stale-roster snapshot in beforeCommit,
  //    then re-evaluates against the live quiet room and persists the check with the updated roster.
  {
    const h = makeRealHost(t, makeActiveGoal({ nudges: 0 }))
    await h.rt.load()
    h.rt.state.bots.d = { id: 'd', name: 'Reviewer', role: 'Review', sessionId: 'd', createdAt: 4 }
    const restore = h.injectInWriteFileWindow(() => {
      h.rt.roomOf('r1').members = ['a', 'b', 'c', 'd']
    })

    await h.rt.goalDrive(h.rt.roomOf('r1'), { stoppedOnly: false, slots: [{ id: 'a', worked: false }] })
    assert.equal(restore(), 1)
    assert.deepEqual(h.rt.roomOf('r1').members, ['a', 'b', 'c', 'd'])
    assert.equal(h.rt.roomOf('r1').goal.nudges, 1, 're-evaluated goalDrive must persist check after member addition')
    assert.equal(h.rt.roomOf('r1').goal.idle, undefined)
    const diskRoom = h.readDiskState().rooms.r1
    assert.deepEqual(diskRoom.members, ['a', 'b', 'c', 'd'], 'persisted state.json must include the newly added member')
    assert.equal(diskRoom.goal.nudges, 1)
    assert.equal(h.agentOf('r1').calls.length, 1, 'room must receive exactly one [Goal check] relay')
    assert.equal(h.warnings.some(msg => msg.includes('state write failed')), false)
  }

  // 2) Room deletion during writeFile still suppresses the check (no retry, no relay, no disk write).
  {
    const h = makeRealHost(t, makeActiveGoal({ nudges: 0 }))
    await h.rt.load()
    const room = h.rt.roomOf('r1')
    const diskBefore = readFileSync(join(h.home, 'state.json'), 'utf8')
    const restore = h.injectInWriteFileWindow(() => {
      delete h.rt.state.rooms.r1
    })

    await h.rt.goalDrive(room, { stoppedOnly: false, slots: [{ id: 'a', worked: false }] })
    assert.equal(restore(), 1)
    assert.equal(room.goal.nudges, 0)
    assert.equal(readFileSync(join(h.home, 'state.json'), 'utf8'), diskBefore)
    assert.equal(h.agentOf('r1').calls.length, 0)
  }

  // 3) Admin removal during writeFile still suppresses the check.
  {
    const h = makeRealHost(t, makeActiveGoal({ nudges: 0 }))
    await h.rt.load()
    const diskBefore = readFileSync(join(h.home, 'state.json'), 'utf8')
    const restore = h.injectInWriteFileWindow(() => {
      const room = h.rt.roomOf('r1')
      room.admin = null
      room.members = ['b', 'c']
    })

    await h.rt.goalDrive(h.rt.roomOf('r1'), { stoppedOnly: false, slots: [{ id: 'a', worked: false }] })
    assert.equal(restore(), 1)
    assert.equal(h.rt.roomOf('r1').goal.nudges, 0)
    assert.equal(readFileSync(join(h.home, 'state.json'), 'utf8'), diskBefore)
    assert.equal(h.agentOf('r1').calls.length, 0)
  }

  // 4) User stop during writeFile still suppresses the check and preserves idle=true.
  {
    const h = makeRealHost(t, makeActiveGoal({ nudges: 0 }))
    await h.rt.load()
    let stopPromise
    const restore = h.injectInWriteFileWindow(() => {
      stopPromise = h.rt.stopRoomWork('r1')
    })

    await h.rt.goalDrive(h.rt.roomOf('r1'), { stoppedOnly: false, slots: [{ id: 'a', worked: false }] })
    assert.equal(restore(), 1)
    await stopPromise
    assert.equal(h.rt.roomOf('r1').goal.nudges, 0)
    assert.equal(h.rt.roomOf('r1').goal.idle, true)
    assert.equal(h.readDiskState().rooms.r1.goal.idle, true)
    assert.equal(h.agentOf('r1').calls.length, 0)
  }
})

test('goalDrive preserves durable nudges=0 reset when a Bot post arrives mid-writeFile or room is busy at entry', async (t) => {
  // 1) At GOAL_IDLE_NUDGES unanswered checks, a non-admin Bot works (progress reset needed).
  //    While goalDrive saves the reset + check, a Bot post enters roomInbox (without goalUserMessage).
  //    The check must be cancelled, nudges=0 must STILL persist durably to disk, and a subsequent
  //    admin-only round must NOT prematurely park at the old unanswered count.
  {
    const h = makeRealHost(t, makeActiveGoal({ nudges: GOAL_IDLE_NUDGES }))
    await h.rt.load()
    const restore = h.injectInWriteFileWindow(() => {
      h.rt.roomInbox.set('r1', [{ text: 'Bot request to admin' }])
    })

    await h.rt.goalDrive(h.rt.roomOf('r1'), {
      stoppedOnly: false,
      slots: [{ id: 'b', worked: true }],
    })
    assert.equal(restore(), 1)
    assert.equal(h.rt.roomOf('r1').goal.nudges, 0, 'progress reset nudges=0 must be preserved in memory')
    assert.equal(h.rt.roomOf('r1').goal.idle, undefined, 'goal must not be parked')
    assert.equal(h.readDiskState().rooms.r1.goal.nudges, 0, 'progress reset nudges=0 must be durably persisted to disk')
    assert.equal(h.agentOf('r1').calls.length, 0, 'check relay must be suppressed while inbox has work')
    assert.equal(h.agentOf('a').calls.length, 0, 'must not notify Main Bot as parked')
    assert.equal(h.warnings.some(msg => msg.includes('state write failed')), false)

    // Drain inbox and finish a subsequent admin-only round: must nudge (0 -> 1), NOT prematurely park!
    h.rt.roomInbox.delete('r1')
    await h.rt.goalDrive(h.rt.roomOf('r1'), {
      stoppedOnly: false,
      slots: [{ id: 'a', worked: false }],
    })
    assert.equal(h.rt.roomOf('r1').goal.nudges, 1, 'next admin-only round must start from persisted nudges=0')
    assert.equal(h.rt.roomOf('r1').goal.idle, undefined, 'next admin-only round must not prematurely park')
    assert.equal(h.readDiskState().rooms.r1.goal.nudges, 1)
    assert.equal(h.agentOf('r1').calls.length, 1, 'admin-only round schedules check #1')
    assert.equal(h.agentOf('a').calls.length, 0, 'no premature Main Bot parked report')
  }

  // 2) Room already busy (!isRoomIdle()) at goalDrive entry with nudges > 0 and member progress:
  //    must durably persist nudges=0 to state.json (not just mutate in memory).
  {
    const h = makeRealHost(t, makeActiveGoal({ nudges: GOAL_IDLE_NUDGES }))
    await h.rt.load()
    const revBefore = h.rt.roomOf('r1').goal.revision
    h.rt.roomInbox.set('r1', [{ text: 'queued work' }])

    await h.rt.goalDrive(h.rt.roomOf('r1'), {
      stoppedOnly: false,
      slots: [{ id: 'b', worked: true }],
    })
    assert.equal(h.rt.roomOf('r1').goal.nudges, 0)
    assert.equal(h.rt.roomOf('r1').goal.revision, revBefore + 1)
    assert.equal(h.readDiskState().rooms.r1.goal.nudges, 0, 'busy-branch nudges=0 reset must persist to disk')
    assert.equal(h.readDiskState().rooms.r1.goal.revision, revBefore + 1)
    assert.equal(h.agentOf('r1').calls.length, 0)
  }
})

test('goalDrive relay-failure fallback does not park when goal revision advanced or room became non-idle', async (t) => {
  // 1) Concurrent group_goal pass advances room.goal.revision while queueGoalRelay is pending,
  //    then relay fails -> fallback must NOT park the advanced goal or settle room reports.
  for (const [label, args] of [
    ['pass', { action: 'pass', evidence: 'stage 1 verified' }],
    ['revise', { action: 'revise', reason: 'scope updated', title: 'Updated goal' }],
  ]) {
    const h = makeRealHost(t, makeActiveGoal({ nudges: 0 }))
    await h.rt.load()
    let settleCalls = 0
    const origSettle = h.rt.settleRoomReports
    h.rt.settleRoomReports = async (...a) => {
      settleCalls += 1
      return origSettle?.(...a)
    }
    const origFlush = h.ctx.sessions.flush
    let flushedOnce = false
    h.ctx.sessions.flush = async (session) => {
      if (!flushedOnce && session?.id === 'r1') {
        flushedOnce = true
        const reply = await h.tool(args, 'ga')
        assert.match(reply, label === 'pass' ? /Stage 1 passed/i : /Changed\./i)
        throw new Error(`relay flush failed after ${label}`)
      }
      return origFlush(session)
    }

    await h.rt.goalDrive(h.rt.roomOf('r1'), { stoppedOnly: false, slots: [{ id: 'a', worked: false }] })
    assert.equal(flushedOnce, true)
    assert.equal(h.rt.roomOf('r1').goal.idle, undefined, `${label}: relay failure after revision advance must not park goal`)
    assert.equal(h.readDiskState().rooms.r1.goal.idle, undefined, `${label}: disk must not record stale fallback park`)
    if (label === 'pass') assert.equal(h.rt.roomOf('r1').goal.current, 1)
    else assert.equal(h.rt.roomOf('r1').goal.title, 'Updated goal')
    assert.equal(settleCalls, 0, `${label}: must not settle room reports when fallback park was skipped`)
  }

  // 2) Room becomes non-idle (roomInbox populated) while queueGoalRelay is pending and then fails:
  //    fallback must NOT park the active goal.
  {
    const h = makeRealHost(t, makeActiveGoal({ nudges: 0 }))
    await h.rt.load()
    let settleCalls = 0
    const origSettle = h.rt.settleRoomReports
    h.rt.settleRoomReports = async (...a) => {
      settleCalls += 1
      return origSettle?.(...a)
    }
    h.ctx.sessions.flush = async () => {
      h.rt.roomInbox.set('r1', [{ text: 'new room work' }])
      throw new Error('relay failed after room became busy')
    }

    await h.rt.goalDrive(h.rt.roomOf('r1'), { stoppedOnly: false, slots: [{ id: 'a', worked: false }] })
    assert.equal(h.rt.roomOf('r1').goal.idle, undefined, 'relay failure while room is busy must not park goal')
    assert.equal(h.readDiskState().rooms.r1.goal.idle, undefined)
    assert.equal(settleCalls, 0)
  }

  // 3) Room becomes non-idle DURING the fallback park's own writeFile window:
  //    beforeCommit guard must abort the fallback park without touching disk or settling reports.
  {
    const h = makeRealHost(t, makeActiveGoal({ nudges: 0 }))
    await h.rt.load()
    let settleCalls = 0
    const origSettle = h.rt.settleRoomReports
    h.rt.settleRoomReports = async (...a) => {
      settleCalls += 1
      return origSettle?.(...a)
    }
    let fallbackSaveArmed = false
    let injectedInFallback = false
    const origSave = h.rt.save
    h.rt.save = function wrappedFallbackSave(opts, ...rest) {
      if (fallbackSaveArmed && !injectedInFallback && typeof opts?.beforeCommit === 'function') {
        let calls = 0
        const origBeforeCommit = opts.beforeCommit
        return origSave.call(this, {
          ...opts,
          beforeCommit: () => {
            calls += 1
            if (calls === 2 && !injectedInFallback) {
              injectedInFallback = true
              h.rt.roomInbox.set('r1', [{ text: 'work arrived during fallback writeFile' }])
            }
            return origBeforeCommit()
          },
        }, ...rest)
      }
      return origSave.call(this, opts, ...rest)
    }
    h.ctx.sessions.flush = async () => {
      fallbackSaveArmed = true
      throw new Error('relay failed while room was momentarily idle')
    }

    await h.rt.goalDrive(h.rt.roomOf('r1'), { stoppedOnly: false, slots: [{ id: 'a', worked: false }] })
    assert.equal(injectedInFallback, true, 'must have injected roomInbox activity inside fallback park writeFile window')
    assert.equal(h.rt.roomOf('r1').goal.idle, undefined, 'beforeCommit must abort fallback park when room became non-idle')
    assert.equal(h.readDiskState().rooms.r1.goal.idle, undefined, 'disk must not receive aborted fallback park')
    assert.equal(settleCalls, 0)
    assert.equal(h.warnings.some(msg => msg.includes('state write failed')), false)
  }
})

test('group_goal aborts and refuses when non-member Main Bot loses Main status or is deleted during writeFile or before stage', async (t) => {
  // Set up Ops with admin 'b' and members ['b', 'c']; Main Bot 'a' is NOT a member and calls from own chat.
  const setupNonMemberMain = async (goal = makeActiveGoal()) => {
    const h = makeRealHost(t, goal)
    await h.rt.load()
    const room = h.rt.roomOf('r1')
    room.members = ['b', 'c']
    room.admin = 'b'
    delete room.sessions.a
    await h.rt.save({ required: true })
    return h
  }

  // 1) Main Bot status revoked during writeFile -> beforeCommit aborts replaceFile, retry refuses with zero side effects.
  {
    const h = await setupNonMemberMain()
    const diskBefore = readFileSync(join(h.home, 'state.json'), 'utf8')
    let stopCalls = 0
    const origStop = h.rt.stopRoomWork
    h.rt.stopRoomWork = async (...a) => { stopCalls += 1; return origStop?.(...a) }

    const restore = h.injectInWriteFileWindow(() => {
      h.rt.state.mainBotIds = []
    })
    const reply = await h.tool({ group: 'Ops', action: 'stop', reason: 'halt' }, 'a')
    assert.equal(restore(), 1)
    assert.match(reply, /Only Writer, the admin of "Ops", or a Main Bot changes its goal/i)
    assert.equal(h.rt.roomOf('r1').goal.status, 'active', 'revoked Main Bot must not commit stop')
    assert.equal(readFileSync(join(h.home, 'state.json'), 'utf8'), diskBefore)
    assert.equal(stopCalls, 0, 'revoked Main Bot must not invoke stopRoomWork')
    assert.equal(h.rt.roomOf('r1').log.length, 0)
    assert.equal(h.agentOf('a').calls.length, 0)
    assert.equal(h.warnings.some(msg => msg.includes('state write failed')), false)
  }

  // 2) Non-member Main Bot deleted during writeFile -> beforeCommit aborts replaceFile, retry refuses on liveness.
  {
    const h = await setupNonMemberMain()
    const diskBefore = readFileSync(join(h.home, 'state.json'), 'utf8')
    let stopCalls = 0
    const origStop = h.rt.stopRoomWork
    h.rt.stopRoomWork = async (...a) => { stopCalls += 1; return origStop?.(...a) }

    const restore = h.injectInWriteFileWindow(() => {
      delete h.rt.state.bots.a
      h.rt.state.mainBotIds = []
    })
    const reply = await h.tool({ group: 'Ops', action: 'stop', reason: 'halt' }, 'a')
    assert.equal(restore(), 1)
    assert.match(reply, /Only Bots on the team can use group_goal/i)
    assert.equal(h.rt.roomOf('r1').goal.status, 'active', 'deleted Main Bot must not commit stop')
    assert.equal(readFileSync(join(h.home, 'state.json'), 'utf8'), diskBefore)
    assert.equal(stopCalls, 0)
    assert.equal(h.rt.roomOf('r1').log.length, 0)
    assert.equal(h.warnings.some(msg => msg.includes('state write failed')), false)
  }

  // 3) Main Bot status revoked while waiting in store.js queue BEFORE stage() -> stage() recomputes and refuses cleanly.
  {
    const h = makeUnitHarness({ goal: makeActiveGoal() })
    h.room.members = ['b', 'c']
    h.room.admin = 'b'
    let mainStatus = true
    h.rt.isMain = id => id === 'a' && mainStatus
    let entered
    const enteredReady = new Promise(resolve => { entered = resolve })
    let release
    const gate = new Promise(resolve => { release = resolve })
    h.setSaveImpl(async (opts) => {
      entered()
      await gate
      const revert = opts.stage?.()
      revert?.()
      opts.beforeCommit?.()
      opts.commit?.()
    })

    const op = h.runTool({ group: 'Ops', action: 'pause' }, 'a')
    await enteredReady
    mainStatus = false
    release()

    const reply = await op
    assert.match(reply, /Only Writer, the admin of "Ops", or a Main Bot changes its goal/i)
    assert.equal(h.room.goal.status, 'active')
    h.assertNoSideEffects('revoked Main Bot before stage')
  }
})

test('draft relay staleness guard, goalUserStopped deferred settleRoomReports, and group_goal complete stopGen guard', async (t) => {
  // 1a) isStaleGoalRelay skips stale 'draft' relay when goal is cleared/stopped or stopGen advances during resolveAgent.
  for (const reason of ['cleared', 'stopped']) {
    const h = makeUnitHarness()
    let stopGen = 0
    h.rt.roomStopGenOf = () => stopGen
    const origResolve = h.rt.resolveAgent
    h.rt.resolveAgent = async (sid) => {
      if (reason === 'cleared') delete h.room.goal
      else stopGen += 1
      return origResolve(sid)
    }
    const res = await h.rt.goalDraft('r1', 'Draft that goes stale')
    assert.deepEqual(res, {})
    assert.equal(h.calls.relay.length, 0, `stale draft relay (${reason}) must not enqueue [Goal request]`)
  }

  // 1b) goalDraft aborts in beforeCommit if stopRoomWork advances roomStopGen mid-writeFile.
  {
    const h = makeRealHost(t, undefined)
    await h.rt.load()
    const diskBefore = readFileSync(join(h.home, 'state.json'), 'utf8')
    let stopPromise
    const restore = h.injectInWriteFileWindow(() => {
      stopPromise = h.rt.stopRoomWork('r1')
    })

    const res = await h.rt.goalDraft('r1', 'Draft stopped mid-save')
    assert.equal(restore(), 1)
    await stopPromise
    assert.equal(res.code, 'bot/stale')
    assert.match(String(res.error ?? ''), /stopped concurrently/i)
    assert.equal(h.rt.roomOf('r1').goal, undefined)
    assert.equal(readFileSync(join(h.home, 'state.json'), 'utf8'), diskBefore)
    assert.equal(h.agentOf('r1').calls.length, 0)
    assert.equal(h.warnings.some(msg => msg.includes('state write failed')), false)
  }

  // 2) goalUserStopped defers settleRoomReports until persistGoalPark resolves, and skips it on failed save.
  {
    const h = makeUnitHarness({ goal: makeActiveGoal() })
    let releaseSave
    let rejectSave
    let attempt = 0
    h.setSaveImpl(() => new Promise((resolve, reject) => {
      attempt += 1
      releaseSave = resolve
      rejectSave = reject
    }))

    // First attempt fails -> settleRoomReports must NOT run before rejection or after rejection.
    const p1 = h.rt.goalUserStopped('r1')
    assert.ok(p1 !== undefined)
    assert.equal(h.calls.settleRoomReports.length, 0, 'must not settle room reports synchronously before park save resolves')
    rejectSave(Object.assign(new Error('disk error'), { code: 'EIO' }))
    await assert.rejects(() => p1, { code: 'EIO' })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(h.calls.settleRoomReports.length, 0, 'failed park save must not settle room reports')

    // Retry succeeds -> settleRoomReports fires only AFTER save resolves.
    const p2 = h.rt.goalUserStopped('r1')
    assert.ok(p2 !== undefined)
    assert.equal(attempt, 2)
    assert.equal(h.calls.settleRoomReports.length, 0, 'retry must also wait for park save before settling')
    releaseSave()
    await p2
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(h.calls.settleRoomReports, ['r1'])
  }

  // 3) group_goal complete aborts in beforeCommit when stopRoomWork advances roomStopGen mid-writeFile.
  {
    const allPassedGoal = makeActiveGoal({
      current: 2,
      stages: makeActiveGoal().stages.map(s => ({ ...s, status: 'passed', tasks: s.tasks.map(tk => ({ ...tk, status: 'done' })) })),
    })
    const h = makeRealHost(t, allPassedGoal)
    await h.rt.load()
    let stopPromise
    const restore = h.injectInWriteFileWindow(() => {
      stopPromise = h.rt.stopRoomWork('r1')
    })

    const reply = await h.tool({ action: 'complete', evidence: 'all checks green', summary: 'shipped' }, 'ga')
    assert.equal(restore(), 1)
    await stopPromise
    assert.match(reply, /stopped concurrently/i)
    assert.equal(h.rt.roomOf('r1').goal.status, 'active', 'aborted complete must not mark goal complete')
    assert.equal(h.rt.roomOf('r1').goal.idle, true, 'user stop park must survive aborted complete')
    assert.equal(h.readDiskState().rooms.r1.goal.status, 'active')
    assert.equal(h.readDiskState().rooms.r1.goal.idle, true)
    assert.equal(h.rt.roomOf('r1').log.length, 0)
    assert.equal(h.agentOf('a').calls.length, 0, 'aborted complete must not notify Main Bot')
    assert.equal(h.warnings.some(msg => msg.includes('state write failed')), false)
  }
})
