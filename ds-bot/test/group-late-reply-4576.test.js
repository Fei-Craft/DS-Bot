import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { afterRound } from './relay-rows.js'
import { fakeContext } from './fake-ctx.js'
import { createRuntime } from '../index.js'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import { HANDOFF_ACK, ROOM_WORK_GRACE_MS, SOURCE_KIND, STEER_CUT } from '../src/host/constants.js'

const settle = async (check, ms = 3000, label = 'condition') => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error(`settle timed out: ${label}`)
    await new Promise(resolve => setImmediate(resolve))
  }
}

const seedTeam = (room = {}, bots = {}, extra = {}) => ({
  version: 1,
  mainBotIds: ['a'],
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1, ...bots.a },
    b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2, ...bots.b },
    c: { id: 'c', name: 'Tester', role: 'Test', sessionId: 'c', createdAt: 3, ...bots.c },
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
      segments: {},
      log: [],
      seq: 0,
      seen: {},
      ...room,
    },
  },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  switching: {},
  revision: 0,
  ...extra,
})

async function startHost(t, { room, bots, extra } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-4576-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seedTeam(room, bots, extra)))
  const warnings = []
  const agents = new Map()
  const ctx = fakeContext({ services: { agents } })
  ctx.logger = {
    warn: (template, ...args) => {
      let i = 0
      warnings.push(String(template).replace(/%[sd]/g, () => String(args[i++])))
    },
    info: () => {},
  }
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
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
      const keep = list => (message) => { calls.push(message); list.push(message) }
      agents.set(sessionId, {
        id: sessionId,
        session: { id: sessionId, header: { cwd: home }, requestHeader: () => ({ config: { provider: 'deepseek', model: 'deepseek-chat' } }) },
        calls,
        inbox,
        followup: keep(held),
        steer: keep(nextStep),
        cancel: () => {},
      })
    }
    return agents.get(sessionId)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => undefined,
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: 's-new' }),
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  const origWarn = rt.warn.bind(rt)
  rt.warn = (template, ...args) => {
    let i = 0
    warnings.push(String(template).replace(/%[sd]/g, () => String(args[i++])))
    return origWarn(template, ...args)
  }
  const roundStops = []
  t.after(async () => {
    for (const stop of roundStops) stop.abort()
    await rt.ledger?.flush?.()
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  let seq = 0
  const turns = new Map()
  const emit = (id, type, data) => {
    const agent = agentOf(id)
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener(agent.session, { type, seq: ++seq, data })
    }
  }
  const tool = (name, args, sessionId, exec = {}) => rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId }, ...exec })
  const emitScoped = (id, name, ...args) => {
    const carrier = scopeTarget({}, agentOf(id))
    for (const listener of ctx.listeners.get(name) ?? []) listener.call(carrier, ...args)
  }
  const beginWithSource = (sessionId, source, text = 'task') => {
    const turn = (turns.get(sessionId) ?? 0) + 1
    turns.set(sessionId, turn)
    emit(sessionId, 'turn/start', { turn })
    emit(sessionId, 'user/message', { content: [{ type: 'text', text }], source })
    return turn
  }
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
  const finish = (sessionId, reply, reason = { kind: 'completed' }) => {
    if (reply !== undefined) {
      emit(sessionId, 'assistant/message', { message: { content: [{ type: 'text', text: reply }] } })
    }
    emit(sessionId, 'turn/end', { turn: turns.get(sessionId), reason })
  }
  const round = (callId, message, sessionId = 'r1') => {
    emit(sessionId, 'user/message', message)
    let result
    const stop = new AbortController()
    roundStops.push(stop)
    const done = tool('group_relay', {}, sessionId, { callId, signal: stop.signal })
      .then(async (value) => (result = await afterRound(rt, sessionId, value)))
    done.catch(() => {})
    const read = () => result
    return read
  }
  const say = text => ({ content: [{ type: 'text', text }], source: { kind: 'user' } })
  const takePost = () => {
    const post = agentOf('r1').calls.shift()
    return { content: post.content, source: post.source }
  }
  await tool('list_bots', {}, 'a')
  return { home, ctx, rt, warnings, agentOf, emit, emitScoped, tool, begin, beginWithSource, finish, round, say, takePost }
}

async function openLongDelegation(t, opts = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await startHost(t, opts)
  const first = host.round('c1', host.say('delegate long work'))
  await settle(() => host.agentOf('ga').calls.length === 1, 3000, 'admin received message')
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: 'compile long report' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1, 3000, 'writer received call')
  const callMessage = host.begin('gb')
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'read', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await settle(() => first() !== undefined, 3000, 'round yielded on work grace')
  const activeWorks = host.rt.coordDb.listWorks({ kind: 'room_work', roomId: 'r1', botId: 'b', activeOnly: true })
  assert.equal(activeWorks.length, 1, 'expected one active room_call work')
  return { host, callMessage, work: activeWorks[0] }
}

async function switchWriterPart(host, oldId = 'gb', newId = 'gb-2', botId = 'b') {
  const room = host.rt.roomOf('r1')
  room.segments ??= {}
  room.segments[botId] = [...(room.segments[botId] ?? []), { sessionId: oldId, endedAt: Date.now() }]
  room.sessions[botId] = newId
  await host.rt.save({ required: true })
  host.rt.pastOwners.set(oldId, { botId, roomId: 'r1' })
  host.rt.groupOwners.delete(oldId)
  host.rt.groupOwners.set(newId, { botId, roomId: 'r1' })
  host.agentOf(newId)
}

test('Issue #4576: bare handoff ack after non-resuming part switch leaves active room work running and delivers final answer once', async (t) => {
  const { host, callMessage, work } = await openLongDelegation(t)
  // Buffer a presented file outside the DS Bot data dir (`rt.inData` strips internal files)
  // from the member turn before the part switch.
  const filesDir = mkdtempSync(join(tmpdir(), 'ds-bot-4576-files-'))
  t.after(() => rmSync(filesDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const artifactPath = join(filesDir, 'report.txt')
  writeFileSync(artifactPath, 'report contents')
  host.emit('gb', 'deliverables/presented', { files: [{ path: artifactPath, description: 'Final report' }] })

  await switchWriterPart(host, 'gb', 'gb-2')

  // Fresh part first runs a bare non-resuming handoff acknowledgement turn.
  const bareHandoffSource = {
    kind: SOURCE_KIND,
    form: 'relay',
    role: 'handoff',
    senderName: 'DS Bot',
    exchangeId: 'handoff-ack-ex-1',
    handoff: true,
    handoffFrom: 'gb',
  }
  host.beginWithSource('gb-2', bareHandoffSource, '[Handoff]')
  host.finish('gb-2', HANDOFF_ACK)
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(host.rt.coordDb.getWork(work.workId)?.status, 'running', 'bare handoff ack must not settle active room work')
  assert.equal(
    host.rt.roomOf('r1').log.filter(line => line.botId === 'b').length,
    0,
    'bare handoff ack must not post to the group or steal presented files',
  )

  // Forwarded real room turn now runs to completion on the fresh part.
  host.beginWithSource('gb-2', callMessage.source, 'forwarded room call')
  host.finish('gb-2', 'Real final answer from writer')
  await settle(
    () => host.rt.coordDb.getWork(work.workId)?.status === 'done',
    3000,
    'real answer settles work done',
  )
  const writerLines = host.rt.roomOf('r1').log.filter(line => line.botId === 'b' && line.text.includes('Real final answer'))
  assert.equal(writerLines.length, 1, 'real final answer must be posted exactly once')
  assert.ok(writerLines[0].presented?.some(file => file.path === artifactPath), 'buffered presented file must stay attached to real answer')
  await settle(() => host.agentOf('ga').calls.length >= 2 || host.agentOf('r1').calls.length > 0, 3000, 'caller woken after settlement')
})

test('Issue #4576: late reply under archived member part resolves successor, posts once, settles done, and wakes caller', async (t) => {
  const { host, work } = await openLongDelegation(t)
  await switchWriterPart(host, 'gb', 'gb-2')

  host.finish('gb', 'Final answer from archived part')
  await settle(
    () => host.rt.coordDb.getWork(work.workId)?.status === 'done',
    3000,
    'archived part late reply settles work done',
  )
  const writerLines = host.rt.roomOf('r1').log.filter(line => line.botId === 'b' && line.text.includes('Final answer from archived part'))
  assert.equal(writerLines.length, 1, 'archived part reply must be posted exactly once')
  await settle(() => host.agentOf('ga').calls.length >= 2 || host.agentOf('r1').calls.length > 0, 3000, 'caller woken after archived reply')
})

test('Issue #4576: user-initiated turn finishing under archived member part still routes via speaksInGroup', async (t) => {
  const host = await startHost(t)
  host.beginWithSource('gb', { kind: 'user' }, 'direct question')
  await switchWriterPart(host, 'gb', 'gb-2')

  host.finish('gb', 'Archived user-turn reply')
  await settle(() => host.agentOf('r1').calls.length === 1, 3000, 'archived user turn reply posted to room')
  assert.ok(host.agentOf('r1').calls[0].content[0].text.includes('Archived user-turn reply'))
})

test('Issue #4576: mid-turn user message plus non-resuming switch preserves active room work until real answer finishes', async (t) => {
  const { host, callMessage, work } = await openLongDelegation(t)
  await switchWriterPart(host, 'gb', 'gb-2')

  host.beginWithSource('gb-2', {
    kind: SOURCE_KIND,
    form: 'relay',
    role: 'handoff',
    senderName: 'DS Bot',
    exchangeId: 'handoff-mid-user-1',
    handoff: true,
    handoffFrom: 'gb',
  }, '[Handoff]')
  host.finish('gb-2', HANDOFF_ACK)
  await new Promise(resolve => setImmediate(resolve))

  // Mid-turn user message arrives without askedBy; must not steal or settle the delegated room_call.
  host.beginWithSource('gb-2', { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'r1', exchangeId: 'user-mid-1', userOriginated: true }, 'side note from user')
  host.finish('gb-2', 'Noted the side note')
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.rt.coordDb.getWork(work.workId)?.status, 'running')

  // Forwarded room call completes.
  host.beginWithSource('gb-2', callMessage.source, 'forwarded room call')
  host.finish('gb-2', 'Completed after side note')
  await settle(() => host.rt.coordDb.getWork(work.workId)?.status === 'done', 3000, 'work settled after side note')
  assert.equal(
    host.rt.roomOf('r1').log.filter(line => line.botId === 'b' && line.text.includes('Completed after side note')).length,
    1,
  )
})

test('Issue #4576 controls: resuming handoff settles done, real empty [PASS] settles stopped, bare handoff failure does not fail work', async (t) => {
  const { host, callMessage, work } = await openLongDelegation(t)

  // Bare handoff failure must not fail the active room_call work.
  await host.rt.lateRoomFailure('gb', {
    kind: SOURCE_KIND,
    form: 'relay',
    role: 'handoff',
    exchangeId: 'handoff-fail-1',
    handoff: true,
    handoffFrom: 'gb-0',
  }, { code: 'SERVER', message: 'transient' })
  assert.equal(host.rt.coordDb.getWork(work.workId)?.status, 'running', 'bare handoff failure must not settle active room work')

  // Resuming overflow handoff still publishes and settles done.
  await host.rt.lateRoomReply('gb', {
    ...callMessage.source,
    handoff: true,
    resume: true,
    handoffFrom: 'gb-0',
  }, 'Resumed overflow answer')
  assert.equal(host.rt.coordDb.getWork(work.workId)?.status, 'done')
  assert.equal(host.rt.roomOf('r1').log.filter(line => line.botId === 'b' && line.text.includes('Resumed overflow answer')).length, 1)

  // Terminal work late reply warns with IDs only and never leaks reply text.
  const warnStart = host.warnings.length
  const secretReply = 'SUPER_SECRET_TERMINAL_BODY_9182'
  await host.rt.lateRoomReply('gb', { ...callMessage.source, exchangeId: 'ex-after-done' }, secretReply)
  const termWarnings = host.warnings.slice(warnStart)
  assert.ok(termWarnings.length > 0, 'late reply on terminal work must warn')
  assert.ok(termWarnings.every(w => !w.includes(secretReply)), 'warning must not leak message body')
  assert.ok(termWarnings.some(w => w.includes(work.workId) && w.includes('ex-after-done')))
})

test('Issue #4576 controls: ordinary empty [PASS] on a real room_call still settles stopped', async (t) => {
  const { host, callMessage, work } = await openLongDelegation(t)
  await host.rt.lateRoomReply('gb', callMessage.source, '[PASS]')
  assert.equal(host.rt.coordDb.getWork(work.workId)?.status, 'stopped', 'ordinary empty [PASS] must still settle stopped')
})

test('Issue #4576 controls: removed member, settled task, wrong bot, unmapped session, and stopped/aborted room turns never post or leak bodies', async (t) => {
  const { host, callMessage, work } = await openLongDelegation(t)

  // Settled group background task in pastOwners (not in room.segments.b) must NOT speak or settle work.
  host.rt.pastOwners.set('task-settled-b', { botId: 'b', roomId: 'r1' })
  const taskWarnStart = host.warnings.length
  const taskBody = 'TASK_BODY_MUST_NOT_POST_7711'
  host.beginWithSource('task-settled-b', { kind: 'user' }, 'bg task')
  host.finish('task-settled-b', taskBody)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.rt.coordDb.getWork(work.workId)?.status, 'running')
  assert.equal(host.rt.roomOf('r1').log.filter(line => line.text?.includes(taskBody)).length, 0)
  assert.ok(host.warnings.slice(taskWarnStart).every(w => !w.includes(taskBody)))

  // Unmapped session late reply logs IDs only and never leaks body.
  const unmappedWarnStart = host.warnings.length
  const unmappedBody = 'UNMAPPED_BODY_SECRET_4455'
  await host.rt.lateRoomReply('ghost-sid', { exchangeId: 'ex-ghost', roomId: 'r1' }, unmappedBody)
  const unmappedWarnings = host.warnings.slice(unmappedWarnStart)
  assert.ok(unmappedWarnings.length > 0, 'unmapped late reply must warn')
  assert.ok(unmappedWarnings.some(w => w.includes('ghost-sid') && w.includes('ex-ghost')))
  assert.ok(unmappedWarnings.every(w => !w.includes(unmappedBody)))

  // Work-row fallback rejects an unmapped session belonging to a different bot.
  const wrongBotWarnStart = host.warnings.length
  const wrongBotBody = 'WRONG_BOT_SECRET_8822'
  host.rt.pastOwners.set('old-gc', { botId: 'c', roomId: 'r1' })
  await host.rt.lateRoomReply('old-gc', { role: 'room', exchangeId: 'ex-wrong-bot-2', roomId: 'r1', workId: work.workId }, wrongBotBody)
  assert.equal(host.rt.coordDb.getWork(work.workId)?.status, 'running')
  assert.ok(host.warnings.slice(wrongBotWarnStart).some(w => w.includes('ex-wrong-bot-2')))
  assert.ok(host.warnings.slice(wrongBotWarnStart).every(w => !w.includes(wrongBotBody)))

  // Aborted room turn with no live waiter discards answer and logs ID-only warning.
  const abortWarnStart = host.warnings.length
  const abortedBody = 'ABORTED_BODY_SECRET_3399'
  host.beginWithSource('gb', { ...callMessage.source, exchangeId: 'ex-aborted-1' }, 'aborted call')
  host.finish('gb', abortedBody, { kind: 'aborted', reason: { kind: 'user' } })
  await new Promise(resolve => setImmediate(resolve))
  const abortWarnings = host.warnings.slice(abortWarnStart)
  assert.ok(abortWarnings.some(w => w.includes('ex-aborted-1')), 'aborted late room turn must log ID-only warning')
  assert.ok(abortWarnings.every(w => !w.includes(abortedBody)))

  // Removed member archived part late reply is rejected and logs ID-only warning.
  await switchWriterPart(host, 'gb', 'gb-2')
  host.rt.roomOf('r1').members = ['a', 'c']
  const removedWarnStart = host.warnings.length
  const removedBody = 'REMOVED_MEMBER_SECRET_6611'
  await host.rt.lateRoomReply('gb', { role: 'room', exchangeId: 'ex-removed-1', roomId: 'r1', workId: work.workId }, removedBody)
  const removedWarnings = host.warnings.slice(removedWarnStart)
  assert.ok(removedWarnings.some(w => w.includes('ex-removed-1') && w.includes('not_in_room')))
  assert.ok(removedWarnings.every(w => !w.includes(removedBody)))
  assert.equal(host.rt.roomOf('r1').log.filter(line => line.text?.includes(removedBody)).length, 0)
  for (const body of [taskBody, unmappedBody, wrongBotBody, abortedBody, removedBody]) {
    assert.ok(!JSON.stringify(host.rt.roomOf('r1').log).includes(body))
    assert.ok(!JSON.stringify(host.agentOf('r1').calls).includes(body))
  }
  // Also make sure a non-empty late reply on the settled/running call didn't leak.
  assert.equal(host.rt.coordDb.getWork(work.workId)?.status, 'running')
})

test('Issue #4576 controls: explicit workId fallback resolves unmapped session of the same bot', async (t) => {
  const { host, work } = await openLongDelegation(t)
  // Simulate an unmapped session whose selfOf still maps to bot b (no groupOwners entry, no segment entry yet).
  host.rt.groupOwners.delete('gb')
  host.rt.roomOf('r1').sessions.b = 'gb-unindexed'
  host.rt.pastOwners.set('gb-unindexed', { botId: 'b', roomId: 'r1' })

  await host.rt.lateRoomReply('gb-unindexed', { role: 'room', exchangeId: 'ex-fallback-1', roomId: 'r1', workId: work.workId }, 'Recovered via work row')
  assert.equal(host.rt.coordDb.getWork(work.workId)?.status, 'done')
  assert.equal(host.rt.roomOf('r1').log.filter(line => line.botId === 'b' && line.text.includes('Recovered via work row')).length, 1)
})

test('Issue #4576 (M1): bare handoff ack or failure sharing an active room exchangeId does not finish it early', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await startHost(t)
  const filesDir = mkdtempSync(join(tmpdir(), 'ds-bot-4576-m1-'))
  t.after(() => rmSync(filesDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const artifactPath = join(filesDir, 'shared-ex.txt')
  writeFileSync(artifactPath, 'shared exchange artifact')

  const inviteText = '@Writer investigate shared exchangeId'
  const first = host.round('c-m1', host.say(inviteText))
  await settle(() => host.agentOf('gb').calls.length === 1, 3000, 'writer received invite')
  const inviteMessage = host.begin('gb')
  const sharedExchangeId = inviteMessage.source.exchangeId
  assert.ok(typeof sharedExchangeId === 'string' && sharedExchangeId !== '')
  host.emit('gb', 'tool/call', { callId: 'm1-k1', name: 'read', arguments: '{}' })
  host.emit('gb', 'deliverables/presented', { files: [{ path: artifactPath, description: 'Shared artifact' }] })

  // Switch Writer to a fresh part while the invite turn is still live (runtimeLost + unread
  // emits a bare non-resuming handoff turn that reuses the original room exchangeId).
  await switchWriterPart(host, 'gb', 'gb-2')
  const sharedBareHandoff = {
    kind: SOURCE_KIND,
    form: 'relay',
    role: 'handoff',
    senderName: 'DS Bot',
    exchangeId: sharedExchangeId,
    handoff: true,
    handoffFrom: 'gb',
  }

  // Case A: bare handoff ack lands BEFORE ROOM_WORK_GRACE_MS defers the invite.
  // It must not record sharedExchangeId in endedLateRoomExchanges.
  host.beginWithSource('gb-2', sharedBareHandoff, '[Handoff]')
  host.finish('gb-2', HANDOFF_ACK)
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))

  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await settle(() => first() !== undefined, 3000, 'invite round yielded on work grace')
  assert.ok(
    host.rt.scanGroupInvites('b').some(item => item.text.includes('investigate shared exchangeId')),
    'bare handoff ack before deferral must not mark the shared exchangeId ended',
  )

  // Case B: bare handoff ack AND bare handoff failure land AFTER deferral.
  // Neither may consume pendingLateTurnInvites, clear presented files, or post a failure line.
  await host.rt.lateRoomReply('gb-2', sharedBareHandoff, HANDOFF_ACK)
  await host.rt.lateRoomFailure('gb-2', sharedBareHandoff, { code: 'SERVER', message: 'transient' })
  assert.ok(
    host.rt.scanGroupInvites('b').some(item => item.text.includes('investigate shared exchangeId')),
    'bare handoff ack/failure after deferral must not consume the shared exchangeId invite',
  )
  assert.equal(host.rt.roomOf('r1').log.filter(line => line.botId === 'b').length, 0)

  // Real forwarded room turn finishes with the shared exchangeId: posts once with the
  // presented file and only then retires the invite.
  host.beginWithSource('gb-2', inviteMessage.source, 'forwarded invite turn')
  host.finish('gb-2', 'Final answer for shared exchange')
  await settle(() => host.agentOf('r1').calls.length > 0, 3000, 'forwarded invite post queued on room')
  const relayPost = host.takePost()
  assert.ok(relayPost.source.presented?.some(file => file.path === artifactPath), 'buffered presented file must survive bare handoff failure')
  const relayRound = host.round('c-m1-relay', relayPost)
  await settle(
    () => host.rt.roomOf('r1').log.some(line => line.botId === 'b' && line.text.includes('Final answer for shared exchange')),
    3000,
    'forwarded invite reply posted',
  )
  await settle(() => relayRound() !== undefined, 3000, 'relay round finished')
  const writerLines = host.rt.roomOf('r1').log.filter(line => line.botId === 'b' && line.text.includes('Final answer for shared exchange'))
  assert.equal(writerLines.length, 1)
  assert.ok(writerLines[0].presented?.some(file => file.path === artifactPath), 'buffered presented file must survive bare handoff failure')
  await settle(
    () => !host.rt.scanGroupInvites('b').some(item => item.text.includes('investigate shared exchangeId')),
    3000,
    'invite consumed after real reply finished',
  )
})

test('PR #4628 review (P1): bare non-resuming handoff with non-ACK text, steps, or toolCount never steals presented files, posts noise, or finishes shared exchange', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await startHost(t)
  const filesDir = mkdtempSync(join(tmpdir(), 'ds-bot-4576-p1-'))
  t.after(() => rmSync(filesDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const artifactPath = join(filesDir, 'non-ack.txt')
  writeFileSync(artifactPath, 'must survive non-ack handoff')

  const inviteText = '@Writer investigate non-ack bare handoff'
  const first = host.round('c-p1', host.say(inviteText))
  await settle(() => host.agentOf('gb').calls.length === 1, 3000, 'writer received invite')
  const inviteMessage = host.begin('gb')
  const sharedExchangeId = inviteMessage.source.exchangeId
  host.emit('gb', 'tool/call', { callId: 'p1-k1', name: 'read', arguments: '{}' })
  host.emit('gb', 'deliverables/presented', { files: [{ path: artifactPath, description: 'Protected file' }] })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await settle(() => first() !== undefined, 3000, 'invite round yielded on work grace')

  await switchWriterPart(host, 'gb', 'gb-2')
  const sharedBareHandoff = {
    kind: SOURCE_KIND,
    form: 'relay',
    role: 'handoff',
    senderName: 'DS Bot',
    exchangeId: sharedExchangeId,
    handoff: true,
    handoffFrom: 'gb',
  }

  // Simulate LLM deviating from exact HANDOFF_ACK with extra text, steps, and toolCount.
  await host.rt.lateRoomReply('gb-2', sharedBareHandoff, 'Understood, continuing shortly.', {
    shown: true,
    steps: 'Checking notes...',
    toolCount: 1,
  })

  assert.equal(
    host.rt.roomOf('r1').log.filter(line => line.botId === 'b').length,
    0,
    'bare non-resuming handoff must never post non-ACK text or steps to the room',
  )
  assert.ok(
    host.rt.scanGroupInvites('b').some(item => item.text.includes('investigate non-ack bare handoff')),
    'non-ACK bare handoff must not prematurely finish the shared exchangeId',
  )

  // Real forwarded room turn finishes and must still receive the buffered presented file once.
  host.beginWithSource('gb-2', inviteMessage.source, 'forwarded invite after non-ack handoff')
  host.finish('gb-2', 'Actual completed answer')
  await settle(() => host.agentOf('r1').calls.length > 0, 3000, 'forwarded invite post queued on room')
  const relayPost = host.takePost()
  assert.ok(relayPost.source.presented?.some(file => file.path === artifactPath), 'buffered presented file must survive non-ACK bare handoff')
  const relayRound = host.round('c-p1-relay', relayPost)
  await settle(
    () => host.rt.roomOf('r1').log.some(line => line.botId === 'b' && line.text.includes('Actual completed answer')),
    3000,
    'forwarded invite reply posted',
  )
  await settle(() => relayRound() !== undefined, 3000, 'relay round finished')
  const writerLines = host.rt.roomOf('r1').log.filter(line => line.botId === 'b' && line.text.includes('Actual completed answer'))
  assert.equal(writerLines.length, 1)
  assert.ok(writerLines[0].presented?.some(file => file.path === artifactPath), 'buffered presented file must survive non-ACK bare handoff')
  await settle(
    () => !host.rt.scanGroupInvites('b').some(item => item.text.includes('investigate non-ack bare handoff')),
    3000,
    'invite must retire once the real forwarded turn completes',
  )
})

test('PR #4628 review (Margo/klarkxy): orphaned shared exchangeId settles when forwarded turn carries a different exchangeId, while staying live if X is still queued', async (t) => {
  // Case 1: X is orphaned because the forwarded turn carries Y (!== X).
  const { host, callMessage, work } = await openLongDelegation(t)
  const exchangeX = callMessage.source.exchangeId
  assert.ok(typeof exchangeX === 'string' && exchangeX !== '')

  await switchWriterPart(host, 'gb', 'gb-2')
  // Simulate runtimeLost switching the old in-flight turn out (parts.js:6964-6965).
  const oldLive = host.rt.live.get('gb')
  if (oldLive !== undefined) oldLive.switched = true
  const bareHandoffX = {
    kind: SOURCE_KIND,
    form: 'relay',
    role: 'handoff',
    senderName: 'DS Bot',
    exchangeId: exchangeX,
    handoff: true,
    handoffFrom: 'gb',
  }
  host.rt.state.switching.gb = { roomId: 'r1', botId: 'b', next: 'gb-2', runtimeLost: true }
  await host.rt.lateRoomReply('gb-2', bareHandoffX, 'Understood.')
  delete host.rt.state.switching.gb
  // The switch was still forwarding when the handoff completed.
  assert.equal(host.rt.coordDb.getWork(work.workId)?.status, 'running')

  // Forwarded unread turn carries a different exchangeId Y.
  await host.rt.lateRoomReply('gb-2', {
    kind: SOURCE_KIND,
    form: 'relay',
    role: 'room',
    exchangeId: 'ex-different-y',
    roomId: 'r1',
  }, 'Handled Y only')

  await settle(() => {
    const cur = host.rt.coordDb.getWork(work.workId)
    return cur !== undefined && cur.status !== 'running'
  }, 3000, 'orphaned work X settled after turn Y completed')
  const settledX = host.rt.coordDb.getWork(work.workId)
  assert.equal(settledX?.status, 'needs_verification')
  assert.equal(
    host.rt.scanGroupInvites('b').some(item => item.text.includes('compile long report')),
    false,
    'orphaned invite for X must be consumed once no turn carries X',
  )

  // Case 2: X is STILL queued behind Y in the successor inbox -> finishing Y must NOT settle X early.
  const host2 = await startHost(t)
  const r2 = host2.round('c-q', host2.say('delegate queued X'))
  await settle(() => host2.agentOf('ga').calls.length === 1, 3000, 'admin received queued X')
  host2.begin('ga')
  await host2.tool('delegate_work', { to: 'Writer', goal: 'keep queued X alive' }, 'ga')
  host2.finish('ga', '[PASS]')
  await settle(() => host2.agentOf('gb').calls.length === 1, 3000, 'writer received queued X')
  const callX = host2.begin('gb')
  const exX2 = callX.source.exchangeId
  host2.emit('gb', 'tool/call', { callId: 'q-k1', name: 'read', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await settle(() => r2() !== undefined, 3000, 'round yielded for queued X')
  const workX2 = host2.rt.coordDb.listWorks({ kind: 'room_work', roomId: 'r1', botId: 'b', activeOnly: true })[0]
  assert.ok(workX2)

  await switchWriterPart(host2, 'gb', 'gb-2')
  const oldLive2 = host2.rt.live.get('gb')
  if (oldLive2 !== undefined) oldLive2.switched = true
  // Queue X behind Y in gb-2's inbox.
  host2.agentOf('gb-2').inbox.nextTurn.push({ source: callX.source, content: [{ type: 'text', text: 'queued X' }] })
  await host2.rt.lateRoomReply('gb-2', {
    kind: SOURCE_KIND,
    form: 'relay',
    role: 'handoff',
    senderName: 'DS Bot',
    exchangeId: exX2,
    handoff: true,
    handoffFrom: 'gb',
  }, 'Understood.')
  await host2.rt.lateRoomReply('gb-2', {
    kind: SOURCE_KIND,
    form: 'relay',
    role: 'room',
    exchangeId: 'ex-before-x',
    roomId: 'r1',
  }, 'Finished Y before X')
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(host2.rt.coordDb.getWork(workX2.workId)?.status, 'running', 'queued X behind Y must stay running when Y finishes')
})

test('PR #4628 review (klarkxy): resolveGroupMemberOwner enforces room.members internally across all ownership paths', async (t) => {
  const { host, work } = await openLongDelegation(t)
  assert.equal(typeof host.rt.resolveGroupMemberOwner, 'function', 'resolveGroupMemberOwner must be shared on rt')

  // Active member resolves cleanly.
  assert.equal(host.rt.resolveGroupMemberOwner('gb')?.owner?.botId, 'b')

  // Archived member part resolves cleanly while still in room.
  await switchWriterPart(host, 'gb', 'gb-2')
  assert.equal(host.rt.resolveGroupMemberOwner('gb')?.owner?.botId, 'b')

  // Explicit workId fallback resolves cleanly while still in room.
  host.rt.groupOwners.delete('gb-2')
  host.rt.roomOf('r1').sessions.b = 'gb-unindexed'
  host.rt.pastOwners.set('gb-unindexed', { botId: 'b', roomId: 'r1' })
  assert.equal(host.rt.resolveGroupMemberOwner('gb-unindexed', { roomId: 'r1', workId: work.workId })?.owner?.botId, 'b')

  // Once bot b is removed from room.members, all three paths must return undefined.
  host.rt.groupOwners.set('gb-2', { botId: 'b', roomId: 'r1' })
  host.rt.roomOf('r1').members = ['a', 'c']
  assert.equal(host.rt.resolveGroupMemberOwner('gb-2'), undefined, 'active groupOwners entry must fail once member leaves room')
  assert.equal(host.rt.resolveGroupMemberOwner('gb'), undefined, 'archived pastOwners entry must fail once member leaves room')
  assert.equal(host.rt.resolveGroupMemberOwner('gb-unindexed', { roomId: 'r1', workId: work.workId }), undefined, 'explicit workId fallback must fail once member leaves room')
})

const handoffFor = exchangeId => ({
  kind: SOURCE_KIND, role: 'handoff', form: 'relay', handoff: true, handoffFrom: 'gb', exchangeId,
})

async function forwardWriterCall(host, message) {
  await switchWriterPart(host)
  host.rt.live.get('gb').switched = true
  host.agentOf('gb-2').inbox.nextTurn.push(message)
}

async function switchedCall(t) {
  const call = await openLongDelegation(t)
  await switchWriterPart(call.host)
  call.host.rt.live.get('gb').switched = true
  return { ...call, bare: handoffFor(call.callMessage.source.exchangeId) }
}

test('R2: orphan cleanup releases the waiting round immediately and only once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await startHost(t)
  const { rt } = host
  const done = host.round('live', host.say('@Writer report'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  const { exchangeId } = host.begin('gb').source
  await switchWriterPart(host)
  rt.live.get('gb').switched = true
  const waiter = rt.roomWaiters.get(exchangeId)
  const resolved = t.mock.method(waiter, 'resolve')
  assert.ok(rt.noteOrphanedHandoffExchange('gb-2', handoffFor(exchangeId)))
  await rt.flushOrphanedHandoffExchanges('r1', 'b')
  await rt.flushOrphanedHandoffExchanges('r1', 'b')
  assert.equal(rt.roomWaiters.has(exchangeId), false)
  assert.deepEqual(resolved.mock.calls.map(c => c.arguments), [[null]])
  await settle(() => done() !== undefined)
})

for (const end of ['reply', 'failure']) {
  test('R2: a lone bare ' + end + ' retires an orphan with no later turn', async t => {
    const { host: { rt, agentOf }, bare, work } = await switchedCall(t)
    const before = agentOf('ga').calls.length
    if (end === 'reply') await rt.lateRoomReply('gb-2', bare, HANDOFF_ACK)
    else await rt.lateRoomFailure('gb-2', bare, { code: 'SERVER', message: 'gone' })
    assert.equal(rt.coordDb.getWork(work.workId).status, 'needs_verification')
    assert.equal(agentOf('ga').calls.length, before, 'an unverified delivery is not a completed child result')
  })
}

for (const state of ['pending', 'claimed', 'carry', 'carryJoined', 'carryLater', 'switch', 'startingSwitch']) {
  test('R2: orphan check protects a real exchange during ' + state, async t => {
    const { host: { rt }, bare, callMessage: { source }, work } = await switchedCall(t)
    const live = rt.liveOf('gb-2')
    if (state === 'switch') rt.state.switching.gb = { roomId: 'r1', botId: 'b', next: 'gb-2', runtimeLost: true }
    else if (state === 'startingSwitch') t.mock.method(rt, 'isSwitchingPart', id => id === 'gb')
    else if (state === 'pending') live.pending = source
    else if (state === 'claimed') live.claimed = [source]
    else if (state === 'carry') live.carry = { info: source }
    else live.carry = { [state === 'carryJoined' ? 'joined' : 'later']: [{ info: source }] }
    assert.ok(rt.noteOrphanedHandoffExchange('gb-2', bare))
    await rt.flushOrphanedHandoffExchanges('r1', 'b')
    assert.equal(rt.coordDb.getWork(work.workId).status, 'running')
    delete rt.state.switching.gb
    if (state === 'startingSwitch') rt.isSwitchingPart.mock.restore()
    rt.live.delete('gb-2')
    await rt.flushOrphanedHandoffExchanges('r1', 'b')
    assert.equal(rt.coordDb.getWork(work.workId).status, 'needs_verification')
  })
}

test('R2: a reply awaiting turn changes still owns its exchange after turn/end', async t => {
  const { host: { rt }, work, bare, callMessage } = await switchedCall(t)
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  rt.turnChanges = async () => { entered.resolve(); return release.promise }
  const posting = rt.lateRoomReply('gb-2', callMessage.source, 'Finished while switching')
  await entered.promise
  try {
    await rt.lateRoomReply('gb-2', bare, HANDOFF_ACK)
    await rt.flushOrphanedHandoffExchanges('r1', 'b')
    assert.equal(rt.coordDb.getWork(work.workId).status, 'running')
  } finally {
    release.resolve()
    await posting
  }
  assert.equal(rt.coordDb.getWork(work.workId).status, 'done')
})

for (const kind of ['tool-jobs', 'subagent-settled', 'agent-message']) {
  for (const noticeFirst of [true, false]) {
    test('R2 notice: ' + kind + (noticeFirst ? ' before' : ' after') + ' handoff posts independently of the room call', async t => {
      const { host, callMessage, work } = await openLongDelegation(t)
      const { rt } = host
      const dir = mkdtempSync(join(tmpdir(), 'ds-bot-4576-notice-'))
      t.after(() => rmSync(dir, { recursive: true, force: true }))
      const path = join(dir, 'answer.txt')
      writeFileSync(path, 'answer')
      host.emit('gb', 'deliverables/presented', { files: [{ path }] })
      await forwardWriterCall(host, callMessage)
      const notice = { kind, form: 'notice', senderSessionId: 'helper' }
      const bare = handoffFor(callMessage.source.exchangeId)
      const seen = t.mock.method(rt, 'lateRoomReply')
      host.beginWithSource('gb-2', noticeFirst ? notice : bare)
      host.emit('gb-2', 'user/message', { source: noticeFirst ? bare : notice, content: [] })
      host.finish('gb-2', 'Background result')
      await seen.mock.calls[0].result
      const post = host.agentOf('r1').calls.find(m => JSON.stringify(m.content).includes('Background result'))
      assert.ok(post, 'the notice must reach the room')
      assert.equal(post.source.presented, undefined)
      assert.equal(rt.coordDb.getWork(work.workId).status, 'running')
      await rt.lateRoomReply('gb-2', callMessage.source, 'Actual result')
      assert.equal(rt.coordDb.getWork(work.workId).status, 'done')
      assert.ok(rt.roomOf('r1').log.some(line => line.text?.includes('Actual result') && line.presented?.some(file => file.path === path)))
    })
  }
}

test('R2: a work id alone cannot turn a private, task or unindexed session into a room part', async t => {
  const { host: { rt }, work } = await openLongDelegation(t)
  rt.taskOwners.set('task-b', { botId: 'b', roomId: 'r1' })
  rt.pastOwners.set('task-old', { botId: 'b', roomId: 'r1' })
  const ids = ['b', 'task-b', 'task-old']
  const info = { roomId: 'r1', workId: work.workId }
  assert.deepEqual(ids.map(id => rt.resolveGroupMemberOwner(id, info)?.owner.botId), [undefined, undefined, undefined])
  for (const id of ids) await rt.lateRoomReply(id, info, 'Private result')
  assert.equal(rt.coordDb.getWork(work.workId).status, 'running')
  assert.equal(rt.roomOf('r1').log.some(l => l.text?.includes('Private result')), false)
})

test('R2: a settled task is not a member part even when its bot still belongs to the room', async t => {
  const { rt, warnings } = await startHost(t)
  rt.pastOwners.set('task-old', { botId: 'b', roomId: 'r1' })
  await rt.lateRoomFailure('task-old', {}, { code: 'SERVER', message: 'secret' })
  assert.ok(warnings.some(w => w.includes('task-old') && w.includes('reason=not_member_part') && !w.includes('secret')))
})

test('R2: archived member progress, work grace and completion retain the original owner', async t => {
  const host = await startHost(t)
  const { rt, ctx } = host
  host.beginWithSource('gb', { kind: 'user' })
  await switchWriterPart(host)
  const events = []
  for (const key of ['touchRoomTurn', 'touchRoomWorkGrace', 'workRoomTurn', 'markRoomReportsWorked', 'unblockTasks', 'goalSettled']) {
    rt[key] = async (...args) => { events.push([key, ...args]) }
  }
  for (const onFrame of ctx.listeners.get('agent/assistant-stream') ?? []) {
    onFrame({ agent: host.agentOf('gb'), frame: { type: 'chunk', chunk: { type: 'text-delta' } } })
  }
  assert.deepEqual(events, [['touchRoomTurn', 'gb']], 'stream progress refreshes the archived session before any tool event')
  host.emit('gb', 'tool/call', { name: 'read', callId: 'r', arguments: '{}' })
  host.emit('gb', 'tool/result', { callId: 'r', content: [] })
  assert.equal(events.filter(([name]) => name === 'touchRoomTurn').length, 3)
  const posted = t.mock.method(rt, 'lateRoomReply')
  host.finish('gb', 'All done')
  assert.equal(posted.mock.callCount(), 1)
  await posted.mock.calls[0].result
  for (const key of ['touchRoomWorkGrace', 'workRoomTurn', 'markRoomReportsWorked', 'unblockTasks', 'goalSettled']) {
    assert.ok(events.some(([name]) => name === key), key)
  }
})

test('R2: aborting a clarification from an archived caller settles its open ask', async t => {
  const { host, work } = await openLongDelegation(t)
  const { rt } = host
  await host.tool('ask_back', { question: 'Which branch?' }, 'gb')
  host.finish('gb', undefined, { kind: 'yielded' })
  await settle(() => host.agentOf('ga').inbox.nextTurn.length > 0)
  const { source } = host.begin('ga')
  assert.equal(source.askWork, work.workId)
  await switchWriterPart(host, 'ga', 'ga-2', 'a')
  await rt.abortRoomClarification('ga', source)
  assert.equal(rt.coordDb.getWork(source.coordWorkId).status, 'stopped')
})

for (const mode of ['original', 'unrelated', 'forwarded', 'claimed']) {
  const claimed = mode === 'claimed'
  test((claimed ? 'R5: ' : mode === 'forwarded' ? 'R4: ' : 'R2: ') + 'Runtime loss checks the ' + mode + ' exchange before orphan cleanup', async t => {
    const { host, callMessage, work } = await openLongDelegation(t)
    const { agentOf, ctx, rt } = host
    const agent = agentOf('gb')
    const fresh = agentOf('s-new')
    ctx.sessionController.page = async () => ({ messages: [], items: [], events: [], hasMore: false })
    const exchangeId = mode === 'original' ? callMessage.source.exchangeId : 'different'
    const source = mode === 'unrelated' || claimed
      ? { kind: SOURCE_KIND, role: 'room', roomId: 'r1', exchangeId }
      : { ...callMessage.source, exchangeId }
    const unread = { ...callMessage, role: 'user', id: 'm2', source }
    Object.assign(agent.session, { deriveMessages: () => [unread], seq: 1, eventAt: () => undefined, toolHistory: () => [] })
    Object.assign(agent, { status: 'idle', whenIdle: async () => {}, runMaintenance: async job => job(AbortSignal.timeout(10000)) })
    const events = []
    if (claimed) fresh.session.snapshotEvents = () => [...events]
    else fresh.session.deriveMessages = () => [...fresh.calls]
    const noted = t.mock.method(rt, 'noteOrphanedHandoffExchange')
    let duringSwitch
    ctx.sessions.flush = async session => {
      if (session !== fresh.session || fresh.calls.length !== 1 || duringSwitch !== undefined) return
      if (claimed) {
        // DSH claims the queued handoff during the flush, before logging user/message.
        const data = { target: 'next-turn', start: 0 }
        events.push({ type: 'agent/inbox/spliced', data: { ...data, inserted: [fresh.inbox.nextTurn.shift()] } },
          { type: 'agent/inbox/spliced', data: { ...data, removedCount: 1 } })
      }
      if (!claimed) await rt.lateRoomReply('s-new', fresh.calls[0].source, HANDOFF_ACK)
      await rt.flushOrphanedHandoffExchanges('r1', 'b')
      duringSwitch = rt.coordDb.getWork(work.workId).status
    }
    for (const listener of ctx.listeners.get('agent/request-error') ?? []) {
      const result = await listener({ agent, failure: { code: 'LOCAL_AGENT_SESSION_LOST', message: 'gone' }, signal: AbortSignal.timeout(5000) }, () => 'next')
      if (result === undefined) break
    }
    await settle(() => !rt.isSwitchingPart('gb'))
    assert.equal(rt.roomOf('r1').sessions.b, 's-new')
    assert.equal(fresh.calls[0].source.handoff, true)
    assert.equal(fresh.calls[0].source.resume, undefined)
    assert.equal(fresh.calls[1].source.exchangeId, exchangeId)
    if (claimed) {
      assert.equal(fresh.calls[0].source.exchangeId, callMessage.source.exchangeId)
      assert.equal(rt.state.switching.gb.handoffPending, true)
      assert.equal(rt.coordDb.getWork(work.workId).status, 'running')
      events.push({ type: 'user/message', data: fresh.calls[0] })
      host.beginWithSource('s-new', fresh.calls[0].source)
      host.finish('s-new', HANDOFF_ACK)
      await rt.heldBack()
      assert.equal(rt.state.switching.gb, undefined)
      assert.equal(rt.coordDb.getWork(work.workId).status, 'needs_verification')
      return
    }
    assert.equal(noted.mock.callCount(), mode === 'original' ? 0 : 1)
    assert.equal(duringSwitch, 'running')
    assert.equal(rt.coordDb.getWork(work.workId).status, mode === 'unrelated' ? 'needs_verification' : 'running')
    if (mode === 'forwarded') {
      assert.equal(fresh.calls[1].source.idempotencyKey, work.activeDeliveryKey)
      const delivered = host.begin('s-new')
      await rt.flushOrphanedHandoffExchanges('r1', 'b')
      assert.equal(rt.coordDb.getWork(work.workId).status, 'running')
      await rt.lateRoomReply('s-new', delivered.source, 'Forwarded answer')
      assert.equal(rt.coordDb.getWork(work.workId).status, 'done')
    }
  })
}

test('R2: an aborted successor releases an orphan deferred while the successor was active', async t => {
  const { host, bare, callMessage, work } = await switchedCall(t)
  host.beginWithSource('gb-2', callMessage.source)
  await host.rt.lateRoomReply('gb-2', bare, HANDOFF_ACK)
  assert.equal(host.rt.coordDb.getWork(work.workId).status, 'running')
  host.finish('gb-2', undefined, { kind: 'aborted' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.rt.coordDb.getWork(work.workId).status, 'needs_verification')
})

// Exercise the window before work grace detaches a room's live waiter.
async function waitingWriter(t, { acknowledge = true } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await startHost(t)
  const { rt } = host
  const done = host.round('active', host.say('delegate long work'))
  await settle(() => host.agentOf('ga').calls.length === 1)
  host.begin('ga')
  await host.tool('delegate_work', { to: 'Writer', goal: 'check report' }, 'ga')
  host.finish('ga', '[PASS]')
  await settle(() => host.agentOf('gb').calls.length === 1)
  const { exchangeId } = host.begin('gb').source
  await switchWriterPart(host)
  const waiter = rt.roomWaiters.get(exchangeId)
  const workId = waiter.slot.workId
  if (acknowledge) await rt.lateRoomReply('gb-2', handoffFor(exchangeId), HANDOFF_ACK)
  return { host, rt, workId, waiter, exchangeId, done }
}

for (const end of ['reply', 'failure']) {
  test('R3: an in-round ' + end + ' owns settlement even after a bare handoff', async t => {
    const { host, rt, workId, done } = await waitingWriter(t)
    if (end === 'reply') host.finish('gb', 'Finished on original part')
    else host.finish('gb', undefined, { kind: 'error', error: new Error('writer failed') })
    const cleanup = rt.flushOrphanedHandoffExchanges('r1', 'b')
    assert.equal(rt.coordDb.getWork(workId).status, 'running', 'cleanup must leave the round to settle its result')
    assert.equal(await cleanup, 0)
    if (end === 'reply') {
      await settle(() => host.agentOf('ga').calls.length === 2)
      assert.ok(host.begin('ga').source.resultRef)
      host.finish('ga', '[PASS]')
    }
    await settle(() => done() !== undefined)
  })

  test('R3: notice ' + end + ' retires an abandoned handoff', async t => {
    const { host: { rt }, bare, work } = await switchedCall(t)
    const info = { ...bare, handoffNotice: true }
    if (end === 'reply') await rt.lateRoomReply('gb-2', info, 'Background result')
    else await rt.lateRoomFailure('gb-2', info, { code: 'SERVER', message: 'failed notice' })
    assert.equal(rt.coordDb.getWork(work.workId).status, 'needs_verification')
  })
}

test('R3: cleanup leaves a newer direct delivery on the same work running', async t => {
  const { host: { rt }, bare, work } = await switchedCall(t)
  assert.ok(rt.noteOrphanedHandoffExchange('gb-2', bare))
  const key = 'room-call:' + work.workId + ':next'
  rt.coordDb.recordDirectDeliveryAttempt({ workId: work.workId, sessionId: 'gb-2', idempotencyKey: key })
  await rt.flushOrphanedHandoffExchanges('r1', 'b')
  assert.equal(rt.coordDb.getWork(work.workId).status, 'running')
  assert.equal(rt.coordDb.getWork(work.workId).activeDeliveryKey, key)
})

for (const heldBy of ['claim', 'open wait']) {
  test('R3: an active ' + heldBy + ' keeps the waiter until a later flush', async t => {
    const { rt, workId, waiter, exchangeId, done } = await waitingWriter(t)
    rt.live.get('gb').switched = true
    const resolved = t.mock.method(waiter, 'resolve')
    let held = true
    if (heldBy === 'claim') t.mock.method(rt, 'hasActiveWorkClaim', id => held && id === workId)
    else {
      const list = rt.coordDb.listWaits.bind(rt.coordDb)
      t.mock.method(rt.coordDb, 'listWaits', query => held && query.workId === workId ? [{ status: 'open' }] : list(query))
    }
    await rt.flushOrphanedHandoffExchanges('r1', 'b')
    assert.equal(resolved.mock.callCount(), 0)
    assert.ok(rt.roomWaiters.has(exchangeId))
    held = false
    await rt.flushOrphanedHandoffExchanges('r1', 'b')
    assert.equal(resolved.mock.callCount(), 1)
    assert.equal(rt.roomWaiters.has(exchangeId), false)
    await settle(() => done() !== undefined)
  })
}

const toolNotice = { kind: 'tool-jobs', form: 'notice' }
for (const order of ['notice first', 'handoff first', 'no handoff']) {
  test('R3: steered room call cannot give a notice the original files or work, ' + order, async t => {
    const { host, callMessage, work } = await openLongDelegation(t)
    const { rt } = host
    const dir = mkdtempSync(join(tmpdir(), 'ds-bot-4576-steer-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const path = join(dir, 'report.txt')
    writeFileSync(path, 'report')
    host.emit('gb', 'deliverables/presented', { files: [{ path }] })
    await forwardWriterCall(host, callMessage)
    const bare = handoffFor(callMessage.source.exchangeId)
    const seen = t.mock.method(rt, 'lateRoomReply')
    const first = order !== 'handoff first'
    host.beginWithSource('gb-2', first ? toolNotice : bare)
    if (order !== 'no handoff') host.emit('gb-2', 'user/message', { source: first ? bare : toolNotice, content: [] })
    host.emit('gb-2', 'user/message', { source: { kind: SOURCE_KIND, role: 'room', roomId: 'r1', exchangeId: 'other' }, content: [] })
    host.finish('gb-2', 'Background result')
    await seen.mock.calls[0].result
    const post = host.agentOf('r1').calls.find(m => JSON.stringify(m.content).includes('Background result'))
    assert.ok(post)
    assert.equal(post.source.presented, undefined)
    assert.equal(rt.coordDb.getWork(work.workId).status, 'running')
    await rt.lateRoomReply('gb-2', callMessage.source, 'Actual result')
    assert.ok(rt.roomOf('r1').log.some(line => line.text?.includes('Actual result') && line.presented?.some(file => file.path === path)))
  })
}

test('R3: a replacement message does not lose the abandoned bare exchange', async t => {
  const { host, bare, work } = await switchedCall(t)
  host.beginWithSource('gb-2', bare)
  host.emit('gb-2', 'user/message', { source: { kind: SOURCE_KIND, role: 'request', exchangeId: 'other' }, content: [] })
  host.finish('gb-2', '[PASS]')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.rt.coordDb.getWork(work.workId).status, 'needs_verification')
})

test('R3: archived steer cut carries the exchange through the following turn', async t => {
  const { host, callMessage, work } = await openLongDelegation(t)
  const { rt } = host
  await switchWriterPart(host)
  rt.markSteerCut('gb')
  host.finish('gb', undefined, { kind: 'aborted', reason: { kind: 'hook', reason: STEER_CUT } })
  host.emit('gb', 'turn/start', { turn: 2 })
  assert.equal(rt.live.get('gb')?.info?.exchangeId, callMessage.source.exchangeId)
  const seen = t.mock.method(rt, 'lateRoomReply')
  host.finish('gb', 'Carried result')
  await seen.mock.calls[0].result
  assert.equal(rt.coordDb.getWork(work.workId).status, 'done')
})

async function replayTurn(host, id, messages) {
  const agent = host.agentOf(id)
  host.rt.live.clear()
  agent.status = 'running'
  agent.session.snapshotEvents = () => [
    { type: 'turn/start', data: { turn: 1 } },
    ...messages.map(data => ({ type: 'user/message', data })),
  ]
  host.ctx.get('agents').list = () => [agent]
  await host.rt.adoptLiveTurnMaps()
}

for (const combined of [false, true]) {
  test('R7: a failed background notice reaches the group, handoff=' + combined, async t => {
    const host = await startHost(t)
    const seen = t.mock.method(host.rt, 'lateRoomFailure')
    host.beginWithSource('gb', combined ? handoffFor('earlier') : toolNotice)
    if (combined) host.emit('gb', 'user/message', { source: toolNotice, content: [] })
    host.finish('gb', undefined, { kind: 'error', error: { code: 'API_ERROR', message: 'notice failed' } })
    await seen.mock.calls[0].result
    const failures = host.rt.roomOf('r1').log.filter(line => line.reason === 'failed' && line.about === 'b')
    assert.equal(failures.length, 1, 'record the notice failure once')
    assert.equal(host.agentOf('r1').calls.filter(post => post.source.failed?.code === 'API_ERROR').length, 1)
  })
}

for (const mode of ['live', 'reload', 'with handoff', 'notice only']) {
  const standalone = mode === 'notice only'
  test(standalone ? 'R7: a standalone notice delivers its files only on its own reply'
    : 'R5: human input after a notice keeps the file on the requested reply, ' + mode, async t => {
    const host = await startHost(t)
    const dir = mkdtempSync(join(tmpdir(), 'ds-bot-4576-steer-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const path = join(dir, 'report.txt')
    writeFileSync(path, 'report')
    const seen = t.mock.method(host.rt, 'lateRoomReply')
    const request = host.say('Show the file')
    host.beginWithSource('gb', toolNotice)
    if (mode === 'with handoff') host.emit('gb', 'user/message', { source: handoffFor('earlier'), content: [] })
    if (!standalone) host.emit('gb', 'user/message', request)
    if (mode === 'reload') await replayTurn(host, 'gb', [{ source: toolNotice, content: [] }, request])
    host.emit('gb', 'deliverables/presented', { files: [{ path }] })
    host.finish('gb', 'Requested file')
    await seen.mock.calls[0].result
    host.beginWithSource('gb', { kind: 'user' }, 'Another question')
    host.finish('gb', 'Next reply')
    await seen.mock.calls[1].result

    const attached = text => {
      const post = host.agentOf('r1').calls.find(message => JSON.stringify(message.content).includes(text))
      assert.ok(post, text)
      return (post.source.presented ?? []).map(file => file.path)
    }
    assert.deepEqual([attached('Requested file'), attached('Next reply')], [[path], []])
  })
}

for (const scenario of ['archived', 'notice first', 'handoff first']) {
  test('R3: adopt running ' + scenario + ' turn after reload', async t => {
    const { host, callMessage, work } = await openLongDelegation(t)
    const { rt } = host
    await switchWriterPart(host)
    const archived = scenario === 'archived'
    const id = archived ? 'gb' : 'gb-2'
    const bare = handoffFor(callMessage.source.exchangeId)
    const messages = archived ? [callMessage.source] : scenario === 'notice first' ? [toolNotice, bare] : [bare, toolNotice]
    // The old part is gone. Only the queued call protects a non-archived notice.
    if (!archived) host.agentOf(id).inbox.nextTurn.push(callMessage)
    await replayTurn(host, id, messages.map(source => ({ source, content: [] })))
    assert.equal(rt.live.get(id)?.info?.exchangeId, bare.exchangeId)
    const seen = t.mock.method(rt, 'lateRoomReply')
    host.finish(id, 'Adopted result')
    await seen.mock.calls[0].result
    if (archived) assert.ok(rt.roomOf('r1').log.some(line => line.text?.includes('Adopted result')))
    else assert.ok(host.agentOf('r1').calls.some(m => JSON.stringify(m.content).includes('Adopted result')))
    assert.equal(rt.coordDb.getWork(work.workId).status, archived ? 'done' : 'running')
  })
}

for (const mode of ['aborted join', 'completed join', 'promised retry', 'archived retry']) {
  const archived = mode === 'archived retry'
  test((archived ? 'R7: ' : 'R3: ') + mode + ' holds the room exchange until the message reaches the inbox', async t => {
    const { host, callMessage: { source }, bare, work } = await switchedCall(t)
    const { rt } = host
    const retry = archived || mode === 'promised retry'
    if (retry) host.beginWithSource('gb-2', source)
    else {
      host.beginWithSource('gb-2', { kind: SOURCE_KIND, role: 'request', exchangeId: 'busy' })
      host.emit('gb-2', 'user/message', { source, content: [{ type: 'text', text: 'Joined work' }] })
    }
    await rt.lateRoomReply('gb-2', bare, HANDOFF_ACK)
    assert.equal(rt.coordDb.getWork(work.workId).status, 'running')
    const pending = Promise.withResolvers()
    const deliver = rt.deliver
    let dispatch
    rt.deliver = args => {
      if (args.exchangeId !== source.exchangeId) return deliver(args)
      dispatch = args
      return pending.promise
    }
    host.finish('gb-2', retry ? "I'll check the logs." : undefined, { kind: mode === 'aborted join' ? 'aborted' : 'completed' })
    try {
      assert.ok(retry ? dispatch?.retried : dispatch?.deferred)
      if (archived) {
        await switchWriterPart(host, 'gb-2', 'gb-3')
        for (const listener of host.ctx.listeners.get('agent/disposed') ?? []) listener({ agent: host.agentOf('gb-2') })
      }
      await rt.flushOrphanedHandoffExchanges('r1', 'b')
      assert.equal(rt.coordDb.getWork(work.workId).status, 'running', 'a dispatch in flight still owns the exchange')
      host.agentOf('gb-2').inbox.nextTurn.push({ source })
    } finally {
      pending.resolve()
      rt.deliver = deliver
    }
    await new Promise(resolve => setImmediate(resolve))
    if (archived) assert.equal(rt.live.has('gb-2'), false, 'release the retired part after dispatch')
    await rt.flushOrphanedHandoffExchanges('r1', 'b')
    assert.equal(rt.coordDb.getWork(work.workId).status, 'running')
    host.agentOf('gb-2').inbox.nextTurn.length = 0
    await rt.lateRoomReply('gb-2', source, 'Deferred result')
    assert.equal(rt.coordDb.getWork(work.workId).status, 'done')
  })
}

test('R3: a queued follow-up owns the same work before its delivery key changes', async t => {
  const { host, bare, work, callMessage } = await switchedCall(t)
  const { rt } = host
  const source = { ...callMessage.source, exchangeId: 'queued-next', idempotencyKey: 'room-call:' + work.workId + ':queued-next' }
  host.agentOf('gb-2').inbox.nextTurn.push({ source })
  await rt.lateRoomReply('gb-2', bare, HANDOFF_ACK)
  assert.equal(rt.coordDb.getWork(work.workId).status, 'running')
  host.agentOf('gb-2').inbox.nextTurn.length = 0
  await rt.flushOrphanedHandoffExchanges('r1', 'b')
  assert.equal(rt.coordDb.getWork(work.workId).status, 'needs_verification')
})

test('R3: rejected retry releases its orphan after dispatch fails', async t => {
  const { host, bare, work, callMessage } = await switchedCall(t)
  const { rt } = host
  host.beginWithSource('gb-2', callMessage.source)
  await rt.lateRoomReply('gb-2', bare, HANDOFF_ACK)
  const pending = Promise.withResolvers()
  const deliver = rt.deliver
  rt.deliver = args => args.retried ? pending.promise : deliver(args)
  host.finish('gb-2', "I'll check the logs.")
  pending.reject(new Error('retry not enqueued'))
  await new Promise(resolve => setImmediate(resolve))
  rt.deliver = deliver
  assert.equal(rt.coordDb.getWork(work.workId).status, 'needs_verification')
})

test('R3 private: a tool notice does not take over a direct request on reload', async t => {
  const { rt, agentOf, ctx } = await startHost(t)
  const agent = agentOf('b')
  const request = { kind: SOURCE_KIND, role: 'request', exchangeId: 'private-request', senderSessionId: 'a' }
  agent.status = 'running'
  agent.session.snapshotEvents = () => [
    { type: 'turn/start', data: { turn: 1 } },
    ...[toolNotice, request].map(source => ({ type: 'user/message', data: { source, content: [] } })),
  ]
  ctx.get('agents').list = () => [agent]
  await rt.adoptLiveTurnMaps()
  assert.equal(rt.live.get('b')?.info?.exchangeId, request.exchangeId)
})

for (const mode of ['same id', 'new id', 'reload']) {
  test('R4: a forwarded call joining a passing notice survives with ' + mode, async t => {
    const { host, callMessage, bare, work } = await switchedCall(t)
    const { rt } = host
    const id = 'gb-2'
    const source = mode === 'new id'
      ? { ...callMessage.source, exchangeId: 'new', idempotencyKey: 'room-call:' + work.workId + ':new' }
      : callMessage.source
    const messages = [bare, toolNotice, source, source].map(source => ({ source, content: callMessage.content }))
    if (mode === 'reload') {
      await replayTurn(host, id, messages)
    } else {
      host.beginWithSource(id, bare)
      for (const message of messages.slice(1)) host.emit(id, 'user/message', message)
    }
    const pending = Promise.withResolvers()
    const dispatch = t.mock.method(rt, 'deliver', () => pending.promise)
    try {
      host.finish(id, '[PASS]')
      assert.deepEqual(dispatch.mock.calls.map(c => c.arguments[0].exchangeId), [source.exchangeId])
      await rt.flushOrphanedHandoffExchanges('r1', 'b')
      assert.equal(rt.coordDb.getWork(work.workId).status, 'running')
      assert.equal(dispatch.mock.calls[0].arguments[0].work, work.workId)
      host.agentOf(id).inbox.nextTurn.push({ source })
    } finally {
      pending.resolve()
      dispatch.mock.restore()
    }
    await new Promise(resolve => setImmediate(resolve))
    host.agentOf(id).inbox.nextTurn.length = 0
    await rt.lateRoomReply(id, source, 'Deferred answer')
    assert.equal(rt.coordDb.getWork(work.workId).status, 'done')
    assert.equal(rt.roomOf('r1').log.filter(line => line.text?.includes('Deferred answer')).length, 1)
  })
}

for (const mode of ['late', 'abort', 'suppress', 'reload']) {
  test('R4: abandoned handoff is retired on ' + mode, async t => {
    const { host, bare, work } = await switchedCall(t)
    const { rt } = host
    const busy = { kind: SOURCE_KIND, role: 'request', exchangeId: 'busy' }
    if (mode === 'reload') {
      await replayTurn(host, 'gb-2', [busy, bare].map(source => ({ source, content: [] })))
    } else {
      host.beginWithSource('gb-2', mode === 'late' ? busy : bare)
      if (mode === 'late') host.emit('gb-2', 'user/message', { source: bare, content: [] })
      if (mode === 'suppress') rt.live.get('gb-2').suppressedToolJobs = true
    }
    host.finish('gb-2', undefined, { kind: mode === 'abort' ? 'aborted' : 'completed' })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(rt.coordDb.getWork(work.workId).status, 'needs_verification')
  })
}

for (const mode of ['abort', 'suppress', 'notice']) {
  test('R4: ' + mode + ' leaves files and work for the original answer', async t => {
    const { host, callMessage, work } = await openLongDelegation(t)
    const { rt } = host
    const dir = mkdtempSync(join(tmpdir(), 'ds-bot-4576-file-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const path = join(dir, 'report.txt')
    writeFileSync(path, 'report')
    host.emit('gb', 'deliverables/presented', { files: [{ path }] })
    await forwardWriterCall(host, callMessage)
    host.beginWithSource('gb-2', mode === 'notice' ? toolNotice : handoffFor(callMessage.source.exchangeId))
    if (mode === 'suppress') rt.live.get('gb-2').suppressedSubagent = true
    const seen = t.mock.method(rt, 'lateRoomReply')
    host.finish('gb-2', 'Background result', { kind: mode === 'abort' ? 'aborted' : 'completed' })
    if (mode === 'notice') {
      await seen.mock.calls[0].result
      const post = host.agentOf('r1').calls.find(m => JSON.stringify(m.content).includes('Background result'))
      assert.ok(post)
      assert.equal(post.source.presented, undefined)
    }
    assert.equal(rt.coordDb.getWork(work.workId).status, 'running')
    await rt.lateRoomReply('gb', callMessage.source, 'Original answer')
    assert.ok(rt.roomOf('r1').log.some(line => line.text?.includes('Original answer') && line.presented?.some(file => file.path === path)))
  })
}

for (const mode of ['read-only', 'write failure']) {
  test('R4: retain the orphan and waiter when storage reports ' + mode, async t => {
    const { rt, workId, waiter, exchangeId, done } = await waitingWriter(t)
    rt.live.get('gb').switched = true
    const resolved = t.mock.method(waiter, 'resolve')
    if (mode === 'read-only') {
      const readOnly = t.mock.method(rt, 'readOnly', () => 'read-only')
      await rt.flushOrphanedHandoffExchanges('r1', 'b')
      readOnly.mock.restore()
    } else {
      const pause = t.mock.method(rt.coordDb, 'pauseWork', () => { throw new Error('write failed') })
      await assert.rejects(rt.flushOrphanedHandoffExchanges('r1', 'b'), /write failed/)
      pause.mock.restore()
    }
    assert.equal(rt.coordDb.getWork(workId).status, 'running')
    assert.equal(resolved.mock.callCount(), 0)
    assert.ok(rt.roomWaiters.has(exchangeId))
    await rt.flushOrphanedHandoffExchanges('r1', 'b')
    assert.equal(rt.coordDb.getWork(workId).status, 'needs_verification')
    assert.equal(resolved.mock.callCount(), 1)
    await settle(() => done() !== undefined)
  })
}

test('R4: a failed notice passes the failure to the joined round before orphan cleanup', async t => {
  const { host, rt, exchangeId, waiter, done } = await waitingWriter(t)
  rt.live.get('gb').switched = true
  const failed = t.mock.method(waiter, 'fail')
  const resolved = t.mock.method(waiter, 'resolve')
  host.beginWithSource('gb-2', handoffFor(exchangeId))
  host.emit('gb-2', 'user/message', { source: toolNotice, content: [] })
  host.emit('gb-2', 'user/message', host.agentOf('gb').calls.at(-1))
  host.finish('gb-2', undefined, { kind: 'error', error: { code: 'API_ERROR', message: 'boom' } })
  assert.equal(failed.mock.calls[0]?.arguments[0].code, 'API_ERROR')
  assert.equal(resolved.mock.callCount(), 0)
  await settle(() => done() !== undefined)
})

function claimForwardedCall(host, message) {
  const agent = host.agentOf('gb-2')
  for (const listener of host.ctx.listeners.get('agent/inbox/claimed') ?? []) listener({ agent, message })
  assert.equal(host.rt.live.get(agent.id).claimed[0].exchangeId, message.source.exchangeId)
}

for (const mode of ['bare', 'notice', 'different exchange', 'abort', 'suppress']) {
  test('R5: settle a forwarded claim before user/message, ' + mode, async t => {
    const { host, rt, exchangeId, waiter } = await waitingWriter(t, { acknowledge: false })
    rt.live.get('gb').switched = true
    assert.equal(waiter.sessionId, 'gb')
    const failed = t.mock.method(waiter, 'fail')
    const resolved = t.mock.method(waiter, 'resolve')
    host.beginWithSource('gb-2', handoffFor(mode === 'different exchange' ? 'other' : exchangeId))
    if (mode === 'notice') host.emit('gb-2', 'user/message', { source: toolNotice, content: [] })
    if (mode === 'suppress') rt.live.get('gb-2').suppressedSubagent = true
    claimForwardedCall(host, host.agentOf('gb').calls.at(-1))
    const cancelled = mode === 'abort' || mode === 'suppress'
    host.finish('gb-2', undefined, cancelled ? { kind: 'aborted' } : { kind: 'error', error: { code: 'API_ERROR', message: 'boom' } })
    assert.equal(rt.roomWaiters.has(exchangeId), false)
    assert.equal(failed.mock.callCount(), cancelled ? 0 : 1)
    assert.equal(resolved.mock.callCount(), cancelled ? 1 : 0)
    if (cancelled) assert.equal(resolved.mock.calls[0].arguments[0], null)
    else assert.equal(failed.mock.calls[0].arguments[0].code, 'API_ERROR')
  })
}

test('R5: a claimed call without a waiter records the provider failure after switching', async t => {
  const { host, callMessage, bare, work } = await switchedCall(t)
  const { rt } = host
  assert.equal(rt.roomWaiters.has(bare.exchangeId), false)
  assert.equal(callMessage.source.idempotencyKey, work.activeDeliveryKey)
  assert.equal(work.sessionId, 'gb')
  host.beginWithSource('gb-2', bare)
  claimForwardedCall(host, callMessage)
  host.finish('gb-2', undefined, { kind: 'error', error: { code: 'API_ERROR', message: 'boom' } })
  await settle(() => rt.coordDb.getWork(work.workId).status !== 'running')
  assert.equal(rt.coordDb.getWork(work.workId).status, 'failed')
})

for (const mode of ['abort', 'suppress']) {
  test('R5: ' + mode + ' without a forwarded call retires the abandoned exchange', async t => {
    const { host, bare, work } = await switchedCall(t)
    host.beginWithSource('gb-2', bare)
    if (mode === 'suppress') host.rt.live.get('gb-2').suppressedSubagent = true
    host.finish('gb-2', undefined, { kind: mode === 'abort' ? 'aborted' : 'completed' })
    assert.equal(host.rt.coordDb.getWork(work.workId).status, 'needs_verification')
  })
}

test('R5: another member or an obsolete delivery cannot settle the forwarded call', async t => {
  const { host, callMessage, work } = await switchedCall(t)
  const { rt } = host
  assert.equal(rt.settleUnadmittedRoomCall('ga', callMessage.source), false)
  assert.equal(rt.settleUnadmittedRoomCall('gb-2', { ...callMessage.source, idempotencyKey: 'old' }), false)
  assert.equal(rt.coordDb.getWork(work.workId).status, 'running')
})

test('R5: a different member cannot fail the old part’s waiter', async t => {
  const { host, rt, exchangeId, waiter } = await waitingWriter(t, { acknowledge: false })
  const failed = t.mock.method(waiter, 'fail')
  host.beginWithSource('ga', handoffFor('other'))
  for (const listener of host.ctx.listeners.get('agent/inbox/claimed') ?? []) {
    listener({ agent: host.agentOf('ga'), message: host.agentOf('gb').calls.at(-1) })
  }
  host.finish('ga', undefined, { kind: 'error', error: { code: 'API_ERROR', message: 'boom' } })
  assert.equal(failed.mock.callCount(), 0)
  assert.equal(rt.roomWaiters.get(exchangeId), waiter)
})

for (const combined of [false, true]) {
  test('R6: background notice preserves turn trust, handoff=' + combined, async t => {
    const host = await startHost(t)
    const seen = t.mock.method(host.rt, 'lateRoomReply')
    const notice = { ...toolNotice, trust: 'external_untrusted' }
    host.beginWithSource('gb', combined ? handoffFor('handoff') : notice)
    if (combined) host.emit('gb', 'user/message', { source: notice, content: [] })
    // The new part is clean. The reply belongs to the old part's turn.
    await switchWriterPart(host)
    host.finish('gb', 'Background result')
    await seen.mock.calls[0].result
    const post = host.agentOf('r1').calls.find(m => JSON.stringify(m.content).includes('Background result'))
    assert.equal(post.source.trust, 'external_untrusted')
  })
}

test('R6: held notice narration keeps the room busy until publication ends', async t => {
  const { rt, agentOf } = await startHost(t)
  assert.equal(rt.roomHasPendingWork('r1'), false)
  const published = rt.lateRoomReply('gb', { handoffNotice: true }, '[PASS]', { steps: 'Working' })
  const pending = rt.roomHasPendingWork('r1')
  await published
  assert.equal(pending, true)
  const relay = agentOf('r1').calls.at(-1)
  assert.equal(relay.source.progress, true)
  rt.roomRelayTaken('r1', relay.source.exchangeId)
  assert.equal(rt.roomHasPendingWork('r1'), false)
})

test('R6: the archived original member can settle its own unadmitted call', async t => {
  const { host: { rt }, callMessage, work } = await switchedCall(t)
  assert.equal(rt.settleUnadmittedRoomCall('gb', { ...callMessage.source, idempotencyKey: 'stale' }), false)
  assert.equal(rt.settleUnadmittedRoomCall('gb', callMessage.source), true)
  assert.equal(rt.coordDb.getWork(work.workId).status, 'stopped')
})

test('R6: a forwarded claim can fail after a second rollover', async t => {
  const { host, callMessage, bare, work } = await switchedCall(t)
  host.beginWithSource('gb-2', bare)
  claimForwardedCall(host, callMessage)
  await switchWriterPart(host, 'gb-2', 'gb-3')
  host.finish('gb-2', undefined, { kind: 'error', error: { code: 'API_ERROR', message: 'boom' } })
  assert.equal(host.rt.coordDb.getWork(work.workId).status, 'failed')
})

for (const suppressed of [false, true]) {
  test('R6: disposal preserves a forwarded claim for replay, suppressed=' + suppressed, async t => {
    const { host, callMessage, bare, work } = await switchedCall(t)
    host.beginWithSource('gb-2', bare)
    claimForwardedCall(host, callMessage)
    if (suppressed) host.rt.live.get('gb-2').suppressedSubagent = true
    const finish = t.mock.method(host.rt, 'finishLateRoomExchange')
    host.finish('gb-2', undefined, { kind: 'aborted', reason: { kind: 'disposed' } })
    const saved = host.rt.coordDb.getWork(work.workId)
    assert.equal(saved.status, 'running')
    assert.equal(saved.activeDeliveryKey, callMessage.source.idempotencyKey)
    assert.equal(finish.mock.callCount(), 0)
  })
}

test('R6: a work id cannot replace missing membership of the issuing part', async t => {
  const { host: { rt }, callMessage, work } = await switchedCall(t)
  rt.roomOf('r1').segments.b = []
  assert.equal(rt.settleUnadmittedRoomCall('gb', callMessage.source), false)
  assert.equal(rt.settleUnadmittedRoomCall('gb-2', callMessage.source), false)
  assert.equal(rt.coordDb.getWork(work.workId).status, 'running')
})

test('R8: a claim on an archived part protects the call until pre-step forwards it', async t => {
  const { host, callMessage, bare, work } = await switchedCall(t)
  const { rt, agentOf, ctx } = host
  host.finish('gb', '[PASS]')
  const agent = agentOf('gb')
  assert.ok(rt.noteOrphanedHandoffExchange('gb-2', bare))
  for (const listener of ctx.listeners.get('agent/inbox/claimed') ?? []) listener({ agent, message: callMessage })
  await rt.flushOrphanedHandoffExchanges('r1', 'b')
  assert.equal(rt.coordDb.getWork(work.workId).status, 'running')
  const preStep = ctx.listeners.get('agent/pre-step').find(fn => /guardTaskInputPreStep/.test(String(fn)))
  await preStep({ agent, step: 1, messages: [callMessage] }, () => assert.fail('old part must forward'))
  const forwarded = agentOf('gb-2').inbox.nextTurn.shift()
  assert.equal(forwarded.source.exchangeId, callMessage.source.exchangeId)
  await rt.lateRoomReply('gb-2', forwarded.source, 'Forwarded result')
  assert.equal(rt.coordDb.getWork(work.workId).status, 'done')
})

test('R8: archived part events preserve in-flight room delivery and allow turn/start to complete', async t => {
  const { host, callMessage: { source }, bare, work } = await switchedCall(t)
  const { rt } = host
  host.beginWithSource('gb-2', source)
  await rt.lateRoomReply('gb-2', bare, HANDOFF_ACK)
  assert.equal(rt.coordDb.getWork(work.workId).status, 'running')
  const pending = Promise.withResolvers()
  const deliver = rt.deliver
  let dispatch
  rt.deliver = args => {
    if (args.exchangeId !== source.exchangeId) return deliver(args)
    dispatch = args
    return pending.promise
  }
  host.finish('gb-2', "I'll check the logs.")
  try {
    assert.ok(dispatch?.retried)
    await switchWriterPart(host, 'gb-2', 'gb-3')
    for (const listener of host.ctx.listeners.get('agent/disposed') ?? []) listener({ agent: host.agentOf('gb-2') })
    host.emit('gb-2', 'workspace/changes', { files: [] })
    assert.equal(rt.live.get('gb-2')?.roomDeliveries?.size, 1, 'session event must not discard in-flight roomDeliveries')
    host.emit('gb-2', 'turn/start', { turn: 2 })
    assert.equal(rt.live.get('gb-2')?.roomDeliveries?.size, 1, 'turn/start must not discard in-flight roomDeliveries')
    assert.equal(rt.live.get('gb-2')?.turn, 2, 'archived part turn/start must not be dropped')
    await rt.flushOrphanedHandoffExchanges('r1', 'b')
    assert.equal(rt.coordDb.getWork(work.workId).status, 'running', 'in-flight delivery still owns the exchange')
    host.agentOf('gb-2').inbox.nextTurn.push({ source })
  } finally {
    pending.resolve()
    rt.deliver = deliver
  }
  await new Promise(resolve => setImmediate(resolve))
  host.agentOf('gb-2').inbox.nextTurn.length = 0
  host.emit('gb-2', 'user/message', { source, content: [{ type: 'text', text: 'Retry' }] })
  host.emit('gb-2', 'assistant/message', { message: { content: [{ type: 'text', text: 'Recovered archived answer' }] } })
  host.emit('gb-2', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settle(() => rt.coordDb.getWork(work.workId).status === 'done', 3000, 'archived retry turn settles done')
  assert.equal(rt.live.has('gb-2'), false, 'release idle archived part after retried turn completes')
})


// R9: findings from the 19:55 Auto-Review.

test('R9: a standalone subagent-settled notice settles the room work and keeps its presented files', async t => {
  const { host, work } = await openLongDelegation(t)
  const { rt } = host
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-4576-r9-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'report.txt')
  writeFileSync(path, 'report')
  host.emitScoped('gb', 'subagent/start', { id: 'sub1', runId: 'r1', provider: 'spawn', local: true })
  host.finish('gb', 'Waiting for the subagent')
  await settle(() => rt.roomOf('r1').log.some(line => line.text?.includes('Waiting for the subagent')), 3000, 'turn 1 progress')
  assert.equal(rt.coordDb.getWork(work.workId).status, 'running')
  host.emitScoped('gb', 'subagent/end', { id: 'sub1', runId: 'r1', provider: 'spawn', local: true, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'reviewed' }] })
  host.beginWithSource('gb', { kind: 'subagent-settled', form: 'notice', summary: 'Background subagent sub1 finished.', senderSessionId: 'sub1' })
  host.emit('gb', 'deliverables/presented', { files: [{ path }] })
  host.finish('gb', 'Subagent reviewed the report')
  await settle(() => rt.coordDb.getWork(work.workId).status !== 'running', 3000, 'notice settles the work')
  assert.equal(rt.coordDb.getWork(work.workId).status, 'done')
  const line = rt.roomOf('r1').log.find(l => l.text?.includes('Subagent reviewed the report'))
  assert.ok(line, 'the notice reply must reach the room')
  assert.ok(line.presented?.some(file => file.path === path), 'presented files must stay with the notice reply')
})

test('R9: a standalone tool-jobs notice settles the room work and keeps its presented files', async t => {
  const { host, work } = await openLongDelegation(t)
  const { rt } = host
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-4576-r9-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'report.txt')
  writeFileSync(path, 'report')
  host.emit('gb', 'job/registered', { owner: 'gb', jobId: 'j1', toolCall: { callId: 'k1' } })
  host.finish('gb', undefined, { kind: 'aborted', reason: { kind: 'user' } })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(rt.coordDb.getWork(work.workId).status, 'running')
  host.beginWithSource('gb', { kind: 'tool-jobs', form: 'notice', jobId: 'j1' })
  host.emit('gb', 'deliverables/presented', { files: [{ path }] })
  host.finish('gb', 'Background job finished')
  await settle(() => rt.coordDb.getWork(work.workId).status !== 'running', 3000, 'notice settles the work')
  assert.equal(rt.coordDb.getWork(work.workId).status, 'done')
  const line = rt.roomOf('r1').log.find(l => l.text?.includes('Background job finished'))
  assert.ok(line, 'the notice reply must reach the room')
  assert.ok(line.presented?.some(file => file.path === path), 'presented files must stay with the notice reply')
})

for (const mode of ['aborted', 'suppressed']) {
  test('R9: an ' + mode + ' handoffNotice turn records and flushes its orphaned handoff exchange', async t => {
    const { host, bare, work } = await switchedCall(t)
    const { rt } = host
    host.beginWithSource('gb-2', { ...bare, handoffNotice: true, handoff: undefined })
    if (mode === 'suppressed') rt.live.get('gb-2').suppressedSubagent = true
    host.finish('gb-2', undefined, { kind: 'aborted', reason: { kind: 'user' } })
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(rt.coordDb.getWork(work.workId).status, 'needs_verification')
  })
}

test('R9: effort replay fails a forwarded room waiter', async t => {
  const { host, rt, exchangeId, waiter, workId } = await waitingWriter(t, { acknowledge: false })
  const source = host.agentOf('gb').calls.at(-1).source
  assert.equal(source.exchangeId, exchangeId)
  const failed = t.mock.method(waiter, 'fail')
  rt.settleEffortReplay('gb-2', 1, [source], new Error('replay cancelled'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(failed.mock.callCount(), 1)
  assert.equal(rt.roomWaiters.has(exchangeId), false)
  assert.equal(rt.coordDb.getWork(workId).status, 'failed')
})

test('R9: effort replay on an archived part settles its room reports', async t => {
  const { host, rt, exchangeId, waiter } = await waitingWriter(t, { acknowledge: false })
  const source = host.agentOf('gb').calls.at(-1).source
  const reports = t.mock.method(rt, 'settleRoomReports')
  rt.settleEffortReplay('gb', 1, [source], new Error('replay cancelled'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(rt.roomWaiters.has(exchangeId), false)
  assert.equal(waiter === undefined, false)
  assert.ok(reports.mock.callCount() > 0, 'an archived part must settle its room reports after effort replay')
})

// R10: findings from the 00:22 Auto-Review.

test('R10: a concurrent orphan flush is a no-op while the first flush is still settling the room call', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await startHost(t)
  const { rt } = host
  const work = rt.coordDb.createWork({
    workId: 'rw_call_orphan_race',
    botId: 'b',
    kind: 'room_work',
    logicalAddress: 'room:r1:b',
    status: 'running',
    roomId: 'r1',
    originKind: 'group',
    sessionId: 'gb',
    meta: { kind: 'room_call', roomId: 'r1', callerBotId: 'a', calleeBotId: 'b' },
  }).work
  const exchangeId = 'orphan-race-ex'
  let resolved = 0
  rt.roomWaiters.set(exchangeId, { slot: { workId: work.workId }, resolve: () => { resolved += 1 }, fail: () => {} })
  assert.equal(rt.noteOrphanedHandoffExchange('gb', { role: 'handoff', exchangeId, workId: work.workId, handoff: true }), true)
  const first = rt.flushOrphanedHandoffExchanges('r1', 'b')
  const second = rt.flushOrphanedHandoffExchanges('r1', 'b')
  const [settledFirst, settledSecond] = await Promise.all([first, second])
  assert.equal(settledFirst, 2, 'the first flush settles the work and its pending exchange once')
  assert.equal(settledSecond, 0, 'a concurrent flush must skip the exchange that is already in flight')
  assert.equal(resolved, 1, 'the waiter must resolve exactly once')
  assert.equal(rt.coordDb.getWork(work.workId).status, 'stopped')
})

test('R10: noteOrphanedHandoffExchange accepts the explicit workId when the waiter is gone and the delivery key does not match', async t => {
  const { host, bare, work } = await switchedCall(t)
  const { rt } = host
  rt.roomWaiters.delete(bare.exchangeId)
  const raw = new DatabaseSync(rt.coordDb.path)
  raw.prepare('UPDATE works SET active_delivery_key = NULL WHERE work_id = ?').run(work.workId)
  raw.close()
  assert.equal(rt.noteOrphanedHandoffExchange('gb-2', { ...bare, workId: work.workId }), true)
  await rt.flushOrphanedHandoffExchanges('r1', 'b')
  assert.equal(rt.coordDb.getWork(work.workId).status, 'stopped')
})

test('R10: reload adoption does not mark a work-continuing standalone notice as handoffNotice', async t => {
  const { host, work } = await openLongDelegation(t)
  const { rt, ctx } = host
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-4576-r10-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'report.txt')
  writeFileSync(path, 'report')
  host.emitScoped('gb', 'subagent/start', { id: 'sub1', runId: 'r1', provider: 'spawn', local: true })
  host.finish('gb', 'Waiting for the subagent')
  await settle(() => rt.roomOf('r1').log.some(line => line.text?.includes('Waiting for the subagent')), 3000, 'turn 1 progress')
  host.emitScoped('gb', 'subagent/end', { id: 'sub1', runId: 'r1', provider: 'spawn', local: true, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'reviewed' }] })
  // Simulate an in-place plugin reload: the live turn map is empty and adoption
  // rebuilds the running turn from its snapshot events.
  rt.live.delete('gb')
  const events = [
    { type: 'turn/start', time: Date.now(), data: { turn: 2 } },
    { type: 'user/message', time: Date.now(), data: { content: [{ type: 'text', text: 'task' }], source: { kind: 'subagent-settled', form: 'notice', summary: 'Background subagent sub1 finished.', senderSessionId: 'sub1' } } },
  ]
  const origGet = ctx.get?.bind(ctx)
  ctx.get = name => (name === 'agents' ? { list: () => [{ id: 'gb', status: 'running', session: { id: 'gb', snapshotEvents: () => events } }] } : origGet?.(name))
  await rt.adoptLiveTurnMaps()
  ctx.get = origGet
  assert.notEqual(rt.live.get('gb')?.backgroundNotice, true, 'a work-continuing standalone notice must not become handoffNotice on reload')
  host.emit('gb', 'deliverables/presented', { files: [{ path }] })
  host.emit('gb', 'assistant/message', { message: { content: [{ type: 'text', text: 'Subagent reviewed the report' }] } })
  host.emit('gb', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settle(() => rt.coordDb.getWork(work.workId).status !== 'running', 3000, 'notice settles the work after reload')
  assert.equal(rt.coordDb.getWork(work.workId).status, 'done')
  const line = rt.roomOf('r1').log.find(l => l.text?.includes('Subagent reviewed the report'))
  assert.ok(line, 'the notice reply must reach the room')
  assert.ok(line.presented?.some(file => file.path === path), 'presented files must stay with the notice reply')
})

// R11: findings from the 02:49 Auto-Review.

test('R11: a disposed turn/end does not flush orphaned handoff exchanges into active room work', async t => {
  const { host, bare, work } = await switchedCall(t)
  const { rt } = host
  assert.equal(rt.noteOrphanedHandoffExchange('gb-2', bare), true)
  host.beginWithSource('gb-2', bare)
  host.finish('gb-2', undefined, { kind: 'aborted', reason: { kind: 'disposed' } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(rt.coordDb.getWork(work.workId).status, 'running')
})

for (const mode of ['bare', 'handoffNotice']) {
  test('R11: a ' + mode + ' turn that writes a tool call as text is not retried into the active room work', async t => {
    const { host, bare, work } = await switchedCall(t)
    const { rt } = host
    host.beginWithSource('gb-2', mode === 'bare' ? bare : { ...bare, handoffNotice: true, handoff: undefined })
    const deliveries = []
    const deliver = rt.deliver
    rt.deliver = args => { deliveries.push(args); return deliver(args) }
    host.finish('gb-2', 'Let me check that. <tool_call>{"name":"read"}</tool_call>')
    await new Promise(resolve => setImmediate(resolve))
    rt.deliver = deliver
    assert.equal(deliveries.some(d => d.retried === true), false, 'a handoff/notice turn must not be retried as an ordinary room reply')
    assert.notEqual(rt.coordDb.getWork(work.workId).status, 'done')
  })
}

// R12: findings from the 03:59 Auto-Review on f7001130.

test('R12: a work-continuing notice reply keeps its work while an earlier orphaned handoff is flushed during publication', async t => {
  const { host, callMessage, work } = await openLongDelegation(t)
  const { rt } = host
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-4576-r12-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'report.txt')
  writeFileSync(path, 'report')
  host.emitScoped('gb', 'subagent/start', { id: 'sub1', runId: 'r1', provider: 'spawn', local: true })
  const progress = t.mock.method(rt, 'lateRoomReply')
  host.finish('gb', 'Waiting for the subagent')
  await settle(() => progress.mock.callCount() === 1, 3000, 'turn 1 late reply started')
  await progress.mock.calls[0].result
  assert.equal(rt.coordDb.getWork(work.workId).status, 'running')
  assert.equal(rt.noteOrphanedHandoffExchange('gb', handoffFor(callMessage.source.exchangeId)), true)
  let orphanResolved = 0
  rt.roomWaiters.set(callMessage.source.exchangeId, { slot: { workId: work.workId }, resolve: () => { orphanResolved += 1 }, fail: () => {} })
  host.emitScoped('gb', 'subagent/end', { id: 'sub1', runId: 'r1', provider: 'spawn', local: true, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'reviewed' }] })
  host.beginWithSource('gb', { kind: 'subagent-settled', form: 'notice', summary: 'Background subagent sub1 finished.', senderSessionId: 'sub1' })
  host.emit('gb', 'deliverables/presented', { files: [{ path }] })
  host.finish('gb', 'Subagent reviewed the report')
  await settle(() => rt.coordDb.getWork(work.workId).status !== 'running', 3000, 'notice settles the work')
  assert.equal(rt.coordDb.getWork(work.workId).status, 'done')
  const line = rt.roomOf('r1').log.find(l => l.text?.includes('Subagent reviewed the report'))
  assert.ok(line, 'the continuing notice reply must reach the room')
  assert.ok(line.presented?.some(file => file.path === path), 'presented files must stay with the reply')
  await settle(() => orphanResolved === 1, 3000, 'orphaned handoff settles after publishing')
  assert.equal(host.warnings.some(w => w.includes('late room reply dropped because work')), false, 'publication must not be preempted by orphan cleanup')
})

test('R12: a non-room continuation queued for a work keeps it alive during orphan cleanup', async t => {
  const { host, bare, work } = await switchedCall(t)
  const { rt } = host
  rt.liveOf('gb-2').later = [{ info: { kind: SOURCE_KIND, role: 'answer', work: work.workId, exchangeId: 'follow-up' } }]
  assert.ok(rt.noteOrphanedHandoffExchange('gb-2', bare))
  await rt.flushOrphanedHandoffExchanges('r1', 'b')
  assert.equal(rt.coordDb.getWork(work.workId).status, 'running')
})

for (const kind of ['subagent-settled', 'tool-jobs']) {
  for (const handoffFirst of [true, false]) {
    test('R12: a work-continuing ' + kind + ' notice ' + (handoffFirst ? 'after' : 'before') + ' a bare handoff settles the work and keeps its files', async t => {
      const { host, callMessage, work } = await openLongDelegation(t)
      const { rt } = host
      const dir = mkdtempSync(join(tmpdir(), 'ds-bot-4576-r12-'))
      t.after(() => rmSync(dir, { recursive: true, force: true }))
      const path = join(dir, 'report.txt')
      writeFileSync(path, 'report')
      if (kind === 'subagent-settled') {
        host.emitScoped('gb', 'subagent/start', { id: 'sub1', runId: 'r1', provider: 'spawn', local: true })
        host.finish('gb', 'Waiting for the subagent')
        await settle(() => rt.roomOf('r1').log.some(line => line.text?.includes('Waiting for the subagent')), 3000, 'turn 1 progress')
        host.emitScoped('gb', 'subagent/end', { id: 'sub1', runId: 'r1', provider: 'spawn', local: true, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'reviewed' }] })
      } else {
        host.emit('gb', 'job/registered', { owner: 'gb', jobId: 'j1', toolCall: { callId: 'k1' } })
        host.finish('gb', undefined, { kind: 'aborted', reason: { kind: 'user' } })
        await new Promise(resolve => setImmediate(resolve))
        await new Promise(resolve => setImmediate(resolve))
      }
      assert.equal(rt.coordDb.getWork(work.workId).status, 'running')
      host.emit('gb', 'deliverables/presented', { files: [{ path }] })
      await forwardWriterCall(host, callMessage)
      const bare = handoffFor(callMessage.source.exchangeId)
      const notice = kind === 'subagent-settled'
        ? { kind, form: 'notice', summary: 'Background subagent sub1 finished.', senderSessionId: 'sub1' }
        : { kind, form: 'notice', jobId: 'j1' }
      host.beginWithSource('gb-2', handoffFirst ? bare : notice)
      host.emit('gb-2', 'user/message', { source: handoffFirst ? notice : bare, content: [] })
      host.finish('gb-2', 'Background work finished')
      await settle(() => rt.coordDb.getWork(work.workId).status !== 'running', 3000, 'notice settles the work')
      assert.equal(rt.coordDb.getWork(work.workId).status, 'done')
      const line = rt.roomOf('r1').log.find(l => l.text?.includes('Background work finished'))
      assert.ok(line, 'the continuing notice reply must reach the room')
      assert.ok(line.presented?.some(file => file.path === path), 'presented files must stay with the reply')
    })
  }
}

test('R12: a claim on an archived member part records room activity instead of own-chat exchange turns', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await startHost(t)
  const { rt } = host
  host.round('archived-claim', host.say('@Writer report'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  const source = host.agentOf('gb').calls[0].source
  const waiter = rt.roomWaiters.get(source.exchangeId)
  assert.ok(waiter, 'the round waiter must exist')
  host.emit('gb', 'turn/start', { turn: 1 })
  await switchWriterPart(host)
  const activity = t.mock.method(waiter, 'recordActivity')
  const touched = t.mock.method(waiter, 'touchOnClaim')
  host.emit('gb', 'user/message', { source, content: [{ type: 'text', text: 'Forwarded call' }] })
  assert.equal(activity.mock.callCount(), 1)
  assert.equal(activity.mock.calls[0].arguments[0], 1)
  assert.equal(touched.mock.callCount(), 1)
  assert.equal(rt.state.exchangeTurns?.gb, undefined, 'archived member claims must not persist own-chat exchange turns')
})

test('R12: a forwarded claim resets the original part\'s room waiter timer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await startHost(t)
  const { rt } = host
  host.round('forwarded-claim', host.say('@Writer report'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  const source = host.agentOf('gb').calls[0].source
  const waiter = rt.roomWaiters.get(source.exchangeId)
  assert.ok(waiter, 'the round waiter must exist')
  assert.equal(waiter.sessionId, 'gb')
  await switchWriterPart(host)
  const touched = t.mock.method(waiter, 'touchOnClaim')
  host.emit('gb-2', 'turn/start', { turn: 1 })
  host.emit('gb-2', 'user/message', { source, content: [{ type: 'text', text: 'Forwarded call' }] })
  assert.equal(touched.mock.callCount(), 1)
})

test('R12: reload adoption records the first of two bare handoffs before any opening message', async t => {
  const { host, rt, exchangeId, waiter, workId } = await waitingWriter(t, { acknowledge: false })
  rt.live.clear()
  const agent = host.agentOf('gb-2')
  agent.status = 'running'
  agent.session.snapshotEvents = () => [
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'user/message', data: { content: [], source: handoffFor(exchangeId) } },
    { type: 'user/message', data: { content: [], source: handoffFor('second-exchange') } },
  ]
  host.ctx.get('agents').list = () => [agent]
  await rt.adoptLiveTurnMaps()
  assert.equal(rt.live.get('gb-2')?.info?.exchangeId, 'second-exchange')
  const resolved = t.mock.method(waiter, 'resolve')
  await rt.flushOrphanedHandoffExchanges('r1', 'b')
  assert.equal(rt.roomWaiters.has(exchangeId), false)
  assert.equal(resolved.mock.callCount(), 1)
  assert.equal(rt.coordDb.getWork(workId).status, 'needs_verification')
})

test('R12: reload adoption keeps an unrelated standalone notice from settling active work or taking its files', async t => {
  const { host, work } = await openLongDelegation(t)
  const { rt, ctx } = host
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-4576-r12-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'report.txt')
  writeFileSync(path, 'report')
  rt.live.clear()
  const agent = host.agentOf('gb')
  agent.status = 'running'
  agent.session.snapshotEvents = () => [
    { type: 'turn/start', time: Date.now(), data: { turn: 2 } },
    { type: 'user/message', time: Date.now(), data: { content: [{ type: 'text', text: 'task' }], source: { kind: 'agent-message', form: 'notice', summary: 'Unrelated background notice.' } } },
  ]
  const origGet = ctx.get?.bind(ctx)
  ctx.get = name => (name === 'agents' ? { list: () => [agent] } : origGet?.(name))
  await rt.adoptLiveTurnMaps()
  ctx.get = origGet
  assert.equal(rt.live.get('gb')?.backgroundNotice, true, 'an unrelated standalone notice must stay isolated after reload')
  host.emit('gb', 'deliverables/presented', { files: [{ path }] })
  host.emit('gb', 'assistant/message', { message: { content: [{ type: 'text', text: 'Unrelated background notice' }] } })
  host.emit('gb', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settle(() => host.agentOf('r1').calls.some(m => JSON.stringify(m.content).includes('Unrelated background notice')), 3000, 'notice text reaches the room')
  assert.equal(rt.coordDb.getWork(work.workId).status, 'running', 'an unrelated notice must not settle active room work')
  const post = host.agentOf('r1').calls.find(m => JSON.stringify(m.content).includes('Unrelated background notice'))
  assert.ok(post, 'the notice text still reaches the room')
  assert.equal(post.source.presented, undefined, 'the unrelated notice must not take buffered files')
})

// R13: reviewer blockers on the DSH claim-before-user-message order and archived claims.

for (const mode of ['error', 'aborted']) {
  test('R13: shared-exchange bare handoff ' + mode + ' under DSH claim-before-user-message order keeps work running and delivers the real answer once', async t => {
    const { host, rt, exchangeId, workId } = await waitingWriter(t, { acknowledge: false })
    rt.live.get('gb').switched = true
    const roomSource = { ...host.agentOf('gb').calls.at(-1).source }
    const bare = handoffFor(exchangeId)
    const handoffMsg = { id: 'm-h1', role: 'user', content: [{ type: 'text', text: '[Handoff]' }], source: bare }
    const fwdMsg = { id: 'm-fwd', role: 'user', content: [{ type: 'text', text: 'forwarded task' }], source: roomSource }
    const agent2 = host.agentOf('gb-2')
    agent2.inbox.nextTurn.push(handoffMsg, fwdMsg)
    host.emit('gb-2', 'turn/start', { turn: 1 })
    const fireClaimed = msg => {
      for (const listener of host.ctx.listeners.get('agent/inbox/claimed') ?? []) listener({ agent: agent2, message: msg, turn: 1 })
    }
    fireClaimed(handoffMsg)
    fireClaimed(fwdMsg)
    agent2.inbox.nextTurn.length = 0
    host.emit('gb-2', 'user/message', { content: handoffMsg.content, source: bare })
    host.emit('gb-2', 'turn/end', { turn: 1, reason: mode === 'error' ? { kind: 'error', error: { code: 'API_ERROR', message: 'provider down' } } : { kind: 'aborted', reason: { kind: 'user' } } })
    for (let i = 0; i < 12; i += 1) await new Promise(resolve => setImmediate(resolve))
    assert.equal(rt.coordDb.getWork(workId).status, 'running', 'the handoff turn must leave the shared work for the forwarded call')
    host.beginWithSource('gb-2', roomSource, 'forwarded room call retry')
    host.finish('gb-2', 'REAL_SHARED_ANSWER_R13')
    await settle(() => rt.coordDb.getWork(workId).status !== 'running', 3000, 'real answer settles work')
    assert.equal(rt.coordDb.getWork(workId).status, 'done')
    const ledgerLines = rt.roomOf('r1').log.filter(l => l.text?.includes('REAL_SHARED_ANSWER_R13'))
    const posted = host.agentOf('r1').calls.filter(m => JSON.stringify(m.content).includes('REAL_SHARED_ANSWER_R13'))
    assert.equal(ledgerLines.length + posted.length, 1, 'the real answer must reach the room exactly once')
  })
}

test('R13: archived part keeps a claimed call while an in-flight room delivery settles and delivers the real answer once', async t => {
  const { host, bare, callMessage, work } = await switchedCall(t)
  const { rt } = host
  assert.equal(rt.noteOrphanedHandoffExchange('gb-2', bare), true)
  const turnYSource = { ...callMessage.source, exchangeId: 'turn-y-exchange' }
  host.beginWithSource('gb', turnYSource)
  const pending = Promise.withResolvers()
  const origDeliver = rt.deliver
  rt.deliver = args => args.retried === true ? pending.promise : origDeliver(args)
  try {
    host.finish('gb', "I'll check the logs.")
    const agentGb = host.agentOf('gb')
    for (const listener of host.ctx.listeners.get('agent/inbox/claimed') ?? []) {
      listener({ agent: agentGb, message: callMessage, turn: 1 })
    }
    assert.equal(rt.live.get('gb')?.claimed?.length, 1, 'the claimed call must be recorded before delivery settles')
    pending.resolve()
    for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve))
    assert.equal(rt.coordDb.getWork(work.workId).status, 'running', 'the claimed call must keep the work running while pre-step forwarding is pending')
    host.beginWithSource('gb-2', callMessage.source, 'forwarded room call X')
    host.finish('gb-2', 'REAL_ARCHIVED_ANSWER_R13')
    await settle(() => rt.coordDb.getWork(work.workId).status !== 'running', 3000, 'real answer settles work')
    assert.equal(rt.coordDb.getWork(work.workId).status, 'done')
    const ledgerLines = rt.roomOf('r1').log.filter(l => l.text?.includes('REAL_ARCHIVED_ANSWER_R13'))
    const posted = host.agentOf('r1').calls.filter(m => JSON.stringify(m.content).includes('REAL_ARCHIVED_ANSWER_R13'))
    assert.equal(ledgerLines.length + posted.length, 1, 'the real answer must reach the room exactly once')
  } finally {
    rt.deliver = origDeliver
    pending.resolve()
  }
})
