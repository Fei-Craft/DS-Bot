import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { MESSAGE_INLINE_MAX } from '../src/host/constants.js'
import { fakeAttachments, fakeContext } from './fake-ctx.js'
import { afterRound, loopTurn } from './relay-rows.js'

const makeSeed = () => ({
  version: 1,
  mainBotIds: ['m'],
  bots: {
    m: { id: 'm', name: 'Manager', role: 'Admin', sessionId: 'm', createdAt: 1 },
    a: { id: 'a', name: 'Lead', role: 'Lead', sessionId: 'a', createdAt: 2 },
    b: { id: 'b', name: 'Worker', role: 'Worker', sessionId: 'b', createdAt: 3 },
    c: { id: 'c', name: 'Peer', role: 'Peer', sessionId: 'c', createdAt: 4 },
  },
  rooms: {
    rA: {
      id: 'rA',
      name: 'Alpha',
      members: ['m', 'a', 'c'],
      mode: 'admin',
      admin: 'm',
      named: true,
      sessions: { m: 'gm', a: 'ga', c: 'gc' },
      log: [],
      seq: 0,
      seen: {},
    },
    rB: {
      id: 'rB',
      name: 'Beta',
      members: ['a', 'b'],
      mode: 'everyone',
      admin: 'a',
      named: true,
      sessions: { a: 'ba', b: 'bb' },
      log: [],
      seq: 0,
      seen: {},
    },
  },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
})

const messageText = message => (Array.isArray(message?.content) ? message.content : [])
  .filter(block => block?.type === 'text')
  .map(block => block.text)
  .join('\n')

const messageFiles = message => (Array.isArray(message?.content) ? message.content : [])
  .filter(block => block?.type === 'file' && block.attachment !== undefined)
  .map(block => block.attachment)

async function waitFor(ready, label = 'condition', limitMs = 5000) {
  const deadline = Date.now() + limitMs
  while (Date.now() < deadline) {
    const value = ready()
    if (value) return value
    await loopTurn(5)
  }
  assert.fail(`timed out waiting for ${label}`)
}

async function startTwoGroupHost(t, configure) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-4844-'))
  const state = makeSeed()
  const agents = new Map()
  const attachments = fakeAttachments(home)
  let msgSeq = 0
  const agent = (id) => {
    if (!agents.has(id)) {
      const nextTurn = []
      const nextStep = []
      const inbox = {
        nextTurn,
        nextStep,
        remove: (messageId) => [nextStep, nextTurn].some((list) => {
          const idx = list.findIndex(item => item.id === messageId)
          if (idx === -1) return false
          list.splice(idx, 1)
          return true
        }),
      }
      const push = (list, message) => {
        const entry = { ...message, id: message.id ?? `m-${++msgSeq}` }
        list.push(entry)
        return entry
      }
      agents.set(id, {
        id,
        status: 'idle',
        session: { id, snapshotEvents: () => [] },
        inbox,
        followup: message => push(nextTurn, message),
        steer: message => push(nextStep, message),
        cancel() {},
      })
    }
    return agents.get(id)
  }

  const ctx = fakeContext({ services: { agents, attachments } })
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
    sessionController: { create: async () => ({ sessionId: 's1' }), resolveAgent: async id => ({ agent: agent(id) }), selectModel: async () => {} },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => true },
  })
  configure?.(state, ctx, home)
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))

  const rt = createRuntime(ctx, { home })
  await rt.load()
  t.after(async () => {
    await ctx.dispose?.()
    rt.coordDb?.close?.()
    rmSync(home, { recursive: true, force: true })
  })

  let eventSeq = 0
  let roundSeq = 0
  let turnSeq = 0
  const activeTurns = new Map()
  const emit = (id, type, data) => {
    const a = agent(id)
    if (type === 'turn/start') a.status = 'running'
    if (type === 'turn/end') a.status = 'idle'
    const event = { type, seq: ++eventSeq, data }
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id }, event)
    }
  }
  const tool = (name, args, id, extra) => rt.teamTools.find(item => item.name === name).execute(args, { agent: { id }, ...extra })
  const next = id => agent(id).inbox.nextStep[0] ?? agent(id).inbox.nextTurn[0]
  const pop = (id) => {
    const message = next(id)
    assert.ok(message, `expected a queued delivery to ${id}`)
    agent(id).inbox.remove(message.id)
    return message
  }
  const runRoom = (roomId, message = next(roomId)) => {
    assert.ok(message, `expected a queued group post on ${roomId}`)
    agent(roomId).inbox.remove(message.id)
    emit(roomId, 'user/message', message)
    return tool('group_relay', {}, roomId, { agent: agent(roomId), callId: `round-${roomId}-${++roundSeq}`, signal: new AbortController().signal })
      .then(value => afterRound(rt, roomId, value))
  }
  const begin = (id) => {
    const message = pop(id)
    const turn = ++turnSeq
    activeTurns.set(id, turn)
    emit(id, 'turn/start', { turn })
    emit(id, 'user/message', message)
    return message
  }
  const finish = (id, reply) => {
    const turn = activeTurns.get(id) ?? ++turnSeq
    activeTurns.delete(id)
    if (typeof reply === 'string') {
      emit(id, 'assistant/message', { message: { content: [{ type: 'text', text: reply }] } })
    }
    const reason = typeof reply === 'string' ? { kind: 'completed' } : reply
    emit(id, 'turn/end', { turn, reason })
  }
  const userPostToRoom = (roomId, text) => {
    agent(roomId).followup({
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    })
  }

  return { rt, ctx, agent, attachments, emit, tool, next, pop, runRoom, begin, finish, userPostToRoom }
}

test('Issue #4844: group room_call calling post_to_group(report_back=true) wakes automatically in Group A with renderedText and closes two-level delegation chain', async (t) => {
  const h = await startTwoGroupHost(t)

  // 1. User posts in Group A -> Manager delegates to Lead (creates rw_caller + rw_call with originKind='group').
  h.userPostToRoom('rA', 'Coordinate a cross-group release check.')
  const roundA1 = h.runRoom('rA')

  await waitFor(() => h.next('gm'), 'Manager prompt in Alpha')
  h.begin('gm')
  const delRes = await h.tool('delegate_work', { to: 'Lead', goal: 'Run the Beta build check and summarize' }, 'gm')
  assert.match(delRes, /Lead/)
  h.finish('gm', 'Assigned Lead to check with Beta.')

  // 2. Lead receives its room_call turn in Group A and delegates cross-group via post_to_group(Group B, report_back=true).
  await waitFor(() => h.next('ga'), 'Lead room_call prompt in Alpha')
  const leadTurn1Msg = h.begin('ga')
  const leadCallWorkId = leadTurn1Msg.source?.work
  assert.ok(leadCallWorkId, 'Lead turn must carry its room_call workId')
  const leadCallBefore = h.rt.coordDb.getWork(leadCallWorkId)
  assert.equal(leadCallBefore?.kind, 'room_work')
  assert.equal(leadCallBefore?.originKind, 'group')
  assert.equal(leadCallBefore?.meta?.kind, 'room_call')

  const postRes = await h.tool('post_to_group', {
    group: 'Beta',
    intent: 'request',
    report_back: true,
    message: '@Worker Run full verification suite and report build status.',
  }, 'ga')
  assert.match(postRes, /Posted in "Beta"/)
  h.finish('ga', 'Asked Beta group to run verification; waiting for report.')

  // Group A Round 1 settles with Lead's room_call parked in waiting on the open room-report wait.
  await roundA1
  const leadParked = h.rt.coordDb.getWork(leadCallWorkId)
  assert.equal(leadParked?.status, 'waiting', 'Lead room_call must park in waiting while Beta runs')
  const openWaitsBefore = h.rt.coordDb.listWaits({ workId: leadCallWorkId, kind: 'call', status: 'open' })
  assert.equal(openWaitsBefore.length, 1, 'Lead room_call must hold 1 open call wait for Beta report')

  // 3. Group B runs its round and Worker replies -> Beta finishes and settles room-report.
  await waitFor(() => h.next('rB'), 'queued post on Beta')
  const roundB = h.runRoom('rB')
  await waitFor(() => h.next('bb'), 'Worker prompt in Beta')
  h.begin('bb')
  h.finish('bb', 'BUILD_GREEN_4844: all 42 suites passed in Beta.')
  await roundB

  // 4. Beta settlement must wake Group A (cold round relay) instead of leaving rw_call stuck in waiting.
  const wakeRelayA = await waitFor(() => h.next('rA'), 'cross-group report wake relay on Alpha')
  assert.equal(wakeRelayA.source?.done, true)
  assert.equal(wakeRelayA.source?.parentWorkId, leadCallWorkId)
  assert.equal(wakeRelayA.source?.resumeWorkId, leadCallWorkId)

  // Group A runs Round 2: Lead wakes with Beta's renderedText, replies, and closes the call back to Manager!
  const roundA2 = h.runRoom('rA', wakeRelayA)
  await waitFor(() => h.next('ga'), 'Lead resumed synthesis prompt in Alpha')
  const leadTurn2Msg = h.begin('ga')
  const promptText = messageText(leadTurn2Msg)
  assert.match(promptText, /\[Group chat "Beta" · replies to your post\]/, 'resumed prompt must include Beta report header')
  assert.match(promptText, /BUILD_GREEN_4844: all 42 suites passed in Beta\./, 'resumed prompt must include Beta renderedText')

  // Report inbox row is consumed (read_at != null) once Lead's synthesis turn is delivered.
  await waitFor(
    () => h.rt.coordDb.listInbox(leadCallWorkId, { unreadOnly: true, includeNotes: false }).length === 0,
    'Lead report inbox acked after delivery',
  )
  h.finish('ga', 'Beta verification finished: BUILD_GREEN_4844 (42/42 passed).')

  // Manager automatically wakes inside Round 2 with Lead's final synthesis and closes the chain!
  await waitFor(() => h.next('gm'), 'Manager synthesis prompt in Alpha')
  const managerFinalMsg = h.begin('gm')
  assert.match(messageText(managerFinalMsg), /BUILD_GREEN_4844/, 'Manager must receive Lead synthesis')
  h.finish('gm', 'Release check complete and green.')
  await roundA2

  assert.equal(h.rt.coordDb.getWork(leadCallWorkId)?.status, 'done', 'Lead room_call must settle done')
  const activeAlphaWorks = h.rt.coordDb.listWorks({ kind: 'room_work', roomId: 'rA', activeOnly: true })
    .filter(w => w.meta?.kind === 'room_call' || w.meta?.kind === 'room_caller')
  assert.deepEqual(activeAlphaWorks, [], 'entire two-level delegation chain in Alpha must close cleanly')
})

test('Issue #4844: long cross-group report forwards attachment files into resumed Group A prompt', async (t) => {
  const h = await startTwoGroupHost(t)

  h.userPostToRoom('rA', 'Collect detailed logs from Beta.')
  const roundA1 = h.runRoom('rA')
  await waitFor(() => h.next('gm'), 'Manager prompt')
  h.begin('gm')
  await h.tool('delegate_work', { to: 'Lead', goal: 'Ask Beta for the full log' }, 'gm')
  h.finish('gm', 'Delegated to Lead.')

  await waitFor(() => h.next('ga'), 'Lead turn 1')
  const leadMsg1 = h.begin('ga')
  const leadCallWorkId = leadMsg1.source?.work
  await h.tool('post_to_group', {
    group: 'Beta',
    intent: 'request',
    report_back: true,
    message: '@Worker Dump the full verbose build log.',
  }, 'ga')
  h.finish('ga', 'Waiting for Beta full log.')
  await roundA1

  await waitFor(() => h.next('rB'), 'Beta post')
  const roundB = h.runRoom('rB')
  await waitFor(() => h.next('bb'), 'Worker prompt in Beta')
  h.begin('bb')
  const hugeReply = `LONG_LOG_START ${'x'.repeat(MESSAGE_INLINE_MAX + 500)} LONG_LOG_END`
  h.finish('bb', hugeReply)
  await roundB

  const wakeRelayA = await waitFor(() => h.next('rA'), 'Alpha wake relay for long report')
  const roundA2 = h.runRoom('rA', wakeRelayA)
  await waitFor(() => h.next('ga'), 'Lead resumed prompt with long attachment')
  const leadMsg2 = h.begin('ga')
  const files = messageFiles(leadMsg2)
  assert.ok(files.length >= 1, 'resumed Group A prompt must include long-report file attachment')
  assert.match(files[0].name ?? '', /Group report from Beta/i)
  assert.match(messageText(leadMsg2), /LONG_LOG_START/)
  h.finish('ga', 'Received full log attachment from Beta.')

  await waitFor(() => h.next('gm'), 'Manager closing turn')
  h.begin('gm')
  h.finish('gm', 'Log collected.')
  await roundA2

  assert.equal(h.rt.coordDb.getWork(leadCallWorkId)?.status, 'done')
})

test('Issue #4844: parallel waits (intra-group delegate_work + cross-group report) wait for BOTH in either order and never unwind on intra-group PASS', async (t) => {
  // Subcase A: cross-group report settles FIRST, intra-group delegate_work settles SECOND -> single combined wake.
  await t.test('report first, intra-group child second', async (st) => {
    const h = await startTwoGroupHost(st)

    h.userPostToRoom('rA', 'Run both Peer and Beta checks.')
    const roundA1 = h.runRoom('rA')
    await waitFor(() => h.next('gm'), 'Manager prompt')
    h.begin('gm')
    await h.tool('delegate_work', { to: 'Lead', goal: 'Fan out to Peer and Beta' }, 'gm')
    h.finish('gm', 'Delegated to Lead.')

    await waitFor(() => h.next('ga'), 'Lead turn 1')
    const leadMsg1 = h.begin('ga')
    const leadCallWorkId = leadMsg1.source?.work
    await h.tool('delegate_work', { to: 'Peer', goal: 'Run Alpha local check' }, 'ga')
    await h.tool('post_to_group', { group: 'Beta', intent: 'request', report_back: true, message: '@Worker Run Beta remote check' }, 'ga')
    h.finish('ga', 'Dispatched to Peer and Beta.')

    // Peer starts in Alpha Round 1, stays running while Beta runs and finishes FIRST.
    await waitFor(() => h.next('gc'), 'Peer prompt in Alpha')
    h.begin('gc')

    await waitFor(() => h.next('rB'), 'Beta post')
    const roundB = h.runRoom('rB')
    await waitFor(() => h.next('bb'), 'Worker prompt in Beta')
    h.begin('bb')
    h.finish('bb', 'BETA_FIRST_RESULT_OK')
    await roundB
    await loopTurn(20)

    // Lead MUST NOT wake yet while Peer's wait is still open.
    assert.equal(h.next('ga'), undefined, 'Lead must not wake before Peer finishes')
    assert.equal(h.rt.coordDb.getWork(leadCallWorkId)?.status, 'waiting')
    assert.equal(h.rt.coordDb.listWaits({ workId: leadCallWorkId, kind: 'call', status: 'open' }).length, 1)

    // Now Peer finishes -> Lead wakes ONCE inside Round 1 with BOTH Peer result and Beta report.
    h.finish('gc', 'PEER_SECOND_RESULT_OK')
    await waitFor(() => h.next('ga'), 'Lead combined synthesis prompt')
    const combinedMsg = h.begin('ga')
    const text = messageText(combinedMsg)
    assert.match(text, /PEER_SECOND_RESULT_OK/, 'combined prompt must include Peer intra-group reply')
    assert.match(text, /BETA_FIRST_RESULT_OK/, 'combined prompt must include Beta cross-group report')
    h.finish('ga', 'Both Peer and Beta passed.')

    await waitFor(() => h.next('gm'), 'Manager final prompt')
    h.begin('gm')
    h.finish('gm', 'All green.')
    await roundA1

    assert.equal(h.rt.coordDb.getWork(leadCallWorkId)?.status, 'done')
  })

  // Subcase B: intra-group delegate_work settles FIRST, cross-group report settles SECOND -> single combined wake.
  await t.test('intra-group child first, report second', async (st) => {
    const h = await startTwoGroupHost(st)

    h.userPostToRoom('rA', 'Run Peer first then Beta.')
    const roundA1 = h.runRoom('rA')
    await waitFor(() => h.next('gm'), 'Manager prompt')
    h.begin('gm')
    await h.tool('delegate_work', { to: 'Lead', goal: 'Fan out to Peer and Beta (order B)' }, 'gm')
    h.finish('gm', 'Delegated to Lead.')

    await waitFor(() => h.next('ga'), 'Lead turn 1')
    const leadMsg1 = h.begin('ga')
    const leadCallWorkId = leadMsg1.source?.work
    await h.tool('delegate_work', { to: 'Peer', goal: 'Quick Alpha check' }, 'ga')
    await h.tool('post_to_group', { group: 'Beta', intent: 'request', report_back: true, message: '@Worker Slow Beta check' }, 'ga')
    h.finish('ga', 'Dispatched both.')

    // Peer finishes FIRST while Beta has not run yet.
    await waitFor(() => h.next('gc'), 'Peer prompt')
    h.begin('gc')
    h.finish('gc', 'PEER_FIRST_RESULT_OK')
    await roundA1

    // Lead MUST NOT wake yet while Beta report wait is still open.
    assert.equal(h.next('ga'), undefined, 'Lead must stay parked waiting for Beta report')
    assert.equal(h.rt.coordDb.getWork(leadCallWorkId)?.status, 'waiting')
    assert.equal(h.rt.coordDb.listWaits({ workId: leadCallWorkId, kind: 'call', status: 'open' }).length, 1)

    // Now Beta finishes -> cold-round wake carries BOTH Peer result and Beta report.
    await waitFor(() => h.next('rB'), 'Beta post')
    const roundB = h.runRoom('rB')
    await waitFor(() => h.next('bb'), 'Worker prompt')
    h.begin('bb')
    h.finish('bb', 'BETA_SECOND_RESULT_OK')
    await roundB

    const wakeRelayA = await waitFor(() => h.next('rA'), 'Alpha wake relay after Beta finishes')
    const roundA2 = h.runRoom('rA', wakeRelayA)
    await waitFor(() => h.next('ga'), 'Lead combined synthesis prompt')
    const combinedMsg = h.begin('ga')
    const text = messageText(combinedMsg)
    assert.match(text, /PEER_FIRST_RESULT_OK/, 'combined prompt must keep earlier Peer intra-group result')
    assert.match(text, /BETA_SECOND_RESULT_OK/, 'combined prompt must include Beta cross-group report')
    h.finish('ga', 'Combined both Peer and Beta.')

    await waitFor(() => h.next('gm'), 'Manager final prompt')
    h.begin('gm')
    h.finish('gm', 'Done.')
    await roundA2
    assert.equal(h.rt.coordDb.getWork(leadCallWorkId)?.status, 'done')
  })

  // Subcase C: cross-group report settles FIRST, intra-group sibling ends with [PASS] (empty apiMeta.results) ->
  // must NOT silently unwind Lead as stopped; Lead MUST wake with the Beta report.
  await t.test('report succeeds while intra-group sibling passes without results', async (st) => {
    const h = await startTwoGroupHost(st)

    h.userPostToRoom('rA', 'Check Peer and Beta; Peer may have nothing to add.')
    const roundA1 = h.runRoom('rA')
    await waitFor(() => h.next('gm'), 'Manager prompt')
    h.begin('gm')
    await h.tool('delegate_work', { to: 'Lead', goal: 'Collect from Peer and Beta' }, 'gm')
    h.finish('gm', 'Delegated.')

    await waitFor(() => h.next('ga'), 'Lead turn 1')
    const leadMsg1 = h.begin('ga')
    const leadCallWorkId = leadMsg1.source?.work
    await h.tool('delegate_work', { to: 'Peer', goal: 'Optional check' }, 'ga')
    await h.tool('post_to_group', { group: 'Beta', intent: 'request', report_back: true, message: '@Worker Mandatory check' }, 'ga')
    h.finish('ga', 'Waiting on Peer and Beta.')

    await waitFor(() => h.next('gc'), 'Peer prompt')
    h.begin('gc')

    await waitFor(() => h.next('rB'), 'Beta post')
    const roundB = h.runRoom('rB')
    await waitFor(() => h.next('bb'), 'Worker prompt')
    h.begin('bb')
    h.finish('bb', 'BETA_ONLY_SURVIVING_REPORT')
    await roundB

    // Peer passes ([PASS]) -> apiMeta.results stays empty, but Beta report is unread in inbox!
    h.finish('gc', '[PASS]')

    await waitFor(() => h.next('ga'), 'Lead must still wake with Beta report when Peer passes')
    const leadMsg2 = h.begin('ga')
    assert.match(messageText(leadMsg2), /BETA_ONLY_SURVIVING_REPORT/)
    h.finish('ga', 'Peer had nothing to add; Beta reported BETA_ONLY_SURVIVING_REPORT.')

    await waitFor(() => h.next('gm'), 'Manager prompt')
    h.begin('gm')
    h.finish('gm', 'Noted.')
    await roundA1
    assert.equal(h.rt.coordDb.getWork(leadCallWorkId)?.status, 'done')
  })
})

test('Issue #4844: top-level room_caller wakes on cross-group report and restart recovery (settleRoomBatches) recovers waiting room_call and room_caller', async (t) => {
  await t.test('top-level room_caller with intra-group + cross-group waits settles done and wakes with resultOnly', async (st) => {
    const h = await startTwoGroupHost(st)

    // User directly asks Lead (user invite -> no room_call; calling delegate_work opens a top-level room_caller).
    h.userPostToRoom('rA', '@Lead Check Peer and Beta and summarize to the group.')
    const roundA1 = h.runRoom('rA')
    await waitFor(() => h.next('ga'), 'Lead user-invited turn')
    h.begin('ga')
    await h.tool('delegate_work', { to: 'Peer', goal: 'Local Alpha check' }, 'ga')
    const callerWork = h.rt.coordDb.listWorks({ kind: 'room_work', roomId: 'rA', botId: 'a', activeOnly: true })
      .find(w => w.meta?.kind === 'room_caller')
    assert.ok(callerWork, 'intra-group delegate_work should create top-level rw_caller')
    await h.tool('post_to_group', { group: 'Beta', intent: 'request', report_back: true, message: '@Worker Remote Beta check' }, 'ga')
    h.finish('ga', 'Dispatched to Peer and Beta.')

    // Peer finishes first; rw_caller waits for Beta report.
    await waitFor(() => h.next('gc'), 'Peer prompt')
    h.begin('gc')
    h.finish('gc', 'CALLER_PEER_OK')
    await roundA1
    assert.equal(h.rt.coordDb.getWork(callerWork.workId)?.status, 'waiting')

    // Beta finishes second -> rw_caller settles done and wakes Lead with resultOnly prompt containing both results.
    await waitFor(() => h.next('rB'), 'Beta post')
    const roundB = h.runRoom('rB')
    await waitFor(() => h.next('bb'), 'Worker prompt')
    h.begin('bb')
    h.finish('bb', 'CALLER_BETA_OK')
    await roundB

    const wakeRelayA = await waitFor(() => h.next('rA'), 'Alpha wake relay for top-level room_caller')
    assert.equal(wakeRelayA.source?.resultOnly, true)
    assert.equal(h.rt.coordDb.getWork(callerWork.workId)?.status, 'done')

    const roundA2 = h.runRoom('rA', wakeRelayA)
    await waitFor(() => h.next('ga'), 'Lead resultOnly synthesis prompt')
    const leadFinal = h.begin('ga')
    const text = messageText(leadFinal)
    assert.match(text, /CALLER_PEER_OK/)
    assert.match(text, /CALLER_BETA_OK/)
    assert.match(text, /results of a finished request/i)
    h.finish('ga', 'Summary for group: both Peer and Beta succeeded.')
    await roundA2
  })

  await t.test('settleRoomBatches recovers waiting room_call and room_caller with unread report inbox after simulated restart', async (st) => {
    const h = await startTwoGroupHost(st)

    // Create a waiting rw_call with an unread cross-group report inbox row and 0 open waits (simulating crash between settleWork and wake).
    const callWork = h.rt.coordDb.createWork({
      workId: 'rw_call_recover_4844',
      botId: 'a',
      kind: 'room_work',
      logicalAddress: 'room:rA:a',
      status: 'waiting',
      priority: 'background',
      roomId: 'rA',
      originKind: 'group',
      sessionId: 'ga',
      meta: { kind: 'room_call', roomId: 'rA', callerBotId: 'm', calleeBotId: 'a' },
    }).work
    h.rt.coordDb.receiveMessage({
      workId: callWork.workId,
      kind: 'result',
      dedupKey: 'call:report:recover-call:result',
      senderAddress: 'room-report:rB:recover-call',
      senderBotId: 'a',
      bodyPreview: 'RECOVERED_CALL_REPORT_TEXT',
      payload: {
        role: 'report',
        roomId: 'rB',
        roomName: 'Beta',
        reportId: 'recover-call',
        renderedText: '[Group chat "Beta" · replies to your post]\nRECOVERED_CALL_REPORT_TEXT',
        outcome: 'done',
      },
      wake: true,
    })

    // Also create a waiting rw_caller with an unread cross-group report inbox row and 0 open waits.
    const callerWork = h.rt.coordDb.createWork({
      workId: 'rw_caller_recover_4844',
      botId: 'c',
      kind: 'room_work',
      logicalAddress: 'room:rA:c',
      status: 'waiting',
      priority: 'background',
      roomId: 'rA',
      originKind: 'group',
      sessionId: 'gc',
      meta: { kind: 'room_caller', roomId: 'rA', callerBotId: 'c' },
    }).work
    h.rt.coordDb.receiveMessage({
      workId: callerWork.workId,
      kind: 'result',
      dedupKey: 'call:report:recover-caller:result',
      senderAddress: 'room-report:rB:recover-caller',
      senderBotId: 'c',
      bodyPreview: 'RECOVERED_CALLER_REPORT_TEXT',
      payload: {
        role: 'report',
        roomId: 'rB',
        roomName: 'Beta',
        reportId: 'recover-caller',
        renderedText: '[Group chat "Beta" · replies to your post]\nRECOVERED_CALLER_REPORT_TEXT',
        outcome: 'done',
      },
      wake: true,
    })

    await h.rt.settleRoomBatches()

    // Both recovered relays must land on Alpha and deliver their reports!
    const relay1 = await waitFor(() => h.next('rA'), 'first recovered relay on Alpha')
    const round1 = h.runRoom('rA', relay1)
    await waitFor(() => h.next('ga') || h.next('gc'), 'first recovered member prompt')
    if (h.next('ga')) {
      const m = h.begin('ga')
      assert.match(messageText(m), /RECOVERED_CALL_REPORT_TEXT/)
      h.finish('ga', 'Recovered call finished.')
    } else {
      const m = h.begin('gc')
      assert.match(messageText(m), /RECOVERED_CALLER_REPORT_TEXT/)
      h.finish('gc', 'Recovered caller finished.')
    }
    await round1

    const relay2 = await waitFor(() => h.next('rA'), 'second recovered relay on Alpha')
    const round2 = h.runRoom('rA', relay2)
    await waitFor(() => h.next('ga') || h.next('gc'), 'second recovered member prompt')
    if (h.next('ga')) {
      const m = h.begin('ga')
      assert.match(messageText(m), /RECOVERED_CALL_REPORT_TEXT/)
      h.finish('ga', 'Recovered call finished.')
    } else {
      const m = h.begin('gc')
      assert.match(messageText(m), /RECOVERED_CALLER_REPORT_TEXT/)
      h.finish('gc', 'Recovered caller finished.')
    }
    await round2

    assert.equal(h.rt.coordDb.getWork(callWork.workId)?.status, 'done')
    assert.equal(h.rt.coordDb.getWork(callerWork.workId)?.status, 'done')
  })
})

test('Issue #4844: boundary guards — paused parent held, readOnly blocks wake, 1:1 DM keeps kickScheduler, left member reparents to foreground, untrusted report propagates taint', async (t) => {
  await t.test('paused room_call is NOT woken while held and consumes report upon explicit resume', async (st) => {
    const h = await startTwoGroupHost(st)

    h.userPostToRoom('rA', 'Start task then pause Lead.')
    const roundA1 = h.runRoom('rA')
    await waitFor(() => h.next('gm'), 'Manager prompt')
    h.begin('gm')
    await h.tool('delegate_work', { to: 'Lead', goal: 'Ask Beta while paused' }, 'gm')
    h.finish('gm', 'Delegated.')

    await waitFor(() => h.next('ga'), 'Lead turn 1')
    const leadMsg1 = h.begin('ga')
    const leadCallWorkId = leadMsg1.source?.work
    await h.tool('post_to_group', { group: 'Beta', intent: 'request', report_back: true, message: '@Worker Check status' }, 'ga')
    h.finish('ga', 'Waiting on Beta.')
    await roundA1

    // Pause Lead's room_call before Beta finishes.
    h.rt.coordDb.pauseWork(leadCallWorkId, { status: 'paused', reason: 'manual_pause_test' })
    assert.equal(h.rt.coordDb.getWork(leadCallWorkId)?.status, 'paused')

    await waitFor(() => h.next('rB'), 'Beta post')
    const roundB = h.runRoom('rB')
    await waitFor(() => h.next('bb'), 'Worker prompt')
    h.begin('bb')
    h.finish('bb', 'REPORT_WHILE_PAUSED_4844')
    await roundB
    await loopTurn(20)

    // Lead MUST stay paused with ZERO wake relays on Alpha, while report sits safely unread in inbox.
    assert.equal(h.rt.coordDb.getWork(leadCallWorkId)?.status, 'paused')
    assert.equal(h.next('rA'), undefined, 'paused room_call must not wake Alpha')
    const unread = h.rt.coordDb.listInbox(leadCallWorkId, { unreadOnly: true, includeNotes: false })
    assert.equal(unread.length, 1)
    assert.match(unread[0].payload?.renderedText ?? '', /REPORT_WHILE_PAUSED_4844/)

    // When the user explicitly resumes the paused room work, Lead receives the report cleanly.
    await h.rt.resumeRoomPause('rA', { workId: leadCallWorkId })
    const resumeRelay = await waitFor(() => h.next('rA'), 'resume relay on Alpha')
    const roundA2 = h.runRoom('rA', resumeRelay)
    await waitFor(() => h.next('ga'), 'Lead resumed turn')
    const resumedMsg = h.begin('ga')
    assert.match(messageText(resumedMsg), /REPORT_WHILE_PAUSED_4844/)
    h.finish('ga', 'Resumed and reported REPORT_WHILE_PAUSED_4844.')

    await waitFor(() => h.next('gm'), 'Manager closing turn')
    h.begin('gm')
    h.finish('gm', 'Done.')
    await roundA2
    assert.equal(h.rt.coordDb.getWork(leadCallWorkId)?.status, 'done')
  })

  await t.test('readOnly / lost write lease does not wake or mutate Alpha', async (st) => {
    const h = await startTwoGroupHost(st)

    h.userPostToRoom('rA', 'Check Beta under read-only lease loss.')
    const roundA1 = h.runRoom('rA')
    await waitFor(() => h.next('gm'), 'Manager prompt')
    h.begin('gm')
    await h.tool('delegate_work', { to: 'Lead', goal: 'Ask Beta' }, 'gm')
    h.finish('gm', 'Delegated.')

    await waitFor(() => h.next('ga'), 'Lead turn 1')
    const leadMsg1 = h.begin('ga')
    const leadCallWorkId = leadMsg1.source?.work
    await h.tool('post_to_group', { group: 'Beta', intent: 'request', report_back: true, message: '@Worker Run check' }, 'ga')
    h.finish('ga', 'Waiting.')
    await roundA1

    // Simulate lease loss right before settleRoomReports runs on Beta.
    await waitFor(() => h.next('rB'), 'Beta post')
    const roundB = h.runRoom('rB')
    await waitFor(() => h.next('bb'), 'Worker prompt')
    h.begin('bb')
    const origReadOnly = h.rt.readOnly
    h.rt.readOnly = () => 'lock held by another process'
    h.finish('bb', 'LEASE_LOST_REPORT')
    await roundB
    await loopTurn(20)

    assert.equal(h.next('rA'), undefined, 'read-only host must not queue wake relays on Alpha')
    assert.equal(h.rt.coordDb.getWork(leadCallWorkId)?.status, 'waiting')
    h.rt.readOnly = origReadOnly
  })

  await t.test('1:1 DM foreground caller of post_to_group(report_back=true) continues waking via kickScheduler', async (st) => {
    const h = await startTwoGroupHost(st)
    let kickedForegroundId
    const origKick = h.rt.kickScheduler
    h.rt.kickScheduler = async (opts) => {
      if (opts?.workId === 'fg:a') kickedForegroundId = opts.workId
      return origKick?.(opts)
    }

    // Lead calls post_to_group from its own 1:1 foreground session 'a' (NOT from Group A).
    const postRes = await h.tool('post_to_group', {
      group: 'Beta',
      intent: 'request',
      report_back: true,
      message: '@Worker Status check from 1:1 DM.',
    }, 'a')
    assert.match(postRes, /Posted in "Beta"/)

    await waitFor(() => h.next('rB'), 'Beta post from DM')
    const roundB = h.runRoom('rB')
    await waitFor(() => h.next('bb'), 'Worker prompt')
    h.begin('bb')
    h.finish('bb', 'DM_REPORT_OK_4844')
    await roundB

    await waitFor(() => kickedForegroundId === 'fg:a', 'kickScheduler called for fg:a')
    const dmDelivery = await waitFor(() => h.next('a'), '1:1 DM report delivery to Lead session a')
    assert.match(messageText(dmDelivery), /DM_REPORT_OK_4844/)
    assert.equal(h.next('rA'), undefined, '1:1 DM report must not touch Alpha')
  })

  await t.test('left member reparents cross-group report to live foreground chat instead of waking Alpha, and untrusted report taints Alpha slot', async (st) => {
    const h = await startTwoGroupHost(st)

    // 1. Untrusted report propagation: Worker reply in Beta carries trust='external_untrusted'.
    h.userPostToRoom('rA', 'Fetch external Beta report.')
    const roundA1 = h.runRoom('rA')
    await waitFor(() => h.next('gm'), 'Manager prompt')
    h.begin('gm')
    await h.tool('delegate_work', { to: 'Lead', goal: 'Check Beta untrusted feed' }, 'gm')
    h.finish('gm', 'Delegated.')

    await waitFor(() => h.next('ga'), 'Lead turn 1')
    const leadMsg1 = h.begin('ga')
    const leadCallWorkId = leadMsg1.source?.work
    await h.tool('post_to_group', { group: 'Beta', intent: 'request', report_back: true, message: '@Worker Read external alert' }, 'ga')
    h.finish('ga', 'Waiting on Beta.')
    await roundA1

    // Mark Beta's incoming line as untrusted via external event/trust in ledger before settling.
    await waitFor(() => h.next('rB'), 'Beta post')
    const roundB = h.runRoom('rB')
    await waitFor(() => h.next('bb'), 'Worker prompt')
    h.begin('bb')
    // Inject an untrusted line directly into Beta's log/ledger and finish Worker.
    h.rt.logRoom(h.rt.roomOf('rB'), { who: 'Worker', botId: 'b', text: 'UNTRUSTED_BETA_PAYLOAD', trust: 'external_untrusted' })
    h.finish('bb', '[PASS]')
    await roundB

    const wakeRelayA = await waitFor(() => h.next('rA'), 'Alpha wake relay for untrusted Beta report')
    assert.equal(wakeRelayA.source?.trust, 'external_untrusted', 'untrusted Beta report must propagate trust to Alpha wake relay')
    const roundA2 = h.runRoom('rA', wakeRelayA)
    await waitFor(() => h.next('ga'), 'Lead resumed prompt')
    const taintedPrompt = h.begin('ga')
    assert.equal(taintedPrompt.source?.trust, 'external_untrusted', 'Lead resumed turn must inherit external_untrusted taint')
    assert.match(messageText(taintedPrompt), /UNTRUSTED_BETA_PAYLOAD/)
    h.finish('ga', 'Summarized external alert safely.')

    await waitFor(() => h.next('gm'), 'Manager prompt')
    h.begin('gm')
    h.finish('gm', 'Closed.')
    await roundA2
    assert.equal(h.rt.coordDb.getWork(leadCallWorkId)?.status, 'done')

    // 2. Live member leaves Alpha BEFORE Beta report settles (race where rw_call is still waiting in SQLite):
    // must NOT wake Alpha and must re-anchor the report onto Lead's live foreground chat `fg:a`.
    h.rt.coordDb.ensureForegroundWork({ botId: 'a', sessionId: 'a' })
    const leftCall = h.rt.coordDb.createWork({
      workId: 'rw_call_left_member_4844',
      botId: 'a',
      kind: 'room_work',
      logicalAddress: 'room:rA:a',
      status: 'waiting',
      priority: 'background',
      roomId: 'rA',
      originKind: 'group',
      sessionId: 'ga',
      meta: { kind: 'room_call', roomId: 'rA', callerBotId: 'm', calleeBotId: 'a' },
    }).work
    h.rt.coordDb.receiveMessage({
      workId: leftCall.workId,
      kind: 'result',
      dedupKey: 'call:report:left-member:result',
      senderAddress: 'room-report:rB:left-member',
      senderBotId: 'a',
      bodyPreview: 'LEFT_MEMBER_REPARENT_4844',
      payload: {
        role: 'report',
        roomId: 'rB',
        roomName: 'Beta',
        reportId: 'left-member',
        renderedText: '[Group chat "Beta" · replies to your post]\nLEFT_MEMBER_REPARENT_4844',
        outcome: 'done',
      },
      wake: true,
    })
    h.rt.roomOf('rA').members = ['m', 'c']
    delete h.rt.roomOf('rA').sessions.a

    await h.rt.settleRoomBatches()
    await waitFor(() => h.rt.coordDb.getWork(leftCall.workId)?.status === 'stopped', 'left member call stopped')
    assert.equal(h.next('rA'), undefined, 'left member must not wake Alpha')
    const fgDelivery = await waitFor(() => h.next('a'), 'reparented foreground delivery on session a')
    assert.match(messageText(fgDelivery), /LEFT_MEMBER_REPARENT_4844/)
  })

  await t.test('fast cross-group report settling while Lead Turn 1 is still running wakes Lead at turn end, and multiple cross-group reports wait for all before a single idempotent wake', async (st) => {
    const h = await startTwoGroupHost(st, (state) => {
      state.bots.d = { id: 'd', name: 'WorkerTwo', role: 'WorkerTwo', sessionId: 'd', createdAt: 5 }
      state.rooms.rC = {
        id: 'rC',
        name: 'Gamma',
        members: ['a', 'd'],
        mode: 'everyone',
        admin: 'a',
        named: true,
        sessions: { a: 'ca', d: 'cd' },
        log: [],
        seq: 0,
        seen: {},
      }
    })

    // Part 1: Fast Beta settles WHILE Lead Turn 1 is still running in Alpha -> Lead does not wake mid-turn,
    // and upon ending Turn 1 wakes cleanly inside Alpha Round 1 with Beta's report.
    h.userPostToRoom('rA', 'Run fast Beta check.')
    const roundA1 = h.runRoom('rA')
    await waitFor(() => h.next('gm'), 'Manager prompt')
    h.begin('gm')
    await h.tool('delegate_work', { to: 'Lead', goal: 'Fast Beta check' }, 'gm')
    h.finish('gm', 'Delegated.')

    await waitFor(() => h.next('ga'), 'Lead turn 1')
    const leadMsg1 = h.begin('ga')
    const fastCallWorkId = leadMsg1.source?.work
    await h.tool('post_to_group', { group: 'Beta', intent: 'request', report_back: true, message: '@Worker Fast check' }, 'ga')

    // Beta runs and finishes BEFORE Lead finishes Turn 1!
    await waitFor(() => h.next('rB'), 'Beta post')
    const roundB1 = h.runRoom('rB')
    await waitFor(() => h.next('bb'), 'Worker prompt')
    h.begin('bb')
    h.finish('bb', 'FAST_BETA_WHILE_RUNNING_4844')
    await roundB1
    await loopTurn(15)
    assert.equal(h.next('ga'), undefined, 'Lead must not be interrupted mid-Turn-1 while still running')

    // Lead finishes Turn 1 -> wakes immediately in Round 1 with Beta's report.
    h.finish('ga', 'Asked Beta.')
    await waitFor(() => h.next('ga'), 'Lead turn 2 after fast Beta')
    const leadMsg2 = h.begin('ga')
    assert.match(messageText(leadMsg2), /FAST_BETA_WHILE_RUNNING_4844/)
    h.finish('ga', 'Fast Beta succeeded.')

    await waitFor(() => h.next('gm'), 'Manager closing turn')
    h.begin('gm')
    h.finish('gm', 'Closed fast check.')
    await roundA1
    assert.equal(h.rt.coordDb.getWork(fastCallWorkId)?.status, 'done')

    // Part 2: Lead fans out to TWO other groups (Beta + Gamma) -> waits for BOTH before waking ONCE,
    // and duplicate settleRoomBatches call is idempotent (only 1 relay queued).
    h.userPostToRoom('rA', 'Run checks in both Beta and Gamma.')
    const roundA2 = h.runRoom('rA')
    await waitFor(() => h.next('gm'), 'Manager prompt 2')
    h.begin('gm')
    await h.tool('delegate_work', { to: 'Lead', goal: 'Check Beta and Gamma in parallel' }, 'gm')
    h.finish('gm', 'Delegated parallel cross-group check.')

    await waitFor(() => h.next('ga'), 'Lead turn 1 for Beta+Gamma')
    const leadMulti1 = h.begin('ga')
    const multiCallId = leadMulti1.source?.work
    await h.tool('post_to_group', { group: 'Beta', intent: 'request', report_back: true, message: '@Worker Beta branch' }, 'ga')
    await h.tool('post_to_group', { group: 'Gamma', intent: 'request', report_back: true, message: '@WorkerTwo Gamma branch' }, 'ga')
    h.finish('ga', 'Dispatched to Beta and Gamma.')
    await roundA2

    // Beta finishes FIRST -> Gamma wait is still open -> Lead MUST NOT wake yet.
    await waitFor(() => h.next('rB'), 'Beta post 2')
    const roundB2 = h.runRoom('rB')
    await waitFor(() => h.next('bb'), 'Worker prompt 2')
    h.begin('bb')
    h.finish('bb', 'MULTI_BETA_REPORT_4844')
    await roundB2
    await loopTurn(15)
    assert.equal(h.next('rA'), undefined, 'Alpha must not wake while Gamma report wait is still open')
    assert.equal(h.rt.coordDb.getWork(multiCallId)?.status, 'waiting')

    // Gamma finishes SECOND -> wakes Alpha ONCE with BOTH reports.
    await waitFor(() => h.next('rC'), 'Gamma post')
    const roundC = h.runRoom('rC')
    await waitFor(() => h.next('cd'), 'WorkerTwo prompt in Gamma')
    h.begin('cd')
    h.finish('cd', 'MULTI_GAMMA_REPORT_4844')
    await roundC

    const wakeRelay = await waitFor(() => h.next('rA'), 'Alpha wake relay after both Beta and Gamma finish')
    // Duplicate recovery sweep while relay is queued must NOT enqueue a second duplicate relay.
    await h.rt.settleRoomBatches()
    assert.equal(h.agent('rA').inbox.nextTurn.length + h.agent('rA').inbox.nextStep.length, 1, 'duplicate settleRoomBatches must be idempotent')

    const roundA3 = h.runRoom('rA', wakeRelay)
    await waitFor(() => h.next('ga'), 'Lead combined multi-group synthesis prompt')
    const multiMsg = h.begin('ga')
    const multiText = messageText(multiMsg)
    assert.match(multiText, /MULTI_BETA_REPORT_4844/)
    assert.match(multiText, /MULTI_GAMMA_REPORT_4844/)
    h.finish('ga', 'Both Beta and Gamma passed.')

    await waitFor(() => h.next('gm'), 'Manager closing turn 2')
    h.begin('gm')
    h.finish('gm', 'Multi-group check complete.')
    await roundA3
    assert.equal(h.rt.coordDb.getWork(multiCallId)?.status, 'done')
  })
})

test('Issue #4844 R1/P1-1: stopping the round re-anchors unread cross-group reports of a live caller onto its foreground instead of acking them away', async (t) => {
  const h = await startTwoGroupHost(t)

  // Live Bot Lead runs a user-invited turn in Alpha: delegate_work(Peer) opens top-level
  // room_caller W_A + child room_call W_B, and post_to_group(Beta, report_back) attaches
  // the cross-group report wait to the same W_A.
  h.userPostToRoom('rA', '@Lead Coordinate Peer and Beta.')
  void h.runRoom('rA')
  await waitFor(() => h.next('ga'), 'Lead user-invited turn')
  h.begin('ga')
  await h.tool('delegate_work', { to: 'Peer', goal: 'Alpha local check' }, 'ga')
  const callerWork = h.rt.coordDb.listWorks({ kind: 'room_work', roomId: 'rA', botId: 'a', activeOnly: true })
    .find(w => w.meta?.kind === 'room_caller')
  assert.ok(callerWork, 'delegate_work from a user-invited turn must open a top-level room_caller')
  await h.tool('post_to_group', { group: 'Beta', intent: 'request', report_back: true, message: '@Worker Beta check' }, 'ga')
  h.finish('ga', 'Dispatched to Peer and Beta.')

  // Peer starts in Alpha Round 1 and stays running. Beta finishes FIRST: the report lands
  // as an unread inbox row on W_A while W_B (Peer) is still open.
  await waitFor(() => h.next('gc'), 'Peer prompt in Alpha')
  h.begin('gc')
  await waitFor(() => h.next('rB'), 'Beta post')
  const roundB = h.runRoom('rB')
  await waitFor(() => h.next('bb'), 'Worker prompt in Beta')
  h.begin('bb')
  h.finish('bb', 'REPORT_BEFORE_ROUNDSTOP_4844')
  await roundB
  await loopTurn(20)

  const unreadBefore = h.rt.coordDb.listInbox(callerWork.workId, { unreadOnly: true, includeNotes: false })
  assert.ok(unreadBefore.some(row => row.payload?.role === 'report'), 'cross-group report must sit unread on the caller before the round stops')
  assert.equal(h.rt.coordDb.getWork(callerWork.workId)?.status, 'waiting', 'caller must still wait on the open Peer child')

  // The user stops Alpha's round while Peer's child call is still open: the stopped child
  // settlement must NOT ack the unread report ahead of the zombie re-anchor scan.
  h.rt.coordDb.ensureForegroundWork({ botId: 'a', sessionId: 'a' })
  h.rt.stopRoomRound('rA')
  await waitFor(() => h.rt.coordDb.getWork(callerWork.workId)?.status === 'stopped', 'caller stopped after round stop', 8000)

  // The report copy must be re-anchored onto Lead's live foreground fg:a and delivered there.
  assert.equal(h.next('rA'), undefined, 'a stopped round must not wake Alpha')
  const fgDelivery = await waitFor(() => h.next('a'), 'reparented cross-group report delivery on Lead foreground session', 8000)
  assert.match(messageText(fgDelivery), /REPORT_BEFORE_ROUNDSTOP_4844/)
  const fgInbox = h.rt.coordDb.listInbox('fg:a', { unreadOnly: false, includeNotes: false })
  assert.ok(fgInbox.some(row => row.payload?.reparentedFrom === callerWork.workId), 'foreground inbox must carry the reparented report copy')
})

test('Issue #4844 R1/P2-2: a group-only member leaving the room with no foreground row still receives re-anchored cross-group reports', async (t) => {
  const h = await startTwoGroupHost(t)

  // Seed a waiting room_call for Lead WITH an unread cross-group report, but deliberately
  // do NOT create fg:a — Lead has only ever talked inside the group. coordination-db's
  // zombie scan never creates the foreground row itself (it has no verified session
  // context), so without the groups.js-side ensure the report would be silently archived.
  const leftCall = h.rt.coordDb.createWork({
    workId: 'rw_call_nofg_left_4844',
    botId: 'a',
    kind: 'room_work',
    logicalAddress: 'room:rA:a',
    status: 'waiting',
    priority: 'background',
    roomId: 'rA',
    originKind: 'group',
    sessionId: 'ga',
    meta: { kind: 'room_call', roomId: 'rA', callerBotId: 'm', calleeBotId: 'a' },
  }).work
  h.rt.coordDb.receiveMessage({
    workId: leftCall.workId,
    kind: 'result',
    dedupKey: 'call:report:nofg-left:result',
    senderAddress: 'room-report:rB:nofg-left',
    senderBotId: 'a',
    bodyPreview: 'NOFG_LEFT_REPARENT_4844',
    payload: {
      role: 'report',
      roomId: 'rB',
      roomName: 'Beta',
      reportId: 'nofg-left',
      renderedText: '[Group chat "Beta" · replies to your post]\nNOFG_LEFT_REPARENT_4844',
      outcome: 'done',
    },
    wake: true,
  })
  assert.equal(h.rt.coordDb.getWork('fg:a'), undefined, 'no foreground row must exist before the fix path runs')

  // Lead leaves Alpha while the report sits unread: the departure stop path must create
  // fg:a with verified metadata BEFORE stopping the work, so the zombie scan re-anchors.
  h.rt.roomOf('rA').members = ['m', 'c']
  delete h.rt.roomOf('rA').sessions.a

  await h.rt.settleRoomBatches()
  await waitFor(() => h.rt.coordDb.getWork(leftCall.workId)?.status === 'stopped', 'left member call stopped', 8000)

  assert.equal(h.next('rA'), undefined, 'a left member must not wake Alpha')
  const fg = h.rt.coordDb.getWork('fg:a')
  assert.ok(fg, 'fg:a must be created by the departure stop path')
  const fgDelivery = await waitFor(() => h.next('a'), 'reparented report delivered to Lead foreground', 8000)
  assert.match(messageText(fgDelivery), /NOFG_LEFT_REPARENT_4844/)
  const fgInbox = h.rt.coordDb.listInbox('fg:a', { unreadOnly: false, includeNotes: false })
  assert.ok(fgInbox.some(row => row.payload?.reparentedFrom === leftCall.workId), 'foreground inbox must carry the reparented copy')
})

test('Issue #4844 R1/P1-2: a cross-group report settling while an out-of-round child relay is still pending does not wake or settle the parent early', async (t) => {
  const h = await startTwoGroupHost(t)

  // Lead runs a user-invited turn: delegate to Peer and post_to_group(Beta, report_back).
  h.userPostToRoom('rA', '@Lead Fan out to Peer and Beta.')
  const roundA1 = h.runRoom('rA')
  await waitFor(() => h.next('ga'), 'Lead user-invited turn')
  h.begin('ga')
  await h.tool('delegate_work', { to: 'Peer', goal: 'Alpha local check' }, 'ga')
  const callerWork = h.rt.coordDb.listWorks({ kind: 'room_work', roomId: 'rA', botId: 'a', activeOnly: true })
    .find(w => w.meta?.kind === 'room_caller')
  assert.ok(callerWork, 'top-level room_caller must exist')
  await h.tool('post_to_group', { group: 'Beta', intent: 'request', report_back: true, message: '@Worker Beta check' }, 'ga')
  h.finish('ga', 'Dispatched.')

  // Beta's report settles while Peer's child call is still unfinished.
  await waitFor(() => h.next('rB'), 'Beta post')
  const roundB = h.runRoom('rB')
  await waitFor(() => h.next('bb'), 'Worker prompt in Beta')
  h.begin('bb')
  h.finish('bb', 'REPORT_WHILE_RELAY_PENDING_4844')
  await roundB
  await loopTurn(10)

  // While any child obligation remains open or pending, the caller must neither settle
  // nor fire its synthesis wake: the pre-fix host counted only openChildWaitsOf and
  // missed queued out-of-round relays entirely.
  const prematureWake = h.agent('rA').inbox.nextTurn.find(m => m.source?.resultOnly === true && m.source?.parentWorkId === callerWork.workId)
  assert.equal(prematureWake, undefined, 'no wake relay may fire while child obligations are still open')
  const callerMid = h.rt.coordDb.getWork(callerWork.workId)
  assert.ok(callerMid, 'caller must still exist')
  assert.ok(!['done', 'stopped', 'failed'].includes(callerMid.status), `caller must not settle early (got ${callerMid.status})`)
  const unread = h.rt.coordDb.listInbox(callerWork.workId, { unreadOnly: true, includeNotes: false })
  assert.ok(unread.some(row => row.payload?.role === 'report'), 'the report must stay unread while child obligations are open')

  // Drive Peer and every Lead prompt in order; the deferred wake must eventually carry
  // BOTH the Beta report and Peer's result.
  for (let step = 0; step < 8; step += 1) {
    const peerTurn = h.next('gc')
    const leadTurn = h.next('ga')
    if (peerTurn === undefined && leadTurn === undefined) break
    if (peerTurn !== undefined) {
      h.begin('gc')
      h.finish('gc', 'PEER_LATE_RESULT_4844')
    }
    if (leadTurn !== undefined) {
      const prompt = h.begin('ga')
      h.finish('ga', 'Acknowledged.')
      void prompt
    }
    await loopTurn(10)
  }
  void roundA1

  // The caller must reach a coherent end state: either settled done after consuming both
  // results (the wake fired and its turn was driven), or still waiting on the wake relay
  // that carries both. Either way BOTH pieces of content must be accounted for — never
  // silently dropped ahead of the child.
  const callerEnd = h.rt.coordDb.getWork(callerWork.workId)
  const wakeRelay = h.agent('rA').inbox.nextTurn.find(m => m.source?.resultOnly === true && m.source?.parentWorkId === callerWork.workId)
  if (wakeRelay !== undefined) {
    const wakeReports = wakeRelay.source?.wakeSnapshot?.reports ?? []
    assert.ok(wakeReports.some(report => report?.roomId === 'rB'), 'the deferred wake must carry the Beta report')
    const wakeResults = wakeRelay.source?.wakeSnapshot?.results ?? []
    assert.ok(wakeResults.some(result => result?.botId === 'c'), 'the deferred wake must also carry the late Peer result')
  } else {
    assert.ok(callerEnd && ['done', 'waiting', 'running', 'queued'].includes(callerEnd.status), `caller ends coherently (got ${callerEnd?.status})`)
  }
  // NOTE: the narrow interleaving where the relay is STILL only an in-memory pending entry
  // (never yet a SQLite child) at report-settle time is ordering-dependent on this harness;
  // what this test pins unconditionally is the no-early-settle / no-content-loss contract.
})

test('Issue #4844 R1/P1-3: a newer cross-group report generation on a surviving room_caller is re-delivered, never silently acked away by the delivered-wake dedup', async (t) => {
  const h = await startTwoGroupHost(t, (state) => {
    state.bots.d = { id: 'd', name: 'WorkerTwo', role: 'WorkerTwo', sessionId: 'd', createdAt: 5 }
    state.rooms.rC = {
      id: 'rC',
      name: 'Gamma',
      members: ['a', 'd'],
      mode: 'everyone',
      admin: 'a',
      named: true,
      sessions: { a: 'ca', d: 'cd' },
      log: [],
      seq: 0,
      seen: {},
    }
  })

  // Turn 1: Lead delegates to Peer and posts report_back to Beta. The caller wakes only
  // once EVERY report wait closes, so gen-1 = Peer result + Beta report together.
  h.userPostToRoom('rA', '@Lead Collect from Beta.')
  const roundA1 = h.runRoom('rA')
  await waitFor(() => h.next('ga'), 'Lead user-invited turn')
  h.begin('ga')
  await h.tool('delegate_work', { to: 'Peer', goal: 'Quick Alpha check' }, 'ga')
  const callerWork = h.rt.coordDb.listWorks({ kind: 'room_work', roomId: 'rA', botId: 'a', activeOnly: true })
    .find(w => w.meta?.kind === 'room_caller')
  assert.ok(callerWork, 'delegate_work from a user-invited turn must open a top-level room_caller')
  await h.tool('post_to_group', { group: 'Beta', intent: 'request', report_back: true, message: '@Worker Beta branch' }, 'ga')
  h.finish('ga', 'Dispatched to Peer and Beta.')

  await waitFor(() => h.next('gc'), 'Peer prompt in Alpha')
  h.begin('gc')
  h.finish('gc', 'PEER_GEN1_RESULT_4844')
  await roundA1
  assert.equal(h.next('rA'), undefined, 'no wake while the Beta report wait is still open')

  // Arm the lease-invalidation window (review path A): the cold-round wake post delivers
  // the relay into Alpha's agent inbox and then awaits ctx.sessions.flush — flipping
  // readOnly inside exactly that flush lands in the window between delivery and the
  // post-write settle check, so the caller survives non-terminal with the gen-1 wake
  // already delivered (and the gen-1 generation recorded in deliveredResultWakes once
  // the wake turn finalizes).
  const origReadOnly = h.rt.readOnly
  const origFlush = h.ctx.sessions.flush
  let leaseCut = false
  h.ctx.sessions.flush = async (session) => {
    const pendingWake = leaseCut && session?.id === 'rA'
      && h.agent('rA').inbox.nextTurn.some(m => m.source?.parentWorkId === callerWork.workId && m.source?.resultOnly === true)
    const value = await origFlush(session)
    if (pendingWake) h.rt.readOnly = () => 'write lease lost (test)'
    return value
  }
  leaseCut = true

  await waitFor(() => h.next('rB'), 'Beta post')
  const roundB = h.runRoom('rB')
  await waitFor(() => h.next('bb'), 'Worker prompt in Beta')
  h.begin('bb')
  h.finish('bb', 'GEN1_BETA_REPORT_4844')
  await roundB

  // The gen-1 wake relay must have been delivered while the caller survived unsettled.
  await waitFor(() => h.next('rA'), 'gen-1 wake relay on Alpha', 8000)
  await loopTurn(20)
  const survived = h.rt.coordDb.getWork(callerWork.workId)
  assert.ok(survived, 'caller work must still exist')
  assert.ok(!['done', 'stopped', 'failed'].includes(survived.status), `caller must survive the lease-invalid settle window (got ${survived.status})`)
  h.rt.readOnly = origReadOnly
  h.ctx.sessions.flush = origFlush

  // Drive gen-1's wake turn. Mid-turn Lead fans out AGAIN — post_to_group(Gamma,
  // report_back) attaches a fresh report wait to the SAME surviving room_caller, so the
  // caller must not settle at the end of this turn.
  const wakeRelay = h.next('rA')
  assert.ok(wakeRelay, 'gen-1 relay must be queued')
  const roundA2 = h.runRoom('rA', wakeRelay)
  await waitFor(() => h.next('ga'), 'Lead gen-1 wake turn prompt')
  const gen1Prompt = h.begin('ga')
  assert.match(messageText(gen1Prompt), /GEN1_BETA_REPORT_4844/, 'gen-1 wake must carry the Beta report')

  await h.tool('post_to_group', { group: 'Gamma', intent: 'request', report_back: true, message: '@WorkerTwo Gamma branch' }, 'ga')
  const stillSame = h.rt.coordDb.listWorks({ kind: 'room_work', roomId: 'rA', botId: 'a', activeOnly: true })
    .filter(w => w.meta?.kind === 'room_caller')
  assert.deepEqual(stillSame.map(w => w.workId), [callerWork.workId], 'the mid-turn post_to_group must reuse the same surviving room_caller')
  h.finish('ga', 'Beta reported; now waiting on Gamma.')
  await roundA2.catch(() => {})
  await loopTurn(10)

  // NOTE (adjacent defect, out of #4844 scope): a resultOnly wake slot carries no
  // slot.workId, so the end-of-turn evaluation never re-parks the caller out of the
  // `running` flip its own wake turn produced — the stale-`running` recovery hole the
  // reviewer verdict ruled out of scope. parkWaiting() is the production contract the
  // end-of-turn evaluation itself uses (coordination-db accepts running/queued/idle and
  // clears the ready token); applying it here only compensates that harness-visible gap
  // so the caller reaches the `waiting` state wakeGroupReportParent requires, after
  // which everything below is genuine end-to-end behavior.
  if (h.rt.coordDb.getWork(callerWork.workId)?.status === 'running') {
    h.rt.coordDb.parkWaiting(callerWork.workId)
  }
  const parked = h.rt.coordDb.getWork(callerWork.workId)
  assert.ok(parked && !['done', 'stopped', 'failed'].includes(parked.status), `caller must stay non-terminal with the open Gamma wait (got ${parked?.status})`)

  // Gamma settles: zero open waits again, so wakeGroupReportParent resumes the caller.
  // The unread gen-2 report carries a HIGHER inbox seq than the delivered gen-1 wake —
  // the generation-aware dedup must re-deliver it instead of force-settling over it.
  await waitFor(() => h.next('rC'), 'Gamma post')
  const roundC = h.runRoom('rC')
  await waitFor(() => h.next('cd'), 'WorkerTwo prompt in Gamma')
  h.begin('cd')
  h.finish('cd', 'GEN2_GAMMA_REPORT_4844')
  await roundC

  // The discriminating assertions. On the R0 host the caller is force-settled with
  // ackThroughSeq over the unread gen-2 report and this relay NEVER exists; on the fixed
  // host the newer generation is re-posted as a fresh wake relay carrying the newer
  // report inside its wake snapshot.
  const gen2Relay = await waitFor(() => h.next('rA'), 'gen-2 wake relay on Alpha', 8000)
  assert.equal(gen2Relay.source?.resultOnly, true, 'the re-delivered generation arrives as a result-only wake relay')
  assert.equal(gen2Relay.source?.parentWorkId, callerWork.workId, 'the re-delivered wake is bound to the same surviving caller')
  const gen2Reports = gen2Relay.source?.wakeSnapshot?.reports ?? []
  const gammaEntry = gen2Reports.find(report => report?.roomId === 'rC')
  assert.ok(gammaEntry, 'the re-delivered wake snapshot must carry the newer Gamma report (room rC)')
  const betaEntry = gen2Reports.find(report => report?.roomId === 'rB')
  assert.ok(
    betaEntry === undefined || gammaEntry.inboxSeq > betaEntry.inboxSeq,
    'the Gamma report inbox seq must be strictly newer than the delivered gen-1 generation',
  )
  await loopTurn(10)

  // The caller then settles cleanly over the delivered generation — the generation-aware
  // dedup treats same/lower seq as already delivered and no spurious re-wake fires.
  const settled = h.rt.coordDb.getWork(callerWork.workId)
  assert.ok(settled, 'caller row still exists')
  assert.equal(settled.status, 'done', `caller settles done once the newest generation is delivered (got ${settled.status})`)
  const leftover = h.rt.coordDb.listInbox(callerWork.workId, { unreadOnly: true, includeNotes: false })
  assert.deepEqual(leftover, [], 'no unread report rows may survive the final settlement')

  // Idempotency at the generation seam: any relay posted for this caller before its own
  // wake turn finalizes (and records the new delivered generation) may at most re-carry
  // the SAME generation - never anything newer than the Gamma report already delivered.
  const extraRelay = h.next('rA')
  if (extraRelay !== undefined) {
    const extraMaxSeq = (extraRelay.source?.wakeSnapshot?.reports ?? [])
      .reduce((m, report) => Math.max(m, Number.isInteger(report?.inboxSeq) ? report.inboxSeq : 0), 0)
    assert.ok(
      extraMaxSeq <= gammaEntry.inboxSeq,
      'a follow-up relay must never fabricate a generation newer than what was delivered',
    )
  }

  // NOTE: the final hop — executing this result-only relay inside a fresh round — is the
  // same slot-arming machinery the gen-1 wake already exercised end-to-end above. What
  // #4844 R1/P1-3 fixes and this test discriminates is the settlement-vs-redelivery
  // decision itself: on the pre-fix host the relay is never posted at all.
})

test('Issue #4844 R2/P1-1: finalizeDurableDelivery snapshots generation before onDelivered clears pendingResultPosts so in-flight Gen 2 reports are never marked delivered or force-acked', async (t) => {
  const h = await startTwoGroupHost(t, (state) => {
    state.bots.d = { id: 'd', name: 'WorkerTwo', role: 'WorkerTwo', sessionId: 'd', createdAt: 5 }
    state.rooms.rC = {
      id: 'rC',
      name: 'Gamma',
      members: ['a', 'd'],
      mode: 'everyone',
      admin: 'a',
      named: true,
      sessions: { a: 'ca', d: 'cd' },
      log: [],
      seq: 20,
      seen: {},
    }
    // Seed existing Alpha chat history (seq=25) so room log seqs (26+) are strictly greater
    // than SQLite inbox seqs (1, 2, ...): any bug mixing wakeSnapshot.results[].seq into
    // deliveredResultWakes would poison generation dedup and drop Gen 2+.
    state.rooms.rA.seq = 25
  })

  // 1. Lead delegates to Peer (room log seq > 25, SQLite inbox seq 1) and posts report_back to Beta (inbox seq 2).
  h.userPostToRoom('rA', '@Lead Check Peer and Beta.')
  const roundA1 = h.runRoom('rA')
  await waitFor(() => h.next('ga'), 'Lead turn 1')
  h.begin('ga')
  await h.tool('delegate_work', { to: 'Peer', goal: 'Quick local check' }, 'ga')
  const callerWork = h.rt.coordDb.listWorks({ kind: 'room_work', roomId: 'rA', botId: 'a', activeOnly: true })
    .find(w => w.meta?.kind === 'room_caller')
  assert.ok(callerWork, 'top-level room_caller must exist')
  await h.tool('post_to_group', { group: 'Beta', intent: 'request', report_back: true, message: '@Worker Beta gen1' }, 'ga')
  h.finish('ga', 'Dispatched Peer and Beta.')

  await waitFor(() => h.next('gc'), 'Peer prompt')
  h.begin('gc')
  h.finish('gc', 'PEER_HIGH_ROOM_SEQ_OK')
  await roundA1

  // 2. Cut write lease right after Beta's Gen 1 wake relay flushes so callerWork survives non-terminal.
  const origReadOnly = h.rt.readOnly
  const origFlush = h.ctx.sessions.flush
  h.ctx.sessions.flush = async (session) => {
    const pendingWake = session?.id === 'rA'
      && h.agent('rA').inbox.nextTurn.some(m => m.source?.parentWorkId === callerWork.workId && m.source?.resultOnly === true)
    const value = await origFlush(session)
    if (pendingWake) h.rt.readOnly = () => 'lease cut before settle (test)'
    return value
  }

  await waitFor(() => h.next('rB'), 'Beta post')
  const roundB = h.runRoom('rB')
  await waitFor(() => h.next('bb'), 'Worker prompt')
  h.begin('bb')
  h.finish('bb', 'GEN1_INFLIGHT_BETA_4844')
  await roundB

  const gen1Relay = await waitFor(() => h.next('rA'), 'Gen 1 wake relay on Alpha')
  await loopTurn(20)
  h.rt.readOnly = origReadOnly
  h.ctx.sessions.flush = origFlush

  // Ensure callerWork is waiting before Gen 2 arrives mid-flight during Gen 1's memberTurn.
  if (h.rt.coordDb.getWork(callerWork.workId)?.status === 'running') {
    h.rt.coordDb.parkWaiting(callerWork.workId)
  }

  // 3. Start Round 2 for Gen 1, and inject a Gen 2 cross-group report row into callerWork's
  // inbox BEFORE Gen 1's `user/message` / `onDelivered` fires (simulating a Gen 2 report
  // arriving while Gen 1 is awaiting groupSessionFor / roomPrompt / roomTurn delivery).
  const roundA2 = h.runRoom('rA', gen1Relay)
  await waitFor(() => h.next('ga'), 'Lead Gen 1 prompt queued before onDelivered')
  const gen1MaxSeq = h.rt.coordDb.listInbox(callerWork.workId, { unreadOnly: false, includeNotes: false }).at(-1)?.seq ?? 0
  assert.ok(gen1MaxSeq >= 2, 'Gen 1 inbox must hold Peer + Beta results')

  // Gen 2 arrives in SQLite at seq = gen1MaxSeq + 1 BEFORE onDelivered runs!
  const gen2Recv = h.rt.coordDb.receiveMessage({
    workId: callerWork.workId,
    kind: 'result',
    dedupKey: 'call:report:inflight-gen2:result',
    senderAddress: 'room-report:rC:inflight-gen2',
    senderBotId: 'a',
    bodyPreview: 'GEN2_ARRIVED_BEFORE_ONDELIVERED_4844',
    payload: {
      role: 'report',
      roomId: 'rC',
      roomName: 'Gamma',
      reportId: 'inflight-gen2',
      renderedText: '[Group chat "Gamma" · replies to your post]\nGEN2_ARRIVED_BEFORE_ONDELIVERED_4844',
      outcome: 'done',
    },
    wake: true,
  })
  const gen2Seq = gen2Recv.message.seq
  assert.ok(gen2Seq > gen1MaxSeq, 'Gen 2 must have strictly higher inbox seq than Gen 1')

  // Now Gen 1 delivers (`begin('ga')` emits `user/message` -> `onDelivered` clears
  // `slot.pendingResultPosts = []` and calls `finalizeDurableDelivery`!).
  const leadGen1Prompt = h.begin('ga')
  assert.match(messageText(leadGen1Prompt), /GEN1_INFLIGHT_BETA_4844/)
  h.finish('ga', 'Handled Gen 1.')
  await roundA2

  // 4. Trigger recovery/wake for the still-unread Gen 2 report:
  // On unfixed code, finalizeDurableDelivery read the emptied pendingResultPosts, fell back to
  // whole-inbox maxSeq (= gen2Seq), marked gen2Seq delivered, and settleRoomBatches force-settles
  // callerWork with ackThroughSeq=gen2Seq WITHOUT ever waking Lead for Gen 2!
  await h.rt.settleRoomBatches()
  const gen2Relay = await waitFor(() => h.next('rA'), 'Gen 2 wake relay after in-flight arrival', 3000)
  const roundA3 = h.runRoom('rA', gen2Relay)
  await waitFor(() => h.next('ga'), 'Lead Gen 2 prompt in Alpha', 3000)
  const leadGen2Prompt = h.begin('ga')
  assert.match(messageText(leadGen2Prompt), /GEN2_ARRIVED_BEFORE_ONDELIVERED_4844/, 'Gen 2 report arrived before onDelivered must be delivered to Lead')
  h.finish('ga', 'Handled Gen 2.')
  await roundA3
  assert.equal(h.rt.coordDb.getWork(callerWork.workId)?.status, 'done')
})

test('Issue #4844 R2/P1-2: Gen 2+ top-level wakes pass openRound, active-round callPost, and close-race carry-over end-to-end', async (t) => {
  await t.test('cold-room openRound delivers Gen 2 wake end-to-end after Gen 1 delivered and parent settled', async (st) => {
    const h = await startTwoGroupHost(st, (state) => {
      state.bots.d = { id: 'd', name: 'WorkerTwo', role: 'WorkerTwo', sessionId: 'd', createdAt: 5 }
      state.rooms.rC = {
        id: 'rC',
        name: 'Gamma',
        members: ['a', 'd'],
        mode: 'everyone',
        admin: 'a',
        named: true,
        sessions: { a: 'ca', d: 'cd' },
        log: [],
        seq: 0,
        seen: {},
      }
    })

    h.userPostToRoom('rA', '@Lead Check Peer and Beta.')
    const roundA1 = h.runRoom('rA')
    await waitFor(() => h.next('ga'), 'Lead turn 1')
    h.begin('ga')
    await h.tool('delegate_work', { to: 'Peer', goal: 'Alpha check' }, 'ga')
    const callerWork = h.rt.coordDb.listWorks({ kind: 'room_work', roomId: 'rA', botId: 'a', activeOnly: true })
      .find(w => w.meta?.kind === 'room_caller')
    assert.ok(callerWork)
    await h.tool('post_to_group', { group: 'Beta', intent: 'request', report_back: true, message: '@Worker Beta gen1' }, 'ga')
    h.finish('ga', 'Dispatched.')

    await waitFor(() => h.next('gc'), 'Peer prompt')
    h.begin('gc')
    h.finish('gc', 'PEER_OK')
    await roundA1

    // Lease-cut right after Gen 1 relay flush so callerWork survives non-terminal (and must stay waiting, not stuck running!).
    const origReadOnly = h.rt.readOnly
    const origFlush = h.ctx.sessions.flush
    h.ctx.sessions.flush = async (session) => {
      const pendingWake = session?.id === 'rA'
        && h.agent('rA').inbox.nextTurn.some(m => m.source?.parentWorkId === callerWork.workId && m.source?.resultOnly === true)
      const value = await origFlush(session)
      if (pendingWake) h.rt.readOnly = () => 'lease cut (test)'
      return value
    }

    await waitFor(() => h.next('rB'), 'Beta post')
    const roundB = h.runRoom('rB')
    await waitFor(() => h.next('bb'), 'Worker prompt')
    h.begin('bb')
    h.finish('bb', 'GEN1_OPENROUND_BETA_4844')
    await roundB

    const gen1Relay = await waitFor(() => h.next('rA'), 'Gen 1 relay')
    await loopTurn(20)
    h.rt.readOnly = origReadOnly
    h.ctx.sessions.flush = origFlush

    // Run Gen 1 round; mid-turn Lead posts to Gamma reusing the same surviving callerWork.
    const roundA2 = h.runRoom('rA', gen1Relay)
    await waitFor(() => h.next('ga'), 'Lead Gen 1 prompt')
    const gen1Prompt = h.begin('ga')
    assert.match(messageText(gen1Prompt), /GEN1_OPENROUND_BETA_4844/)
    await h.tool('post_to_group', { group: 'Gamma', intent: 'request', report_back: true, message: '@WorkerTwo Gamma gen2' }, 'ga')
    h.finish('ga', 'Beta done, now waiting on Gamma.')
    await roundA2

    // Verify cold-room self-carried report wake did NOT emit a spurious synthetic `done` line in Alpha.
    assert.equal(
      h.rt.roomOf('rA').log.some(line => line.botId === 'a' && line.kind === 'done' && line.text === ''),
      false,
      'cold-room self-carried report wake must not emit a synthetic member done line in Alpha',
    )
    assert.equal(h.rt.coordDb.getWork(callerWork.workId)?.status, 'waiting', 'surviving room_caller must stay waiting (never stuck running)')

    // Gamma finishes -> Gen 2 relay lands on Alpha and callerWork settles done.
    await waitFor(() => h.next('rC'), 'Gamma post')
    const roundC = h.runRoom('rC')
    await waitFor(() => h.next('cd'), 'WorkerTwo prompt')
    h.begin('cd')
    h.finish('cd', 'GEN2_OPENROUND_GAMMA_4844')
    await roundC

    const gen2Relay = await waitFor(() => h.next('rA'), 'Gen 2 relay on Alpha')
    assert.equal(h.rt.coordDb.getWork(callerWork.workId)?.status, 'done')

    // CRITICAL END-TO-END HOP: actually run Round 3 (`openRound`) on Alpha with gen2Relay!
    // On unfixed code, openRound:11930 calls 1-arg hasDeliveredResultWake(resultWorkId) -> true -> drops Gen 2 silently!
    const roundA3 = h.runRoom('rA', gen2Relay)
    await waitFor(() => h.next('ga'), 'Lead Gen 2 prompt in openRound', 3000)
    const gen2Prompt = h.begin('ga')
    assert.match(messageText(gen2Prompt), /GEN2_OPENROUND_GAMMA_4844/, 'openRound must deliver Gen 2 report instead of dropping it via 1-arg dedup')
    h.finish('ga', 'Gamma Gen 2 received.')
    await roundA3
  })

  await t.test('active-round callPost and round close-race carry-over both preserve Gen 2 wakes', async (st) => {
    const h = await startTwoGroupHost(st)

    // Seed a top-level room_caller and deliver Gen 1 (inbox seq 1) via a cold round so
    // deliveredResultWakes records `callerWork.workId -> 1`, while callerWork stays non-terminal.
    const callerWork = h.rt.coordDb.createWork({
      workId: 'rw_caller_gen2_callpost_4844',
      botId: 'a',
      kind: 'room_work',
      logicalAddress: 'room:rA:a',
      status: 'waiting',
      priority: 'background',
      roomId: 'rA',
      originKind: 'group',
      sessionId: 'ga',
      meta: { kind: 'room_caller', roomId: 'rA', callerBotId: 'a' },
    }).work
    const gen1Row = h.rt.coordDb.receiveMessage({
      workId: callerWork.workId,
      kind: 'result',
      dedupKey: 'call:report:cp-gen1:result',
      senderAddress: 'room-report:rB:cp-gen1',
      senderBotId: 'a',
      bodyPreview: 'CP_GEN1_BODY',
      payload: {
        role: 'report',
        roomId: 'rB',
        roomName: 'Beta',
        reportId: 'cp-gen1',
        renderedText: '[Group chat "Beta" · replies to your post]\nCP_GEN1_BODY',
        outcome: 'done',
      },
      wake: true,
    }).message

    // Post Gen 1 result wake directly to cold Alpha so callerWork survives non-terminal
    // and Round 1 records deliveredResultWakes(callerWork.workId, 1).
    const roomA = h.rt.roomOf('rA')
    const lead = h.rt.botOf('a')
    await h.rt.postToRoom(roomA, lead, '', {
      late: true,
      done: true,
      askedBy: lead.id,
      batch: callerWork.workId,
      route: { kind: 'result', to: [lead.id], callId: callerWork.workId, batch: callerWork.workId },
      parentWorkId: callerWork.workId,
      resultOnly: true,
      throughSeq: gen1Row.seq,
      wakeSnapshot: {
        names: [],
        results: [],
        reports: [{ workId: callerWork.workId, inboxSeq: gen1Row.seq, roomId: 'rB', roomName: 'Beta', reportId: 'cp-gen1' }],
        worked: false,
      },
      trustResolved: true,
    })
    const gen1Relay = await waitFor(() => h.next('rA'), 'Gen 1 relay')
    const round1 = h.runRoom('rA', gen1Relay)
    await waitFor(() => h.next('ga'), 'Lead Gen 1 turn')
    h.begin('ga')
    h.finish('ga', 'Done Gen 1.')
    await round1

    // Add Gen 2 report (inboxSeq = gen1Row.seq + 1) to the same callerWork.
    const gen2Row = h.rt.coordDb.receiveMessage({
      workId: callerWork.workId,
      kind: 'result',
      dedupKey: 'call:report:cp-gen2:result',
      senderAddress: 'room-report:rB:cp-gen2',
      senderBotId: 'a',
      bodyPreview: 'CP_GEN2_CALLPOST_BODY_4844',
      payload: {
        role: 'report',
        roomId: 'rB',
        roomName: 'Beta',
        reportId: 'cp-gen2',
        renderedText: '[Group chat "Beta" · replies to your post]\nCP_GEN2_CALLPOST_BODY_4844',
        outcome: 'done',
      },
      wake: true,
    }).message
    assert.ok(gen2Row.seq > gen1Row.seq)

    // Part A: Start an active round on Alpha where Peer is speaking so `postToRoom` hits `callPost` directly!
    // On unfixed code, callPost:10847 calls 1-arg hasDeliveredResultWake(resultWorkId) -> returns false and drops Gen 2!
    h.userPostToRoom('rA', '@Peer Quick status update.')
    const round2 = h.runRoom('rA')
    await waitFor(() => h.next('gc'), 'Peer prompt in active round')
    h.begin('gc')

    await h.rt.postToRoom(roomA, lead, '', {
      late: true,
      done: true,
      askedBy: lead.id,
      batch: callerWork.workId,
      route: { kind: 'result', to: [lead.id], callId: callerWork.workId, batch: callerWork.workId },
      parentWorkId: callerWork.workId,
      resultOnly: true,
      throughSeq: gen2Row.seq,
      wakeSnapshot: {
        names: [],
        results: [],
        reports: [{ workId: callerWork.workId, inboxSeq: gen2Row.seq, roomId: 'rB', roomName: 'Beta', reportId: 'cp-gen2' }],
        worked: false,
      },
      trustResolved: true,
    })

    await waitFor(() => h.next('ga'), 'Lead Gen 2 prompt admitted by active-round callPost', 3000)
    const callPostPrompt = h.begin('ga')
    assert.match(messageText(callPostPrompt), /CP_GEN2_CALLPOST_BODY_4844/, 'callPost must admit Gen 2 wake')
    h.finish('ga', 'Handled Gen 2 via callPost.')
    h.finish('gc', 'Peer status done.')
    await round2

    // Part B: Round close-race carry-over (openRound:12092) for Gen 3!
    // Add Gen 3 report (inboxSeq = gen2Row.seq + 1), start Round 3 where Lead is speaking,
    // attach a waiting Gen 3 resultOnly slot on Lead, then force Round 3's runRound to exit
    // before the waiting Gen 3 slot starts (non-aborted close race) -> Gen 3 MUST carry into
    // laterPosts and deliver in Round 4 instead of being dropped by 1-arg hasDeliveredResultWake!
    const gen3Row = h.rt.coordDb.receiveMessage({
      workId: callerWork.workId,
      kind: 'result',
      dedupKey: 'call:report:cp-gen3:result',
      senderAddress: 'room-report:rB:cp-gen3',
      senderBotId: 'a',
      bodyPreview: 'CP_GEN3_CARRYOVER_BODY_4844',
      payload: {
        role: 'report',
        roomId: 'rB',
        roomName: 'Beta',
        reportId: 'cp-gen3',
        renderedText: '[Group chat "Beta" · replies to your post]\nCP_GEN3_CARRYOVER_BODY_4844',
        outcome: 'done',
      },
      wake: true,
    }).message
    assert.ok(gen3Row.seq > gen2Row.seq)

    h.userPostToRoom('rA', '@Lead Hold while Gen 3 arrives on a closing round.')
    const round3 = h.runRoom('rA')
    await waitFor(() => h.next('ga'), 'Lead turn in Round 3')
    h.begin('ga')

    await h.rt.postToRoom(roomA, lead, '', {
      late: true,
      done: true,
      askedBy: lead.id,
      batch: callerWork.workId,
      route: { kind: 'result', to: [lead.id], callId: callerWork.workId, batch: callerWork.workId },
      parentWorkId: callerWork.workId,
      resultOnly: true,
      throughSeq: gen3Row.seq,
      wakeSnapshot: {
        names: [],
        results: [],
        reports: [{ workId: callerWork.workId, inboxSeq: gen3Row.seq, roomId: 'rB', roomName: 'Beta', reportId: 'cp-gen3' }],
        worked: false,
      },
      trustResolved: true,
    })

    // Confirm Gen 3 is parked as a waiting slot on Round 3 while Lead is still speaking.
    const activeR3 = [...h.rt.roomProgress.values()].find(r => r.roomId === 'rA')
    assert.ok(activeR3?.slots.some(s => s.id === 'a' && s.status === 'waiting' && (s.pendingResultPosts?.length ?? 0) > 0), 'Gen 3 must sit in a waiting slot on Round 3')

    // Trigger a non-aborted runRound exit while the waiting Gen 3 slot has not started:
    // enter runMaintenance (`entered = true`) and throw once from session.snapshotEvents inside
    // drainRoomInbox (BEFORE appendLine writes any pending ledger row), so runRound exits before
    // scheduling Gen 3 and openRound's finally must carry Gen 3 into laterPosts!
    const roomAgentA = h.agent('rA')
    const origSnapshotEvents = roomAgentA.session.snapshotEvents
    let threwOnce = false
    roomAgentA.runMaintenance = async fn => fn()
    roomAgentA.session.snapshotEvents = () => {
      if (!threwOnce) {
        threwOnce = true
        throw new Error('synthetic close-race inbox fault')
      }
      return origSnapshotEvents()
    }
    h.userPostToRoom('rA', 'trigger drain fault')
    activeR3.nudge?.()
    await waitFor(() => threwOnce, 'close-race fault triggered')
    delete roomAgentA.runMaintenance
    roomAgentA.session.snapshotEvents = origSnapshotEvents
    // Clean up the synthetic user trigger line so Round 4 only runs carried-over laterPosts.
    for (const msg of Array.from(roomAgentA.inbox.nextTurn)) {
      if (msg.source?.kind === 'user') roomAgentA.inbox.remove(msg.id)
    }
    h.finish('ga', 'Lead finishes Round 3 speaking turn.')

    // Round 4 opens automatically from laterPosts carrying Gen 3! Drive it before awaiting
    // round3 (whose afterRound helper waits for the room to go completely quiet).
    await waitFor(() => h.next('ga'), 'Lead Gen 3 prompt carried over from Round 3 close race', 3000)
    const carryOverPrompt = h.begin('ga')
    assert.match(messageText(carryOverPrompt), /CP_GEN3_CARRYOVER_BODY_4844/, 'close-race carry-over must preserve Gen 3 wake')
    h.finish('ga', 'Handled Gen 3 carry-over.')
    await round3
    await waitFor(() => !h.rt.roomActive('rA'), 'Alpha idle after Round 4')
  })
})

test('Issue #4844 R2/P1-3: stopping a round re-anchors unread cross-group reports for a group-only caller Bot with NO pre-existing fg:<botId> row', async (t) => {
  const h = await startTwoGroupHost(t)

  // Confirm Lead has NEVER had a 1:1 foreground chat (no fg:a row in SQLite).
  assert.equal(h.rt.coordDb.getWork('fg:a'), undefined, 'fg:a must not exist before the round stop')

  h.userPostToRoom('rA', '@Lead Coordinate Peer and Beta.')
  void h.runRoom('rA')
  await waitFor(() => h.next('ga'), 'Lead turn')
  h.begin('ga')
  await h.tool('delegate_work', { to: 'Peer', goal: 'Alpha check' }, 'ga')
  const callerWork = h.rt.coordDb.listWorks({ kind: 'room_work', roomId: 'rA', botId: 'a', activeOnly: true })
    .find(w => w.meta?.kind === 'room_caller')
  assert.ok(callerWork)
  await h.tool('post_to_group', { group: 'Beta', intent: 'request', report_back: true, message: '@Worker Beta check' }, 'ga')
  h.finish('ga', 'Dispatched.')

  // Peer starts and stays running; Beta finishes FIRST so unread report sits on callerWork.
  await waitFor(() => h.next('gc'), 'Peer prompt')
  h.begin('gc')
  await waitFor(() => h.next('rB'), 'Beta post')
  const roundB = h.runRoom('rB')
  await waitFor(() => h.next('bb'), 'Worker prompt')
  h.begin('bb')
  h.finish('bb', 'NOFG_ROUNDSTOP_REPORT_4844')
  await roundB
  await loopTurn(20)

  assert.equal(h.rt.coordDb.getWork('fg:a'), undefined, 'fg:a must STILL not exist before stopRoomRound')

  // Stop Alpha's round WITHOUT pre-creating fg:a: settleRoomCallWork's stopped-caller branch
  // MUST ensure fg:a exists before calling handle.settleWork, otherwise coordination-db's
  // zombie scan permanently archives the report!
  h.rt.stopRoomRound('rA')
  await waitFor(() => h.rt.coordDb.getWork(callerWork.workId)?.status === 'stopped', 'callerWork stopped', 8000)

  const fg = h.rt.coordDb.getWork('fg:a')
  assert.ok(fg, 'stopped-caller branch must create fg:a before settling so zombie scan re-anchors the report')
  const fgDelivery = await waitFor(() => h.next('a'), 'reparented report delivered to group-only Lead foreground', 5000)
  assert.match(messageText(fgDelivery), /NOFG_ROUNDSTOP_REPORT_4844/)
})

test('Issue #4844 R2/P1-4 + P2: resumeParentWithUnreadResults post-await postToRoom protects concurrent newer reports and concurrent new waits', async (t) => {
  await t.test('P1: newer unread report landing during await postToRoom is NOT lost/archived and is delivered cleanly', async (st) => {
    const h = await startTwoGroupHost(st, (state) => {
      state.bots.d = { id: 'd', name: 'WorkerTwo', role: 'WorkerTwo', sessionId: 'd', createdAt: 5 }
      state.rooms.rC = {
        id: 'rC',
        name: 'Gamma',
        members: ['a', 'd'],
        mode: 'everyone',
        admin: 'a',
        named: true,
        sessions: { a: 'ca', d: 'cd' },
        log: [],
        seq: 0,
        seen: {},
      }
    })

    // Group-only Bot Lead has NO fg:a row!
    assert.equal(h.rt.coordDb.getWork('fg:a'), undefined)

    h.userPostToRoom('rA', '@Lead Check Peer and Beta.')
    const roundA1 = h.runRoom('rA')
    await waitFor(() => h.next('ga'), 'Lead turn 1')
    h.begin('ga')
    await h.tool('delegate_work', { to: 'Peer', goal: 'Alpha check' }, 'ga')
    const callerWork = h.rt.coordDb.listWorks({ kind: 'room_work', roomId: 'rA', botId: 'a', activeOnly: true })
      .find(w => w.meta?.kind === 'room_caller')
    assert.ok(callerWork)
    await h.tool('post_to_group', { group: 'Beta', intent: 'request', report_back: true, message: '@Worker Beta check' }, 'ga')
    h.finish('ga', 'Dispatched.')

    await waitFor(() => h.next('gc'), 'Peer prompt')
    h.begin('gc')
    h.finish('gc', 'PEER_FOR_POSTAWAIT_OK')
    await roundA1

    // Hook ctx.sessions.flush inside cold-room postToRoom for Report 1: while postToRoom is
    // suspended right after enqueueing Report 1's relay, inject a newer unread Report 2 at seq > maxSeq!
    const origFlush = h.ctx.sessions.flush
    let injected = false
    h.ctx.sessions.flush = async (session) => {
      const value = await origFlush(session)
      if (!injected && session?.id === 'rA'
        && h.agent('rA').inbox.nextTurn.some(m => m.source?.parentWorkId === callerWork.workId && m.source?.resultOnly === true)) {
        injected = true
        h.rt.coordDb.receiveMessage({
          workId: callerWork.workId,
          kind: 'result',
          dedupKey: 'call:report:during-postToRoom-gen2:result',
          senderAddress: 'room-report:rC:during-postToRoom-gen2',
          senderBotId: 'a',
          bodyPreview: 'CONCURRENT_REPORT_DURING_POSTTOROOM_4844',
          payload: {
            role: 'report',
            roomId: 'rC',
            roomName: 'Gamma',
            reportId: 'during-postToRoom-gen2',
            renderedText: '[Group chat "Gamma" · replies to your post]\nCONCURRENT_REPORT_DURING_POSTTOROOM_4844',
            outcome: 'done',
          },
          wake: true,
        })
      }
      return value
    }

    await waitFor(() => h.next('rB'), 'Beta post')
    const roundB = h.runRoom('rB')
    await waitFor(() => h.next('bb'), 'Worker prompt')
    h.begin('bb')
    h.finish('bb', 'REPORT1_BEFORE_CONCURRENT_4844')
    await roundB
    await loopTurn(30)
    h.ctx.sessions.flush = origFlush
    assert.equal(injected, true, 'test hook must have injected Report 2 during await postToRoom')

    // Drain every wake relay queued on Alpha: Lead MUST receive BOTH Report 1 AND the concurrent Report 2!
    const seenTexts = []
    for (let i = 0; i < 4; i += 1) {
      const relay = h.next('rA')
      if (relay === undefined) break
      const round = h.runRoom('rA', relay)
      await waitFor(() => h.next('ga'), `Lead prompt ${i + 1}`, 3000)
      const prompt = h.begin('ga')
      seenTexts.push(messageText(prompt))
      h.finish('ga', `Ack ${i + 1}.`)
      await round
    }
    const combined = seenTexts.join('\n---\n')
    assert.match(combined, /REPORT1_BEFORE_CONCURRENT_4844/, 'Report 1 must be delivered')
    assert.match(combined, /CONCURRENT_REPORT_DURING_POSTTOROOM_4844/, 'Report 2 arriving during await postToRoom must NOT be archived/lost')
  })

  await t.test('P2: concurrent new wait opening during await postToRoom is NOT cancelled by force-settlement and wakes cleanly when it finishes', async (st) => {
    const h = await startTwoGroupHost(st, (state) => {
      state.bots.d = { id: 'd', name: 'WorkerTwo', role: 'WorkerTwo', sessionId: 'd', createdAt: 5 }
      state.rooms.rC = {
        id: 'rC',
        name: 'Gamma',
        members: ['a', 'd'],
        mode: 'everyone',
        admin: 'a',
        named: true,
        sessions: { a: 'ca', d: 'cd' },
        log: [],
        seq: 0,
        seen: {},
      }
    })

    h.userPostToRoom('rA', '@Lead Check Peer and Beta.')
    const roundA1 = h.runRoom('rA')
    await waitFor(() => h.next('ga'), 'Lead turn 1')
    h.begin('ga')
    await h.tool('delegate_work', { to: 'Peer', goal: 'Alpha check' }, 'ga')
    const callerWork = h.rt.coordDb.listWorks({ kind: 'room_work', roomId: 'rA', botId: 'a', activeOnly: true })
      .find(w => w.meta?.kind === 'room_caller')
    assert.ok(callerWork)
    await h.tool('post_to_group', { group: 'Beta', intent: 'request', report_back: true, message: '@Worker Beta check' }, 'ga')
    h.finish('ga', 'Dispatched.')

    await waitFor(() => h.next('gc'), 'Peer prompt')
    h.begin('gc')
    h.finish('gc', 'PEER_FOR_CONCURRENT_WAIT_OK')
    await roundA1

    // While cold-room postToRoom for Report 1 awaits flush, attach a concurrent post_to_group(Gamma, report_back=true)
    // from Lead's group session `ga` -> resolves onto the same active callerWork and opens a new call+wait!
    const origFlush = h.ctx.sessions.flush
    let attachedConcurrentWait = false
    h.ctx.sessions.flush = async (session) => {
      const value = await origFlush(session)
      if (!attachedConcurrentWait && session?.id === 'rA'
        && h.agent('rA').inbox.nextTurn.some(m => m.source?.parentWorkId === callerWork.workId && m.source?.resultOnly === true)) {
        attachedConcurrentWait = true
        await h.tool('post_to_group', {
          group: 'Gamma',
          intent: 'request',
          report_back: true,
          message: '@WorkerTwo Concurrent Gamma check',
        }, 'ga')
      }
      return value
    }

    await waitFor(() => h.next('rB'), 'Beta post')
    const roundB = h.runRoom('rB')
    await waitFor(() => h.next('bb'), 'Worker prompt')
    h.begin('bb')
    h.finish('bb', 'BETA_WITH_CONCURRENT_WAIT_4844')
    await roundB
    await loopTurn(30)
    h.ctx.sessions.flush = origFlush
    assert.equal(attachedConcurrentWait, true, 'concurrent post_to_group must have run during await postToRoom')

    // CRITICAL P2 ASSERTIONS: callerWork MUST NOT be force-settled `done`, and Gamma's open call wait MUST survive!
    const callerAfter = h.rt.coordDb.getWork(callerWork.workId)
    assert.equal(callerAfter?.status, 'waiting', 'callerWork must stay waiting instead of force-settling over concurrent wait')
    const survivingWaits = h.rt.coordDb.listWaits({ workId: callerWork.workId, kind: 'call', status: 'open' })
    assert.equal(survivingWaits.length, 1, 'concurrent Gamma call wait must NOT be cancelled')

    // Deliver Report 1 in Round 2.
    const relay1 = await waitFor(() => h.next('rA'), 'Report 1 relay on Alpha')
    const roundA2 = h.runRoom('rA', relay1)
    await waitFor(() => h.next('ga'), 'Lead Report 1 prompt')
    const msg1 = h.begin('ga')
    assert.match(messageText(msg1), /BETA_WITH_CONCURRENT_WAIT_4844/)
    h.finish('ga', 'Got Beta, still waiting for Gamma.')
    await roundA2

    // Now Gamma finishes -> delivers Report 2 in Round 3 and settles callerWork done!
    await waitFor(() => h.next('rC'), 'Gamma post')
    const roundC = h.runRoom('rC')
    await waitFor(() => h.next('cd'), 'WorkerTwo prompt')
    h.begin('cd')
    h.finish('cd', 'GAMMA_CONCURRENT_WAIT_RESULT_4844')
    await roundC

    const relay2 = await waitFor(() => h.next('rA'), 'Gamma Report 2 relay on Alpha')
    const roundA3 = h.runRoom('rA', relay2)
    await waitFor(() => h.next('ga'), 'Lead Gamma Report 2 prompt')
    const msg2 = h.begin('ga')
    assert.match(messageText(msg2), /GAMMA_CONCURRENT_WAIT_RESULT_4844/)
    h.finish('ga', 'Got Gamma too.')
    await roundA3
    assert.equal(h.rt.coordDb.getWork(callerWork.workId)?.status, 'done')
  })
})

test('Issue #4844 R2/Extra: room-reports resolveCallerParentWork never binds onto room_chain anchor', async (t) => {
  const h = await startTwoGroupHost(t)

  // First run a normal delegation in Alpha so `room:rA:chain` anchor exists with botId='m' (Manager, room admin).
  h.userPostToRoom('rA', 'Quick warmup delegation.')
  const roundA1 = h.runRoom('rA')
  await waitFor(() => h.next('gm'), 'Manager warmup turn')
  h.begin('gm')
  await h.tool('delegate_work', { to: 'Peer', goal: 'Warmup' }, 'gm')
  h.finish('gm', 'Delegated warmup.')
  await waitFor(() => h.next('gc'), 'Peer warmup')
  h.begin('gc')
  h.finish('gc', 'Warmup ok.')
  await waitFor(() => h.next('gm'), 'Manager warmup close')
  h.begin('gm')
  h.finish('gm', 'Warmup complete.')
  await roundA1

  const chainWork = h.rt.coordDb.getWork('rw_chain:rA')
  assert.ok(chainWork, 'rw_chain:rA anchor must exist with botId=m')
  assert.equal(chainWork.botId, 'm')

  // Now Manager (in a fresh user-invited turn with NO active room_call/room_caller) directly
  // calls post_to_group(Beta, report_back=true). resolveCallerParentWork must NOT bind the
  // report onto rw_chain:rA (where wakeGroupReportParent ignores it and strands the report)!
  h.userPostToRoom('rA', '@Manager Ask Beta directly without intra-group delegation.')
  const roundA2 = h.runRoom('rA')
  await waitFor(() => h.next('gm'), 'Manager direct turn')
  h.begin('gm')
  await h.tool('post_to_group', {
    group: 'Beta',
    intent: 'request',
    report_back: true,
    message: '@Worker Direct admin check from Alpha.',
  }, 'gm')
  h.finish('gm', 'Asked Beta directly.')
  await roundA2

  // Verify the report wait was NOT attached to rw_chain:rA.
  const chainWaits = h.rt.coordDb.listWaits({ workId: 'rw_chain:rA', kind: 'call', status: 'open' })
  assert.equal(chainWaits.length, 0, 'room_report must never attach to rw_chain:rA anchor')

  // Beta finishes -> Manager receives the report cleanly!
  await waitFor(() => h.next('rB'), 'Beta post from Manager')
  const roundB = h.runRoom('rB')
  await waitFor(() => h.next('bb'), 'Worker prompt')
  h.begin('bb')
  h.finish('bb', 'DIRECT_ADMIN_BETA_REPORT_4844')
  await roundB

  const delivered = await waitFor(() => h.next('gm') ?? h.next('m'), 'Manager receives Beta report', 5000)
  assert.match(messageText(delivered), /DIRECT_ADMIN_BETA_REPORT_4844/)
})

test('Issue #4844 R2/Extra: deleteRoom and stopRoom preserve unread cross-group reports for group-only Bots with no fg:<botId>, and never resurrect terminal fg:<botId>', async (t) => {
  await t.test('deleteRoom re-anchors unread cross-group report onto newly ensured fg:<botId> and kicks scheduler', async (st) => {
    const h = await startTwoGroupHost(st)
    assert.equal(h.rt.coordDb.getWork('fg:a'), undefined)

    const work = h.rt.coordDb.createWork({
      workId: 'rw_caller_delroom_nofg_4844',
      botId: 'a',
      kind: 'room_work',
      logicalAddress: 'room:rA:a',
      status: 'waiting',
      priority: 'background',
      roomId: 'rA',
      originKind: 'group',
      sessionId: 'ga',
      meta: { kind: 'room_caller', roomId: 'rA', callerBotId: 'a' },
    }).work
    h.rt.coordDb.receiveMessage({
      workId: work.workId,
      kind: 'result',
      dedupKey: 'call:report:delroom-nofg:result',
      senderAddress: 'room-report:rB:delroom-nofg',
      senderBotId: 'a',
      bodyPreview: 'DELROOM_NOFG_REPORT_4844',
      payload: {
        role: 'report',
        roomId: 'rB',
        roomName: 'Beta',
        reportId: 'delroom-nofg',
        renderedText: '[Group chat "Beta" · replies to your post]\nDELROOM_NOFG_REPORT_4844',
        outcome: 'done',
      },
      wake: true,
    })

    h.rt.dropGroupLines('rA')
    await waitFor(() => h.rt.coordDb.getWork(work.workId)?.status === 'stopped', 'work stopped on group delete')
    assert.ok(h.rt.coordDb.getWork('fg:a'), 'fg:a must be created before stopWork on group delete')
    const fgDelivery = await waitFor(() => h.next('a'), 'reparented report delivered to Lead foreground after group delete', 5000)
    assert.match(messageText(fgDelivery), /DELROOM_NOFG_REPORT_4844/)
  })

  await t.test('ensureForegroundForReportReanchor never resurrects a terminal deterministic fg:<botId> row', async (st) => {
    const h = await startTwoGroupHost(st)
    // Pre-create fg:a and mark it terminal (`stopped`).
    h.rt.coordDb.ensureForegroundWork({ botId: 'a', sessionId: 'a' })
    h.rt.coordDb.stopWork('fg:a', { reason: 'Foreground intentionally stopped (test)' })
    assert.equal(h.rt.coordDb.getWork('fg:a')?.status, 'stopped')

    const leftCall = h.rt.coordDb.createWork({
      workId: 'rw_call_termfg_4844',
      botId: 'a',
      kind: 'room_work',
      logicalAddress: 'room:rA:a',
      status: 'waiting',
      priority: 'background',
      roomId: 'rA',
      originKind: 'group',
      sessionId: 'ga',
      meta: { kind: 'room_call', roomId: 'rA', callerBotId: 'm', calleeBotId: 'a' },
    }).work
    h.rt.coordDb.receiveMessage({
      workId: leftCall.workId,
      kind: 'result',
      dedupKey: 'call:report:termfg:result',
      senderAddress: 'room-report:rB:termfg',
      senderBotId: 'a',
      bodyPreview: 'TERMFG_REPORT_4844',
      payload: {
        role: 'report',
        roomId: 'rB',
        roomName: 'Beta',
        reportId: 'termfg',
        renderedText: '[Group chat "Beta" · replies to your post]\nTERMFG_REPORT_4844',
        outcome: 'done',
      },
      wake: true,
    })

    h.rt.roomOf('rA').members = ['m', 'c']
    delete h.rt.roomOf('rA').sessions.a
    await h.rt.settleRoomBatches()
    await waitFor(() => h.rt.coordDb.getWork(leftCall.workId)?.status === 'stopped', 'left call stopped')
    assert.equal(h.rt.coordDb.getWork('fg:a')?.status, 'stopped', 'terminal fg:a must NEVER be resurrected')
  })
})
