import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', workMode: 'router', createdAt: 1 },
    w1: { id: 'w1', sessionId: 'w2', name: 'Writer', role: '', instructions: '', createdAt: 2, segments: [{ sessionId: 'w1', endedAt: 3 }] },
    p1: { id: 'p1', sessionId: 'p1', name: 'Vault', role: '', instructions: '', private: true, createdAt: 4 },
  },
  rooms: {
    g1: {
      id: 'g1',
      name: 'Launch',
      named: true,
      members: ['m1', 'w1'],
      admin: 'm1',
      mode: 'admin',
      notice: '',
      sessions: { m1: 'g-m1' },
      createdAt: 5,
    },
  },
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

function hostSchedule() {
  const tasks = new Map()
  const edits = []
  let catalogCalls = 0
  let createCalls = 0
  return {
    tasks,
    edits,
    get catalogCalls() { return catalogCalls },
    get createCalls() { return createCalls },
    resetCounts() { catalogCalls = 0; createCalls = 0 },
    async create({ title, prompt, timing, target }) {
      createCalls += 1
      const id = `created-${createCalls}`
      const record = { id, kind: timing.kind, title, prompt, scheduledAt: timing.at ?? '2030-01-01T01:00:00.000Z' }
      tasks.set(id, { record, target, status: 'active', updatedAt: '2026-01-01T00:00:00.000Z' })
      return { ...record, target, status: 'active', updatedAt: '2026-01-01T00:00:00.000Z' }
    },
    async catalog() {
      catalogCalls += 1
      return [...tasks.values()].map(task => ({
        ...task.record,
        target: task.target,
        status: task.status,
        ...(task.updatedAt === undefined ? {} : { updatedAt: task.updatedAt }),
      }))
    },
    async edit(request) {
      edits.push(request)
      return { id: request.id, code: 'schedule_not_found' }
    },
  }
}

function legacySchedule() {
  const tasks = new Map()
  return {
    tasks,
    async create(sessionId, request) {
      const id = `legacy-${tasks.size + 1}`
      const record = { id, kind: 'at', title: request.title, prompt: request.prompt, scheduledAt: request.at ?? '2030-01-01T01:00:00.000Z' }
      tasks.set(id, { sessionId, record })
      return record
    },
    async list({ sessionId }) {
      return [...tasks.values()].filter(task => task.sessionId === sessionId).map(task => task.record)
    },
    async catalog() {
      return [...tasks.values()].map(task => ({ ...task.record, sessionId: task.sessionId, status: 'active' }))
    },
    async delete({ sessionId, id }) {
      if (tasks.get(id)?.sessionId !== sessionId) return { id, deleted: false, code: 'schedule_not_found' }
      tasks.delete(id)
      return { id, deleted: true }
    },
  }
}

function seedHostTasks(schedule) {
  const entries = [
    ['t-chief', 'm1', 'Chief briefing', 'Summarize router inbox', 'active'],
    ['t-private', 'p1', 'Private vault reminder', 'Secret private prompt', 'active'],
    ['t-writer-old', 'w1', 'Writer legacy', 'From earlier segment', 'active'],
    ['t-writer', 'w2', 'Writer daily', 'Draft update', 'paused'],
    ['t-group-member', 'g-m1', 'Group member reminder', 'Check launch checklist', 'active'],
    ['t-group-relay', 'g1', 'Group broadcast', 'Standup now', 'active'],
    ['t-classic', 'classic-1', 'Classic user cron', 'Personal reminder outside team', 'active'],
  ]
  for (const [id, sessionId, title, prompt, status] of entries) {
    schedule.tasks.set(id, {
      record: { id, kind: 'at', title, prompt, scheduledAt: '2030-01-01T00:00:00.000Z' },
      target: { kind: 'session', sessionId },
      status,
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
  }
  schedule.tasks.set('t-new-once', {
    record: { id: 't-new-once', kind: 'at', title: 'Fresh session task', prompt: 'Open new session', scheduledAt: '2030-01-01T00:00:00.000Z' },
    target: { kind: 'new_once' },
    status: 'active',
    updatedAt: '2026-01-01T00:00:00.000Z',
  })
}

async function setup(t, schedule = hostSchedule()) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-schedules-worker-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext({ services: { schedule } })
  const rt = createRuntime(ctx, { home, browserPlugin: false })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  return { ctx, rt, schedule, home }
}

function makeHarness(ctx, schedule) {
  const listOwnSchedules = ctx.listeners.get('tools/execute').find(fn => fn.name === 'listOwnSchedules')
  assert.equal(typeof listOwnSchedules, 'function', 'schedules.js registers listOwnSchedules on tools/execute')

  const preExecute = (name, args, agent) => {
    const exec = { name, arguments: args, agent }
    return ctx.listeners.get('tools/pre-execute').reduceRight(
      (next, gate) => () => gate(exec, next),
      async () => ({ kind: 'allow' }),
    )()
  }

  const runExecuteChain = (name, args, agent, { direct = false } = {}) => {
    let nextCalls = 0
    const asked = []
    const exec = { name, arguments: args, agent }
    const terminal = async () => {
      nextCalls += 1
      asked.push(structuredClone(exec.arguments))
      if (name === 'schedule_list') {
        const { limit = 100, offset = 0, active } = exec.arguments ?? {}
        const all = (await schedule.catalog())
          .filter(entry => active === undefined || (entry.status === 'active') === active)
          .map(entry => ({ id: entry.id, title: entry.title, prompt: entry.prompt, target: entry.target, status: entry.status }))
        const items = all.slice(offset, offset + limit)
        return { isError: false, value: { items, shown: items.length, total: all.length, limit, offset } }
      }
      return { isError: false, value: { ok: true, id: exec.arguments?.id } }
    }
    const invoke = direct
      ? () => listOwnSchedules(exec, terminal)
      : ctx.listeners.get('tools/execute').reduceRight((next, hook) => () => hook(exec, next), terminal)
    return invoke().then(result => ({ result, nextCalls, asked, finalArgs: exec.arguments }))
  }

  return { preExecute, runExecuteChain }
}

test('Router Worker calling schedule_list fails closed with an empty page and never leaks host schedules', async (t) => {
  const schedule = hostSchedule()
  seedHostTasks(schedule)
  const { ctx, rt } = await setup(t, schedule)
  const { preExecute, runExecuteChain } = makeHarness(ctx, schedule)

  // Register a live Router Worker session owned by Router Bot m1.
  const workerSid = 'worker-session-1'
  rt.workerOwners.set(workerSid, {
    id: 'wk-1',
    botId: 'm1',
    sessionId: workerSid,
    status: 'running',
  })
  assert.equal(rt.isBotSession(workerSid), true, 'Router Worker is recognized as a Bot session')

  // Full tools/execute pipeline and tools/pre-execute reject schedule_list on a Router Worker
  // outright (Workers never manage schedules; Router owns them), with zero catalog/host access.
  schedule.resetCounts()
  await assert.rejects(
    () => runExecuteChain('schedule_list', {}, { id: workerSid }, { direct: false }),
    /not available in this session/,
  )
  await assert.rejects(
    () => runExecuteChain('schedule_list', { limit: 20, offset: 1 }, { session: { id: workerSid } }, { direct: false }),
    /not available in this session/,
  )
  assert.ok(
    ctx.guards.some(guard => /Worker sessions cannot manage scheduled tasks/.test(guard({ name: 'schedule_list', arguments: {}, agent: { id: workerSid } }) ?? '')),
    'tools.guard rejects schedule_list on a Router Worker with Router guidance',
  )
  assert.deepEqual(await preExecute('schedule_list', {}, { id: workerSid }), { kind: 'allow' })
  assert.equal(schedule.catalogCalls, 0, 'Worker schedule_list refusal must not read service.catalog()')

  // Defense-in-depth: direct listOwnSchedules on a Worker (and both direct/full pipeline on an
  // unowned non-Worker Bot session) still fails closed with an empty page and zero host-wide calls.
  const mysterySid = 'mystery-unowned-bot-session'
  const origIsBotSession = rt.isBotSession
  rt.isBotSession = id => id === mysterySid || origIsBotSession(id)
  const cases = [
    { sid: workerSid, direct: true },
    { sid: mysterySid, direct: false },
    { sid: mysterySid, direct: true },
  ]
  for (const { sid, direct } of cases) {
    schedule.resetCounts()
    const def = await runExecuteChain('schedule_list', {}, { id: sid }, { direct })
    assert.deepEqual(def.result, { isError: false, value: { items: [], shown: 0, total: 0, limit: 100, offset: 0 } })
    assert.equal(def.nextCalls, 0, 'host-wide schedule_list next() must never be invoked for an unowned Bot session')
    assert.equal(schedule.catalogCalls, 0, 'service.catalog() must not be read for an unowned Bot session')

    const pagedArgs = { limit: 15, offset: 3, active: true }
    const paged = await runExecuteChain('schedule_list', pagedArgs, { id: sid }, { direct })
    assert.deepEqual(paged.result, { isError: false, value: { items: [], shown: 0, total: 0, limit: 15, offset: 3 } })
    assert.deepEqual(paged.finalArgs, pagedArgs, 'caller arguments must not be mutated')
    assert.equal(paged.nextCalls, 0)

    const inactive = await runExecuteChain('schedule_list', { active: false, limit: 5, offset: 0 }, { id: sid }, { direct })
    assert.deepEqual(inactive.result, { isError: false, value: { items: [], shown: 0, total: 0, limit: 5, offset: 0 } })
    assert.equal(inactive.nextCalls, 0)

    // Out-of-range / malformed pagination arguments must still fail closed without touching next().
    for (const badArgs of [
      { limit: 501, offset: 0 },
      { limit: 0, offset: 0 },
      { limit: 10, offset: -1 },
      { limit: 'all', offset: Number.NaN },
    ]) {
      const res = await runExecuteChain('schedule_list', badArgs, { id: sid }, { direct })
      assert.equal(res.result.isError, false)
      assert.deepEqual(res.result.value.items, [])
      assert.equal(res.result.value.shown, 0)
      assert.equal(res.result.value.total, 0)
      assert.equal(res.nextCalls, 0, `out-of-range args ${JSON.stringify(badArgs)} must not fall through to next()`)
    }

    // Session ID provided only via agent.session.id must also fail closed.
    const sessionOnly = await runExecuteChain('schedule_list', { limit: 20, offset: 1 }, { session: { id: sid } }, { direct })
    assert.deepEqual(sessionOnly.result, { isError: false, value: { items: [], shown: 0, total: 0, limit: 20, offset: 1 } })
    assert.equal(sessionOnly.nextCalls, 0)
  }

  // tools/pre-execute stays consistent with normal schedule_list admission for non-Worker unowned sessions.
  assert.deepEqual(await preExecute('schedule_list', {}, { id: mysterySid }), { kind: 'allow' })
})

test('Router Worker and any unknown-owner Bot session fail closed across all schedule tools without ID existence oracle', async (t) => {
  const schedule = hostSchedule()
  seedHostTasks(schedule)
  const { ctx, rt } = await setup(t, schedule)
  const { preExecute, runExecuteChain } = makeHarness(ctx, schedule)

  // 1) A Router Worker session (workerOwners).
  const workerSid = 'worker-session-2'
  rt.workerOwners.set(workerSid, { id: 'wk-2', botId: 'm1', sessionId: workerSid, status: 'running' })

  // 2) An arbitrary Bot session whose isBotSession() returns true but has no entry in chat/group/room/past/worker owners.
  const mysterySid = 'future-bot-derived-session'
  const origIsBotSession = rt.isBotSession
  rt.isBotSession = id => id === mysterySid || origIsBotSession(id)

  const groupScheduleTool = rt.teamTools.find(tool => tool.name === 'group_schedule_create')
  assert.ok(groupScheduleTool, 'group_schedule_create tool is registered')

  for (const sid of [workerSid, mysterySid]) {
    schedule.resetCounts()

    // schedule_list fails closed with zero items and zero host-wide calls.
    const listed = await runExecuteChain('schedule_list', {}, { id: sid }, { direct: true })
    assert.deepEqual(listed.result, { isError: false, value: { items: [], shown: 0, total: 0, limit: 100, offset: 0 } })
    assert.equal(listed.nextCalls, 0)

    // pre-execute denies schedule_view, schedule_edit, schedule_delete (both existing and missing IDs)
    // and schedule_create without touching service.catalog() (no task ID existence oracle).
    for (const toolName of ['schedule_view', 'schedule_edit', 'schedule_delete']) {
      for (const taskId of ['t-chief', 't-private', 't-classic', 't-new-once', 'definitely-missing-id']) {
        const decision = await preExecute(toolName, { id: taskId, action: 'update', title: 'x' }, { id: sid })
        assert.equal(decision.kind, 'deny', `${sid} calling ${toolName}(${taskId}) must be denied`)
      }
    }
    const createDecision = await preExecute('schedule_create', { title: 'Orphan', prompt: 'x', target: 'this_session' }, { id: sid })
    assert.equal(createDecision.kind, 'deny', `${sid} calling schedule_create must be denied`)
    assert.equal(schedule.catalogCalls, 0, `${sid} pre-execute denials must not probe service.catalog()`)

    // Defense-in-depth: direct tools/execute invocation (bypassing pre-execute) also refuses every
    // write/item tool, including an exact no-op schedule_edit match against a private Bot's task.
    await assert.rejects(
      () => runExecuteChain(
        'schedule_edit',
        { id: 't-private', action: 'update', title: 'Private vault reminder', prompt: 'Secret private prompt' },
        { id: sid, session: { id: sid, header: {} } },
        { direct: true },
      ),
      error => error?.code === 'bot/refused',
      `${sid} must never receive a cached no-op schedule_edit record for another chat`,
    )
    for (const toolName of ['schedule_view', 'schedule_delete', 'schedule_create']) {
      await assert.rejects(
        () => runExecuteChain(toolName, { id: 't-private' }, { id: sid }, { direct: true }),
        error => error?.code === 'bot/refused',
        `${sid} direct tools/execute for ${toolName} must fail closed`,
      )
    }
    assert.equal(schedule.catalogCalls, 0)
    assert.equal(schedule.edits.length, 0)

    // group_schedule_create also fails closed without creating a schedule.
    await assert.rejects(
      () => groupScheduleTool.execute(
        { title: 'Injected', prompt: 'Hi', rrule: 'DTSTART:20300101T090000Z\nRRULE:FREQ=DAILY;COUNT=1' },
        { agent: { id: sid, session: { id: sid, header: {} } } },
      ),
      error => error?.code === 'bot/invalid',
      `${sid} calling group_schedule_create must fail closed`,
    )
    assert.equal(schedule.createCalls, 0)
  }
})

test('Classic non-Bot sessions and normal Bot/group sessions preserve exact existing schedule behavior', async (t) => {
  const schedule = hostSchedule()
  seedHostTasks(schedule)
  const { ctx, rt } = await setup(t, schedule)
  const { preExecute, runExecuteChain } = makeHarness(ctx, schedule)

  assert.equal(rt.isBotSession('classic-1'), false)
  assert.equal(rt.isBotSession('outside'), false)

  // Classic non-Bot sessions still pass straight through to host-wide schedule_list and pre-execute allow.
  for (const classicSid of ['classic-1', 'outside']) {
    const listed = await runExecuteChain('schedule_list', {}, { id: classicSid }, { direct: true })
    assert.equal(listed.nextCalls, 1)
    assert.equal(listed.result.value.items.length, 8, 'Classic session sees all host schedules unchanged')
    assert.equal(listed.result.value.total, 8)
    for (const toolName of ['schedule_view', 'schedule_edit', 'schedule_delete', 'schedule_create']) {
      assert.deepEqual(await preExecute(toolName, { id: 't-private' }, { id: classicSid }), { kind: 'allow' })
    }
  }

  // Normal Bot session (w2 -> bot w1, including archived segment w1) sees only its own 2 tasks.
  const writerList = await runExecuteChain('schedule_list', {}, { id: 'w2' }, { direct: true })
  assert.equal(writerList.nextCalls, 1)
  assert.deepEqual(writerList.result.value.items.map(item => item.id), ['t-writer-old', 't-writer'])
  assert.equal(writerList.result.value.total, 2)

  // Active filter still works for normal Bots.
  const writerActive = await runExecuteChain('schedule_list', { active: true }, { id: 'w2' }, { direct: true })
  assert.deepEqual(writerActive.result.value.items.map(item => item.id), ['t-writer-old'])
  assert.equal(writerActive.result.value.total, 1)

  // Private Bot sees only its own task.
  const privateList = await runExecuteChain('schedule_list', {}, { id: 'p1' }, { direct: true })
  assert.deepEqual(privateList.result.value.items.map(item => item.id), ['t-private'])
  assert.equal(privateList.result.value.total, 1)

  // Group member Bot session sees only its own group-member schedule.
  const groupMemberList = await runExecuteChain('schedule_list', {}, { id: 'g-m1' }, { direct: true })
  assert.deepEqual(groupMemberList.result.value.items.map(item => item.id), ['t-group-member'])
  assert.equal(groupMemberList.result.value.total, 1)

  // Normal Bot pre-execute behavior is unchanged: own allowed, other denied, missing allowed for DSH not-found.
  assert.deepEqual(await preExecute('schedule_view', { id: 't-writer-old' }, { id: 'w2' }), { kind: 'allow' })
  assert.equal((await preExecute('schedule_view', { id: 't-private' }, { id: 'w2' })).kind, 'deny')
  assert.deepEqual(await preExecute('schedule_view', { id: 'missing' }, { id: 'w2' }), { kind: 'allow' })
  assert.deepEqual(await preExecute('schedule_create', { title: 'Own', prompt: 'x' }, { id: 'w2' }), { kind: 'allow' })
})

test('legacy non-hostWide schedule service also fails closed for unowned Bot sessions without affecting Classic or Bot callers', async (t) => {
  const schedule = legacySchedule()
  await schedule.create('m1', { title: 'Chief legacy', prompt: 'x', at: '2030-01-01T00:00:00.000Z' })
  await schedule.create('classic-1', { title: 'Classic legacy', prompt: 'x', at: '2030-01-01T00:00:00.000Z' })
  const { ctx, rt } = await setup(t, schedule)
  const { preExecute, runExecuteChain } = makeHarness(ctx, schedule)

  const workerSid = 'worker-legacy-1'
  rt.workerOwners.set(workerSid, { id: 'wk-legacy', botId: 'm1', sessionId: workerSid, status: 'running' })

  const workerList = await runExecuteChain('schedule_list', {}, { id: workerSid }, { direct: true })
  assert.deepEqual(workerList.result, { isError: false, value: { items: [], shown: 0, total: 0, limit: 100, offset: 0 } })
  assert.equal(workerList.nextCalls, 0)

  for (const toolName of ['schedule_view', 'schedule_edit', 'schedule_delete', 'schedule_create']) {
    assert.equal((await preExecute(toolName, { id: 'legacy-1' }, { id: workerSid })).kind, 'deny')
    await assert.rejects(
      () => runExecuteChain(toolName, { id: 'legacy-1' }, { id: workerSid }, { direct: true }),
      error => error?.code === 'bot/refused',
    )
  }

  // Normal Bot and Classic callers pass through on legacy service unchanged.
  assert.equal((await runExecuteChain('schedule_list', {}, { id: 'm1' }, { direct: true })).nextCalls, 1)
  assert.equal((await runExecuteChain('schedule_list', {}, { id: 'classic-1' }, { direct: true })).nextCalls, 1)
  assert.deepEqual(await preExecute('schedule_create', { title: 'Ok', prompt: 'x' }, { id: 'm1' }), { kind: 'allow' })
})

test('owning Router can list, view, edit (auto-retargeting to this_session), delete, and Settings-manage legacy schedules stranded on its historical Worker sessions while Workers stay fail-closed', async (t) => {
  const schedule = hostSchedule()
  schedule.edit = async (request) => {
    schedule.edits.push(request)
    const entry = schedule.tasks.get(request.id)
    if (entry === undefined) return { id: request.id, code: 'schedule_not_found' }
    if (request.action === 'delete') {
      schedule.tasks.delete(request.id)
      return { id: request.id, deleted: true }
    }
    if (request.patch?.target !== undefined) entry.target = request.patch.target
    if (request.patch?.active === true) entry.status = 'active'
    if (request.patch?.active === false) entry.status = 'paused'
    if (request.patch?.prompt !== undefined) entry.record.prompt = request.patch.prompt
    return { ...entry.record, target: entry.target, status: entry.status, updatedAt: entry.updatedAt }
  }
  seedHostTasks(schedule)
  schedule.tasks.set('t-worker-dm', {
    record: { id: 't-worker-dm', kind: 'at', title: 'Legacy DM worker cron', prompt: 'Check DM inbox', scheduledAt: '2030-01-01T00:00:00.000Z' },
    target: { kind: 'session', sessionId: 'worker-dm-old' },
    status: 'paused',
    updatedAt: '2026-01-01T00:00:00.000Z',
  })
  schedule.tasks.set('t-worker-group', {
    record: { id: 't-worker-group', kind: 'at', title: 'Legacy group worker cron', prompt: 'Check launch status', scheduledAt: '2030-01-01T00:00:00.000Z' },
    target: { kind: 'session', sessionId: 'worker-group-old' },
    status: 'active',
    updatedAt: '2026-01-01T00:00:00.000Z',
  })

  const { ctx, rt } = await setup(t, schedule)
  const { preExecute, runExecuteChain } = makeHarness(ctx, schedule)
  await rt.load()

  rt.workerOwners.set('worker-dm-old', { id: 'wk-dm-1', botId: 'm1', sessionId: 'worker-dm-old', status: 'completed' })
  rt.workerOwners.set('worker-dm-new', { id: 'wk-dm-2', botId: 'm1', sessionId: 'worker-dm-new', status: 'running' })
  rt.workerOwners.set('worker-group-old', { id: 'wk-g-1', botId: 'm1', roomId: 'g1', sessionId: 'worker-group-old', status: 'completed' })

  // 1. Owning DM Router sees both its own task and its legacy DM Worker task, but NOT its group Worker task.
  const dmList = await runExecuteChain('schedule_list', {}, { id: 'm1' }, { direct: true })
  assert.deepEqual(dmList.result.value.items.map(item => item.id).sort(), ['t-chief', 't-worker-dm'])
  assert.equal(dmList.result.value.total, 2)

  assert.deepEqual(await preExecute('schedule_view', { id: 't-worker-dm' }, { id: 'm1' }), { kind: 'allow' })
  assert.deepEqual(await preExecute('schedule_edit', { id: 't-worker-dm', action: 'update', prompt: 'Check DM inbox' }, { id: 'm1' }), { kind: 'allow' })
  assert.deepEqual(await preExecute('schedule_delete', { id: 't-worker-dm' }, { id: 'm1' }), { kind: 'allow' })

  // Cross-scope isolation holds: DM Router cannot view/edit group Worker task, and Writer cannot touch Chief's Worker task.
  assert.equal((await preExecute('schedule_edit', { id: 't-worker-group', action: 'update' }, { id: 'm1' })).kind, 'deny')
  assert.equal((await preExecute('schedule_edit', { id: 't-worker-dm', action: 'update' }, { id: 'w2' })).kind, 'deny')

  // Group member Router sees and owns its legacy group Worker task, isolated from DM.
  const groupList = await runExecuteChain('schedule_list', {}, { id: 'g-m1' }, { direct: true })
  assert.deepEqual(groupList.result.value.items.map(item => item.id).sort(), ['t-group-member', 't-worker-group'])
  assert.deepEqual(await preExecute('schedule_edit', { id: 't-worker-group', action: 'update' }, { id: 'g-m1' }), { kind: 'allow' })
  assert.equal((await preExecute('schedule_edit', { id: 't-worker-dm', action: 'update' }, { id: 'g-m1' })).kind, 'deny')

  // 2. Editing a legacy Worker-targeted schedule without an explicit target never short-circuits as
  //    a no-op and passes target:'this_session' downstream so DSH re-homes delivery onto the live Router session.
  const samePromptArgs = { id: 't-worker-dm', action: 'update', prompt: 'Check DM inbox' }
  const editRun = await runExecuteChain('schedule_edit', samePromptArgs, { id: 'm1' }, { direct: true })
  assert.equal(editRun.nextCalls, 1, 'legacy Worker target must bypass no-op cache and hit DSH edit')
  assert.equal(editRun.asked[0].target, 'this_session')
  assert.equal(samePromptArgs.target, undefined, 'caller arguments object must not be mutated')

  // 3. Even a new Worker of the same Bot STILL fails closed on both own and historical Worker schedules.
  for (const id of ['t-chief', 't-worker-dm']) {
    assert.equal((await preExecute('schedule_edit', { id, action: 'update' }, { id: 'worker-dm-new' })).kind, 'deny')
    await assert.rejects(
      () => runExecuteChain('schedule_edit', { id, action: 'update' }, { id: 'worker-dm-new' }, { direct: true }),
      error => error?.code === 'bot/refused',
    )
  }

  // 4. Settings UI sees the legacy Worker tasks, resumes by re-targeting to the owning chat, and can delete them.
  const view = await rt.scheduleEndpoint('schedules', {})
  assert.ok(view.tasks.some(task => task.id === 't-worker-dm' && task.botId === 'm1' && task.roomId === undefined))
  assert.ok(view.tasks.some(task => task.id === 't-worker-group' && task.botId === 'm1' && task.roomId === 'g1'))

  await rt.scheduleEndpoint('schedule-pause', { id: 't-worker-dm', sessionId: 'worker-dm-old', active: true })
  assert.deepEqual(schedule.tasks.get('t-worker-dm').target, { kind: 'session', sessionId: 'm1' })
  assert.equal(schedule.tasks.get('t-worker-dm').status, 'active')

  await rt.scheduleEndpoint('schedule-delete', { id: 't-worker-group', sessionId: 'worker-group-old' })
  assert.equal(schedule.tasks.has('t-worker-group'), false)
})

test('rehomeWorkerSchedules migrates active and paused legacy Worker tasks to the owning Bot/group chat and skips ended tasks or read-only windows', async (t) => {
  const schedule = hostSchedule()
  schedule.edit = async (request) => {
    schedule.edits.push(request)
    const entry = schedule.tasks.get(request.id)
    if (entry === undefined) return { id: request.id, code: 'schedule_not_found' }
    if (request.patch?.target !== undefined) entry.target = request.patch.target
    return { ...entry.record, target: entry.target, status: entry.status, updatedAt: entry.updatedAt }
  }
  schedule.tasks.set('t-dm-active', {
    record: { id: 't-dm-active', kind: 'at', title: 'DM active', prompt: 'run', scheduledAt: '2030-01-01T00:00:00.000Z' },
    target: { kind: 'session', sessionId: 'ws-dm-1' },
    status: 'active',
  })
  schedule.tasks.set('t-dm-paused', {
    record: { id: 't-dm-paused', kind: 'at', title: 'DM paused', prompt: 'run', scheduledAt: '2030-01-01T00:00:00.000Z' },
    target: { kind: 'session', sessionId: 'ws-dm-1' },
    status: 'paused',
  })
  schedule.tasks.set('t-dm-ended', {
    record: { id: 't-dm-ended', kind: 'at', title: 'DM ended', prompt: 'run', scheduledAt: '2025-01-01T00:00:00.000Z' },
    target: { kind: 'session', sessionId: 'ws-dm-1' },
    status: 'ended',
  })
  schedule.tasks.set('t-group-active', {
    record: { id: 't-group-active', kind: 'at', title: 'Group active', prompt: 'run', scheduledAt: '2030-01-01T00:00:00.000Z' },
    target: { kind: 'session', sessionId: 'ws-g-1' },
    status: 'active',
  })
  schedule.tasks.set('t-former-member', {
    record: { id: 't-former-member', kind: 'at', title: 'Former member', prompt: 'run', scheduledAt: '2030-01-01T00:00:00.000Z' },
    target: { kind: 'session', sessionId: 'ws-former' },
    status: 'active',
  })

  const { rt } = await setup(t, schedule)
  await rt.load()
  rt.workerOwners.set('ws-dm-1', { id: 'wk-1', botId: 'm1', sessionId: 'ws-dm-1', status: 'completed' })
  rt.workerOwners.set('ws-g-1', { id: 'wk-2', botId: 'm1', roomId: 'g1', sessionId: 'ws-g-1', status: 'completed' })
  rt.workerOwners.set('ws-former', { id: 'wk-3', botId: 'p1', roomId: 'g1', sessionId: 'ws-former', status: 'completed' })

  // Read-only windows must never mutate schedules.
  const origReadOnly = rt.readOnly
  rt.readOnly = () => 'Read-only test window'
  await rt.rehomeWorkerSchedules()
  assert.equal(schedule.edits.length, 0)
  rt.readOnly = origReadOnly

  await rt.rehomeWorkerSchedules()
  assert.deepEqual(schedule.tasks.get('t-dm-active').target, { kind: 'session', sessionId: 'm1' })
  assert.deepEqual(schedule.tasks.get('t-dm-paused').target, { kind: 'session', sessionId: 'm1' })
  assert.deepEqual(schedule.tasks.get('t-dm-ended').target, { kind: 'session', sessionId: 'ws-dm-1' }, 'ended tasks are left alone')
  assert.deepEqual(schedule.tasks.get('t-group-active').target, { kind: 'session', sessionId: 'g-m1' })
  assert.deepEqual(schedule.tasks.get('t-former-member').target, { kind: 'session', sessionId: 'ws-former' }, 'former group members are never re-homed into the group')
})

test('retireWorkers and recoverWorkers migrate legacy Worker schedules before archiving or forgetting Worker sessions', async (t) => {
  const ops = []
  const schedule = hostSchedule()
  schedule.edit = async (request) => {
    schedule.edits.push(request)
    const entry = schedule.tasks.get(request.id)
    if (entry === undefined) return { id: request.id, code: 'schedule_not_found' }
    if (request.patch?.target !== undefined) {
      entry.target = request.patch.target
      ops.push(`rehome:${request.id}->${request.patch.target.sessionId}`)
    }
    return { ...entry.record, target: entry.target, status: entry.status, updatedAt: entry.updatedAt }
  }
  schedule.tasks.set('t-pending-active', {
    record: { id: 't-pending-active', kind: 'at', title: 'Pending active', prompt: 'run', scheduledAt: '2030-01-01T00:00:00.000Z' },
    target: { kind: 'session', sessionId: 'ws-pending-1' },
    status: 'active',
  })
  schedule.tasks.set('t-pending-paused', {
    record: { id: 't-pending-paused', kind: 'at', title: 'Pending paused', prompt: 'run', scheduledAt: '2030-01-01T00:00:00.000Z' },
    target: { kind: 'session', sessionId: 'ws-pending-1' },
    status: 'paused',
  })
  schedule.tasks.set('t-crash-retired', {
    record: { id: 't-crash-retired', kind: 'at', title: 'Crash retired', prompt: 'run', scheduledAt: '2030-01-01T00:00:00.000Z' },
    target: { kind: 'session', sessionId: 'ws-crash-1' },
    status: 'active',
  })

  // 1. Living Bot + schedulesPending() === true: retireWorkers defers archive & forget until schedule attaches.
  const home = mkdtempSync(join(tmpdir(), 'dsb-schedules-retire-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  let attachSchedule
  const ctx = fakeContext({ services: {} })
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (route) => { ctx.route = route; return register(route) }
  ctx.inject = (deps, cb) => {
    if (Array.isArray(deps) && deps.includes('schedule')) attachSchedule = cb
  }
  ctx.workspaceRegistry = {
    async archiveSession(sid) {
      ops.push(`archive:${sid}`)
    },
  }
  const rt = createRuntime(ctx, { home, browserPlugin: false, scheduleAttachWaitMs: 60_000 })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  assert.equal(rt.schedulesPending(), true, 'schedule service has not attached yet')

  const journal = rt.coordDb.workers
  const w1 = journal.accept({ botId: 'm1', title: 'Legacy worker', model: 'm', workDir: home, input: ['x'], attachments: [] }, 'w-pending').worker
  const w1Live = journal.change(w1, ['queued'], { status: 'completed', sessionId: 'ws-pending-1' })
  rt.workerOwners.set('ws-pending-1', w1Live)

  await rt.retireWorkers('m1')
  assert.equal(ops.includes('archive:ws-pending-1'), false, 'must NOT archive Worker session while schedulesPending() is true')
  assert.equal(rt.workerOwners.has('ws-pending-1'), true, 'Worker session stays mapped in workerOwners until schedules are migrated')
  assert.equal(journal.get(w1.id)?.status, 'retired', 'Worker stays retired (not forgotten) so attach can finish migration')

  // Destructive teardown (e.g. Bot/room deletion) with dropSchedules:true must NOT defer on schedulesPending().
  const wDel = journal.accept({ botId: 'w1', title: 'Deleted bot worker', model: 'm', workDir: home, input: ['x'], attachments: [] }, 'w-del').worker
  const wDelLive = journal.change(wDel, ['queued'], { status: 'completed', sessionId: 'ws-del-1' })
  rt.workerOwners.set('ws-del-1', wDelLive)
  await rt.retireWorkers('w1', undefined, { dropSchedules: true })
  assert.equal(ops.includes('archive:ws-del-1'), true, 'dropSchedules teardown archives immediately')
  assert.equal(journal.get(wDel.id), undefined, 'dropSchedules teardown forgets immediately')
  assert.equal(rt.workerOwners.has('ws-del-1'), false)

  // Now attach DSH schedule service: active & paused legacy schedules migrate BEFORE archiveSession runs.
  attachSchedule({ schedule, effect: () => {} })
  const deadline = Date.now() + 3000
  while (Date.now() < deadline && journal.get(w1.id) !== undefined) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(journal.get(w1.id), undefined, 'Worker is forgotten after schedules are migrated and session archived')
  assert.equal(rt.workerOwners.has('ws-pending-1'), false)
  assert.deepEqual(schedule.tasks.get('t-pending-active').target, { kind: 'session', sessionId: 'm1' })
  assert.deepEqual(schedule.tasks.get('t-pending-paused').target, { kind: 'session', sessionId: 'm1' })
  const archiveIdx = ops.indexOf('archive:ws-pending-1')
  assert.ok(archiveIdx > ops.indexOf('rehome:t-pending-active->m1'), 'active schedule migrated before archiveSession')
  assert.ok(archiveIdx > ops.indexOf('rehome:t-pending-paused->m1'), 'paused schedule migrated before archiveSession')

  // 2. Restart recovery with a pre-retired Worker row: recoverWorkers awaits migration BEFORE archiving.
  const wCrash = journal.accept({ botId: 'm1', title: 'Crash worker', model: 'm', workDir: home, input: ['x'], attachments: [] }, 'w-crash').worker
  const wCrashLive = journal.change(wCrash, ['queued'], { status: 'completed', sessionId: 'ws-crash-1' })
  journal.retire(wCrashLive)
  await rt.recoverWorkers()
  assert.deepEqual(schedule.tasks.get('t-crash-retired').target, { kind: 'session', sessionId: 'm1' })
  assert.equal(journal.get(wCrash.id), undefined)
  assert.equal(rt.workerOwners.has('ws-crash-1'), false)
  const crashArchiveIdx = ops.indexOf('archive:ws-crash-1')
  const crashRehomeIdx = ops.indexOf('rehome:t-crash-retired->m1')
  assert.ok(crashRehomeIdx >= 0 && crashArchiveIdx > crashRehomeIdx, 'recoverWorkers migrates legacy schedule strictly before archiving retired Worker')

  // 3. dropSchedules: true is persisted on the retired Worker row so transient archive failure +
  //    member re-join before retry NEVER re-homes dropped schedules back into the group.
  schedule.tasks.set('t-rejoin-drop', {
    record: { id: 't-rejoin-drop', kind: 'at', title: 'Dropped member worker task', prompt: 'run', scheduledAt: '2030-01-01T00:00:00.000Z' },
    target: { kind: 'session', sessionId: 'ws-rejoin-1' },
    status: 'active',
  })
  const wRejoin = journal.accept({ botId: 'm1', roomId: 'g1', title: 'Removed member worker', model: 'm', workDir: home, input: ['x'], attachments: [] }, 'w-rejoin').worker
  const wRejoinLive = journal.change(wRejoin, ['queued'], { status: 'completed', sessionId: 'ws-rejoin-1' })
  rt.workerOwners.set('ws-rejoin-1', wRejoinLive)

  let failRejoinArchive = true
  const baseArchive = ctx.workspaceRegistry.archiveSession
  ctx.workspaceRegistry.archiveSession = async (sid) => {
    if (sid === 'ws-rejoin-1' && failRejoinArchive) throw new Error('transient archive failure')
    return baseArchive(sid)
  }
  await rt.retireWorkers('m1', 'g1', { dropSchedules: true })
  assert.equal(journal.get(wRejoin.id)?.status, 'retired')
  assert.equal(journal.get(wRejoin.id)?.dropSchedules, true, 'dropSchedules persists on retired row')

  // Member is still (or again) in room g1; neither rehomeWorkerSchedules, Settings schedulesView,
  // schedule_list, schedule_edit, nor retirePendingWorkers may expose or resurrect t-rejoin-drop.
  await rt.rehomeWorkerSchedules()
  assert.deepEqual(schedule.tasks.get('t-rejoin-drop').target, { kind: 'session', sessionId: 'ws-rejoin-1' })

  const viewDuringRetry = await (await ctx.route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST',
    body: JSON.stringify({ endpoint: 'schedules', payload: {} }),
  }))).json()
  assert.equal(viewDuringRetry.ok, true)
  assert.equal(viewDuringRetry.value.tasks.some(task => task.id === 't-rejoin-drop'), false, 'dropSchedules retired Worker task must stay hidden in Settings')

  const { preExecute, runExecuteChain } = makeHarness(ctx, schedule)
  assert.equal((await preExecute('schedule_edit', { id: 't-rejoin-drop', action: 'update', title: 'Resurrect' }, { id: 'g-m1' })).kind, 'deny', 're-joined group member must be denied editing a dropSchedules Worker task')
  const listRes = await runExecuteChain('schedule_list', {}, { id: 'g-m1' })
  assert.equal(listRes.result.value.items.some(item => item.id === 't-rejoin-drop'), false, 'dropSchedules Worker task must stay hidden from schedule_list')
  const editRes = await runExecuteChain('schedule_edit', { id: 't-rejoin-drop', action: 'update', title: 'Resurrect' }, { id: 'g-m1' })
  assert.equal(editRes.asked[0]?.target, undefined, 'dropSchedules Worker task must never be auto-retargeted via target: this_session')

  failRejoinArchive = false
  await rt.retirePendingWorkers()
  assert.deepEqual(schedule.tasks.get('t-rejoin-drop').target, { kind: 'session', sessionId: 'ws-rejoin-1' }, 'retry must not re-home dropSchedules worker')
  assert.equal(journal.get(wRejoin.id), undefined)
  assert.equal(rt.workerOwners.has('ws-rejoin-1'), false)

  // 4. Crash-recovery orphan retirement (member removed before retireWorkers ran) persists dropSchedules: true.
  schedule.tasks.set('t-orphan-crash', {
    record: { id: 't-orphan-crash', kind: 'at', title: 'Orphaned member worker task', prompt: 'run', scheduledAt: '2030-01-01T00:00:00.000Z' },
    target: { kind: 'session', sessionId: 'ws-orphan-1' },
    status: 'active',
  })
  const wOrphan = journal.accept({ botId: 'p1', roomId: 'g1', title: 'Orphan member worker', model: 'm', workDir: home, input: ['x'], attachments: [] }, 'w-orphan').worker
  const wOrphanLive = journal.change(wOrphan, ['queued'], { status: 'completed', sessionId: 'ws-orphan-1' })
  rt.workerOwners.set('ws-orphan-1', wOrphanLive)
  let failOrphanArchive = true
  ctx.workspaceRegistry.archiveSession = async (sid) => {
    if (sid === 'ws-orphan-1' && failOrphanArchive) throw new Error('transient archive failure')
    return baseArchive(sid)
  }
  await rt.recoverWorkers()
  assert.equal(journal.get(wOrphan.id)?.status, 'retired')
  assert.equal(journal.get(wOrphan.id)?.dropSchedules, true, 'orphan retirement on recovery persists dropSchedules: true')
  failOrphanArchive = false
  await rt.retirePendingWorkers()
  assert.deepEqual(schedule.tasks.get('t-orphan-crash').target, { kind: 'session', sessionId: 'ws-orphan-1' })
  assert.equal(journal.get(wOrphan.id), undefined)

  // 5. liveSessionForWorker skips Bots/rooms marked in deletingBots / deletingRooms during concurrent teardown.
  schedule.tasks.set('t-deleting-bot', {
    record: { id: 't-deleting-bot', kind: 'at', title: 'Deleting bot worker task', prompt: 'run', scheduledAt: '2030-01-01T00:00:00.000Z' },
    target: { kind: 'session', sessionId: 'ws-deleting-1' },
    status: 'active',
  })
  rt.workerOwners.set('ws-deleting-1', { id: 'wk-del-1', botId: 'm1', sessionId: 'ws-deleting-1', status: 'completed' })
  rt.deletingBots.add('m1')
  try {
    await rt.rehomeWorkerSchedules()
    assert.deepEqual(schedule.tasks.get('t-deleting-bot').target, { kind: 'session', sessionId: 'ws-deleting-1' }, 'deleting Bot must not receive re-homed schedules')
  } finally {
    rt.deletingBots.delete('m1')
    rt.workerOwners.delete('ws-deleting-1')
  }

  // 6. Schedule plugin disabled or attaching after initial grace window (schedulesPending() === false
  //    with pluginManager reporting @deepseek-ai/dsh-schedule): retireWorkers defers archive until
  //    the schedule service actually attaches so legacy Worker schedules are never permanently orphaned.
  const disabledOps = []
  const disabledHome = mkdtempSync(join(tmpdir(), 'dsb-schedules-disabled-'))
  writeFileSync(join(disabledHome, 'state.json'), JSON.stringify(TEAM))
  let attachDisabledSchedule
  const disabledCtx = fakeContext({
    services: {
      pluginManager: {
        listPlugins: () => [{ id: 'sched', moduleName: '@deepseek-ai/dsh-schedule', enabled: false }],
      },
    },
  })
  disabledCtx.inject = (deps, cb) => {
    if (Array.isArray(deps) && deps.includes('schedule')) attachDisabledSchedule = cb
  }
  disabledCtx.workspaceRegistry = {
    async archiveSession(sid) {
      disabledOps.push(`archive:${sid}`)
    },
  }
  const disabledSchedule = hostSchedule()
  disabledSchedule.edit = async (request) => {
    disabledSchedule.edits.push(request)
    const entry = disabledSchedule.tasks.get(request.id)
    if (entry === undefined) return { id: request.id, code: 'schedule_not_found' }
    if (request.patch?.target !== undefined) {
      entry.target = request.patch.target
      disabledOps.push(`rehome:${request.id}->${request.patch.target.sessionId}`)
    }
    return { ...entry.record, target: entry.target, status: entry.status, updatedAt: entry.updatedAt }
  }
  disabledSchedule.tasks.set('t-late-attach', {
    record: { id: 't-late-attach', kind: 'at', title: 'Late attach legacy task', prompt: 'run', scheduledAt: '2030-01-01T00:00:00.000Z' },
    target: { kind: 'session', sessionId: 'ws-late-1' },
    status: 'active',
  })
  const disabledRt = createRuntime(disabledCtx, { home: disabledHome, browserPlugin: false, scheduleAttachWaitMs: 1 })
  t.after(async () => {
    await disabledCtx.dispose()
    rmSync(disabledHome, { recursive: true, force: true, maxRetries: 5 })
  })
  await new Promise(resolve => setTimeout(resolve, 10))
  await disabledRt.load()
  assert.equal(disabledRt.schedulesPending(), false, 'past initial attach grace window')

  const disabledJournal = disabledRt.coordDb.workers
  const wLate = disabledJournal.accept({ botId: 'm1', title: 'Late worker', model: 'm', workDir: disabledHome, input: ['x'], attachments: [] }, 'w-late').worker
  const wLateLive = disabledJournal.change(wLate, ['queued'], { status: 'completed', sessionId: 'ws-late-1' })
  disabledRt.workerOwners.set('ws-late-1', wLateLive)

  await disabledRt.retireWorkers('m1')
  assert.equal(disabledOps.includes('archive:ws-late-1'), false, 'must defer archive when installed schedule plugin is disabled/unattached')
  assert.equal(disabledRt.workerOwners.has('ws-late-1'), true)
  assert.equal(disabledJournal.get(wLate.id)?.status, 'retired')

  attachDisabledSchedule({ schedule: disabledSchedule, effect: () => {} })
  const lateDeadline = Date.now() + 3000
  while (Date.now() < lateDeadline && disabledJournal.get(wLate.id) !== undefined) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.deepEqual(disabledSchedule.tasks.get('t-late-attach').target, { kind: 'session', sessionId: 'm1' })
  assert.equal(disabledJournal.get(wLate.id), undefined)
  assert.equal(disabledRt.workerOwners.has('ws-late-1'), false)
  assert.ok(disabledOps.indexOf('archive:ws-late-1') > disabledOps.indexOf('rehome:t-late-attach->m1'))
})
