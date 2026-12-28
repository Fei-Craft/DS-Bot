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
    return tool('group_relay', {}, roomId, { callId: `round-${roomId}-${++roundSeq}`, signal: new AbortController().signal })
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
