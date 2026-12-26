import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { afterRound } from './relay-rows.js'
import { fakeContext } from './fake-ctx.js'
import { createRuntime } from '../index.js'
import { HANDOFF_ACK, ROOM_WORK_GRACE_MS, SOURCE_KIND } from '../src/host/constants.js'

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
  return { home, ctx, rt, warnings, agentOf, emit, tool, begin, beginWithSource, finish, round, say, takePost }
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

async function switchWriterPart(host, oldId = 'gb', newId = 'gb-2') {
  const room = host.rt.roomOf('r1')
  room.segments ??= {}
  room.segments.b = [...(room.segments.b ?? []), { sessionId: oldId, endedAt: Date.now() }]
  room.sessions.b = newId
  await host.rt.save({ required: true })
  host.rt.pastOwners.set(oldId, { botId: 'b', roomId: 'r1' })
  host.rt.groupOwners.delete(oldId)
  host.rt.groupOwners.set(newId, { botId: 'b', roomId: 'r1' })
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
  // Also make sure a non-empty late reply on the settled/running call didn't leak.
  assert.equal(host.rt.coordDb.getWork(work.workId)?.status, 'running')
})

test('Issue #4576 controls: explicit workId fallback resolves unmapped session of the same bot', async (t) => {
  const { host, work } = await openLongDelegation(t)
  // Simulate an unmapped session whose selfOf still maps to bot b (no groupOwners entry, no segment entry yet).
  host.rt.groupOwners.delete('gb')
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
  await host.rt.lateRoomReply('gb-2', bareHandoffX, 'Understood.')
  // While Y has not completed yet, X stays tracked.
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
  assert.notEqual(settledX?.status, 'running', 'orphaned room_call work X must not stay running forever')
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
  host.rt.pastOwners.set('gb-unindexed', { botId: 'b', roomId: 'r1' })
  assert.equal(host.rt.resolveGroupMemberOwner('gb-unindexed', { roomId: 'r1', workId: work.workId })?.owner?.botId, 'b')

  // Once bot b is removed from room.members, all three paths must return undefined.
  host.rt.groupOwners.set('gb-2', { botId: 'b', roomId: 'r1' })
  host.rt.roomOf('r1').members = ['a', 'c']
  assert.equal(host.rt.resolveGroupMemberOwner('gb-2'), undefined, 'active groupOwners entry must fail once member leaves room')
  assert.equal(host.rt.resolveGroupMemberOwner('gb'), undefined, 'archived pastOwners entry must fail once member leaves room')
  assert.equal(host.rt.resolveGroupMemberOwner('gb-unindexed', { roomId: 'r1', workId: work.workId }), undefined, 'explicit workId fallback must fail once member leaves room')
})
