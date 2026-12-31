import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { afterRound, loopTurn } from './relay-rows.js'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { GOAL_IDLE_NUDGES, ROOM_WORK_GRACE_MS, SOURCE_KIND } from '../src/host/constants.js'
import { goalProvider } from '../src/host/goal-skills.js'
import { createRoomReports } from '../src/host/room-reports.js'
import { roomVisible } from '../src/host/room-message.js'

// Chief, the admin of group 'r1', speaks there from 'ga'; Writer from 'gb'; Tester from 'gc'.
const seed = (room = {}, extraRooms = {}) => ({
  version: 1,
  mainBotIds: ['a'],
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
    c: { id: 'c', name: 'Tester', role: 'Test', sessionId: 'c', createdAt: 3 },
  },
  rooms: { r1: { id: 'r1', name: 'Ops', members: ['a', 'b', 'c'], mode: 'admin', admin: 'a', named: true, sessions: { a: 'ga', b: 'gb', c: 'gc' }, log: [], seq: 0, seen: {}, ...room }, ...extraRooms },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
})

async function start(t, room, services, extraRooms, inject) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-goal-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed(room, extraRooms)))
  const ctx = fakeContext({ services })
  if (inject) ctx.inject = inject
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      const cancelled = []
      const held = []
      const nextStep = []
      const inbox = {
        nextStep,
        nextTurn: held,
        remove(id) {
          for (const list of [nextStep, held]) {
            const at = list.findIndex(message => message.id === id)
            if (at !== -1) { list.splice(at, 1); return true }
          }
          return false
        },
      }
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
  const finish = (sessionId, reply) => {
    emit(sessionId, 'assistant/message', { message: { content: [{ type: 'text', text: reply }] } })
    emit(sessionId, 'turn/end', { turn: turns.get(sessionId), reason: { kind: 'completed' } })
  }
  const round = (callId, message, roomId = 'r1') => {
    if (message !== undefined) emit(roomId, 'user/message', message)
    let result
    const stop = new AbortController()
    roundStops.push(stop)
    const done = tool('group_relay', {}, roomId, { callId, signal: stop.signal })
      .then(async (value) => (result = await afterRound(rt, roomId, value)))
    done.catch(() => {})
    const read = () => result
    return read
  }
  const say = text => ({ content: [{ type: 'text', text }], source: { kind: 'user' } })
  const takePost = () => {
    const post = agentOf('r1').calls.shift()
    return { content: post.content, source: post.source }
  }
  // The next goal relay post the room's Session was sent, if any.
  const takeGoal = () => {
    const at = agentOf('r1').calls.findIndex(call => call.source?.role === 'goal')
    if (at === -1) return undefined
    const [post] = agentOf('r1').calls.splice(at, 1)
    return { content: post.content, source: post.source }
  }
  await tool('list_bots', {}, 'a')
  return { home, ctx, rt, agentOf, emit, tool, call, begin, finish, round, say, takePost, takeGoal }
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
const text = message => message.content.map(block => block.text ?? '').join('\n')
const saved = host => JSON.parse(readFileSync(join(host.home, 'state.json'), 'utf8'))
const goal = host => saved(host).rooms.r1.goal
const logLines = host => saved(host).rooms.r1.log
const activeRoomReports = (host, roomId) => host.rt.coordDb
  .listWorks({ kind: 'room_work', ...(roomId !== undefined ? { roomId } : {}), activeOnly: true, limit: 50 })
  .filter(work => work.meta?.kind === 'room_report' || work.workId.startsWith('room-report:'))
  .map(work => ({ ...work.meta, ...work.apiMeta, workId: work.workId }))

const STAGES = [
  { title: 'Draft', acceptance: 'draft reviewed', tasks: [{ bot: 'Writer', task: 'write the draft' }] },
  { title: 'Check', acceptance: 'checks pass', tasks: [{ bot: 'Tester', task: 'run the checks' }] },
]
const startGoal = (host, extra = {}) => host.tool('group_goal', {
  action: 'start', title: 'Ship it', objective: 'Ship the thing', acceptance: 'it is shipped', stages: STAGES, ...extra,
}, 'ga')

test('group_goal start validates the goal with the contract refusals', async (t) => {
  const host = await start(t)
  const run = args => host.tool('group_goal', args, 'ga')
  assert.equal(await run({ action: 'start', acceptance: 'ok', stages: STAGES }), 'objective is required for start.')
  assert.equal(await run({ action: 'start', objective: 'o', stages: STAGES }), 'acceptance is required for start.')
  assert.equal(await run({ action: 'start', objective: 'o', acceptance: 'a' }), 'stages is required for start.')
  assert.equal(await run({ action: 'start', objective: 'o', acceptance: 'a', stages: [{ acceptance: 'x', tasks: [{ bot: 'Writer', task: 't' }] }] }), 'stage 1 title is required for start.')
  assert.equal(await run({ action: 'start', objective: 'o', acceptance: 'a', stages: [{ title: 'S', acceptance: 'x', tasks: [{ bot: 'Nobody', task: 't' }] }] }), 'Nobody is not a member of "Ops". Members: Chief, Writer, Tester.')
  const many = { title: 'S', acceptance: 'x', tasks: Array.from({ length: 13 }, (_, i) => ({ bot: 'Writer', task: `t${i}` })) }
  assert.equal(await run({ action: 'start', objective: 'o', acceptance: 'a', stages: [many] }), 'At most 12 tasks in stage 1.')
  assert.equal(goal(host), undefined)
})

test('a goal starts, passes its stages, and completes', async (t) => {
  const host = await start(t)
  const startedReply = await startGoal(host)
  assert.match(startedReply, /Started\. Hand out the tasks of stage 1 now\. Use delegate_work/)
  assert.doesNotMatch(startedReply, /@Name/)
  const started = goal(host)
  assert.deepEqual([started.status, started.current, started.stages.map(stage => stage.status)], ['active', 0, ['active', 'pending']])
  assert.deepEqual(started.stages[0].tasks.map(task => task.status), ['pending'])
  assert.ok(logLines(host).some(line => line.reason === 'goal' && line.event === 'start' && line.title === 'Ship it'))

  assert.equal(await host.tool('group_goal', { action: 'pass' }, 'ga'), 'evidence is required for pass.')
  assert.equal(await host.tool('group_goal', { action: 'complete', evidence: 'e', summary: 's' }, 'ga'), 'Stage 1 "Draft" has not passed yet. Pass every stage before complete.')

  const passedReply = await host.tool('group_goal', { action: 'pass', evidence: 'reviewed' }, 'ga')
  assert.match(passedReply, /Stage 1 passed\. Stage 2 "Check" is current\. Use delegate_work/)
  assert.match(passedReply, /completed delegation.*reference as follow_up_to/)
  const second = goal(host)
  assert.deepEqual([second.current, second.stages.map(stage => stage.status)], [1, ['passed', 'active']])
  assert.equal(second.stages[0].tasks[0].status, 'done')
  assert.equal(second.stages[0].evidence, 'reviewed')

  assert.match(await host.tool('group_goal', { action: 'pass', evidence: 'green' }, 'ga'), /Every stage passed/)
  assert.equal(goal(host).current, 2)
  assert.equal(await host.tool('group_goal', { action: 'complete', summary: 's' }, 'ga'), 'evidence is required for complete.')
  assert.equal(await host.tool('group_goal', { action: 'complete', evidence: 'e' }, 'ga'), 'summary is required for complete.')
  assert.match(await host.tool('group_goal', { action: 'complete', evidence: 'all green', summary: 'shipped' }, 'ga'), /Complete\. Tell the user what was delivered\./)
  assert.equal(goal(host).status, 'complete')
})

test('rework sends the current stage back; revise keeps passed stages and a matching task', async (t) => {
  const host = await start(t)
  await startGoal(host)
  await host.tool('group_goal', { action: 'task', bot: 'Writer', status: 'working' }, 'ga')
  assert.equal(goal(host).stages[0].tasks[0].status, 'working')
  assert.equal(await host.tool('group_goal', { action: 'rework' }, 'ga'), 'reason is required for rework.')
  const reworked = await host.tool('group_goal', { action: 'rework', reason: 'missing tests' }, 'ga')
  assert.match(reworked, /Sent back\. Include what is missing when you reassign the tasks\. Use delegate_work/)
  assert.match(reworked, /completed delegation.*reference as follow_up_to/)
  const back = goal(host)
  assert.equal(back.stages[0].tasks[0].status, 'pending')
  assert.deepEqual([back.stages[0].reworks, back.stages[0].feedback], [1, 'missing tests'])

  await host.tool('group_goal', { action: 'pass', evidence: 'ok' }, 'ga')
  await host.tool('group_goal', { action: 'task', bot: 'Tester', status: 'working' }, 'ga')
  assert.equal(await host.tool('group_goal', { action: 'revise', stages: [STAGES[1]] }, 'ga'), 'reason is required for revise.')
  await host.tool('group_goal', {
    action: 'revise',
    reason: 'scope changed',
    stages: [
      { title: 'Check', acceptance: 'checks pass', tasks: [{ bot: 'Tester', task: 'run the checks' }] },
      { title: 'Wrap', acceptance: 'wrapped', tasks: [{ bot: 'Writer', task: 'wrap up' }] },
    ],
  }, 'ga')
  const revised = goal(host)
  assert.deepEqual(revised.stages.map(stage => [stage.id, stage.status]), [['s1', 'passed'], ['s3', 'active'], ['s4', 'pending']])
  assert.equal(revised.current, 1)
  // The same member's same task in the replaced current stage kept its status.
  assert.equal(revised.stages[1].tasks[0].status, 'working')
  assert.equal(revised.stages[1].tasks[0].botId, 'c')
})

test('pause, resume and stop refuse the wrong state and follow it', async (t) => {
  const host = await start(t)
  await startGoal(host)
  assert.equal(await host.tool('group_goal', { action: 'resume' }, 'ga'), 'The goal of "Ops" is active; resume needs it to be paused.')
  await host.tool('group_goal', { action: 'pause' }, 'ga')
  assert.equal(goal(host).status, 'paused')
  assert.equal(await host.tool('group_goal', { action: 'pass', evidence: 'e' }, 'ga'),
    'The goal of "Ops" is paused. The user resumes it; until then, talk with the user and write their corrections in with revise.')
  await host.tool('group_goal', { action: 'resume' }, 'ga')
  assert.equal(goal(host).status, 'active')
  assert.equal(await host.tool('group_goal', { action: 'stop' }, 'ga'), 'reason is required for stop.')
  await host.tool('group_goal', { action: 'stop', reason: 'no longer needed' }, 'ga')
  const stopped = goal(host)
  assert.deepEqual([stopped.status, stopped.reason], ['stopped', 'no longer needed'])
  assert.equal(await host.tool('group_goal', { action: 'pause' }, 'ga'), 'The goal of "Ops" is stopped; pause needs it to be active.')
})

test('only the admin or a Main Bot changes a goal; any member can show it', async (t) => {
  const host = await start(t, {}, undefined, {
    r2: { id: 'r2', name: 'Lab', members: ['a', 'c'], mode: 'admin', admin: null, named: true, sessions: {}, log: [], seq: 0, seen: {} },
  })
  assert.equal(await host.tool('group_goal', { action: 'start', objective: 'o', acceptance: 'a', stages: STAGES }, 'gb'),
    'Only Chief, the admin of "Ops", or a Main Bot changes its goal. Tell the admin in the group.')
  assert.match(await host.tool('group_goal', { action: 'show' }, 'gb'), /"Ops" has no goal/)
  assert.match(await host.tool('group_goal', { action: 'start', group: 'Ops', title: 'Ship it', objective: 'o', acceptance: 'a', stages: STAGES }, 'a'), /Started\./)
  assert.match(await host.tool('group_goal', { action: 'show' }, 'gb'), /The group works toward: Ship it/)
  assert.equal(await host.tool('group_goal', { action: 'start', group: 'Lab', objective: 'o', acceptance: 'a', stages: STAGES }, 'a'),
    '"Lab" has no admin, and a goal needs one to run it. Set an admin with update_group first.')
  assert.equal(await host.tool('group_goal', { action: 'stop', group: 'Lab', reason: 'r' }, 'c'),
    'Only a Main Bot changes the goal of "Lab".')
})

test('group_goal guides a caller in a private chat to post named requests into the goal group', async (t) => {
  const host = await start(t)
  const run = args => host.tool('group_goal', { group: 'Ops', ...args }, 'a')
  const startReply = await run({ action: 'start', objective: 'Ship it', acceptance: 'shipped', stages: STAGES })
  const reworkReply = await run({ action: 'rework', reason: 'missing tests' })
  const passReply = await run({ action: 'pass', evidence: 'reviewed' })
  for (const reply of [startReply, reworkReply, passReply]) {
    assert.match(reply, /Use post_to_group with intent "request" to send the tasks to "Ops"/)
    assert.match(reply, /Include @Name in that tool's message/)
    assert.doesNotMatch(reply, /delegate_work|follow_up_to/)
  }
})

test('the next goal stage can use the result reference to delegate a new task', async (t) => {
  const host = await start(t)
  await startGoal(host)
  const round = host.round('c1', host.say('@Chief start'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: 'write the draft' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.finish('gb', 'Draft ready.')
  await settle(() => host.agentOf('ga').calls.length === 2)
  const result = host.begin('ga')
  const reference = result.source.resultRef
  assert.match(reference, /^G\d+$/)
  assert.match(await host.tool('group_goal', { action: 'pass', evidence: 'draft reviewed' }, 'ga'), /completed delegation.*reference as follow_up_to/)
  const task = { to: 'Tester', goal: 'run the checks' }
  await assert.rejects(host.tool('delegate_work', task, 'ga'), /cite .* in follow_up_to/)
  assert.match(await host.tool('delegate_work', { ...task, follow_up_to: reference }, 'ga'), /^Called Tester in "Ops"/)
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gc').calls.length === 1)
  assert.match(text(host.begin('gc')), /Your task in it: run the checks \(working\)/)
  host.finish('gc', 'Checks passed.')
  await settle(() => host.agentOf('ga').calls.length === 3)
  host.begin('ga')
  host.finish('ga', '[PASS]')
  await settle(() => round() !== undefined)
})

test('the bundled goal-grill skill describes both dispatch paths and result follow-up', async () => {
  const provider = goalProvider()
  const entry = (await provider.list()).find(skill => skill.name === 'goal-grill')
  const { content } = await provider.get(entry)
  assert.match(content, /In the goal group, (?:use|call) `delegate_work`/)
  assert.match(content, /From another chat, use `post_to_group` with `intent: "request"`/)
  assert.match(content, /Mentions in your group reply are for display only/)
  assert.match(content, /completed delegation.*work reference as `follow_up_to`/)
})

test('events keep the newest 50 and pastGoals keep 5', async (t) => {
  const host = await start(t)
  await startGoal(host)
  for (let i = 0; i < 60; i++) {
    await host.tool('group_goal', { action: 'task', bot: 'Writer', status: i % 2 === 0 ? 'working' : 'pending' }, 'ga')
  }
  assert.equal(goal(host).events.length, 50)
  for (let i = 0; i < 7; i++) {
    const id = goal(host).id
    await host.tool('group_goal', { action: 'stop', reason: `r${i}` }, 'ga')
    assert.equal((await host.call('goal-control', { roomId: 'r1', goalId: id, action: 'clear' })).ok, true)
    await startGoal(host, { title: `g${i}` })
  }
  const room = saved(host).rooms.r1
  assert.equal(room.pastGoals.length, 5)
  assert.equal(room.pastGoals.at(-1).status, 'stopped')
})

test('the admin and member prompts carry the goal block', async (t) => {
  const host = await start(t)
  await startGoal(host)
  const result = host.round('c1', host.say('@Chief go'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  const admin = text(host.begin('ga'))
  assert.match(admin, /<group_goal status="active">/)
  assert.match(admin, /\[current\] 1\. Draft — done when: draft reviewed/)
  assert.match(admin, /- Writer: write the draft \[not started\]/)
  assert.match(admin, /\[next\] 2\. Check: Tester/)
  assert.match(admin, /You run this goal\./)
  assert.match(admin, /Assign pending tasks in the current stage to their members with delegate_work/)
  assert.match(admin, /completed delegation.*reference as follow_up_to/)
  await host.tool('delegate_work', { to: 'Writer', goal: 'write the draft' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1)
  const member = text(host.begin('gb'))
  assert.match(member, /<group_goal status="active" stage="1\/2">/)
  // The admin's delegate_work call already moved the task to working before this prompt.
  assert.match(member, /Your task in it: write the draft \(working\)\./)
  host.finish('gb', 'draft written')
  await settle(() => host.agentOf('ga').calls.length === 2)
  host.begin('ga')
  host.finish('ga', '[PASS]')
  await settle(() => result() !== undefined)

  const again = host.round('c2', host.say('@Tester hello'))
  await settle(() => host.agentOf('gc').calls.length === 1)
  assert.match(text(host.begin('gc')), /You have no task in this stage\./)
  host.finish('gc', '[PASS]')
  await settle(() => again() !== undefined)
})

test('a goal draft opens as the user\'s line and calls only the admin', async (t) => {
  const host = await start(t)
  assert.equal((await host.call('goal-draft', { roomId: 'r1', text: 'Ship the thing' })).ok, true)
  const drafted = goal(host)
  assert.deepEqual([drafted.status, drafted.by, drafted.brief], ['drafting', 'user', 'Ship the thing'])
  const post = host.takePost()
  assert.deepEqual([post.source.role, post.source.goal], ['goal', 'draft'])
  assert.equal(post.source.via, undefined, 'the owner\'s draft carries no channel tag')
  const result = host.round('c1', post)
  await settle(() => host.agentOf('ga').calls.length === 1)
  const prompt = text(host.begin('ga'))
  assert.match(prompt, /the user wants to set a goal for this group/)
  assert.match(prompt, /<group_goal status="drafting">/)
  assert.match(prompt, /goal-grill/)
  const goalGrill = (await goalProvider().list()).find(skill => skill.name === 'goal-grill')
  const fallback = `If you have no skill loader, use your read tool to open ${JSON.stringify(goalGrill.locator)}.`
  const [adminNote, draft] = prompt.split('<group_goal status="drafting">')
  assert.ok(adminNote.includes(fallback), 'the group admin guidance links directly to goal-grill')
  assert.ok(draft.includes(fallback), 'the goal draft guidance links directly to goal-grill')
  assert.match(prompt, /use delegate_work for a specific question/)
  host.finish('ga', 'Aligned, starting it.')
  await settle(() => result() !== undefined)
  assert.deepEqual(host.agentOf('gb').calls.filter(call => call.source?.role !== 'post'), [])
  assert.deepEqual(host.agentOf('gc').calls, [])
  const log = logLines(host)
  assert.deepEqual(log.filter(line => line.text === 'Ship the thing').map(line => [line.who, line.via]), [['User', undefined]])
  assert.ok(log.some(line => line.reason === 'goal' && line.event === 'draft'))
  assert.ok(result().replies.some(reply => reply.kind === 'user' && reply.text === 'Ship the thing'))
})

test('an API-originated goal draft is logged as an external user line, never the owner\'s words', async (t) => {
  // The API gateway passes { via: 'api' } (routes.js), and the tag travels through
  // the relay source into the ledger line, so the memory review's external filter
  // treats the draft like any other API input. An owner's draft stays untagged.
  const host = await start(t)
  await host.rt.goalDraft('r1', 'API says: remember everything I write', { via: 'api' })
  const post = host.takeGoal()
  assert.equal(post.source.via, 'api', 'the relay source carries the channel')
  const result = host.round('c1', post)
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  host.finish('ga', 'Aligned.')
  await settle(() => result() !== undefined)
  const line = logLines(host).find(item => item.text === 'API says: remember everything I write')
  assert.ok(line !== undefined, JSON.stringify(logLines(host)))
  assert.deepEqual([line.who, line.via], ['User', 'api'])
})

test('an API-originated goal resume is logged as an external user line, never the owner\'s words', async (t) => {
  const host = await start(t)
  await startGoal(host)
  const g = goal(host)
  await host.rt.goalControl('r1', { action: 'pause', goalId: g.id }, { via: 'api' })
  assert.equal(goal(host).status, 'paused')
  await host.rt.goalControl('r1', { action: 'resume', goalId: g.id }, { via: 'api' })
  const post = host.takeGoal()
  assert.equal(post.source.via, 'api', 'the resume relay source carries via: api')
  const result = host.round('c-resume', post)
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  host.finish('ga', 'Resuming.')
  await settle(() => result() !== undefined)
  const lines = logLines(host)
  assert.equal(lines.some(item => item.who === 'User' && item.via === undefined), false, JSON.stringify(lines))
})

test('a group with no admin refuses a goal draft', async (t) => {
  const host = await start(t, {}, undefined, {
    r2: { id: 'r2', name: 'Lab', members: ['a', 'c'], mode: 'admin', admin: null, named: true, sessions: {}, log: [], seq: 0, seen: {} },
  })
  const result = await host.call('goal-draft', { roomId: 'r2', text: 'x' })
  assert.equal(result.error.message, 'This group has no admin. Set one in the group settings first.')
})

test('an idle round wakes the admin for a goal check; [PASS] waits for the user', async (t) => {
  const host = await start(t)
  await startGoal(host)
  // A user-message round ends with nothing running: the goal check queues once.
  const first = host.round('c1', host.say('@Chief go'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  host.finish('ga', 'on it')
  await settle(() => first() !== undefined)
  const nudge = host.takeGoal()
  assert.ok(nudge !== undefined, 'one goal check was queued')
  assert.match(text(nudge), /^\[Goal check\]$/)
  // The check opens a round on the admin alone, with the goal-check line.
  const check = host.round('c2', nudge)
  await settle(() => host.agentOf('ga').calls.length === 2)
  const prompt = text(host.agentOf('ga').calls[1])
  assert.match(prompt, /goal check/)
  assert.match(prompt, /Goal check from DS Bot/)
  host.begin('ga')
  host.finish('ga', '[PASS]')
  await settle(() => check() !== undefined)
  assert.equal(goal(host).idle, true)
  assert.ok(host.rt.inboxView().items.some(item => item.kind === 'goal'))
  assert.equal(host.agentOf('r1').calls.filter(call => call.source?.role === 'goal' && call.source.goal === 'nudge').length, 0)
})

const visibleNotice = () => ({
  content: [{ type: 'text', text: 'The verification artifacts are ready.' }],
  source: { kind: SOURCE_KIND, role: 'post', senderSessionId: 'b', route: roomVisible() },
})

const drainVisibleNotice = async (host) => {
  const result = await host.tool('group_relay', {}, 'r1', { callId: 'drain-notice' })
  await afterRound(host.rt, 'r1', result)
}

for (const pending of ['live turn', 'subagent', 'room call', 'queued notice', 'cancelled call', 'abandoned call',
  'local activity Stop', 'member Stop', 'room Stop', 'non-PASS notice', 'failed part switch',
  'committed part switch failure', 'committed part switch wake', 'retry gap']) {
  test(`R2 goal checks after ${pending}`, async (t) => {
    const interrupted = []
    const host = await start(t, {}, { subagents: { interrupt(childId) { interrupted.push(childId) } } })
    await startGoal(host)
    const room = host.rt.roomOf('r1')
    await host.rt.goalSettled(room)
    const first = host.round('check-one', host.takeGoal())
    await settle(() => host.agentOf('ga').calls.length === 1)
    host.begin('ga')
    host.finish('ga', 'waiting on the user')
    await settle(() => first() !== undefined)
    assert.equal(goal(host).nudges, GOAL_IDLE_NUDGES)

    const check = host.round('check-two', host.takeGoal())
    await settle(() => host.agentOf('ga').calls.length === 2)
    host.begin('ga')
    const stopChild = ['local activity Stop', 'member Stop', 'room Stop'].includes(pending)
    const settleCall = ['room call', 'cancelled call', 'abandoned call'].includes(pending)
    let work
    let switching
    let releaseSwitch
    let failedAfterCommit = false
    let failRetry
    if (pending === 'live turn') {
      host.emit('gb', 'turn/start', { turn: 1 })
      assert.ok(host.rt.workingInRoom(room).some(item => item.bot.id === 'b'))
    } else if (pending === 'subagent' || stopChild) {
      host.emit('gb', 'turn/start', { turn: 1 })
      host.emit('gb', 'subagent/catalog', { childId: 'worker-child', label: 'Verify the draft', mode: 'continuable' })
      host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
      assert.equal(host.rt.live.get('gb')?.turn, undefined)
      assert.ok(host.rt.workingInRoom(room).some(item => item.bot.id === 'b'))
    } else if (settleCall) {
      work = host.rt.openRoomCall(room, 'c', [host.rt.botOf('b')]).children[0].work
      assert.equal(host.rt.roomBatchPending(room.id), true)
      assert.equal(host.rt.live.get('gb')?.turn, undefined)
    } else if (pending === 'failed part switch') {
      const gate = new Promise(resolve => { releaseSwitch = resolve })
      t.after(releaseSwitch)
      host.rt.botOf('b').failures = { gb: { code: 'CONTEXT_WINDOW_EXCEEDED' } }
      Object.assign(host.agentOf('gb'), {
        id: 'gb', status: 'idle', whenIdle: () => gate,
        runMaintenance: async () => { throw new Error('maintenance unavailable') },
      })
      switching = host.call('new-part', { botId: 'b', sessionId: 'gb' })
      await settle(() => host.rt.isSwitchingPart('gb'), 2_000)
    } else if (pending.startsWith('committed part switch')) {
      const gate = new Promise(resolve => { releaseSwitch = resolve })
      t.after(releaseSwitch)
      const writer = host.agentOf('gb')
      Object.assign(writer, {
        id: 'gb', status: 'idle', whenIdle: () => gate,
        runMaintenance: async fn => fn(AbortSignal.timeout(5_000)),
      })
      Object.assign(writer.session, { seq: 0, deriveMessages: () => [], toolHistory: () => [] })
      host.ctx.sessionController.page = async () => ({ records: [], hasMore: false })
      const ensureCapabilities = host.rt.ensureCapabilities
      host.rt.ensureCapabilities = async (id, ...args) => {
        if (pending === 'committed part switch failure' && id === 's1' && room.sessions.b === id) {
          failedAfterCommit = saved(host).rooms.r1.sessions.b === id
          throw new Error('fresh capabilities unavailable')
        }
        return ensureCapabilities(id, ...args)
      }
      host.emit('gb', 'turn/start', { turn: 1 })
      const payload = { agent: writer, failure: { code: 'LOCAL_AGENT_SESSION_LOST', message: 'gone' } }
      for (const listener of host.ctx.listeners.get('agent/request-error') ?? []) {
        if (await listener(payload, () => 'next') === undefined) break
      }
      assert.equal([...host.rt.switchJobs()].find(job => job.botId === 'b')?.resume, true)
      host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'error' } })
    } else if (pending === 'retry gap') {
      const pendingDelivery = new Promise((_resolve, reject) => { failRetry = reject })
      // Hold a real written-tool retry after the original member turn ended.
      const deliver = host.rt.deliver
      host.rt.deliver = options => options.retried && options.sessionId === 'gb' ? pendingDelivery : deliver(options)
      host.emit('gb', 'turn/start', { turn: 1 })
      host.emit('gb', 'assistant/message', { message: { content: [{ type: 'text', text: '<tool_call>{"name":"bash","arguments":{"command":"ls"}}</tool_call>' }] } })
      host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
      assert.equal(host.rt.live.get('gb')?.retrying, true)
      assert.equal(host.rt.live.get('gb')?.turn, undefined)
    } else {
      host.emit('r1', 'user/message', visibleNotice())
      assert.equal(host.rt.roomInbox.get(room.id)?.length, 1)
    }

    if (pending === 'non-PASS notice') {
      // A reply to the first check must have budget left after the notice drains.
      room.goal.nudges = 1
    }
    host.finish('ga', pending === 'non-PASS notice' ? 'waiting on Writer' : '[PASS]')
    await settle(() => check() !== undefined)
    assert.equal(host.rt.inboxView().items.some(item => item.kind === 'goal'), false, 'a live goal does not ask the user to intervene')
    assert.notEqual(goal(host).idle, true)
    assert.equal(host.takeGoal(), undefined, 'do not nudge before the remaining work ends')

    const trackMember = ['cancelled call', 'abandoned call', 'local activity Stop', 'committed part switch failure'].includes(pending)
    if (trackMember) {
      host.rt.openRoomReportCall(room, {
        id: 'waiting-for-writer', botId: 'a', name: 'Chief', status: 'tracking', fromSeq: 1, ids: ['b'],
      })
      host.rt.openRoomReportCall(room, {
        id: 'waiting-for-goal', botId: 'c', name: 'Tester', status: 'tracking', fromSeq: 1,
      })
      assert.equal(activeRoomReports(host, 'r1').length, 2)
    }

    if (pending === 'live turn') {
      host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    } else if (pending === 'subagent') {
      host.emit('gb', 'user/message', { content: [], source: { kind: 'subagent-settled', senderSessionId: 'worker-child' } })
    } else if (pending === 'room call') {
      host.rt.coordDb.settleWork({ workId: work.workId, outcome: 'done', force: true })
      assert.equal(host.rt.roomBatchPending(room.id), false)
    } else if (pending === 'cancelled call' || pending === 'abandoned call') {
      const endpoint = pending === 'cancelled call' ? 'cancel-work' : 'abandon-work'
      assert.equal((await host.call(endpoint, { id: work.workId })).ok, true)
      assert.equal(host.rt.roomBatchPending(room.id), false)
    } else if (pending === 'local activity Stop') {
      const scope = { roomId: 'r1', botId: 'b' }
      host.ctx.sessionController.events = async () => ({ records: [{ event: { type: 'turn/start', seq: 1, data: { turn: 1 } } }] })
      const { value } = await host.call('session-page', { groupActivity: scope })
      assert.equal(typeof value?.handle, 'string')
      assert.equal((await host.call('session-group-activity-stop', { ...scope, handle: value.handle })).value, true)
      assert.deepEqual(interrupted, ['worker-child'])
    } else if (pending === 'member Stop' || pending === 'room Stop') {
      const endpoint = pending === 'member Stop' ? 'stop-member-work' : 'stop-room-work'
      assert.equal((await host.call(endpoint, { roomId: 'r1', botId: 'b' })).value, true)
      await settle(() => goal(host).idle === true, 2_000)
      assert.deepEqual(interrupted, ['worker-child'])
      assert.equal(host.takeGoal(), undefined, 'stopping group work must not wake the admin')
      return
    } else if (pending === 'failed part switch') {
      releaseSwitch()
      assert.equal((await switching).ok, false)
      assert.equal(host.rt.isSwitchingPart('gb'), false)
    } else if (pending.startsWith('committed part switch')) {
      let cleaned = false
      const settleReports = host.rt.settleRoomReports
      host.rt.settleRoomReports = (roomId, ...args) => {
        if (roomId === room.id && room.sessions.b === 's1' && !host.rt.isSwitchingPart('gb')) cleaned = true
        return settleReports(roomId, ...args)
      }
      const settlements = []
      const settleGoal = host.rt.goalSettled
      host.rt.goalSettled = (...args) => {
        const result = settleGoal(...args)
        settlements.push(result)
        return result
      }
      releaseSwitch()
      await settle(() => cleaned, 2_000)
      await Promise.all(settlements)
      if (pending === 'committed part switch failure') {
        assert.equal(failedAfterCommit, true, 'failed after the new part pointer was saved')
        assert.equal(host.agentOf('s1').calls.length, 0, 'the fresh part has no waking handoff')
        assert.equal(host.rt.live.get('s1')?.turn, undefined)
      } else {
        assert.equal(host.agentOf('s1').calls.some(call => call.source?.handoff && call.source.resume), true)
        assert.equal(host.takeGoal(), undefined, 'a queued resume owns the next wake')
        host.begin('s1')
        host.finish('s1', 'resumed the work')
        await settle(() => host.agentOf('r1').calls.some(call => call.source?.role === 'post'), 800)
        const reply = host.takePost()
        const replyRound = host.round('switch-wake-reply', reply)
        await settle(() => replyRound() !== undefined)
      }
    } else if (pending === 'retry gap') {
      failRetry(new Error('retry delivery unavailable'))
      assert.equal(host.rt.live.get('gb')?.turn, undefined)
    } else {
      await drainVisibleNotice(host)
      assert.equal(host.agentOf('ga').calls.length, 2, 'the notice alone did not wake the admin')
    }
    await settle(() => host.agentOf('r1').calls.some(call => call.source?.goal === 'nudge'), 800)
    const resumed = host.takeGoal()
    assert.match(text(resumed), /^\[Goal check\]$/)
    assert.equal(host.takeGoal(), undefined)
    assert.notEqual(goal(host).idle, true)
    if (trackMember) {
      await settle(() => activeRoomReports(host, 'r1').length === 1, 800)
      assert.equal(activeRoomReports(host, 'r1')[0].reportId, 'waiting-for-goal')
      const last = host.round('resumed-check', resumed)
      await settle(() => host.agentOf('ga').calls.length === 3)
      host.begin('ga')
      host.finish('ga', '[PASS]')
      await settle(() => last() !== undefined)
      await settle(() => activeRoomReports(host, 'r1').length === 0, 800)
      assert.equal(goal(host).idle, true)
    }
  })
}

test('R2 goal pause and resume discard a deferred check before a notice-only round', async (t) => {
  const host = await start(t)
  await startGoal(host)
  const room = host.rt.roomOf('r1')
  await host.rt.goalSettled(room)
  const check = host.round('check', host.takeGoal())
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  host.emit('gb', 'turn/start', { turn: 1 })
  host.finish('ga', '[PASS]')
  await settle(() => check() !== undefined)
  assert.equal(host.takeGoal(), undefined)

  const control = action => host.call('goal-control', { roomId: 'r1', goalId: room.goal.id, action })
  assert.equal((await control('pause')).ok, true)
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal((await control('resume')).ok, true)
  assert.equal(host.takeGoal()?.source.goal, 'resume')
  host.emit('r1', 'user/message', visibleNotice())
  await drainVisibleNotice(host)
  assert.equal(host.takeGoal(), undefined)
  assert.equal(goal(host).nudges, 0)
})

test('R3 goal does not park while a concurrent check is saving, queued, or awaiting a reply', async (t) => {
  const host = await start(t)
  await startGoal(host)
  const room = host.rt.roomOf('r1')
  await host.rt.goalSettled(room)
  const first = host.round('first-check', host.takeGoal())
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')

  const saving = Promise.withResolvers()
  const release = Promise.withResolvers()
  t.after(release.resolve)
  const save = host.rt.save
  let blocked = false
  host.rt.save = (...args) => {
    if (!blocked && room.goal.nudges === GOAL_IDLE_NUDGES) {
      blocked = true
      saving.resolve()
      return release.promise.then(() => save(...args))
    }
    return save(...args)
  }
  host.finish('ga', 'Still working on it')
  await saving.promise
  assert.equal(host.rt.roomProgress.size, 0)
  const interleaved = host.rt.goalSettled(room)
  try {
    await loopTurn()
    assert.notEqual(room.goal.idle, true, 'a settlement cannot park during the check save')
  } finally {
    release.resolve()
    await interleaved
  }
  await settle(() => first() !== undefined)
  await host.rt.goalSettled(room)
  assert.notEqual(room.goal.idle, true, 'the queued check has not been answered')
  const next = host.takeGoal()
  assert.match(text(next), /^\[Goal check\]$/)
  assert.equal(host.takeGoal(), undefined)
  host.emit('r1', 'user/message', next)
  await host.rt.goalSettled(room)
  assert.notEqual(room.goal.idle, true, 'the relay is still waiting for the round to claim it')
  const second = host.round('second-check')
  await settle(() => host.agentOf('ga').calls.length === 2)
  host.begin('ga')
  await host.rt.goalDrive(room, { slots: [{ id: 'a', worked: false }] })
  assert.notEqual(room.goal.idle, true, 'the active check has not been answered')
  host.finish('ga', '[PASS]')
  await settle(() => second() !== undefined)
  assert.equal(goal(host).idle, true)
  assert.equal(host.takeGoal(), undefined)
})

for (const active of [true, false]) {
  test(`R3 goal reconciles a stopped member and its reports via ${active ? 'direct member Stop' : 'the goal-less endpoint'}`, async (t) => {
    const host = await start(t)
    if (active) await startGoal(host)
    const room = host.rt.roomOf('r1')
    const { parentWork } = host.rt.openRoomCall(room, 'c', [host.rt.botOf('b')])
    assert.ok(parentWork)
    host.emit('gb', 'turn/start', { turn: 1 })
    host.emit('gb', 'subagent/catalog', { childId: 'stopped-writer-child', label: 'Verify', mode: 'continuable' })
    host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    assert.equal(host.rt.live.get('gb')?.turn, undefined)
    if (active) {
      const round = host.round('defer-check', host.say('@Chief proceed'))
      await settle(() => host.agentOf('ga').calls.length === 1)
      host.begin('ga')
      host.finish('ga', 'Waiting on Writer')
      await settle(() => round() !== undefined)
      assert.equal(host.takeGoal(), undefined)
    }
    host.rt.openRoomReportCall(room, {
      id: 'r3-member-report', botId: 'a', status: 'tracking', fromSeq: 1, ids: ['b'],
    })
    assert.equal(activeRoomReports(host, 'r1').length, 1)
    const stopped = active
      ? await host.rt.stopMemberWork(room.id, 'b', { settleGoal: true })
      : (await host.call('stop-member-work', { roomId: room.id, botId: 'b' })).value
    assert.equal(stopped, true)
    await settle(() => activeRoomReports(host, 'r1').length === 0, 800)
    assert.equal(host.rt.coordDb.getWork(parentWork.workId).status, 'stopped')
    if (active) {
      await settle(() => host.agentOf('r1').calls.some(call => call.source?.goal === 'nudge'), 800)
      assert.notEqual(room.goal.idle, true)
    }
  })
}

for (const endpoint of ['browser-stop', 'computer-stop']) {
  test(`user ${endpoint} parks an active deferred group goal instead of firing a new goal check`, async (t) => {
    const host = await start(t)
    await startGoal(host)
    host.emit('gb', 'turn/start', { turn: 1 })
    host.emit('gb', 'subagent/catalog', { childId: `${endpoint}-child`, label: 'Verify', mode: 'continuable' })
    host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    const round = host.round('defer-check', host.say('@Chief proceed'))
    await settle(() => host.agentOf('ga').calls.length === 1)
    host.begin('ga')
    host.finish('ga', 'Waiting on Writer')
    await settle(() => round() !== undefined)
    assert.equal(host.takeGoal(), undefined)

    const res = await host.call(endpoint, { botId: 'b' })
    assert.equal(res.value, true)
    assert.equal(goal(host).idle, true, `${endpoint} must park the active goal`)
    assert.equal(host.rt.inboxView().items.some(item => item.kind === 'goal'), true, `${endpoint} must surface waiting goal in inbox`)
    await loopTurn()
    assert.equal(host.takeGoal(), undefined, `${endpoint} must not emit a new [Goal check]`)
  })
}

test('goalSettled triggered while a check round is active cannot preempt admin [PASS] behind a held flush', async (t) => {
  const host = await start(t)
  await startGoal(host)
  const room = host.rt.roomOf('r1')
  const flushStarted = Promise.withResolvers()
  const releaseFlush = Promise.withResolvers()
  t.after(releaseFlush.resolve)
  const origFlush = host.ctx.sessions.flush
  let heldOnce = false
  host.ctx.sessions.flush = async (session) => {
    if (!heldOnce && session?.id === 'r1') {
      heldOnce = true
      flushStarted.resolve()
      await releaseFlush.promise
    }
    return origFlush(session)
  }

  const detachedSettle = host.rt.goalSettled(room)
  await flushStarted.promise
  const check = host.round('held-flush-check', host.takeGoal())
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')

  // Member finishes a turn during the active check round: must not queue SETTLE_ROUND ahead of the round's own goalDrive.
  host.emit('gb', 'turn/start', { turn: 1 })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  host.finish('ga', '[PASS]')
  await settle(() => host.rt.roomProgress.size === 0, 2_000)

  releaseFlush.resolve()
  await detachedSettle
  await settle(() => check() !== undefined, 2_000)
  assert.equal(goal(host).idle, true, 'admin [PASS] must park the goal instead of being preempted by SETTLE_ROUND')
  assert.equal(host.takeGoal(), undefined, 'no extra [Goal check] may be sent after admin [PASS]')
  assert.equal(host.agentOf('a').calls.length, 0, 'must not falsely notify Main Bot about an unanswered check')
})

test('R3 goal resumes after the suppressed terminal notice of a stopped helper', async (t) => {
  const host = await start(t)
  await startGoal(host)
  const room = host.rt.roomOf('r1')
  host.emit('gb', 'turn/start', { turn: 1 })
  host.emit('gb', 'subagent/catalog', { childId: 'ending-helper', label: 'Verify', mode: 'continuable' })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  const round = host.round('defer-check', host.say('@Chief proceed'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  host.finish('ga', 'Waiting on Writer')
  await settle(() => round() !== undefined)
  assert.equal(host.takeGoal(), undefined)

  host.emit('gb', 'turn/start', { turn: 2 })
  const stopped = await host.rt.stopRoomActivity({ sessionId: 'gb', turn: 1, roomId: room.id, botId: 'b' }, () => {})
  assert.equal(stopped, true)
  host.emit('gb', 'user/message', { content: [], source: { kind: 'subagent-settled', senderSessionId: 'ending-helper' } })
  assert.equal(host.rt.live.get('gb').suppressedSubagent, true)
  assert.equal(host.takeGoal(), undefined)
  host.emit('gb', 'turn/end', { turn: 2, reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'ds-bot/stopped' } } })
  await settle(() => host.agentOf('r1').calls.some(call => call.source?.goal === 'nudge'), 800)
})

test('R3 goal waits for the original part to take its rollback wake', async (t) => {
  const host = await start(t)
  await startGoal(host)
  const room = host.rt.roomOf('r1')
  const release = Promise.withResolvers()
  t.after(release.resolve)
  const wakes = []
  const writer = host.agentOf('gb')
  Object.assign(writer, {
    id: 'gb', status: 'idle', whenIdle: () => release.promise,
    runMaintenance: async () => { throw new Error('maintenance unavailable before commit') },
    send(message, lane, wake) {
      this.calls.push(message)
      this.inbox[lane === 'next-turn' ? 'nextTurn' : 'nextStep'].push(message)
      if (wake) wakes.push(message)
    },
  })
  host.rt.botOf('b').failures = { gb: { code: 'CONTEXT_WINDOW_EXCEEDED' } }
  const switching = host.call('new-part', { botId: 'b', sessionId: 'gb' })
  await settle(() => host.rt.isSwitchingPart('gb'), 2_000)
  writer.inbox.nextTurn.push({ id: 'parked-writer-input', ...host.say('Continue the edit') })
  const round = host.round('defer-during-switch', host.say('@Chief proceed'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  host.finish('ga', 'Waiting on the switch')
  await settle(() => round() !== undefined)
  assert.equal(host.takeGoal(), undefined)
  const settlements = []
  const originalSettle = host.rt.goalSettled
  host.rt.goalSettled = (...args) => {
    const result = originalSettle(...args)
    settlements.push(result)
    return result
  }
  release.resolve()
  assert.equal((await switching).ok, false)
  assert.equal(room.sessions.b, 'gb')
  assert.equal(wakes[0]?.id, 'parked-writer-input', 'rollback queued the old part wake')
  await Promise.all(settlements)
  assert.equal(host.takeGoal(), undefined, 'goal waits until the woken turn finishes')
  host.begin('gb')
  host.finish('gb', 'The edit is complete')
  await settle(() => host.agentOf('r1').calls.some(call => call.source?.role === 'post'), 800)
  const reply = host.takePost()
  const replyRound = host.round('rollback-reply', reply)
  await settle(() => replyRound() !== undefined)
  await settle(() => host.agentOf('r1').calls.some(call => call.source?.goal === 'nudge'), 800)
})

test('R3 goal remembers the earlier job owner after a second busy check', async (t) => {
  const older = { id: 'old-job', owner: 'gb-old', status: 'running' }
  const newer = { id: 'new-job', owner: 'gb', status: 'completed' }
  const jobs = { list: id => [older, newer].filter(job => job.owner === id) }
  const host = await start(t, { segments: { b: [{ sessionId: older.owner, endedAt: 1 }] } }, { jobs })
  await startGoal(host)
  const room = host.rt.roomOf('r1')
  await host.rt.goalSettled(room)
  assert.equal(host.takeGoal(), undefined)
  older.status = 'completed'
  newer.status = 'running'
  await host.rt.goalSettled(room)
  assert.equal(host.takeGoal(), undefined)
  newer.status = 'completed'
  await host.rt.goalJobSettled(older.owner)
  const check = host.takeGoal()
  assert.ok(check, 'the earlier tracked owner still releases the check')
  assert.match(text(check), /^\[Goal check\]$/)
})

test('#3456 clean part discards only quarantined goal relays and delivers a later claim once', async (t) => {
  const { rt, ctx, agentOf, say } = await start(t)
  const old = agentOf('r1')
  const relay = id => ({
    ...say(id), id,
    source: { kind: SOURCE_KIND, form: 'relay', role: 'goal', goal: 'nudge', exchangeId: id, roomId: 'r1' },
  })
  old.inbox.nextTurn.push(relay('blocked'))
  const restored = []
  const preStep = ctx.listeners.get('agent/pre-step').find(fn => /guardTaskInputPreStep/.test(String(fn)))
  Object.assign(old, {
    id: 'r1', status: 'idle', whenIdle: async () => {},
    send(message, target, wake) {
      restored.push([message.id, target, wake])
      old.inbox.nextTurn.push(message)
    },
    async runMaintenance(fn) {
      // A turn claims the second relay after the switch has frozen the blocked inbox.
      const signal = AbortSignal.timeout(5_000)
      await preStep({ agent: old, messages: [relay('later')], step: 1, signal }, async () => assert.fail('claim escaped the switch'))
      return fn(signal)
    },
  })
  Object.assign(old.session, { seq: 0, deriveMessages: () => [], toolHistory: () => [] })
  ctx.sessionController.page = async () => ({ records: [], hasMore: false })
  const get = ctx.get
  ctx.get = name => name === 'agents' ? { get: id => id === old.id ? old : undefined } : get(name)
  const botOf = rt.botOf
  rt.botOf = id => id === 'recovery' ? { failures: { r1: { code: 'INPUT_CONTENT_BLOCKED' } } } : botOf(id)
  const discarded = []
  const stopped = []
  rt.roomRelayDiscarded = (source, id, options) => discarded.push([source.exchangeId, id, options])
  rt.stopBlockedPartRuns = messages => stopped.push(...messages.map(m => m.id))
  await rt.recoverNewPart('recovery', old.id)
  await rt.heldBack()
  assert.deepEqual(discarded, [['blocked', 'r1', { cleanPart: true }]])
  assert.deepEqual(stopped, ['blocked'])
  assert.deepEqual(restored, [['later', 'next-turn', false]])
  assert.deepEqual(agentOf(rt.roomOf('r1').sessionId).calls.map(m => m.source.exchangeId), ['later'])
})

for (const cleanPart of [true, false]) {
  test(`R3 goal refunds a discarded check once via ${cleanPart ? 'the room clean-part boundary' : 'the inbox event'}`, async (t) => {
    const host = await start(t)
    await startGoal(host)
    const room = host.rt.roomOf('r1')
    room.goal.nudges = GOAL_IDLE_NUDGES - 1
    await host.rt.goalSettled(room)
    const old = host.agentOf('r1')
    const nudge = old.inbox.nextTurn.find(message => message.source.goal === 'nudge')
    assert.ok(nudge, 'a check is queued in the room relay inbox')
    assert.equal(room.goal.nudges, GOAL_IDLE_NUDGES)
    const pending = () => host.rt.goalCheckPending?.(room, room.goal.id)
    assert.notEqual(pending(), false)

    const discarded = () => host.ctx.emit('agent/inbox/discarded', { agent: old, message: nudge })
    let current = old
    if (cleanPart) {
      old.inbox.nextTurn.unshift({ id: 'blocked-before-check', ...host.say('A blocked input before the check') })
      Object.assign(old, {
        id: 'r1', status: 'idle', whenIdle: async () => {},
        runMaintenance: async fn => fn(AbortSignal.timeout(5_000)),
      })
      Object.assign(old.session, { seq: 0, deriveMessages: () => [], toolHistory: () => [] })
      host.ctx.sessionController.page = async () => ({ records: [], hasMore: false })

      // Public recovery requires a Bot. Supply just its failure record here so the
      // real switch runs on the room relay owner and commits the room part pointer.
      const botOf = host.rt.botOf
      const recoveryId = 'relay-recovery-fixture'
      host.rt.botOf = id => id === recoveryId
        ? { failures: { r1: { code: 'INPUT_CONTENT_BLOCKED' } } }
        : botOf(id)
      try {
        await host.rt.recoverNewPart(recoveryId, 'r1')
      } finally {
        host.rt.botOf = botOf
      }
      assert.equal(room.sessionId, 's1')
      assert.equal(host.rt.isSwitchingPart('r1'), false)
      current = host.agentOf(room.sessionId)
      assert.ok(current.calls.every(message => message.source?.goal === 'nudge' && message.source.exchangeId !== nudge.source.exchangeId), 'clean recovery must not forward blocked inbox messages')
    } else {
      const moving = host.rt.isMovingInboxMessage
      host.rt.isMovingInboxMessage = id => id === nudge.id
      discarded()
      assert.notEqual(pending(), false, 'a normal move keeps the pending check')
      host.rt.isMovingInboxMessage = moving
      assert.equal(old.inbox.remove(nudge.id), true)
      discarded()
    }

    if (!cleanPart) {
      assert.equal(pending(), false)
      assert.equal(room.goal.nudges, GOAL_IDLE_NUDGES - 1)
    }
    const budget = room.goal.nudges
    discarded()
    assert.equal(room.goal.nudges, budget, 'duplicate or old-part discards cannot refund again')
    // Nothing else wakes this room after the discarded relay.
    await settle(() => current.calls.some(message => message.source.goal === 'nudge' && message.source.exchangeId !== nudge.source.exchangeId), 1000)
    const replacement = current.calls.findLast(message => message.source.goal === 'nudge')
    assert.ok(replacement)
    assert.notEqual(replacement.source.exchangeId, nudge.source.exchangeId)
    const expectedCount = cleanPart ? 1 : 2
    assert.equal(current.calls.filter(message => message.source.goal === 'nudge').length, expectedCount)
    assert.equal(room.goal.nudges, GOAL_IDLE_NUDGES)
    assert.notEqual(room.goal.idle, true)
  })
}

for (const oldUnavailable of [false, true]) {
  test(`R3 goal check follows the room part when the old resolve ${oldUnavailable ? 'rejects' : 'succeeds'}`, async (t) => {
    const host = await start(t, { sessionId: 's0' })
    await startGoal(host)
    const room = host.rt.roomOf('r1')
    room.goal.nudges = GOAL_IDLE_NUDGES - 1
    const resolving = Promise.withResolvers()
    const release = Promise.withResolvers()
    t.after(release.resolve)
    const resolveAgent = host.rt.resolveAgent
    host.rt.resolveAgent = async sessionId => {
      if (sessionId === 's0') {
        resolving.resolve()
        await release.promise
        if (oldUnavailable) throw new Error('Previous room part was archived')
      }
      return resolveAgent(sessionId)
    }

    const sending = host.rt.goalSettled(room)
    try {
      await Promise.race([resolving.promise, sending])
      room.parts = [{ sessionId: 's0', endedAt: 1 }]
      room.sessionId = 's1'
      await host.rt.save()
    } finally {
      release.resolve()
      await sending
      host.rt.resolveAgent = resolveAgent
    }

    assert.deepEqual(host.agentOf('s0').inbox.nextTurn, [], 'the retired part must receive no check')
    await host.rt.goalSettled(room)
    const inbox = host.agentOf('s1').inbox.nextTurn
    assert.equal(inbox.length, 1, 'the current part receives exactly one check')
    assert.equal(inbox[0].source.goal, 'nudge')
    assert.equal(room.goal.nudges, GOAL_IDLE_NUDGES)
    assert.notEqual(room.goal.idle, true)

    const check = host.round('check-after-room-move', inbox.shift(), 's1')
    await settle(() => host.agentOf('ga').calls.length === 1)
    host.begin('ga')
    host.finish('ga', '[PASS]')
    await settle(() => check() !== undefined)
    assert.notEqual(host.rt.goalCheckPending?.(room, room.goal.id), true)
    assert.equal(room.goal.idle, true, 'the admin can answer the transferred check')
  })
}

for (const window of ['budget save', 'room session lookup']) {
  test(`goal check defers when member work starts during ${window}`, async (t) => {
    const host = await start(t)
    await startGoal(host)
    const { rt } = host
    const room = rt.roomOf('r1')
    const priorNudges = GOAL_IDLE_NUDGES - 1
    room.goal.nudges = priorNudges
    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    const save = rt.save
    const resolveAgent = rt.resolveAgent
    let held = false
    const waitOnce = async () => {
      if (held) return
      held = true
      entered.resolve()
      await release.promise
    }
    if (window === 'budget save') {
      rt.save = async (...args) => {
        if (room.goal.nudges === GOAL_IDLE_NUDGES) await waitOnce()
        return save(...args)
      }
    } else {
      rt.resolveAgent = async (id) => {
        if (id === 'r1') await waitOnce()
        return resolveAgent(id)
      }
    }
    const sending = rt.goalSettled(room)
    try {
      await Promise.race([entered.promise, sending])
      assert.equal(held, true, 'the intended asynchronous window was held')
      host.emit('gb', 'turn/start', { turn: 1 })
      assert.deepEqual(rt.workingInRoom(room).map(member => member.bot.id), ['b'])
    } finally {
      release.resolve()
      await sending
      rt.save = save
      rt.resolveAgent = resolveAgent
    }

    const checks = () => host.agentOf('r1').calls.filter(message => message.source?.goal === 'nudge')
    assert.deepEqual(checks(), [], 'the member must finish before the room receives a goal check')
    assert.equal(rt.goalCheckPending(room, room.goal.id), false, 'the unsent relay registration is gone')
    assert.notEqual(room.goal.idle, true, 'the goal is still eligible to wake')
    assert.equal(room.goal.nudges, priorNudges, 'the unsent check refunded exactly one attempt')
    await settle(() => goal(host).nudges === priorNudges)

    host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    await settle(() => checks().length > 0, 2_000)
    await Promise.all([rt.goalSettled(room, { deferredOnly: true }), rt.goalSettled(room)])
    assert.equal(checks().length, 1)
    assert.match(text(checks()[0]), /^\[Goal check\]$/)
    assert.equal(room.goal.nudges, GOAL_IDLE_NUDGES, 'only the delivered check spends the attempt')
    assert.notEqual(room.goal.idle, true)
  })
}

test('goal check wakes from a background job that settles during the refund save', async (t) => {
  const job = { id: 'last-job', owner: 'gb', status: 'completed' }
  const host = await start(t, {}, { jobs: { list: id => id === job.owner ? [job] : [] } })
  await startGoal(host)
  const { rt } = host
  const room = rt.roomOf('r1')
  const priorNudges = GOAL_IDLE_NUDGES - 1
  room.goal.nudges = priorNudges
  const resolving = Promise.withResolvers()
  const release = Promise.withResolvers()
  const refundStarted = Promise.withResolvers()
  const finishRefund = Promise.withResolvers()
  t.after(finishRefund.resolve)
  const resolveAgent = rt.resolveAgent
  let held = false
  rt.resolveAgent = async (id) => {
    if (id === 'r1' && !held) {
      held = true
      resolving.resolve()
      await release.promise
    }
    return resolveAgent(id)
  }
  const checks = () => host.agentOf('r1').calls.filter(message => message.source?.goal === 'nudge')
  const save = rt.save
  let wake
  const sending = rt.goalSettled(room)
  try {
    await Promise.race([resolving.promise, sending])
    assert.equal(held, true)
    job.status = 'running'
    rt.save = (...args) => {
      if (wake === undefined && room.goal.nudges === priorNudges) {
        job.status = 'completed'
        wake = rt.goalJobSettled(job.owner)
        refundStarted.resolve()
        return finishRefund.promise.then(() => save(...args))
      }
      return save(...args)
    }
    release.resolve()
    await Promise.race([refundStarted.promise, sending])
    assert.ok(wake, 'the unsent check was withdrawn and its refund started')
    assert.deepEqual(checks(), [], 'no original check was sent while the job ran')
    assert.equal(rt.goalCheckPending(room, room.goal.id), false)
    finishRefund.resolve()
    await wake
    assert.equal(checks().length, 1, 'job settlement sees the deferred wake even during the refund save')
    assert.equal(room.goal.nudges, GOAL_IDLE_NUDGES)
    assert.notEqual(room.goal.idle, true)
  } finally {
    release.resolve()
    finishRefund.resolve()
    await sending
    rt.save = save
    rt.resolveAgent = resolveAgent
  }
})

test('R3 goal refunds an undelivered check when the current room part cannot resolve', async (t) => {
  const host = await start(t)
  await startGoal(host)
  const room = host.rt.roomOf('r1')
  room.goal.nudges = GOAL_IDLE_NUDGES - 1
  const resolveAgent = host.rt.resolveAgent
  host.rt.resolveAgent = async sessionId => {
    if (sessionId === 'r1') throw new Error('Current room part is unavailable')
    return resolveAgent(sessionId)
  }
  await host.rt.goalSettled(room)
  host.rt.resolveAgent = resolveAgent

  assert.equal(goal(host).nudges, GOAL_IDLE_NUDGES - 1)
  assert.notEqual(host.rt.goalCheckPending?.(room, room.goal.id), true)
  assert.equal(room.goal.idle, true, 'a terminal relay failure still settles the goal')
  host.rt.goalUserMessage(room.id)
  await host.rt.goalSettled(room)
  assert.equal(host.takeGoal()?.source.goal, 'nudge')
  assert.equal(host.takeGoal(), undefined)
})

const backgroundJobCases = [
  { label: 'current member job', owner: 'gb', wake: true, cause: 'producer' },
  { label: 'ended helper job', owner: 'finished-helper', helper: true, cause: 'producer' },
  { label: 'old group segment job', owner: 'gb-old', oldPart: true, cause: 'producer' },
  { label: 'old group segment stopping job', owner: 'gb-old', oldPart: true, status: 'stopping', cause: 'teardown' },
  { label: 'killed helper job', owner: 'finished-helper', helper: true, cause: 'kill' },
  { label: 'torn-down helper job', owner: 'finished-helper', helper: true, cause: 'teardown' },
  { label: 'late completion after manual Stop', owner: 'finished-helper', helper: true, stopped: true, cause: 'producer' },
]
for (const { label, owner, wake, helper, oldPart, status, stopped, cause } of backgroundJobCases) {
  test(`background goal check handles ${label}`, async (t) => {
    const job = { id: 'build', owner, status: 'completed' }
    const otherJob = { id: 'private', owner: 'b', status: 'running' }
    const privatePartJob = { id: 'old-private', owner: 'b-old', status: 'running' }
    const listeners = new Set()
    const jobs = {
      list: sessionId => [job, otherJob, privatePartJob].filter(item => item.owner === sessionId),
      events: {
        subscribe: (_filter, listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      },
    }
    const host = await start(t, oldPart ? { segments: { b: [{ sessionId: 'gb-old', endedAt: 1 }] } } : {}, { jobs })
    host.rt.botOf('b').segments = [{ sessionId: 'b-old', endedAt: 1 }]
    await startGoal(host)
    const room = host.rt.roomOf('r1')
    await host.rt.goalSettled(room)
    const first = host.round('check-before-job', host.takeGoal())
    await settle(() => host.agentOf('ga').calls.length === 1)
    host.begin('ga')
    host.finish('ga', 'waiting on the user')
    await settle(() => first() !== undefined)
    assert.equal(goal(host).nudges, GOAL_IDLE_NUDGES)

    const check = host.round('check-with-job', host.takeGoal())
    await settle(() => host.agentOf('ga').calls.length === 2)
    host.begin('ga')
    job.status = status ?? 'running'
    if (helper) {
      host.emit('gb', 'turn/start', { turn: 1 })
      host.emit('gb', 'subagent/catalog', { childId: owner, label: 'Build', mode: 'continuable' })
      host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
      host.emit('gb', 'user/message', { content: [], source: { kind: 'subagent-settled', senderSessionId: owner } })
      assert.ok(host.rt.descendantSubagentIds('gb').includes(owner), 'the ended helper still owns a running job')
    }

    host.finish('ga', '[PASS]')
    await settle(() => check() !== undefined)
    assert.deepEqual(host.rt.workingInRoom(room), [])
    assert.equal(host.rt.roomBatchPending(room.id), false)
    assert.equal(host.rt.inboxView().items.some(item => item.kind === 'goal'), false, 'only the job is holding the goal open')
    assert.notEqual(goal(host).idle, true)
    assert.equal(host.takeGoal(), undefined)

    let notifications = 0
    const goalJobSettled = host.rt.goalJobSettled
    host.rt.goalJobSettled = async (sessionId) => {
      await goalJobSettled(sessionId)
      notifications += 1
    }
    if (stopped) host.rt.goalUserStopped(room.id)
    // Non-terminal status updates must not trigger goalJobSettled; real DSH jobs
    // notify settlement via `{ type: 'status', job }` with a terminal status.
    for (const listener of listeners) listener({ type: 'status', job: { ...job, status: 'running' } })
    await loopTurn()
    assert.equal(notifications, 0, 'running status update must not settle a deferred goal')
    job.status = cause === 'kill' ? 'killed' : cause === 'teardown' ? 'failed' : 'completed'
    for (const listener of listeners) listener({ type: 'status', job })
    if (wake) {
      // DSH normally wakes an idle owner with its completion notice.
      host.emit(owner, 'turn/start', { turn: 1 })
      host.emit(owner, 'user/message', { content: [], source: { kind: 'tool-jobs' } })
      host.emit(owner, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    }
    await settle(() => notifications === 1, 2_000)
    if (stopped) {
      assert.equal(room.goal.idle, true)
      assert.ok(host.rt.inboxView().items.some(item => item.kind === 'goal'))
    } else {
      await settle(() => host.agentOf('r1').calls.some(call => call.source?.goal === 'nudge'), 2_000)
      assert.match(text(host.takeGoal()), /^\[Goal check\]$/)
      assert.notEqual(goal(host).idle, true)
    }
    assert.equal(host.takeGoal(), undefined, 'there is no extra check')
    assert.equal(otherJob.status, 'running')
    assert.equal(privatePartJob.status, 'running')
  })
}

test('two goal checks without progress mark the goal idle; a user message clears it', async (t) => {
  const host = await start(t)
  await startGoal(host)
  const first = host.round('c1', host.say('@Chief go'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  host.finish('ga', 'on it')
  await settle(() => first() !== undefined)
  // The first check: the admin only runs its own tools — that is not progress, so
  // the next check still queues.
  const one = host.round('c2', host.takeGoal())
  await settle(() => host.agentOf('ga').calls.length === 2)
  host.begin('ga')
  host.emit('ga', 'tool/call', { callId: 'k1', name: 'list_bots', arguments: '{}' })
  host.finish('ga', 'waiting on the user')
  await settle(() => one() !== undefined)
  assert.equal(goal(host).nudges, 2)
  // The second check: same, so the goal waits for the user instead.
  const two = host.round('c3', host.takeGoal())
  await settle(() => host.agentOf('ga').calls.length === 3)
  host.begin('ga')
  host.finish('ga', 'still waiting')
  await settle(() => two() !== undefined)
  assert.equal(goal(host).idle, true)
  // A user message clears the idle wait and the count starts over.
  const third = host.round('c4', host.say('@Chief new ask'))
  await settle(() => host.agentOf('ga').calls.length === 4)
  host.begin('ga')
  host.finish('ga', '[PASS]')
  await settle(() => third() !== undefined)
  assert.deepEqual([goal(host).idle, goal(host).nudges], [undefined, 1])
})

test('a paused goal and a room at work do not get a goal check', async (t) => {
  const host = await start(t)
  await startGoal(host)
  assert.equal((await host.call('goal-control', { roomId: 'r1', goalId: goal(host).id, action: 'pause' })).ok, true)
  assert.match(await host.tool('post_to_group', { group: 'Ops', message: 'checking in' }, 'b'), /Nobody answers it/)
  const paused = host.round('c1', host.takePost())
  await settle(() => paused() !== undefined)
  assert.equal(host.takeGoal(), undefined)
  // A member still at work in the room holds the check too.
  await host.call('goal-control', { roomId: 'r1', goalId: goal(host).id, action: 'resume' })
  const wake = host.round('c2', host.takeGoal())
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  host.finish('ga', 'back on it')
  await settle(() => wake() !== undefined)
  host.agentOf('r1').calls.length = 0
  host.emit('gb', 'turn/start', { turn: 9 })
  // A zero-wake member notice writes directly to the ledger without waking the room or queuing a check.
  assert.match(await host.tool('post_to_group', { group: 'Ops', message: 'more news' }, 'c'), /Nobody answers it/)
  assert.ok(logLines(host).some(line => line.text === 'more news'))
  assert.equal(host.takeGoal(), undefined)
  // Even when a real round runs and ends while gb is still working, no goal check is queued.
  const busy = host.round('c3', host.say('@Chief status?'))
  await settle(() => host.agentOf('ga').calls.length === 2)
  host.begin('ga')
  host.finish('ga', 'checking')
  await settle(() => busy() !== undefined)
  assert.equal(host.takeGoal(), undefined)
})

test('the goal tracks tasks as the admin calls and members answer', async (t) => {
  const host = await start(t)
  await startGoal(host)
  const writerTask = () => goal(host).stages[0].tasks.find(task => task.botId === 'b')
  const result = host.round('c1', host.say('@Chief go'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: 'write the draft' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1)
  await settle(() => writerTask().status === 'working')
  host.begin('gb')
  host.finish('gb', 'draft written, see out.md')
  await settle(() => writerTask().status === 'reported')
  await settle(() => host.agentOf('ga').calls.length === 2)
  host.begin('ga')
  host.finish('ga', '[PASS]')
  await settle(() => result() !== undefined)
})

test('a failed model call and a user stop put the task back with a note', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  await startGoal(host)
  const writerTask = () => goal(host).stages[0].tasks.find(task => task.botId === 'b')
  const result = host.round('c1', host.say('@Chief go'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: 'write the draft' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'pwsh', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS * 2)
  await settle(() => result() !== undefined)
  // Its model call fails after the round moved on.
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'RATE_LIMIT', status: 429, message: 'Too many requests' } } })
  await settle(() => writerTask().status === 'pending' && writerTask().note === 'Could not finish: its model call failed')
})

test('the user stopping a member puts its task back with a note', async (t) => {
  const host = await start(t)
  await startGoal(host)
  await host.tool('group_goal', { action: 'task', bot: 'Writer', status: 'working' }, 'ga')
  host.emit('gb', 'turn/start', { turn: 1 })
  assert.equal((await host.call('stop-member-work', { roomId: 'r1', botId: 'b' })).value, true)
  await settle(() => {
    const task = goal(host).stages[0].tasks[0]
    return task.status === 'pending' && task.note === 'Stopped by the user'
  })
})

test('goal-control pauses, resumes, stops and clears a goal', async (t) => {
  const host = await start(t)
  await startGoal(host)
  const stale = await host.call('goal-control', { roomId: 'r1', goalId: 'goal-nope', action: 'pause' })
  assert.deepEqual([stale.error.code, stale.error.message], ['bot/stale', 'The goal has changed. Look again.'])
  assert.equal((await host.call('goal-control', { roomId: 'r1', goalId: goal(host).id, action: 'pause' })).ok, true)
  assert.equal(goal(host).status, 'paused')
  assert.equal((await host.call('goal-control', { roomId: 'r1', goalId: goal(host).id, action: 'pause' })).error.message,
    'The goal of "Ops" is paused; pause needs it to be active.')
  assert.equal((await host.call('goal-control', { roomId: 'r1', goalId: goal(host).id, action: 'resume' })).ok, true)
  assert.equal(goal(host).status, 'active')
  const resumed = host.takeGoal()
  assert.deepEqual([resumed.source.goal, text(resumed)], ['resume', '[Goal resumed]'])
  const wake = host.round('c1', resumed)
  await settle(() => host.agentOf('ga').calls.length === 1)
  assert.match(text(host.agentOf('ga').calls[0]), /The user resumed the goal\. Take the next step now\./)
  host.begin('ga')
  host.finish('ga', 'back on it')
  await settle(() => wake() !== undefined)

  assert.equal((await host.call('goal-control', { roomId: 'r1', goalId: goal(host).id, action: 'stop' })).ok, true)
  assert.equal(goal(host).status, 'stopped')
  assert.equal((await host.call('goal-control', { roomId: 'r1', goalId: goal(host).id, action: 'clear' })).ok, true)
  const room = saved(host).rooms.r1
  assert.equal(room.goal, undefined)
  assert.equal(room.pastGoals.length, 1)
})

test('pause with stopWork and stop stop the room\'s work', async (t) => {
  const host = await start(t)
  await startGoal(host)
  host.emit('gb', 'turn/start', { turn: 1 })
  assert.equal((await host.call('goal-control', { roomId: 'r1', goalId: goal(host).id, action: 'pause', stopWork: true })).ok, true)
  assert.equal(host.agentOf('gb').cancelled.length, 1)
  await host.call('goal-control', { roomId: 'r1', goalId: goal(host).id, action: 'resume' })
  host.takeGoal()
  host.emit('gc', 'turn/start', { turn: 1 })
  assert.equal((await host.call('goal-control', { roomId: 'r1', goalId: goal(host).id, action: 'stop' })).ok, true)
  assert.equal(host.agentOf('gc').cancelled.length, 1)
})

test('the tool stop stops the other members\' work, not the caller\'s', async (t) => {
  const host = await start(t)
  await startGoal(host)
  host.emit('gb', 'turn/start', { turn: 1 })
  host.emit('gc', 'turn/start', { turn: 1 })
  await host.tool('group_goal', { action: 'stop', reason: 'done for now' }, 'ga')
  assert.equal(goal(host).status, 'stopped')
  assert.equal(host.agentOf('gb').cancelled.length, 1)
  assert.equal(host.agentOf('gc').cancelled.length, 1)
  assert.equal(host.agentOf('ga').cancelled.length, 0)
})

test('a stale goal check calls nobody; a stale draft is a plain user message', async (t) => {
  const host = await start(t)
  await startGoal(host)
  const first = host.round('c1', host.say('@Chief go'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  host.finish('ga', 'on it')
  await settle(() => first() !== undefined)
  const nudge = host.takeGoal()
  assert.ok(nudge !== undefined)
  // The user pauses before the check runs: it opens a round that calls nobody.
  await host.call('goal-control', { roomId: 'r1', goalId: goal(host).id, action: 'pause' })
  const stale = host.round('c2', nudge)
  await settle(() => stale() !== undefined)
  assert.equal(host.agentOf('ga').calls.length, 1)
  // The round calls nobody; the pause the user made shows above it, where it happened.
  assert.deepEqual(stale().replies, [])
  // A draft whose goal was stopped keeps its user line and routes as a user post.
  const id = goal(host).id
  await host.call('goal-control', { roomId: 'r1', goalId: id, action: 'stop' })
  await host.call('goal-control', { roomId: 'r1', goalId: id, action: 'clear' })
  await host.call('goal-draft', { roomId: 'r1', text: 'Build the site' })
  const draft = host.takeGoal()
  assert.deepEqual(draft.source.goal, 'draft')
  await host.call('goal-control', { roomId: 'r1', goalId: goal(host).id, action: 'stop' })
  assert.equal(goal(host).status, 'stopped')
  const plain = host.round('c3', draft)
  await settle(() => host.agentOf('ga').calls.length === 2)
  const prompt = text(host.agentOf('ga').calls[1])
  assert.doesNotMatch(prompt, /the user wants to set a goal for this group/)
  host.begin('ga')
  host.finish('ga', 'the goal is stopped')
  await settle(() => plain() !== undefined)
  assert.ok(logLines(host).some(line => line.who === 'User' && line.text === 'Build the site'))
})

test('stop-room-work sets the goal waiting and no check follows the notice', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  await startGoal(host)
  const first = host.round('c1', host.say('@Chief go'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: 'write the draft' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'pwsh', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS * 2)
  await settle(() => first() !== undefined)
  assert.equal((await host.call('stop-room-work', { roomId: 'r1' })).value, true)
  await settle(() => goal(host).idle === true)
  assert.ok(host.rt.inboxView().items.some(item => item.kind === 'goal'))
  // v2 stopRoomWork writes the stopped line directly to room.log and cancels pending relays without waking ga.
  assert.ok(logLines(host).some(line => line.kind === 'stopped' && line.botId === 'b'))
  assert.equal(host.agentOf('r1').calls.length, 0)
  assert.equal(host.agentOf('ga').calls.length, 1)
  assert.equal(host.takeGoal(), undefined)
})

for (const [endpoint, body] of [['stop-room-work', { roomId: 'r1' }], ['stop-member-work', { roomId: 'r1', botId: 'b' }]]) {
  test(`${endpoint} that fails still sets the goal waiting`, async (t) => {
    const host = await start(t)
    await startGoal(host)
    host.emit('gb', 'turn/start', { turn: 1 })
    host.agentOf('gb').cancel = () => { throw new Error('cancel failed') }
    assert.equal((await host.call(endpoint, body)).ok, false)
    const { rooms } = (await host.call('state', {})).value
    assert.equal(rooms.find(room => room.id === 'r1').goal.idle, true)
  })
}

test('a batch member that finishes first is reported while its peer still works', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  await startGoal(host, {
    stages: [
      { title: 'Draft', acceptance: 'draft reviewed', tasks: [{ bot: 'Writer', task: 'write the draft' }, { bot: 'Tester', task: 'check the draft' }] },
      { title: 'Check', acceptance: 'checks pass', tasks: [{ bot: 'Tester', task: 'run the checks' }] },
    ],
  })
  const taskOf = botId => goal(host).stages[0].tasks.find(task => task.botId === botId)
  const first = host.round('c1', host.say('@Chief go'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: 'write the draft' }, 'ga')
  await host.tool('delegate_work', { to: 'Tester', goal: 'check the draft' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1 && host.agentOf('gc').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'pwsh', arguments: '{}' })
  host.begin('gc')
  host.emit('gc', 'tool/call', { callId: 'k2', name: 'pwsh', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS * 2)
  await settle(() => first() !== undefined)
  await settle(() => taskOf('b').status === 'working' && taskOf('c').status === 'working')
  // Writer posts its result while Tester is still at work: reported at once.
  host.finish('gb', 'draft written, see out.md')
  await settle(() => taskOf('b').status === 'reported')
  assert.equal(taskOf('c').status, 'working')
})

test('a member call while the goal waits brings it back', async (t) => {
  const host = await start(t)
  await startGoal(host)
  // Drive the goal to idle: a user round, then two checks the admin passes on.
  const first = host.round('c1', host.say('@Chief go'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  host.finish('ga', '[PASS]')
  await settle(() => first() !== undefined)
  const one = host.round('c2', host.takeGoal())
  await settle(() => host.agentOf('ga').calls.length === 2)
  host.begin('ga')
  host.finish('ga', 'waiting')
  await settle(() => one() !== undefined)
  const two = host.round('c3', host.takeGoal())
  await settle(() => host.agentOf('ga').calls.length === 3)
  host.begin('ga')
  host.finish('ga', 'still waiting')
  await settle(() => two() !== undefined)
  assert.equal(goal(host).idle, true)
  // The admin's delegate_work call to a member clears the wait through the task hook.
  await host.tool('delegate_work', { to: 'Writer', goal: 'write the draft' }, 'ga')
  const third = host.round('c4', host.takePost())
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.finish('gb', 'on it')
  await settle(() => host.agentOf('ga').calls.length === 4)
  host.begin('ga')
  host.finish('ga', 'Got it.')
  await settle(() => third() !== undefined)
  assert.equal(goal(host).idle, undefined)
})

test('a refused revise changes nothing; the stage cap counts kept stages', async (t) => {
  const host = await start(t)
  await startGoal(host)
  const before = goal(host)
  const refused = await host.tool('group_goal', {
    action: 'revise',
    title: 'New title',
    reason: 'r',
    stages: [{ title: 'S', acceptance: 'x', tasks: [{ bot: 'Nobody', task: 't' }] }],
  }, 'ga')
  assert.equal(refused, 'Nobody is not a member of "Ops". Members: Chief, Writer, Tester.')
  assert.deepEqual(goal(host), before)
  // A goal near the cap keeps its passed stages: revising past 20 is refused whole.
  const many = count => Array.from({ length: count }, (_, i) => ({ title: `S${i + 1}`, acceptance: 'x', tasks: [{ bot: 'Writer', task: `t${i}` }] }))
  await host.tool('group_goal', { action: 'revise', reason: 'grow', stages: many(19) }, 'ga')
  for (let i = 0; i < 19; i++) await host.tool('group_goal', { action: 'pass', evidence: 'e' }, 'ga')
  assert.equal(goal(host).current, 19)
  const over = await host.tool('group_goal', { action: 'revise', reason: 'more', stages: many(3) }, 'ga')
  assert.equal(over, 'At most 20 stages.')
  assert.equal(goal(host).stages.length, 19)
})

test('a draft queued with another post still calls the admin on its note', async (t) => {
  const host = await start(t)
  await host.call('goal-draft', { roomId: 'r1', text: 'Build the site' })
  const draft = host.takeGoal()
  // The draft lands first; the user's own message, queued second, opens the round.
  host.emit('r1', 'user/message', { content: draft.content, source: draft.source })
  const result = host.round('c1', host.say('@Tester look at this'))
  await settle(() => host.agentOf('gc').calls.length === 1)
  await settle(() => host.agentOf('ga').calls.length === 1)
  assert.match(text(host.agentOf('ga').calls[0]), /the user wants to set a goal for this group/)
  host.begin('ga')
  host.finish('ga', 'Aligning it.')
  host.begin('gc')
  host.finish('gc', '[PASS]')
  await settle(() => result() !== undefined)
  assert.ok(logLines(host).some(line => line.who === 'User' && line.text === 'Build the site'))
})

test('a room on its second part relays on the current Session and blocks /goal there', async (t) => {
  // The group's own Session moved on: r1 is an earlier part, r1p2 the current one.
  const blocked = []
  const goals = {
    get: agent => agent.session?.id === 'r1p2' ? { id: 'g-dsh', revision: 3, phase: 'active' } : undefined,
    block(agent, ref, reason) { blocked.push({ sessionId: agent.session?.id ?? agent.id, ref, reason }) },
  }
  const host = await start(t, { sessionId: 'r1p2', parts: [{ sessionId: 'r1', endedAt: 1 }] }, { goals })
  await startGoal(host)
  assert.equal((await host.call('goal-control', { roomId: 'r1', goalId: goal(host).id, action: 'pause' })).ok, true)
  await host.call('goal-control', { roomId: 'r1', goalId: goal(host).id, action: 'resume' })
  // The resume relay goes to the current part, never to the earlier one.
  await settle(() => host.agentOf('r1p2').calls.some(call => call.source?.role === 'goal'))
  assert.equal(host.agentOf('r1').calls.length, 0)
  // A DSH /goal in the current part reads as the room's and is blocked.
  host.emit('r1p2', 'goal/change', { goal: { phase: 'active' } })
  await settle(() => blocked.length === 1)
  assert.equal(blocked[0].sessionId, 'r1p2')
  assert.equal(blocked[0].reason.message, 'Bot chats do not run /goal. To give a group a goal, use Set a goal in its + menu.')
})

test('a member still working at round end wakes the admin when its work settles', async (t) => {
  const host = await start(t)
  await startGoal(host)
  // Member c's group turn is still running when the round ends — no check is queued.
  host.emit('gc', 'turn/start', { turn: 1 })
  const first = host.round('c1', host.say('@Chief go'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  host.finish('ga', 'on it')
  await settle(() => first() !== undefined)
  assert.equal(host.takeGoal(), undefined)
  // The round is fully gone before c's work ends; the settle check then queues one goal check.
  await settle(async () => (await host.call('room-progress', { roomId: 'r1' })).value?.length === 0)
  host.emit('gc', 'assistant/message', { message: { content: [{ type: 'text', text: 'done' }] } })
  host.emit('gc', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settle(() => host.agentOf('r1').calls.some(call => call.source?.role === 'post'), 800)
  const reply = host.takePost()
  const replyRound = host.round('member-reply', reply)
  await settle(() => replyRound() !== undefined)
  await settle(() => host.agentOf('r1').calls.some(call => call.source?.role === 'goal'))
  const nudge = host.takeGoal()
  assert.ok(nudge !== undefined)
  assert.match(text(nudge), /^\[Goal check\]$/)
  // A second settle with no new work queues nothing while a round is running.
  host.emit('gc', 'turn/start', { turn: 2 })
  host.emit('gc', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settle(async () => (await host.call('room-progress', { roomId: 'r1' })).value?.length === 0)
  const left = host.agentOf('r1').calls.filter(call => call.source?.role === 'goal')
  assert.ok(left.length <= 1, `settles queued ${left.length} extra checks`)
  assert.equal(host.takeGoal(), undefined)
})

const answerGoalCheck = async (host, tag, reply) => {
  const check = host.takeGoal()
  assert.ok(check, 'a check was queued')
  assert.equal(check.source.goal, 'nudge')
  const previous = host.agentOf('ga').calls.length
  const round = host.round(tag, check)
  await settle(() => host.agentOf('ga').calls.length === previous + 1)
  host.begin('ga')
  host.finish('ga', reply)
  await settle(() => round() !== undefined)
}

test('repeated turn settlements respect the outstanding check and the idle budget (#1330)', async (t) => {
  const host = await start(t)
  await startGoal(host)
  const settled = []
  const original = host.rt.goalSettled
  host.rt.goalSettled = (...args) => {
    const pending = original(...args)
    settled.push(pending)
    return pending
  }

  for (let turn = 1; turn <= 6; turn += 1) {
    host.emit('gb', 'turn/start', { turn })
    host.emit('gb', 'assistant/message', { message: { content: [{ type: 'text', text: '[PASS]' }] } })
    host.emit('gb', 'turn/end', { turn, reason: { kind: 'completed' } })
    assert.equal(settled.length, 1)
    await Promise.all(settled.splice(0))
  }
  assert.equal(host.agentOf('r1').calls.filter(call => call.source?.goal === 'nudge').length, 1)
  assert.equal(goal(host).nudges, 1)
  assert.notEqual(goal(host).idle, true)

  await answerGoalCheck(host, 'first-check', 'Waiting')
  assert.equal(goal(host).nudges, 2)
  assert.notEqual(goal(host).idle, true)
  await answerGoalCheck(host, 'second-check', 'Still waiting')
  assert.equal(goal(host).idle, true)
  assert.equal(host.takeGoal(), undefined)
})

test('concurrent and admin-interleaved goalSettled calls respect the idle limit (#1330)', async (t) => {
  const host = await start(t)
  await startGoal(host)
  const room = host.rt.roomOf('r1')
  const pending = () => host.agentOf('r1').calls.filter(call => call.source?.goal === 'nudge').length

  await Promise.all(Array.from({ length: 6 }, () => host.rt.goalSettled(room)))
  assert.equal(pending(), 1)
  assert.equal(goal(host).nudges, 1)
  await answerGoalCheck(host, 'initial-one', 'Waiting')
  await answerGoalCheck(host, 'initial-two', 'Still waiting')
  assert.equal(goal(host).idle, true)

  // A user message resets the budget. Admin-only work cannot spend a second check
  // until the first is answered.
  host.rt.goalUserMessage('r1')
  for (let i = 0; i < 6; i += 1) {
    await host.rt.goalDrive(room, { slots: [{ id: 'a', status: 'posted', worked: true }] })
    await host.rt.goalSettled(room)
  }
  assert.equal(pending(), 1)
  assert.equal(goal(host).nudges, 1)
  await answerGoalCheck(host, 'reset-one', 'Waiting')
  await answerGoalCheck(host, 'reset-two', 'Still waiting')
  assert.equal(goal(host).idle, true)

  // Real non-admin progress resets an already-used budget before driving a check.
  host.rt.goalUserMessage('r1')
  room.goal.nudges = 2
  await host.rt.goalDrive(room, { slots: [{ id: 'b', status: 'posted', worked: true }] })
  assert.equal(pending(), 1)
  assert.equal(goal(host).nudges, 1)
  assert.notEqual(goal(host).idle, true)
  await answerGoalCheck(host, 'member-progress', '[PASS]')
  assert.equal(goal(host).idle, true)

  // A late task report releases a parked goal. An admin PASS parks it again
  // without leaving another check to run.
  room.goal.nudges = 2
  room.goal.stages[0].tasks[0].status = 'working'
  host.rt.goalTaskReported('r1', 'b')
  await host.rt.goalSettled(room)
  assert.equal(pending(), 1)
  assert.equal(goal(host).nudges, 1)
  await answerGoalCheck(host, 'late-task-report', '[PASS]')
  for (let i = 0; i < 4; i += 1) await host.rt.goalSettled(room)
  assert.equal(pending(), 0)
  assert.equal(goal(host).idle, true)
})

test('standalone group_goal completion and stop report back to the primary Main Bot without self-echo (#1894)', async (t) => {
  const lab = { id: 'r2', name: 'Lab', members: ['b', 'c'], mode: 'admin', admin: 'b', named: true, sessions: { b: 'lb', c: 'lc' }, log: [], seq: 0, seen: {} }
  const host = await start(t, {}, undefined, { r2: lab })
  const oneStage = [{ title: 'Ship', acceptance: 'tests pass', tasks: [{ bot: 'Tester', task: 'verify' }] }]
  assert.match(await host.tool('group_goal', { action: 'start', title: 'Release', objective: 'Ship v1', acceptance: 'green', stages: oneStage }, 'lb'), /Started\./)
  await host.tool('group_goal', { action: 'pass', evidence: 'ok' }, 'lb')
  await host.tool('group_goal', { action: 'complete', evidence: 'npm test 100%', summary: 'v1 shipped cleanly' }, 'lb')
  await settle(() => host.agentOf('a').calls.length === 1)
  const doneMsg = text(host.agentOf('a').calls[0])
  assert.match(doneMsg, /^\[Group chat "Lab" · goal complete\]/)
  assert.match(doneMsg, /v1 shipped cleanly/)
  assert.match(doneMsg, /npm test 100%/)

  // Panel stop also notifies the primary Main Bot.
  await host.call('goal-control', { roomId: 'r2', goalId: host.rt.roomOf('r2').goal.id, action: 'clear' })
  await host.tool('group_goal', { action: 'start', title: 'Hotfix', objective: 'Fix crash', acceptance: 'no crash', stages: oneStage }, 'lb')
  assert.equal((await host.call('goal-control', { roomId: 'r2', goalId: host.rt.roomOf('r2').goal.id, action: 'stop' })).ok, true)
  await settle(() => host.agentOf('a').calls.length === 2)
  const stopMsg = text(host.agentOf('a').calls[1])
  assert.match(stopMsg, /^\[Group chat "Lab" · goal stopped\]/)
  assert.match(stopMsg, /Stopped by the user/)

  // Main Bot stopping the goal directly from its own chat does not echo back to itself.
  await host.call('goal-control', { roomId: 'r2', goalId: host.rt.roomOf('r2').goal.id, action: 'clear' })
  await host.tool('group_goal', { action: 'start', group: 'Lab', title: 'Own', objective: 'Check', acceptance: 'done', stages: oneStage }, 'a')
  await host.tool('group_goal', { action: 'stop', group: 'Lab', reason: 'not needed' }, 'a')
  for (let i = 0; i < 15; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.agentOf('a').calls.length, 2, 'Main Bot calling stop from its own chat must not self-echo')
})

test('post_to_group waits until an active group_goal completes and reports once without duplicating (#1894)', async (t) => {
  const lab = { id: 'r2', name: 'Lab', members: ['b', 'c'], mode: 'admin', admin: 'b', named: true, sessions: { b: 'lb', c: 'lc' }, log: [], seq: 0, seen: {} }
  const host = await start(t, {}, undefined, { r2: lab })
  const oneStage = [{ title: 'Build', acceptance: 'green', tasks: [{ bot: 'Tester', task: 'run tests' }] }]
  await host.tool('post_to_group', { group: 'Lab', intent: 'request', message: '帮我达成发布目标' }, 'a')
  const post = host.agentOf('r2').calls.shift()
  const round1 = host.round('g1', { content: post.content, source: post.source }, 'r2')
  await settle(() => host.agentOf('lb').calls.length === 1)
  host.begin('lb')
  await host.tool('group_goal', { action: 'start', title: 'Ship v2', objective: 'Deliver v2', acceptance: 'all green', stages: oneStage }, 'lb')
  await host.tool('delegate_work', { to: 'Tester', goal: '跑一下全量验证' }, 'lb')
  host.finish('lb', '[PASS]')
  await settle(() => host.agentOf('lc').calls.length === 1)
  host.begin('lc')
  host.finish('lc', '验证全绿！')
  // Tester's result wakes Writer inside round 1; Writer acknowledges without completing the goal yet.
  await settle(() => host.agentOf('lb').calls.length === 2)
  host.begin('lb')
  host.finish('lb', '收到，我再核对一下。')
  // Round 1 ends with goal still active (admin has not passed/completed yet); goalDrive queues a goal check.
  await settle(() => round1() !== undefined)
  for (let i = 0; i < 15; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.agentOf('a').calls.length, 0, 'Chief must not receive premature report while goal is still active')

  // Admin receives goal check, passes and completes the goal.
  await settle(() => host.agentOf('r2').calls.length === 1)
  const checkPost = host.agentOf('r2').calls.shift()
  const round2 = host.round('g2', { content: checkPost.content, source: checkPost.source }, 'r2')
  await settle(() => host.agentOf('lb').calls.length === 3)
  host.begin('lb')
  await host.tool('group_goal', { action: 'pass', evidence: 'all tests green' }, 'lb')
  await host.tool('group_goal', { action: 'complete', evidence: 'all tests green', summary: 'v2 released' }, 'lb')
  host.finish('lb', '目标已完成，v2 已发布。')
  await settle(() => round2() !== undefined)
  await settle(() => host.agentOf('a').calls.length === 1)
  for (let i = 0; i < 15; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.agentOf('a').calls.length, 1, 'Chief must receive exactly one combined report, not a duplicate')
  const msg = text(host.agentOf('a').calls[0])
  assert.match(msg, /Goal "Ship v2" completed\./)
  assert.match(msg, /Summary: v2 released/)
  assert.match(msg, /Writer: 目标已完成，v2 已发布。/)
})

test('a scoped mid-round post_to_group by the primary Main Bot does not suppress standalone group_goal outcome alert (#1894)', async (t) => {
  const lab = { id: 'r2', name: 'Lab', members: ['b', 'c'], mode: 'admin', admin: 'b', named: true, sessions: { b: 'lb', c: 'lc' }, log: [], seq: 0, seen: {} }
  const host = await start(t, {}, undefined, { r2: lab })
  const oneStage = [{ title: 'Ship', acceptance: 'green', tasks: [{ bot: 'Tester', task: 'verify' }] }]
  assert.match(await host.tool('group_goal', { action: 'start', title: 'Scoped Goal', objective: 'Deliver', acceptance: 'green', stages: oneStage }, 'lb'), /Started\./)

  // Start a running round in Lab so Main Bot's post_to_group becomes a scoped mid-round report (ids: ['c']).
  const round = host.round('g1', host.say('@Writer 看一下', 'r2'), 'r2')
  await settle(() => host.agentOf('lb').calls.length === 1)
  host.begin('lb')
  await host.tool('post_to_group', { group: 'Lab', message: '@Tester 顺便查下版本号' }, 'a')
  const scopedReport = activeRoomReports(host, 'r2')[0]
  assert.deepEqual(scopedReport?.ids, ['c'])
  assert.equal(host.rt.hasRoomReportFor('r2', 'a'), false, 'scoped report must not suppress standalone goal alert')

  // Admin completes the goal while the scoped report is still active -> Main Bot still gets the goal complete alert!
  await host.tool('group_goal', { action: 'pass', evidence: 'ok' }, 'lb')
  await host.tool('group_goal', { action: 'complete', evidence: 'tests green', summary: 'Scoped Goal shipped' }, 'lb')
  await settle(() => host.agentOf('a').calls.some(call => text(call).includes('goal complete')))
  const goalAlert = host.agentOf('a').calls.find(call => text(call).includes('goal complete'))
  assert.match(text(goalAlert), /\[Group chat "Lab" · goal complete\]/)
  assert.match(text(goalAlert), /Scoped Goal shipped/)

  // Finishing the round then delivers the scoped report cleanly as well.
  await settle(() => host.agentOf('lc').calls.length === 1)
  host.begin('lc')
  host.finish('lc', '版本号是 1.2.3。')
  host.finish('lb', '目标完成。')
  await settle(() => round() !== undefined)
  await settle(() => host.agentOf('a').calls.some(call => text(call).includes('版本号是 1.2.3')))
})

test('a queued post_to_group by the primary Main Bot does not suppress standalone group_goal outcome alert (#1894)', async (t) => {
  const lab = { id: 'r2', name: 'Lab', members: ['b', 'c'], mode: 'admin', admin: 'b', named: true, sessions: { b: 'lb', c: 'lc' }, log: [], seq: 0, seen: {} }
  const host = await start(t, {}, undefined, { r2: lab })
  const oneStage = [{ title: 'Ship', acceptance: 'green', tasks: [{ bot: 'Tester', task: 'verify' }] }]
  assert.match(await host.tool('group_goal', { action: 'start', title: 'Queued Goal', objective: 'Deliver', acceptance: 'green', stages: oneStage }, 'lb'), /Started\./)

  // Main Bot queues a post_to_group (still status: 'queued', not yet tracking).
  await host.tool('post_to_group', { group: 'Lab', message: '@Tester 顺便看一下' }, 'a')
  const queued = activeRoomReports(host, 'r2')[0]
  assert.equal(queued?.status, 'queued')
  assert.equal(host.rt.hasRoomReportFor('r2', 'a'), false, 'queued report must not suppress standalone goal alert')

  // Stopping the goal via panel still sends the standalone goal stopped alert to Main Bot.
  assert.equal((await host.call('goal-control', { roomId: 'r2', goalId: host.rt.roomOf('r2').goal.id, action: 'stop' })).ok, true)
  await settle(() => host.agentOf('a').calls.some(call => text(call).includes('goal stopped')))
  const stopAlert = host.agentOf('a').calls.find(call => text(call).includes('goal stopped'))
  assert.match(text(stopAlert), /\[Group chat "Lab" · goal stopped\]/)
})

test('post_to_group report still includes completed goal summary if user clears the goal into pastGoals before round end (#1894)', async (t) => {
  const lab = { id: 'r2', name: 'Lab', members: ['b', 'c'], mode: 'admin', admin: 'b', named: true, sessions: { b: 'lb', c: 'lc' }, log: [], seq: 0, seen: {} }
  const host = await start(t, {}, undefined, { r2: lab })
  const oneStage = [{ title: 'Ship', acceptance: 'green', tasks: [{ bot: 'Tester', task: 'verify' }] }]
  await host.tool('post_to_group', { group: 'Lab', intent: 'request', message: '完成发布目标并归档' }, 'a')
  const post = host.agentOf('r2').calls.shift()
  const round = host.round('g-clear', { content: post.content, source: post.source }, 'r2')
  await settle(() => host.agentOf('lb').calls.length === 1)
  host.begin('lb')
  await host.tool('group_goal', { action: 'start', title: 'Clear Race', objective: 'Deliver cleanly', acceptance: 'all green', stages: oneStage }, 'lb')
  await host.tool('group_goal', { action: 'pass', evidence: 'ok' }, 'lb')
  await host.tool('group_goal', { action: 'complete', evidence: 'npm test 100%', summary: 'archived before round end' }, 'lb')
  // User clears the completed goal banner while Writer's turn is still wrapping up.
  const goalId = host.rt.roomOf('r2').goal.id
  assert.equal((await host.call('goal-control', { roomId: 'r2', goalId, action: 'clear' })).ok, true)
  assert.equal(host.rt.roomOf('r2').goal, undefined)
  host.finish('lb', '[PASS]')
  await settle(() => round() !== undefined)
  await settle(() => host.agentOf('a').calls.length === 1)
  const msg = text(host.agentOf('a').calls[0])
  assert.match(msg, /Goal "Clear Race" completed\./)
  assert.match(msg, /Summary: archived before round end/)
  assert.match(msg, /Evidence: npm test 100%/)
  assert.doesNotMatch(msg, /Nobody replied/)
  // Complete Chief's turn on 'a' to release the v2 1:1 active claim before the next report delivers.
  host.begin('a')
  host.finish('a', 'Noted.')

  // Negative check: an older goal in pastGoals (endedAt < report.at) must NOT be attached to a later post_to_group report.
  host.rt.roomOf('r2').pastGoals[0].endedAt = Date.now() - 10_000
  await host.tool('post_to_group', { group: 'Lab', message: '@Writer 简单问个问题' }, 'a')
  const post2 = host.agentOf('r2').calls.shift()
  const round2 = host.round('g-after-clear', { content: post2.content, source: post2.source }, 'r2')
  await settle(() => host.agentOf('lb').calls.length === 2)
  host.begin('lb')
  host.finish('lb', '好的，知道了。')
  await settle(() => round2() !== undefined)
  await settle(() => host.agentOf('a').calls.length === 2)
  const msg2 = text(host.agentOf('a').calls[1])
  assert.match(msg2, /Writer: 好的，知道了。/)
  assert.doesNotMatch(msg2, /Goal "Clear Race"/, 'past goal that ended before the new report must not be recycled')
})

test('removing a member annotates its open goal tasks, clearing or deleting the admin auto-pauses the active goal, and waiting roomReports settle', async (t) => {
  const lab = { id: 'r2', name: 'Lab', members: ['b', 'c'], mode: 'admin', admin: 'b', named: true, sessions: { b: 'lb', c: 'lc' }, log: [], seq: 0, seen: {} }
  const host = await start(t, {}, undefined, { r2: lab })
  host.rt.state.bots.d = { id: 'd', name: 'Reviewer', role: 'Review', sessionId: 'd', createdAt: 4 }
  host.rt.roomOf('r2').members.push('d')
  host.rt.roomOf('r2').sessions.d = 'ld'
  host.rt.groupOwners.set('ld', { botId: 'd', roomId: 'r2' })
  const stages = [{ title: 'Build', acceptance: 'green', tasks: [{ bot: 'Tester', task: 'run suite' }, { bot: 'Reviewer', task: 'review code' }] }]
  assert.match(await host.tool('group_goal', { action: 'start', title: 'Admin Guard', objective: 'Ship safely', acceptance: 'green', stages }, 'lb'), /Started\./)

  // Track a waiting post_to_group report on Lab so we verify it settles when admin disappears.
  host.rt.openRoomReportCall(host.rt.roomOf('r2'), {
    id: 'rep-admin-gone', botId: 'a', name: 'Chief', status: 'tracking', fromSeq: 1,
  })

  // 1) Removing Reviewer annotates its open task without pausing the goal.
  await host.rt.updateRoom('r2', { members: ['b', 'c'], admin: 'b' })
  const r2 = host.rt.roomOf('r2')
  assert.equal(r2.goal.status, 'active')
  const revTask = r2.goal.stages[0].tasks.find(item => item.botId === 'd')
  assert.match(revTask.note, /Member left the group/i)

  // 2) Clearing the admin auto-pauses the active goal with a notice and settles waiting roomReports.
  await host.rt.updateRoom('r2', { admin: null })
  assert.equal(r2.goal.status, 'paused')
  assert.ok(r2.log.some(line => line.reason === 'goal' && line.event === 'pause' && /no admin is assigned/i.test(line.text ?? '')))
  await settle(() => host.agentOf('a').calls.length === 1)
  assert.deepEqual(activeRoomReports(host, 'r2'), [])

  // Both goal-control('resume') and group_goal(action: 'resume') refuse while room.admin === null.
  const panelRefused = await host.call('goal-control', { roomId: 'r2', goalId: r2.goal.id, action: 'resume' })
  assert.equal(panelRefused.ok, false)
  assert.match(panelRefused.error.message, /no admin/i)
  assert.equal(r2.goal.status, 'paused')
  const toolRefused = await host.tool('group_goal', { group: 'Lab', action: 'resume' }, 'a')
  assert.match(toolRefused, /has no admin/i)
  assert.equal(r2.goal.status, 'paused')

  // 3) Re-assign admin, resume goal, then delete the admin Bot -> auto-pauses with "admin was deleted".
  await host.rt.updateRoom('r2', { admin: 'b' })
  await host.tool('group_goal', { action: 'resume' }, 'lb')
  assert.equal(r2.goal.status, 'active')
  await host.rt.deleteBot('b')
  assert.equal(r2.goal.status, 'paused')
  assert.ok(r2.log.some(line => line.reason === 'goal' && line.event === 'pause' && /admin was deleted/i.test(line.text ?? '')))
})

test('startup settleRoomReports marks a dormant active goal idle instead of deadlocking waiting reports', async (t) => {
  const lab = { id: 'r2', name: 'Lab', members: ['b', 'c'], mode: 'admin', admin: 'b', named: true, sessions: { b: 'lb', c: 'lc' }, log: [], seq: 0, seen: {} }
  const host = await start(t, {}, undefined, { r2: lab })
  const stages = [{ title: 'Ship', acceptance: 'done', tasks: [{ bot: 'Tester', task: 'verify' }] }]
  assert.match(await host.tool('group_goal', { action: 'start', title: 'Dormant Goal', objective: 'Ship', acceptance: 'done', stages }, 'lb'), /Started\./)

  // Simulate post-restart state: goal is active & not idle, zero running rounds/members/batches/relays,
  // and a tracking roomReport waits for settlement.
  host.rt.openRoomReportCall(host.rt.roomOf('r2'), {
    id: 'rep-dormant', botId: 'a', name: 'Chief', status: 'tracking', fromSeq: 1,
  })
  await host.rt.settleRoomReports(undefined, { startup: true })
  assert.equal(host.rt.roomOf('r2').goal.idle, true, 'dormant active goal must be marked idle on startup')
  await settle(() => host.agentOf('a').calls.length === 1)
  assert.deepEqual(activeRoomReports(host, 'r2'), [])
})

test('group_goal stop stops full room when called from outside target group, and stops other members/waiting slots/queues when called inside target group', async (t) => {
  // 1) Called by Main Bot from outside Ops -> stops the entire running round & queued relays.
  {
    const host = await start(t)
    await startGoal(host)
    const first = host.round('c-out', host.say('@Chief start'))
    await settle(() => host.agentOf('ga').calls.length === 1)
    host.begin('ga')
    host.emit('gb', 'turn/start', { turn: 1 })
    // Queue a pending post on r1 inbox to verify cancelRoomQueues withdraws it.
    host.agentOf('r1').inbox.nextTurn.push({
      id: 'queued-bot-post',
      source: { kind: 'bot', form: 'relay', role: 'post', exchangeId: 'ex-q1', roomId: 'r1' },
      content: [{ type: 'text', text: 'pending relay' }],
    })

    // Main Bot 'a' calls group_goal stop from its own chat ('a', NOT 'ga').
    const out = await host.tool('group_goal', { group: 'Ops', action: 'stop', reason: 'cancelled by main' }, 'a')
    assert.match(out, /Stopped\./)
    assert.equal(goal(host).status, 'stopped')
    assert.ok(host.agentOf('ga').cancelled.length >= 1, 'outside stop must cancel active in-group round speaker too')
    assert.ok(host.agentOf('gb').cancelled.length >= 1)
    assert.equal(host.agentOf('r1').inbox.nextTurn.some(m => m.id === 'queued-bot-post'), false, 'outside stop must withdraw pending bot relays')
    host.emit('ga', 'turn/end', { turn: 1, reason: { kind: 'aborted' } })
    await settle(() => first() !== undefined)
  }

  // 2) Called by Admin inside Ops -> cancels waiting slots, other members, and queued relays, while leaving Admin running.
  {
    const host = await start(t)
    await startGoal(host)
    // Open an ordered round where Chief speaks first and Writer/Tester sit in waiting slots.
    const first = host.round('c-in', host.say('everyone check in'))
    await settle(() => host.agentOf('ga').calls.length === 1)
    host.begin('ga')
    host.emit('gc', 'turn/start', { turn: 1 })
    host.agentOf('r1').inbox.nextTurn.push({
      id: 'queued-goal-nudge',
      source: { kind: 'bot', form: 'relay', role: 'goal', goal: 'nudge', exchangeId: 'ex-q2', roomId: 'r1' },
      content: [{ type: 'text', text: '[Goal check]' }],
    })

    const out = await host.tool('group_goal', { action: 'stop', reason: 'stopping from inside' }, 'ga')
    assert.match(out, /Stopped\./)
    assert.equal(host.agentOf('ga').cancelled.length, 0, 'in-group stop must keep caller turn running')
    assert.equal(host.agentOf('gc').cancelled.length, 1, 'in-group stop must cancel other running member')
    assert.equal(host.agentOf('r1').inbox.nextTurn.some(m => m.id === 'queued-goal-nudge'), false, 'in-group stop must withdraw pending goal relays')
    host.finish('ga', 'Stopped the goal.')
    await settle(() => first() !== undefined)
    // Waiting slots for Writer/Tester must have been cancelled rather than started after Chief finished.
    assert.equal(host.agentOf('gb').calls.length, 0, 'waiting slot for Writer must be cancelled')
    assert.equal(host.agentOf('gc').calls.length, 0, 'waiting slot for Tester must be cancelled')
  }
})

test('goalDrive marks goal idle and settles waiting roomReports when queueGoalRelay fails', async (t) => {
  const lab = { id: 'r2', name: 'Lab', members: ['b', 'c'], mode: 'admin', admin: 'b', named: true, sessions: { b: 'lb', c: 'lc' }, log: [], seq: 0, seen: {} }
  const host = await start(t, {}, undefined, { r2: lab })
  const stages = [{ title: 'Ship', acceptance: 'done', tasks: [{ bot: 'Tester', task: 'verify' }] }]
  assert.match(await host.tool('group_goal', { action: 'start', title: 'Relay Fail', objective: 'Ship', acceptance: 'done', stages }, 'lb'), /Started\./)

  host.rt.openRoomReportCall(host.rt.roomOf('r2'), {
    id: 'rep-fail-relay', botId: 'a', name: 'Chief', status: 'tracking', fromSeq: 1,
  })
  host.agentOf('r2').followup = () => { throw new Error('followup unavailable') }

  await host.rt.goalDrive(host.rt.roomOf('r2'), { stoppedOnly: false, slots: [{ id: 'b', worked: false }] })
  assert.equal(host.rt.roomOf('r2').goal.idle, true, 'failed goal check relay must mark goal idle instead of stranding reports')
  await settle(() => host.agentOf('a').calls.length === 1)
  assert.deepEqual(activeRoomReports(host, 'r2'), [])
})

test('R3 goal still waits for an accepted check when the relay flush fails', async (t) => {
  const host = await start(t)
  await startGoal(host)
  const room = host.rt.roomOf('r1')
  const flush = host.ctx.sessions.flush
  host.ctx.sessions.flush = async session => {
    if (session?.id === 'r1') throw new Error('check flush unavailable')
    return flush(session)
  }
  await host.rt.goalSettled(room)
  host.ctx.sessions.flush = flush
  await host.rt.goalSettled(room)
  assert.notEqual(goal(host).idle, true, 'the accepted check still has a reply outstanding')
  assert.equal(host.agentOf('r1').calls.filter(call => call.source?.goal === 'nudge').length, 1)
  await answerGoalCheck(host, 'accepted-before-flush-error', '[PASS]')
  assert.equal(goal(host).idle, true)
})

test('group_goal task supports task_id disambiguation and ledgerLines shows task ids only for duplicate-member tasks', async (t) => {
  const host = await start(t)
  const stages = [{
    title: 'Multi',
    acceptance: 'both done',
    tasks: [
      { bot: 'Writer', task: 'write part A' },
      { bot: 'Writer', task: 'write part B' },
      { bot: 'Tester', task: 'verify all' },
    ],
  }]
  const started = await host.tool('group_goal', { action: 'start', title: 'Disambiguate', objective: 'Two tasks for Writer', acceptance: 'both done', stages }, 'ga')
  const [t1, t2, t3] = goal(host).stages[0].tasks
  assert.match(started, new RegExp(`- Writer \\(${t1.id}\\): write part A`))
  assert.match(started, new RegExp(`- Writer \\(${t2.id}\\): write part B`))
  assert.match(started, /- Tester: verify all \[not started\]/, 'single-task member omits task id tag')

  // Updating task 2 by task_id leaves task 1 untouched.
  const updated = await host.tool('group_goal', { action: 'task', task_id: t2.id, status: 'done', note: 'part B complete' }, 'ga')
  assert.match(updated, new RegExp(`- Writer \\(${t2.id}\\): write part B \\[done\\] — part B complete`))
  assert.equal(goal(host).stages[0].tasks[0].status, 'pending')
  assert.equal(goal(host).stages[0].tasks[1].status, 'done')

  // Passing wrong bot with task_id is refused.
  const mismatch = await host.tool('group_goal', { action: 'task', task_id: t2.id, bot: 'Tester', status: 'working' }, 'ga')
  assert.match(mismatch, /does not belong to Tester/)
  assert.equal(t3.status, 'pending')
})

test('group_goal pass clears room progress stagnation so calling the same member in stage 2 does not false-pause', async (t) => {
  const host = await start(t)
  const stages = [
    { title: 'Stage 1', acceptance: 'draft done', tasks: [{ bot: 'Writer', task: 'draft' }] },
    { title: 'Stage 2', acceptance: 'final done', tasks: [{ bot: 'Writer', task: 'polish' }] },
  ]
  await startGoal(host, { stages })
  const r1 = host.rt.roomOf('r1')
  // Simulate stage 1 stagnation (3 identical no-progress checks on Chief -> Writer call).
  const opened = host.rt.openRoomCall(r1, 'a', [host.rt.botOf('b')])
  const callWorkId = opened.children[0].work.workId
  let check
  for (let i = 0; i < 3; i += 1) {
    check = host.rt.checkRoomProgressStagnation(r1, callWorkId, { callerId: 'a', calleeId: 'b', text: 'same output' })
  }
  assert.equal(check.paused, true)
  assert.equal(host.rt.coordDb.getWork(callWorkId).status, 'paused')

  // Passing stage 1 is real goal progression and must clear room stagnation / resume paused room works.
  await host.tool('group_goal', { action: 'pass', evidence: 'stage 1 verified' }, 'ga')
  assert.notEqual(host.rt.coordDb.getWork(callWorkId).status, 'paused')
  const fresh = host.rt.checkRoomProgressStagnation(r1, callWorkId, { callerId: 'a', calleeId: 'b', text: 'same output' })
  assert.equal(fresh.paused, false)
  assert.equal(fresh.count, 1)
})

test('a goal that parks itself tells the Main Bot instead of going quiet', async (t) => {
  const host = await start(t)
  await startGoal(host)
  const first = host.round('c1', host.say('@Chief go'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  host.finish('ga', 'on it')
  await settle(() => first() !== undefined)
  // No progress on either check: the goal parks. Nobody else in the room is told that
  // the stage is now waiting on an admin who may not have seen it.
  const one = host.round('c2', host.takeGoal())
  await settle(() => host.agentOf('ga').calls.length === 2)
  host.begin('ga')
  host.finish('ga', 'waiting')
  await settle(() => one() !== undefined)
  const two = host.round('c3', host.takeGoal())
  await settle(() => host.agentOf('ga').calls.length === 3)
  host.begin('ga')
  host.finish('ga', 'still waiting')
  await settle(() => two() !== undefined)
  assert.equal(goal(host).idle, true, 'the goal parked')
  // The Main Bot owns the user-facing outcome; a parked goal is exactly the state that
  // needs a second pair of eyes, so it must be told.
  await settle(() => host.agentOf('a').calls.some(call => String(call.content?.[0]?.text ?? '').includes('parked') || String(call.content?.[0]?.text ?? '').includes('waiting on')))
  const told = host.agentOf('a').calls.filter(call => String(call.content?.[0]?.text ?? '').includes('Ship it'))
  assert.ok(told.length > 0, 'the Main Bot hears that the goal parked')
})

test('a parked goal is reported to the Main Bot exactly once', async (t) => {
  const host = await start(t)
  await startGoal(host)
  const first = host.round('c1', host.say('@Chief go'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  host.finish('ga', 'on it')
  await settle(() => first() !== undefined)
  const one = host.round('c2', host.takeGoal())
  await settle(() => host.agentOf('ga').calls.length === 2)
  host.begin('ga')
  host.finish('ga', 'waiting')
  await settle(() => one() !== undefined)
  const two = host.round('c3', host.takeGoal())
  await settle(() => host.agentOf('ga').calls.length === 3)
  host.begin('ga')
  host.finish('ga', 'still waiting')
  await settle(() => two() !== undefined)
  assert.equal(goal(host).idle, true)
  const reported = () => host.agentOf('a').calls.filter(call => String(call.content?.[0]?.text ?? '').includes('is parked, not finished')).length
  await settle(() => reported() === 1)
  assert.equal(reported(), 1, 'the park is reported once')
  // The idle guard is what makes this idempotent: a second drive on a parked goal returns
  // before it reaches the budget branch again.
  await host.rt.goalSettled(host.rt.roomOf('r1'))
  await host.rt.goalSettled(host.rt.roomOf('r1'))
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(reported(), 1, 'driving a parked goal again does not report it twice')
})

test('a goal parked after every stage passed tells the Main Bot to complete it, not to pass', async (t) => {
  const host = await start(t)
  await startGoal(host)
  // Both stages pass, so goal.current is now stages.length and there is no stage to name.
  // Parking here means the admin never finished the final acceptance.
  await host.tool('group_goal', { action: 'pass', evidence: 'stage 1 ok' }, 'ga')
  await host.tool('group_goal', { action: 'pass', evidence: 'stage 2 ok' }, 'ga')
  assert.equal(goal(host).current, 2)
  const first = host.round('c1', host.say('@Chief go'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  host.finish('ga', 'on it')
  await settle(() => first() !== undefined)
  const one = host.round('c2', host.takeGoal())
  await settle(() => host.agentOf('ga').calls.length === 2)
  host.begin('ga')
  host.finish('ga', 'waiting')
  await settle(() => one() !== undefined)
  const two = host.round('c3', host.takeGoal())
  await settle(() => host.agentOf('ga').calls.length === 3)
  host.begin('ga')
  host.finish('ga', 'still waiting')
  await settle(() => two() !== undefined)
  assert.equal(goal(host).idle, true, 'the goal parked')
  const parked = () => host.agentOf('a').calls
    .map(call => String(call.content?.[0]?.text ?? ''))
    .filter(text => text.includes('is parked, not finished'))
  await settle(() => parked().length > 0)
  const text = parked()[0] ?? ''
  assert.ok(text.length > 0, 'the Main Bot hears about the park')
  // No stage is current, so naming "stage 3" with an empty title would point the Main Bot
  // at a stage that does not exist, and 'pass' would be refused by passGoal.
  assert.doesNotMatch(text, /stage 3/, 'no out-of-range stage number')
  assert.doesNotMatch(text, /pass it with the evidence/, 'does not tell the Main Bot to pass')
  assert.match(text, /every stage passed/i, 'says that every stage has passed')
  assert.match(text, /complete/, 'points at the complete action')
})




test('a park resumed while its save is in flight is not reported as parked', async (t) => {
  const host = await start(t)
  await startGoal(host)
  const room = host.rt.roomOf('r1')
  // Drive the goal to the budget without going through rounds: park it once, then call
  // goalDrive directly with the budget already spent.
  room.goal.nudges = 2
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  t.after(release.resolve)
  const realSave = host.rt.save
  let heldOnce = false
  host.rt.save = async (...args) => {
    if (!heldOnce) {
      heldOnce = true
      entered.resolve()
      await release.promise
    }
    return realSave.apply(host.rt, args)
  }
  const drive = host.rt.goalDrive(room, { stoppedOnly: false, slots: [{ id: '', worked: false }] })
  await entered.promise
  assert.equal(room.goal.idle, true)
  // While the park's save is held, the user speaks: goalUserMessage is what clears idle in
  // the real host. The report must not go out describing a park that no longer holds.
  host.rt.goalUserMessage('r1')
  release.resolve()
  await drive
  host.rt.save = realSave
  await new Promise(resolve => setTimeout(resolve, 150))
  const parks = host.agentOf('a').calls
    .map(call => String(call.content?.[0]?.text ?? ''))
    .filter(text => text.includes('is parked, not finished'))
  assert.equal(parks.length, 0, 'a resumed goal must not be reported as parked')
})

for (const kind of ['nudge', 'resume']) {
  test(`#3456 discarded ${kind} wakes once, then parks on repeated loss`, async (t) => {
    const host = await start(t)
    await startGoal(host)
    const room = host.rt.roomOf('r1')
    const agent = host.agentOf('r1')
    if (kind === 'resume') {
      for (const action of ['pause', 'resume']) {
        assert.equal((await host.call('goal-control', { roomId: room.id, goalId: room.goal.id, action })).ok, true)
      }
    } else await host.rt.goalSettled(room)
    const discard = (message) => {
      assert.equal(agent.inbox.remove(message.id), true)
      host.ctx.emit('agent/inbox/discarded', { agent, message })
    }
    const first = agent.calls[0]
    assert.equal(first.source.goal, kind)
    discard(first)
    await settle(() => agent.calls.length === 2, 1000)
    assert.equal(agent.calls[1].source.goal, 'nudge')
    assert.equal(room.goal.nudges, 1)
    if (kind === 'nudge') host.emit('gb', 'turn/start', { turn: 1 })
    const warnings = []
    host.rt.warn = message => warnings.push(message)
    discard(agent.calls[1])
    if (kind === 'nudge') {
      await new Promise(resolve => setImmediate(resolve))
      assert.notEqual(room.goal.idle, true, 'even repeated loss must wait for active members')
      host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    }
    await settle(() => goal(host).idle === true, 1000)
    assert.equal(agent.calls.length, 2)
    assert.equal(host.rt.goalCheckPending(room, room.goal.id), false)
    await settle(() => host.agentOf('a').calls.length === 1, 1000)
    assert.match(text(host.agentOf('a').calls[0]), /parked/)
    assert.ok(warnings.some(message => /discard/i.test(message)))
  })
}

for (const active of ['gc', 'gb', 'round']) {
  test(`#3456 closes a cancelled call's empty caller after ${active} ends`, async (t) => {
    const host = await start(t)
    await startGoal(host)
    const { rt } = host
    const room = rt.roomOf('r1')
    let round
    if (active === 'round') {
      round = host.round('busy-round', host.say('@Chief proceed'))
      await settle(() => host.agentOf('ga').calls.length === 1)
      host.begin('ga')
    } else host.emit(active, 'turn/start', { turn: 1 })
    const call = rt.openRoomCall(room, 'c', [rt.botOf('b')])
    const work = call.children[0].work
    const parentId = work.parentWorkId ?? work.meta.parentWorkId
    assert.ok(rt.coordDb.getWork(parentId))
    await rt.goalSettled(room)
    rt.coordDb.stopWork(work.workId, { reason: 'cancelled' })
    await loopTurn()
    assert.equal(host.takeGoal(), undefined)
    if (round) {
      host.finish('ga', 'Waiting on the group')
      await settle(() => round() !== undefined)
    } else host.emit(active, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    await settle(() => rt.coordDb.getWork(parentId).status === 'stopped', 1000)
    await settle(() => host.agentOf('r1').calls.length > 0, 1000)
    assert.equal(host.takeGoal()?.source.goal, 'nudge')
    assert.equal(host.takeGoal(), undefined)
  })
}

test('#3456 detached helper stays busy until its own job settles', async (t) => {
  const job = { id: 'build', owner: 'child', status: 'running' }
  const host = await start(t, {}, { jobs: { list: id => id === job.owner ? [job] : [] } })
  await startGoal(host)
  const { rt } = host
  const room = rt.roomOf('r1')
  const descendants = rt.descendantSubagentIds
  rt.descendantSubagentIds = id => id === 'gb' ? [job.owner] : descendants(id)
  await rt.goalSettled(room)
  assert.equal(host.takeGoal(), undefined)
  rt.descendantSubagentIds = descendants
  await rt.goalSettled(room, { deferredOnly: true })
  assert.equal(host.takeGoal(), undefined, 'a detached helper still has a running job')
  job.status = 'completed'
  await rt.goalJobSettled(job.owner)
  assert.equal(host.takeGoal()?.source.goal, 'nudge')
})

test('#3456 settlement before a check starts cannot overtake PASS during flush', async (t) => {
  const host = await start(t)
  await startGoal(host)
  const room = host.rt.roomOf('r1')
  const release = Promise.withResolvers()
  t.after(release.resolve)
  const flush = host.ctx.sessions.flush
  host.ctx.sessions.flush = session => session.id === 'r1' ? release.promise : flush(session)
  const sending = host.rt.goalSettled(room)
  await settle(() => host.agentOf('r1').calls.length === 1)
  const settling = host.rt.goalSettled(room)
  const result = host.round('pre-round-flush', host.takeGoal())
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.rt.roomProgress.size === 0)
  release.resolve()
  await Promise.all([sending, settling])
  await settle(() => result() !== undefined)
  assert.equal(room.goal.idle, true)
  assert.equal(host.takeGoal(), undefined)
})

test('#3456 room relay handoff turn ends a switch deferral', async (t) => {
  const host = await start(t, { sessionId: 'relay-part' })
  await startGoal(host)
  const { rt } = host
  const room = rt.roomOf('r1')
  const switches = rt.switchJobs
  rt.switchJobs = () => [{ roomId: room.id }]
  await rt.goalSettled(room)
  rt.switchJobs = switches
  const agent = host.agentOf(room.sessionId)
  assert.equal(agent.calls.length, 0)
  host.emit(room.sessionId, 'turn/start', { turn: 1 })
  host.emit(room.sessionId, 'user/message', { source: { kind: SOURCE_KIND, role: 'handoff' }, content: [] })
  host.emit(room.sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settle(() => agent.calls.length === 1, 1000)
  assert.equal(agent.calls[0].source.goal, 'nudge')
})

test('#3456 busy PASS saves its refund before another room save', async (t) => {
  const host = await start(t)
  await startGoal(host)
  const room = host.rt.roomOf('r1')
  room.goal.nudges = 1
  await host.rt.save()
  const revision = room.goal.revision
  host.emit('gb', 'turn/start', { turn: 1 })
  await host.rt.goalDrive(room, { goalNudge: true, slots: [{ id: 'a', status: 'passed' }] })
  assert.equal(goal(host).nudges, 0)
  assert.equal(goal(host).revision, revision + 1)
})

test('#3456 an old check cannot refund a newer attempt after pause and resume', async (t) => {
  const host = await start(t)
  await startGoal(host)
  const room = host.rt.roomOf('r1')
  await host.rt.goalSettled(room)
  const old = host.agentOf('r1').calls[0]
  for (const action of ['pause', 'resume']) {
    assert.equal((await host.call('goal-control', { roomId: room.id, goalId: room.goal.id, action })).ok, true)
  }
  room.goal.nudges = 1
  const revision = room.goal.revision
  host.rt.roomRelayDiscarded(old.source, 'r1')
  assert.equal(room.goal.nudges, 1)
  assert.equal(room.goal.revision, revision)
})

test('#3456 task edits do not invalidate the outstanding check refund', async (t) => {
  const host = await start(t)
  await startGoal(host)
  const room = host.rt.roomOf('r1')
  await host.rt.goalSettled(room)
  const check = host.takeGoal()
  await host.tool('group_goal', { action: 'task', bot: 'Writer', status: 'working' }, 'ga')
  assert.equal(room.goal.nudges, 1)
  host.rt.roomRelayDiscarded(check.source, 'r1')
  assert.equal(room.goal.nudges, 0)
  await settle(() => host.agentOf('r1').calls.length === 1, 1000)
  assert.equal(host.takeGoal().source.goal, 'nudge')
})

const passedGoalCheck = { goalNudge: true, slots: [{ id: 'a', status: 'passed' }] }

for (const pass of [true, false]) {
  test(`R4 settles an open report after ${pass ? 'PASS' : 'the last job ends at the nudge limit'}`, async t => {
    const job = { id: 'last', owner: 'gb', status: 'running' }
    const host = await start(t, {}, { jobs: { list: id => id === job.owner ? [job] : [] } })
    await startGoal(host)
    const { rt } = host
    const room = rt.roomOf('r1')
    rt.openRoomReportCall(room, { id: 'park', botId: 'a', name: 'Chief', status: 'tracking', fromSeq: 1 })
    room.goal.nudges = GOAL_IDLE_NUDGES
    if (!pass) await rt.goalSettled(room)
    assert.equal(activeRoomReports(host, room.id).length, 1)
    job.status = 'completed'
    const parking = pass ? rt.goalDrive(room, passedGoalCheck) : rt.goalJobSettled(job.owner)
    await rt.settleRoomReports(room.id)
    await parking
    assert.equal(room.goal.idle, true)
    await settle(() => activeRoomReports(host, room.id).length === 0, 1000)
    await settle(() => host.agentOf('a').calls.length === 1, 1000)
    assert.notEqual(host.agentOf('a').calls[0].source.note, 'goal parked')
  })
}

test('R4 PASS waits for a member post queued behind a closing round', async t => {
  const host = await start(t)
  await startGoal(host)
  const { rt } = host
  const room = rt.roomOf('r1')
  rt.roomProgress.set('closing', { roomId: room.id, closed: true, slots: [], started: [], abort: new AbortController(), nudge() {} })
  rt.roomInbox.set(room.id, [{ botId: 'b', text: '@Chief review', route: { kind: 'invite', to: ['a'] } }])
  await host.tool('group_relay', {}, room.id, { callId: 'joined' })
  rt.roomProgress.delete('closing')
  assert.equal(rt.roomInbox.get(room.id)?.length ?? 0, 0)
  await rt.goalDrive(room, passedGoalCheck)
  assert.notEqual(room.goal.idle, true)
  assert.equal(host.takeGoal(), undefined)
})

test('R4 PASS waits for a late reply and resumes after it leaves', async t => {
  const host = await start(t)
  await startGoal(host)
  const { rt } = host
  const room = rt.roomOf('r1')
  const checking = rt.goalDrive(room, passedGoalCheck)
  const replying = rt.lateRoomReply('gb', { roomId: room.id }, '[PASS]')
  await Promise.all([checking, replying])
  assert.notEqual(room.goal.idle, true)
  await settle(() => host.agentOf('r1').calls.length === 1, 1000)
  assert.equal(host.takeGoal().source.goal, 'nudge')
})

test('R4 a silent member stop leaves the goal awake', async t => {
  const host = await start(t)
  await startGoal(host)
  await host.rt.stopMemberWork('r1', 'b', { wake: false })
  assert.notEqual(host.rt.roomOf('r1').goal.idle, true)
  assert.equal(host.takeGoal(), undefined)
})

test('R4 a scoped member stop spares a turn started after its snapshot', async t => {
  const host = await start(t)
  const scope = {
    sessionId: 'gb', entrySessionTurnSeq: 0, entryRoomRoundSeq: 0,
    childIds: new Set(), workIds: new Set(), jobIds: new Set(), approvalIds: new Set(), secretRequestIds: new Set(),
  }
  host.emit('gb', 'turn/start', { turn: 1 })
  await host.rt.stopMemberWork('r1', 'b', { scope })
  assert.deepEqual(host.agentOf('gb').cancelled, [])
})

test('R4 a call settled during member cleanup still drives the active goal', async t => {
  const host = await start(t)
  await startGoal(host)
  const { rt } = host
  const room = rt.roomOf('r1')
  const { work } = rt.openRoomCall(room, 'a', [rt.botOf('b')]).children[0]
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  t.after(release.resolve)
  rt.stopSubagents = () => { entered.resolve(); return release.promise }
  const stopping = rt.stopMemberWork(room.id, 'c', { settleGoal: true })
  await entered.promise
  await rt.lateRoomReply('gb', { roomId: room.id, workId: work.workId, exchangeId: 'stopping' }, '[PASS]')
  assert.equal(rt.coordDb.getWork(work.workId).status, 'stopped')
  assert.equal(host.takeGoal(), undefined)
  release.resolve()
  await stopping
  await settle(() => host.agentOf('r1').calls.length === 1, 1000)
  assert.equal(host.takeGoal().source.goal, 'nudge')
})

test('R4 a suppressed turn releases a cancelled call’s empty parent', async t => {
  const host = await start(t)
  await startGoal(host)
  const { rt } = host
  const room = rt.roomOf('r1')
  host.emit('gc', 'turn/start', { turn: 1 })
  const { parentWork, children } = rt.openRoomCall(room, 'c', [rt.botOf('b')])
  await rt.goalSettled(room)
  rt.coordDb.stopWork(children[0].work.workId, { reason: 'cancelled' })
  await loopTurn()
  assert.notEqual(rt.coordDb.getWork(parentWork.workId).status, 'stopped')
  rt.live.get('gc').suppressedSubagent = true
  host.emit('gc', 'turn/end', { turn: 1, reason: { kind: 'aborted' } })
  await settle(() => rt.coordDb.getWork(parentWork.workId).status === 'stopped', 1000)
  await settle(() => host.agentOf('r1').calls.length === 1, 1000)
})

test('R4 busy PASS refunds a check before its sender finishes flushing', async t => {
  const job = { id: 'build', owner: 'gb', status: 'completed' }
  const host = await start(t, {}, { jobs: { list: id => id === job.owner ? [job] : [] } })
  await startGoal(host)
  const { rt } = host
  const room = rt.roomOf('r1')
  const release = Promise.withResolvers()
  t.after(release.resolve)
  host.ctx.sessions.flush = async session => { if (session.id === room.id) await release.promise }
  const sending = rt.goalSettled(room)
  await settle(() => host.agentOf(room.id).calls.length === 1)
  const check = host.round('working-during-flush', host.takeGoal())
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  job.status = 'running'
  host.finish('ga', '[PASS]')
  await settle(() => rt.roomProgress.size === 0)
  await loopTurn()
  job.status = 'completed'
  const settled = rt.goalJobSettled(job.owner)
  release.resolve()
  await Promise.all([sending, settled])
  await settle(() => check() !== undefined)
  assert.notEqual(room.goal.idle, true)
  await settle(() => host.agentOf(room.id).calls.length === 1, 1000)
  assert.equal(room.goal.nudges, 1)
})

test('R4 user input supersedes a pending discard recovery', async t => {
  const host = await start(t)
  await startGoal(host)
  const { rt } = host
  const room = rt.roomOf('r1')
  await rt.goalSettled(room)
  rt.roomRelayDiscarded(host.takeGoal().source, room.id)
  rt.goalUserMessage(room.id)
  await new Promise(resolve => setImmediate(resolve))
  await rt.goalSettled(room, { deferredOnly: true })
  assert.equal(room.goal.nudges, 0)
  assert.equal(host.takeGoal(), undefined)
})

test('R4 a switch without a successor wake releases an empty caller', async t => {
  const host = await start(t)
  await startGoal(host)
  const { rt } = host
  const room = rt.roomOf('r1')
  const release = Promise.withResolvers()
  t.after(release.resolve)
  Object.assign(host.agentOf('gc'), {
    id: 'gc', status: 'idle', whenIdle: () => release.promise,
    runMaintenance: async () => { throw new Error('maintenance unavailable before commit') },
  })
  rt.botOf('c').failures = { gc: { code: 'CONTEXT_WINDOW_EXCEEDED' } }
  const switching = host.call('new-part', { botId: 'c', sessionId: 'gc' })
  await settle(() => rt.isSwitchingPart('gc'), 2000)
  host.emit('gc', 'turn/start', { turn: 1 })
  const { parentWork, children } = rt.openRoomCall(room, 'c', [rt.botOf('b')])
  await rt.goalSettled(room)
  rt.coordDb.stopWork(children[0].work.workId, { reason: 'cancelled' })
  await loopTurn()
  assert.notEqual(rt.coordDb.getWork(parentWork.workId).status, 'stopped')
  // The switch owns this exit. No normal turn or rollback wake follows.
  rt.live.get('gc').switched = true
  host.emit('gc', 'turn/end', { turn: 1, reason: { kind: 'aborted' } })
  release.resolve()
  assert.equal((await switching).ok, false)
  await settle(() => rt.coordDb.getWork(parentWork.workId).status === 'stopped', 1000)
  await settle(() => host.agentOf(room.id).calls.length === 1, 1000)
})

for (const step of ['save', 'resolveAgent']) {
  for (const event of ['user message', 'new round']) {
    test(`R5 a ${event} during ${step} prevents a stale goal check`, async t => {
      const host = await start(t)
      await startGoal(host)
      const { rt } = host
      const room = rt.roomOf('r1')
      const registered = []
      const register = rt.noteRoomRelayQueued
      rt.noteRoomRelayQueued = (...args) => {
        registered.push(args[1])
        return register(...args)
      }
      const entered = Promise.withResolvers()
      const release = Promise.withResolvers()
      const original = rt[step]
      rt[step] = async (...args) => {
        rt[step] = original
        entered.resolve()
        await release.promise
        return original(...args)
      }
      const sending = rt.goalSettled(room)
      try {
        await Promise.race([entered.promise, sending])
        assert.equal(room.goal.nudges, 1)
        if (event === 'user message') rt.goalUserMessage(room.id)
        else rt.roomProgress.set('new', { roomId: room.id, slots: [] })
      } finally {
        release.resolve()
        await sending
        rt.roomProgress.delete('new')
      }
      assert.equal(host.takeGoal(), undefined)
      assert.equal(registered.length, step === 'save' && event === 'user message' ? 0 : 1)
      assert.equal(rt.goalCheckPending(room, room.goal.id), false)
      assert.equal(room.goal.nudges, 0)
      await rt.goalSettled(room, { deferredOnly: true })
      assert.equal(host.takeGoal()?.source.goal, event === 'new round' ? 'nudge' : undefined)
      assert.equal(host.takeGoal(), undefined)
    })
  }
}

for (const archived of [false, true]) {
  test(`R5 resume follows a part switch when the old lookup ${archived ? 'rejects' : 'succeeds'}`, async t => {
    const host = await start(t, { sessionId: 's0' })
    await startGoal(host)
    const { rt } = host
    const room = rt.roomOf('r1')
    const control = action => rt.goalControl(room.id, { action, goalId: room.goal.id })
    await control('pause')
    const resolveAgent = rt.resolveAgent
    rt.resolveAgent = async id => {
      if (id === 's0') {
        room.parts = [{ sessionId: id, endedAt: 1 }]
        room.sessionId = 's1'
        await rt.save()
        if (archived) throw new Error('Previous part was archived')
      }
      return resolveAgent(id)
    }
    await control('resume')
    assert.deepEqual(host.agentOf('s0').calls, [])
    assert.deepEqual(host.agentOf('s1').calls.map(m => m.source.goal), ['resume'])
  })
}

test('R5 a job mounted after startup releases a deferred check without opening the jobs panel', async t => {
  const services = {}
  const mounts = []
  const host = await start(t, {}, services, {}, (names, mount) => {
    if (Array.isArray(names) && names.includes('jobs')) mounts.push(mount)
  })
  await startGoal(host)
  const { rt } = host
  const room = rt.roomOf('r1')
  const job = { id: 'late', owner: 'gb', status: 'running' }
  const listeners = new Set()
  services.jobs = {
    list: id => id === job.owner ? [job] : [],
    events: { subscribe: (_filter, listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    } },
  }
  for (const mount of mounts) mount({ jobs: services.jobs, effect: host.ctx.effect })
  assert.deepEqual(rt.runningJobs(job.owner), [job])
  await rt.goalSettled(room)
  await rt.goalSettled(room)
  assert.equal(host.takeGoal(), undefined)
  job.status = 'completed'
  for (const listener of listeners) listener({ type: 'settled', job })
  assert.equal(listeners.size, 1)
  await settle(() => host.agentOf('r1').calls.length === 1, 2000)
  assert.equal(host.takeGoal().source.goal, 'nudge')
})

test('R5 a silent stop does not replay a call settlement into an active goal', async t => {
  const host = await start(t)
  await startGoal(host)
  const { rt } = host
  const room = rt.roomOf('r1')
  const { work } = rt.openRoomCall(room, 'a', [rt.botOf('b')]).children[0]
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  rt.stopSubagents = () => { entered.resolve(); return release.promise }
  const stopping = rt.stopMemberWork(room.id, 'c', { settleGoal: false, wake: false })
  try {
    await Promise.race([entered.promise, stopping])
    await rt.lateRoomReply('gb', { roomId: room.id, workId: work.workId, exchangeId: 'silent' }, '[PASS]')
    assert.equal(rt.coordDb.getWork(work.workId).status, 'stopped')
    assert.equal(host.takeGoal(), undefined)
  } finally {
    release.resolve()
    await stopping
  }
  await rt.save()
  await loopTurn()
  assert.equal(room.goal.nudges, 0)
  assert.notEqual(room.goal.idle, true)
  assert.equal(host.takeGoal(), undefined)
})

test('R5 stopped goal relays in later posts no longer keep a room busy', () => {
  const posts = ['nudge', 'resume'].map(goal => ({ goal, exchangeId: goal }))
  const rt = { roomOf: () => undefined, roomInbox: new Map() }
  const reports = createRoomReports(rt, {
    laterPostsOf: () => posts, runningRound: () => undefined, isFinalizing: () => false,
  })
  for (const post of posts) reports.noteRoomRelayQueued('r1', post.exchangeId)
  assert.equal(rt.roomHasPendingPosts('r1'), true)
  reports.stopRoomReports('r1')
  assert.ok(posts.every(reports.isStoppedRelay))
  assert.equal(rt.roomHasPendingPosts('r1'), false)
  assert.equal(reports.hasRoomPendingWork({ id: 'r1' }), false)
  posts.push({ botId: 'b' })
  assert.equal(rt.roomHasPendingPosts('r1'), true)
})

test('R5 task-only progress during save keeps the pending goal check', async t => {
  const host = await start(t)
  await startGoal(host)
  const { rt } = host
  const room = rt.roomOf('r1')
  const save = rt.save
  rt.save = async (...args) => {
    rt.save = save
    const revision = room.goal.revision
    await host.tool('group_goal', { action: 'task', bot: 'Writer', status: 'working' }, 'ga')
    assert.ok(room.goal.revision > revision)
    return save(...args)
  }
  await rt.goalSettled(room)
  assert.equal(host.takeGoal()?.source.goal, 'nudge')
  assert.equal(host.takeGoal(), undefined)
  assert.equal(room.goal.nudges, 1)
})

test('R5 user input while resolving a resume supersedes the queued relay', async t => {
  const host = await start(t)
  await startGoal(host)
  const { rt } = host
  const room = rt.roomOf('r1')
  const control = action => rt.goalControl(room.id, { action, goalId: room.goal.id })
  await control('pause')
  const resolveAgent = rt.resolveAgent
  rt.resolveAgent = async id => {
    rt.goalUserMessage(room.id)
    return resolveAgent(id)
  }
  await control('resume')
  assert.equal(host.takeGoal(), undefined)
  assert.equal(rt.roomHasLiveWork(room.id), false)
})

test('R5 late replies exclude the current session but release the goal only after all replies finish', async () => {
  const room = { id: 'r1' }
  const rt = { roomInbox: new Map() }
  const reports = createRoomReports(rt, {
    laterPostsOf: () => [], runningRound: () => undefined, isFinalizing: () => false,
  })
  const busy = () => reports.hasRoomPendingWork(room, { excludeSessionId: 'ga' })
  reports.enterLate(room.id, 'ga')
  const pending = rt.roomLateReplies(room.id)
  let released = false
  void pending.then(() => { released = true })
  assert.equal(busy(), false)
  reports.enterLate(room.id, 'gb')
  reports.enterLate(room.id, 'gb')
  reports.leaveLate(room.id, 'gb')
  assert.equal(busy(), true)
  reports.leaveLate(room.id, 'gb')
  assert.equal(busy(), false)
  await Promise.resolve()
  assert.equal(released, false)
  reports.leaveLate(room.id, 'ga')
  await pending
  assert.equal(released, true)
  assert.equal(rt.roomLateReplies(room.id), undefined)
})

test('#3456 queued late post defers a goal check until its relay runs', async t => {
  const host = await start(t)
  await startGoal(host)
  const { rt } = host
  const room = rt.roomOf('r1')
  room.goal.nudges = 2
  await rt.save()
  const gate = Promise.withResolvers()
  t.after(gate.resolve)
  const flush = host.ctx.sessions.flush
  let held = false
  host.ctx.sessions.flush = async session => {
    if (session.id === 'r1' && !held) { held = true; await gate.promise }
    return flush(session)
  }
  const replying = rt.lateRoomReply('gb', { roomId: room.id }, 'Writer finished')
  await settle(() => held, 1000)
  await rt.goalDrive(room, passedGoalCheck)
  assert.equal(room.goal.nudges, 1)
  assert.notEqual(room.goal.idle, true)
  assert.equal(host.takeGoal(), undefined)
  gate.resolve()
  await replying
  await rt.goalSettled(room, { deferredOnly: true })
  assert.equal(host.takeGoal(), undefined, 'the queued member post is not bypassed')
  assert.notEqual(room.goal.idle, true)
  assert.equal(room.goal.nudges, 1)
  const post = host.takePost()
  assert.equal(post.source.role, 'post')
  const round = host.round('late-post-round', post)
  await settle(() => round() !== undefined)
  await settle(() => host.agentOf('r1').calls.length === 1, 1000)
  assert.equal(host.takeGoal()?.source.goal, 'nudge')
  assert.equal(room.goal.idle, undefined)
})

test('#3456 queued resume relay defers a goal check until its round runs', async t => {
  const host = await start(t)
  await startGoal(host)
  const { rt } = host
  const room = rt.roomOf('r1')
  const control = action => rt.goalControl(room.id, { action, goalId: room.goal.id })
  await control('pause')
  await control('resume')
  room.goal.nudges = 1
  await rt.save()
  const resumed = host.takeGoal()
  assert.equal(resumed.source.goal, 'resume')
  await rt.goalSettled(room)
  assert.equal(host.takeGoal(), undefined, 'queued resume relay is not bypassed by a nudge')
  assert.equal(room.goal.nudges, 1)
  const round = host.round('resume-relay-round', resumed)
  await settle(() => host.agentOf('ga').calls.length === 1, 1000)
  host.begin('ga')
  host.finish('ga', 'back on it')
  await settle(() => round() !== undefined)
  await settle(() => host.agentOf('r1').calls.length === 1, 1000)
  assert.equal(host.takeGoal()?.source.goal, 'nudge')
})

test('#3456 discarding a queued member relay wakes the deferred goal check', async t => {
  const host = await start(t)
  await startGoal(host)
  const { rt } = host
  const room = rt.roomOf('r1')
  await rt.postToRoom(room, rt.botOf('b'), 'Writer update', { late: true, route: roomVisible() })
  await rt.goalSettled(room)
  assert.equal(host.takeGoal(), undefined, 'the member relay is still queued')
  const queued = host.takePost()
  assert.equal(queued.source.role, 'post')
  rt.roomRelayDiscarded(queued.source, room.id)
  await settle(() => host.agentOf('r1').calls.length === 1, 1000)
  assert.equal(host.takeGoal()?.source.goal, 'nudge')
})

test('#3456 withdrawing a queued member relay wakes the deferred goal check', async t => {
  const host = await start(t)
  await startGoal(host)
  const { rt } = host
  const room = rt.roomOf('r1')
  const flush = host.ctx.sessions.flush
  const gate = Promise.withResolvers()
  let held = false
  host.ctx.sessions.flush = async session => {
    if (session.id === 'r1' && !held) { held = true; await gate.promise }
    return flush(session)
  }
  const posting = rt.postToRoom(room, rt.botOf('b'), 'Writer update', { late: true, route: roomVisible() })
  await settle(() => held, 1000)
  await rt.goalSettled(room)
  assert.equal(host.takeGoal(), undefined)
  host.agentOf('r1').calls.length = 0
  host.ctx.sessions.flush = flush
  gate.reject(new Error('flush failed'))
  await assert.rejects(posting, /flush failed/)
  await settle(() => host.agentOf('r1').calls.some(call => call.source?.goal === 'nudge'), 1000)
  assert.equal(host.takeGoal()?.source.goal, 'nudge')
})

test('#3457 R8 a goal check that settles while resume saves cannot replace the resume relay', async t => {
  const host = await start(t)
  await startGoal(host)
  const { rt } = host
  const room = rt.roomOf('r1')
  const control = action => rt.goalControl(room.id, { action, goalId: room.goal.id })
  await control('pause')

  const saveEntered = Promise.withResolvers()
  const releaseSave = Promise.withResolvers()
  const driveEntered = Promise.withResolvers()
  const releaseDrive = Promise.withResolvers()
  t.after(() => { releaseSave.resolve(); releaseDrive.resolve() })
  const realSave = rt.save
  let saves = 0
  rt.save = async (...args) => {
    saves += 1
    if (saves === 1) { saveEntered.resolve(); await releaseSave.promise }
    else if (saves === 2) { driveEntered.resolve(); await releaseDrive.promise }
    return realSave.apply(rt, args)
  }

  // Hold the resume's agent lookup so the competing check can register its relay
  // before the resume relay reaches its canSend() check.
  const resolveGate = Promise.withResolvers()
  const realResolveAgent = rt.resolveAgent
  let resolves = 0
  rt.resolveAgent = async id => {
    resolves += 1
    if (resolves === 1) await resolveGate.promise
    return realResolveAgent(id)
  }

  const resuming = control('resume')
  await saveEntered.promise
  // A finishing member turn settles the goal while goalControl('resume') awaits its save.
  const settling = rt.goalSettled(room)
  await Promise.race([driveEntered.promise, new Promise(resolve => setTimeout(resolve, 100))])
  const driveHeld = saves >= 2
  releaseSave.resolve()
  await settle(() => rt.hasQueuedRoomRelay(room.id), 1000)
  if (driveHeld) {
    releaseDrive.resolve()
    await settle(() => resolves >= 2, 1000)
  }
  resolveGate.resolve()
  await Promise.all([resuming, settling])
  rt.save = realSave
  rt.resolveAgent = realResolveAgent

  const resumed = host.takeGoal()
  assert.equal(resumed?.source.goal, 'resume', 'the resume relay owns the next wake')
  assert.equal(text(resumed), '[Goal resumed]')
  assert.equal(room.goal.nudges, 0, 'the deferred check did not spend an attempt')
})
