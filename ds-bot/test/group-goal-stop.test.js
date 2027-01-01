import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { afterRound } from './relay-rows.js'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const seed = () => ({
  version: 1,
  mainBotIds: ['a'],
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
    c: { id: 'c', name: 'Tester', role: 'Test', sessionId: 'c', createdAt: 3 },
  },
  rooms: { r1: { id: 'r1', name: 'Ops', members: ['a', 'b', 'c'], mode: 'admin', admin: 'a', named: true, sessions: { a: 'ga', b: 'gb', c: 'gc' }, log: [], seq: 0, seen: {} } },
  agents: {}, exchanges: [], exchangeTurns: {}, questions: {}, prefs: {}, revision: 0,
})

async function start(t) {
  const home = mkdtempSync(join(tmpdir(), 'probe-2987-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed()))
  const ctx = fakeContext({ services: undefined })
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      const cancelled = []
      const held = []
      const nextStep = []
      const inbox = { nextStep, nextTurn: held, remove() { return false } }
      const keep = list => message => { calls.push(message); list.push(message) }
      agents.set(sessionId, { session: { id: sessionId }, calls, cancelled, inbox, followup: keep(held), steer: keep(nextStep), cancel(reason) { cancelled.push(reason) } })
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
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => { route = options; return register(options) }
  const rt = createRuntime(ctx, { home })
  const roundStops = []
  t.after(async () => {
    for (const stop of roundStops) stop.abort()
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
  const tool = (name, args, sessionId, exec = {}) => (rt.teamTools.find(d => d.name === name) ?? ctx.registeredTools.get(name)).execute(args, { agent: { id: sessionId }, ...exec })
  const call = async (endpoint, payload) => (await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))).json()
  const begin = (sessionId) => {
    const message = agentOf(sessionId).calls.at(-1)
    agentOf(sessionId).inbox.nextTurn.length = 0
    agentOf(sessionId).inbox.nextStep.length = 0
    const turn = (turns.get(sessionId) ?? 0) + 1
    turns.set(sessionId, turn)
    emit(sessionId, 'turn/start', { turn })
    emit(sessionId, 'user/message', { content: message.content, source: message.source })
    return message
  }
  const round = (callId, message, roomId = 'r1') => {
    emit(roomId, 'user/message', message)
    let result
    const stop = new AbortController()
    roundStops.push(stop)
    const done = tool('group_relay', {}, roomId, { callId, signal: stop.signal }).then(async (value) => (result = await afterRound(rt, roomId, value)))
    done.catch(() => {})
    return () => result
  }
  const say = text => ({ content: [{ type: 'text', text }], source: { kind: 'user' } })
  await tool('list_bots', {}, 'a')
  return { home, ctx, rt, agentOf, emit, tool, call, begin, round, say }
}

const goalStart = {
  action: 'start', title: 'Ship it', objective: 'Ship the thing', acceptance: 'shipped',
  stages: [{ title: 'Draft', acceptance: 'draft reviewed', tasks: [{ bot: 'Writer', task: 'write the draft' }] }],
}

// An errand the goal never asked for: a live room work for Writer, so a stop has something
// unrelated to touch.
const unrelatedWork = host => host.rt.coordDb.createWork({
  botId: 'b', kind: 'room_work', roomId: 'r1', logicalAddress: 'room:r1:b', workspaceMode: 'read',
}).work

test('stop ends the room\'s work by default and names the Bot that stopped it (#2987)', async (t) => {
  const host = await start(t)
  await host.tool('group_goal', goalStart, 'ga')
  const work = unrelatedWork(host)
  host.rt.coordDb.receiveMessage({ workId: work.workId, kind: 'request', bodyPreview: '整理发布说明', wake: true })

  await host.tool('group_goal', { group: 'Ops', action: 'stop', reason: '方向变了' }, 'a')

  const after = host.rt.coordDb.getWork(work.workId)
  assert.equal(after.status, 'stopped', 'the unrelated work is stopped too')
  assert.equal(after.error?.message, 'Stopped by Chief', 'the record names the Bot, not "the user"')
  assert.equal(after.error?.by, 'a', 'and carries the actor id')
  assert.equal(JSON.parse(readFileSync(join(host.home, 'state.json'), 'utf8')).rooms.r1.goal.status, 'stopped')
})

// #2988 review: `agent.cancel` fires `turn/end`, and the adapter settles a running work across
// the awaits that follow. A work already settled keeps its own reason, so the caller's name has to
// be written before the cancel, not after.
test('a running turn stopped by a Bot keeps the attribution (#2987)', async (t) => {
  const host = await start(t)
  await host.tool('group_goal', goalStart, 'ga')
  const work = unrelatedWork(host)
  host.rt.coordDb.receiveMessage({ workId: work.workId, kind: 'request', bodyPreview: '整理发布说明', wake: true })
  // A live turn for Writer: this is the window the review found.
  host.emit('gb', 'turn/start', { turn: 1 })
  assert.notEqual(host.rt.live.get('gb')?.turn, undefined, 'the turn is live')

  // Stand in for the adapter: cancelling the turn settles the work straight away.
  const agent = host.agentOf('gb')
  agent.cancel = (reason) => {
    host.rt.coordDb.stopWork(work.workId, { reason: 'Stopped in group' })
    agent.cancelled.push(reason)
  }

  await host.tool('group_goal', { group: 'Ops', action: 'stop', reason: '方向变了' }, 'a')

  const after = host.rt.coordDb.getWork(work.workId)
  assert.equal(after.status, 'stopped')
  assert.equal(after.error?.message, 'Stopped by Chief', 'the caller is named even though the turn was running')
  assert.equal(after.error?.by, 'a')
})

// A call work is settled (not stopped early) so its caller still gets the sibling results; the
// attribution rides along with that settle instead.
test('a call work stopped by a Bot keeps the attribution and still wakes the caller (#2987)', async (t) => {
  const host = await start(t)
  const room = host.rt.roomOf('r1')
  const opened = host.rt.openRoomCall(room, 'a', [host.rt.botOf('b'), host.rt.botOf('c')])
  const [childB, childC] = opened.children
  await host.rt.lateRoomReply('gb', { roomId: 'r1', workId: childB.work.workId, exchangeId: 'ex-2987-b' }, 'WRITER-PART：已完成前半段。', { toolCount: 1 })
  host.emit('gc', 'turn/start', { turn: 1 })
  host.emit('gc', 'user/message', { content: [{ type: 'text', text: 'working' }], source: { kind: 'bot', role: 'room', roomId: 'r1', exchangeId: 'ex-2987-c', askedBy: 'a', workId: childC.work.workId } })

  assert.equal(await host.rt.stopMemberWork('r1', 'c', { by: 'a' }), true)

  const stopped = host.rt.coordDb.getWork(childC.work.workId)
  assert.equal(stopped.status, 'stopped')
  assert.equal(stopped.error?.message, 'Stopped by Chief', 'the call work names the Bot too')
  assert.equal(stopped.error?.by, 'a')
  // The wake itself is covered by group-work.test.js (`stopping one member in a parallel batch
  // via stopMemberWork wakes the caller with completed sibling results`); here the record matters.
  const parent = host.rt.coordDb.getWork(opened.parentWork.workId)
  const carried = JSON.stringify(host.rt.coordDb.listInbox(parent.workId))
  assert.match(carried, /WRITER-PART/, 'the sibling result still reaches the caller')
})

// #2988 review: the early writes run before `agent.cancel`; a busy database must not swallow the
// cancel. The turn is still cancelled, the failed write is reported, and the late sweep stops the
// work the early write missed.
test('a failed early stop write still cancels the turn and the late sweep stops the work (#2987)', async (t) => {
  const host = await start(t)
  await host.tool('group_goal', goalStart, 'ga')
  const work = unrelatedWork(host)
  host.rt.coordDb.receiveMessage({ workId: work.workId, kind: 'request', bodyPreview: '整理发布说明', wake: true })
  host.emit('gb', 'turn/start', { turn: 1 })
  assert.notEqual(host.rt.live.get('gb')?.turn, undefined, 'the turn is live')
  const warnings = []
  const warn = host.rt.warn
  host.rt.warn = (...args) => { warnings.push(args.join(' ')); warn?.(...args) }

  // The first write fails like a locked coordination database; the next one goes through.
  const db = host.rt.coordDb
  const stopWork = db.stopWork
  let failed = 0
  db.stopWork = function (...args) {
    if (failed === 0) {
      failed += 1
      throw new Error('database is locked')
    }
    return stopWork.apply(this, args)
  }
  t.after(() => { db.stopWork = stopWork })

  const stopped = await host.rt.stopMemberWork('r1', 'b', { wake: false, by: 'a' })

  assert.equal(stopped, true, 'the member stop still completes')
  assert.deepEqual(host.agentOf('gb').cancelled, [{ kind: 'user' }], 'the running turn is cancelled despite the failed write')
  const after = host.rt.coordDb.getWork(work.workId)
  assert.equal(after.status, 'stopped', 'the late sweep stops the work the early write missed')
  assert.equal(after.error?.message, 'Stopped by Chief')
  assert.equal(after.error?.by, 'a')
  assert.ok(warnings.some(line => /recording the stop of work/.test(line) && /database is locked/.test(line)), 'the failed write is reported')
})

// The same for the ask_back write that runs ahead of the loop.
test('a failed ask_back stop write still cancels the turn and the late sweep stops the work (#2987)', async (t) => {
  const host = await start(t)
  const work = unrelatedWork(host)
  host.rt.coordDb.receiveMessage({ workId: work.workId, kind: 'request', bodyPreview: '整理发布说明', wake: true })
  host.rt.live.set('gb', { turn: 1, info: { role: 'ask_back', coordWorkId: work.workId } })
  const warnings = []
  const warn = host.rt.warn
  host.rt.warn = (...args) => { warnings.push(args.join(' ')); warn?.(...args) }

  const db = host.rt.coordDb
  const stopWork = db.stopWork
  let failed = 0
  db.stopWork = function (...args) {
    if (failed === 0) {
      failed += 1
      throw new Error('write fence refused')
    }
    return stopWork.apply(this, args)
  }
  t.after(() => { db.stopWork = stopWork })

  const stopped = await host.rt.stopMemberWork('r1', 'b', { wake: false, by: 'a' })

  assert.equal(stopped, true, 'the member stop still completes')
  assert.deepEqual(host.agentOf('gb').cancelled, [{ kind: 'user' }], 'the ask_back turn is cancelled despite the failed write')
  const after = host.rt.coordDb.getWork(work.workId)
  assert.equal(after.status, 'stopped', 'the work is stopped by the sweep that follows')
  assert.equal(after.error?.message, 'Stopped by Chief')
  assert.equal(after.error?.by, 'a')
  assert.ok(warnings.some(line => /recording the stop of work/.test(line) && /write fence refused/.test(line)), 'the failed write is reported')
})

// The review's own scenario: a Bot stops the group goal while Writer is running and the database
// refuses the early write. The turn is still cancelled and the work still ends with the Bot named.
test('a goal stop still cancels a running turn when the early write fails (#2987)', async (t) => {
  const host = await start(t)
  await host.tool('group_goal', goalStart, 'ga')
  const work = unrelatedWork(host)
  host.rt.coordDb.receiveMessage({ workId: work.workId, kind: 'request', bodyPreview: '整理发布说明', wake: true })
  host.emit('gb', 'turn/start', { turn: 1 })
  const warnings = []
  const warn = host.rt.warn
  host.rt.warn = (...args) => { warnings.push(args.join(' ')); warn?.(...args) }

  const db = host.rt.coordDb
  const stopWork = db.stopWork
  let failed = 0
  db.stopWork = function (...args) {
    if (failed === 0) {
      failed += 1
      throw new Error('database is locked')
    }
    return stopWork.apply(this, args)
  }
  t.after(() => { db.stopWork = stopWork })

  await host.tool('group_goal', { group: 'Ops', action: 'stop', reason: '方向变了' }, 'a')

  assert.equal(host.rt.state.rooms.r1.goal.status, 'stopped')
  assert.deepEqual(host.agentOf('gb').cancelled, [{ kind: 'user' }], 'Writer\'s running turn is cancelled')
  const after = host.rt.coordDb.getWork(work.workId)
  assert.equal(after.status, 'stopped', 'the work is stopped')
  assert.equal(after.error?.message, 'Stopped by Chief', 'and still names the Bot that stopped it')
  assert.equal(after.error?.by, 'a')
  assert.ok(warnings.some(line => /recording the stop of work/.test(line) && /database is locked/.test(line)), 'the failed write is reported')
})

// The same attribution reaches the task board: the block carries the Bot id, so the member reads
// "stopped by Chief" instead of "stopped by the user".
test('a task blocked by a Bot stop records the Bot, not the user (#2987)', async (t) => {
  const host = await start(t)
  await host.tool('group_goal', goalStart, 'ga')
  await host.tool('group_task', { action: 'open', goal: '整理发布说明' }, 'gb')
  host.rt.coordDb.receiveMessage({ workId: unrelatedWork(host).workId, kind: 'request', bodyPreview: '整理发布说明', wake: true })

  await host.tool('group_goal', { group: 'Ops', action: 'stop', reason: '方向变了' }, 'a')

  const tasks = host.rt.state.rooms.r1.tasks ?? {}
  const task = Object.values(tasks).find(entry => entry.botId === 'b')
  assert.equal(task?.blocked?.cause, 'stopped')
  assert.equal(task?.blocked?.by, 'a', 'the block names the Bot that stopped it')
})

test('stop_work: false ends only the goal and leaves running work alone (#2987)', async (t) => {
  const host = await start(t)
  await host.tool('group_goal', goalStart, 'ga')
  const work = unrelatedWork(host)
  host.rt.coordDb.receiveMessage({ workId: work.workId, kind: 'request', bodyPreview: '整理发布说明', wake: true })

  await host.tool('group_goal', { group: 'Ops', action: 'stop', reason: '方向变了', stop_work: false }, 'a')

  assert.equal(host.rt.coordDb.getWork(work.workId).status, 'queued', 'the unrelated work keeps running')
  assert.equal(JSON.parse(readFileSync(join(host.home, 'state.json'), 'utf8')).rooms.r1.goal.status, 'stopped', 'the goal is still stopped')
})

// #2988 review: the task board said "stopped by the user" for a stop a Bot asked for. The block
// now carries the Bot id, and the line resolves it.
test('the task board names the Bot that blocked the work (#2987)', async () => {
  const { blockedLine } = await import('../src/host/tasks.js')
  const nameOf = id => ({ a: 'Chief', b: 'Writer' })[id]
  assert.equal(blockedLine({ cause: 'stopped', by: 'a' }, nameOf), 'stopped by Chief')
  assert.equal(blockedLine({ cause: 'stopped', by: 'system' }, nameOf), 'stopped by the user', 'a system block is still the user')
  assert.equal(blockedLine({ cause: 'stopped' }, nameOf), 'stopped by the user')
  assert.equal(blockedLine({ cause: 'failed', code: 'x' }, nameOf), 'its model call failed (x)')
})

test('the tool says what stop does and offers the way out (#2987)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-2987-desc-'))
  const ctx = fakeContext({ services: undefined })
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {} },
    sessionController: { create: async () => ({ sessionId: 's1' }), resolveAgent: async () => ({ agent: {} }), selectModel: async () => {} },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  await rt.load()
  const spec = rt.teamTools.find(entry => entry.name === 'group_goal')
  assert.match(spec.description, /also stops the room's active work/, 'the description says what stop touches')
  assert.match(spec.parameters.properties.action.description, /stops the whole room/, 'the action says what stop touches')
  assert.match(spec.parameters.properties.stop_work.description, /default true/)
  // `pause` never reads stop_work, so the action text must not promise it.
  assert.doesNotMatch(spec.parameters.properties.action.description, /pause[^.]*stop_work/, 'pause does not take stop_work')
})
