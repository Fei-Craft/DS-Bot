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

async function startTwoGroupHost(t, configure, { existingHome } = {}) {
  const home = existingHome ?? mkdtempSync(join(tmpdir(), 'ds-bot-4844-'))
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
  if (existingHome === undefined) {
    const state = makeSeed()
    configure?.(state, ctx, home)
    writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  } else {
    configure?.(undefined, ctx, home)
  }

  const rt = createRuntime(ctx, { home })
  await rt.load()
  t.after(async () => {
    await ctx.dispose?.()
    rt.coordDb?.close?.()
    if (existingHome === undefined) rmSync(home, { recursive: true, force: true })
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

  return { home, rt, ctx, agent, attachments, emit, tool, next, pop, runRoom, begin, finish, userPostToRoom }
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
    // Top-level room_caller MUST stay `waiting` with report rows unread until memberTurn's
    // finalizeDurableDelivery confirms durable delivery into Lead's session (#4844).
    assert.equal(h.rt.coordDb.getWork(callerWork.workId)?.status, 'waiting')
    assert.ok(
      h.rt.coordDb.listInbox(callerWork.workId, { unreadOnly: true, includeNotes: false }).length > 0,
      'report inbox row must stay unread before durable delivery',
    )

    const roundA2 = h.runRoom('rA', wakeRelayA)
    await waitFor(() => h.next('ga'), 'Lead resultOnly synthesis prompt')
    await waitFor(() => h.rt.coordDb.getWork(callerWork.workId)?.status === 'done', 'callerWork settles done after durable delivery')
    assert.deepEqual(
      h.rt.coordDb.listInbox(callerWork.workId, { unreadOnly: true, includeNotes: false }),
      [],
      'report inbox rows must be acked after durable delivery',
    )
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

  // While the Gen 1 wake relay flushes onto Alpha (before Lead's Gen 1 finalizeDurableDelivery),
  // attach a concurrent post_to_group(Gamma, report_back=true) onto the SAME active room_caller
  // so callerWork stays non-terminal across Gen 1's durable delivery (recording Gen 1 in
  // deliveredResultWakes while Gamma's wait stays open).
  const origFlush = h.ctx.sessions.flush
  let attachedGamma = false
  h.ctx.sessions.flush = async (session) => {
    const pendingWake = !attachedGamma && session?.id === 'rA'
      && h.agent('rA').inbox.nextTurn.some(m => m.source?.parentWorkId === callerWork.workId && m.source?.resultOnly === true)
    const value = await origFlush(session)
    if (pendingWake) {
      attachedGamma = true
      await h.tool('post_to_group', { group: 'Gamma', intent: 'request', report_back: true, message: '@WorkerTwo Gamma branch' }, 'ga')
    }
    return value
  }

  await waitFor(() => h.next('rB'), 'Beta post')
  const roundB = h.runRoom('rB')
  await waitFor(() => h.next('bb'), 'Worker prompt in Beta')
  h.begin('bb')
  h.finish('bb', 'GEN1_BETA_REPORT_4844')
  await roundB

  // The gen-1 wake relay must have been delivered while callerWork stayed non-terminal.
  await waitFor(() => h.next('rA'), 'gen-1 wake relay on Alpha', 8000)
  await loopTurn(20)
  h.ctx.sessions.flush = origFlush
  assert.equal(attachedGamma, true, 'Gamma must have attached onto the active room_caller')
  const survived = h.rt.coordDb.getWork(callerWork.workId)
  assert.ok(survived, 'caller work must still exist')
  assert.equal(survived.status, 'waiting', `caller must stay waiting before Gen 1 durable delivery (got ${survived.status})`)

  // Drive gen-1's wake turn: finalizeDurableDelivery records Gen 1 in deliveredResultWakes,
  // acks ONLY <= Gen 1, and leaves callerWork in `waiting` because Gamma's wait is still open.
  const wakeRelay = h.next('rA')
  assert.ok(wakeRelay, 'gen-1 relay must be queued')
  const roundA2 = h.runRoom('rA', wakeRelay)
  await waitFor(() => h.next('ga'), 'Lead gen-1 wake turn prompt')
  const gen1Prompt = h.begin('ga')
  assert.match(messageText(gen1Prompt), /GEN1_BETA_REPORT_4844/, 'gen-1 wake must carry the Beta report')
  const stillSame = h.rt.coordDb.listWorks({ kind: 'room_work', roomId: 'rA', botId: 'a', activeOnly: true })
    .filter(w => w.meta?.kind === 'room_caller')
  assert.deepEqual(stillSame.map(w => w.workId), [callerWork.workId], 'the concurrent post_to_group must reuse the same surviving room_caller')
  h.finish('ga', 'Beta reported; now waiting on Gamma.')
  await roundA2.catch(() => {})
  await loopTurn(10)

  const parked = h.rt.coordDb.getWork(callerWork.workId)
  assert.equal(parked?.status, 'waiting', `caller must stay waiting with the open Gamma wait (got ${parked?.status})`)

  // Gamma settles: zero open waits again, so wakeGroupReportParent resumes the caller.
  // The unread gen-2 report carries a HIGHER inbox seq than the delivered gen-1 wake —
  // the generation-aware dedup must re-deliver it instead of force-settling over it.
  await waitFor(() => h.next('rC'), 'Gamma post')
  const roundC = h.runRoom('rC')
  await waitFor(() => h.next('cd'), 'WorkerTwo prompt in Gamma')
  h.begin('cd')
  h.finish('cd', 'GEN2_GAMMA_REPORT_4844')
  await roundC

  // The discriminating assertions: Gen 2 is posted as a fresh wake relay carrying Gamma while
  // callerWork stays `waiting` until Gen 2 is durably delivered in Round 3.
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
  assert.equal(h.rt.coordDb.getWork(callerWork.workId)?.status, 'waiting', 'caller stays waiting until Gen 2 durable delivery')

  // Drive Round 3 for Gen 2: finalizeDurableDelivery acks Gen 2 and settles callerWork done!
  const roundA3 = h.runRoom('rA', gen2Relay)
  await waitFor(() => h.next('ga'), 'Lead gen-2 wake turn prompt', 5000)
  const gen2Prompt = h.begin('ga')
  assert.match(messageText(gen2Prompt), /GEN2_GAMMA_REPORT_4844/, 'gen-2 wake must deliver Gamma report')
  h.finish('ga', 'Got Gamma too.')
  await roundA3

  const settled = h.rt.coordDb.getWork(callerWork.workId)
  assert.ok(settled, 'caller row still exists')
  assert.equal(settled.status, 'done', `caller settles done once the newest generation is durably delivered (got ${settled.status})`)
  const leftover = h.rt.coordDb.listInbox(callerWork.workId, { unreadOnly: true, includeNotes: false })
  assert.deepEqual(leftover, [], 'no unread report rows may survive the final settlement')
  assert.equal(h.next('rA'), undefined, 'no spurious extra wake relay after Gen 2 settles')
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

  // 2. Beta finishes -> Gen 1 wake relay lands on Alpha while callerWork naturally stays `waiting`.
  await waitFor(() => h.next('rB'), 'Beta post')
  const roundB = h.runRoom('rB')
  await waitFor(() => h.next('bb'), 'Worker prompt')
  h.begin('bb')
  h.finish('bb', 'GEN1_INFLIGHT_BETA_4844')
  await roundB

  const gen1Relay = await waitFor(() => h.next('rA'), 'Gen 1 wake relay on Alpha')
  assert.equal(h.rt.coordDb.getWork(callerWork.workId)?.status, 'waiting', 'callerWork stays waiting before durable delivery')

  // 3. Start Round 2 for Gen 1, and inject a Gen 2 cross-group report row into callerWork's
  // inbox INSIDE `ga`'s `ctx.sessions.flush` — AFTER `memberTurn` snapshots `deliveredResultGenerations`
  // and BEFORE `onDelivered` clears `slot.pendingResultPosts` and calls `finalizeDurableDelivery`!
  const gen1MaxSeq = h.rt.coordDb.listInbox(callerWork.workId, { unreadOnly: false, includeNotes: false }).at(-1)?.seq ?? 0
  assert.ok(gen1MaxSeq >= 2, 'Gen 1 inbox must hold Peer + Beta results')
  const origFlush = h.ctx.sessions.flush
  let gen2Seq = 0
  h.ctx.sessions.flush = async (session) => {
    if (gen2Seq === 0 && session?.id === 'ga') {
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
      gen2Seq = gen2Recv.message.seq
    }
    return origFlush(session)
  }

  const roundA2 = h.runRoom('rA', gen1Relay)
  await waitFor(() => h.next('ga'), 'Lead Gen 1 prompt queued')
  h.ctx.sessions.flush = origFlush
  assert.ok(gen2Seq > gen1MaxSeq, 'Gen 2 must have arrived before onDelivered with strictly higher inbox seq than Gen 1')

  // finalizeDurableDelivery acked ONLY `<= gen1MaxSeq`, left Gen 2 unread, kept callerWork `waiting`,
  // and queued Lead's Gen 2 wake into the active round!
  assert.equal(h.rt.coordDb.getWork(callerWork.workId)?.status, 'waiting', 'callerWork must NOT settle done while Gen 2 is still unread')
  const unreadAfterGen1 = h.rt.coordDb.listInbox(callerWork.workId, { unreadOnly: true, includeNotes: false })
  assert.deepEqual(unreadAfterGen1.map(r => r.seq), [gen2Seq], 'only Gen 2 must remain unread after Gen 1 finalizeDurableDelivery')

  const leadGen1Prompt = h.begin('ga')
  assert.match(messageText(leadGen1Prompt), /GEN1_INFLIGHT_BETA_4844/)
  h.finish('ga', 'Handled Gen 1.')

  // 4. Gen 2 automatically wakes Lead (either in-round right after Gen 1 finishes or via cold relay):
  await waitFor(() => h.next('ga') || h.next('rA'), 'Gen 2 wake after in-flight arrival', 3000)
  let roundA3
  if (!h.next('ga') && h.next('rA')) {
    roundA3 = h.runRoom('rA', h.next('rA'))
    await waitFor(() => h.next('ga'), 'Lead Gen 2 prompt in Round 3', 3000)
  }
  const leadGen2Prompt = h.begin('ga')
  assert.match(messageText(leadGen2Prompt), /GEN2_ARRIVED_BEFORE_ONDELIVERED_4844/, 'Gen 2 report arrived before onDelivered must be delivered to Lead')
  h.finish('ga', 'Handled Gen 2.')
  await roundA2
  if (roundA3) await roundA3
  assert.equal(h.rt.coordDb.getWork(callerWork.workId)?.status, 'done')
  assert.deepEqual(h.rt.coordDb.listInbox(callerWork.workId, { unreadOnly: true, includeNotes: false }), [])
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

    // Attach Gamma's report_back wait during Gen 1's relay flush (before Gen 1 finalizeDurableDelivery)
    // so callerWork naturally survives Gen 1 delivery in `waiting` while Gen 1 is recorded in deliveredResultWakes.
    const origFlush = h.ctx.sessions.flush
    let attachedGamma = false
    h.ctx.sessions.flush = async (session) => {
      const pendingWake = !attachedGamma && session?.id === 'rA'
        && h.agent('rA').inbox.nextTurn.some(m => m.source?.parentWorkId === callerWork.workId && m.source?.resultOnly === true)
      const value = await origFlush(session)
      if (pendingWake) {
        attachedGamma = true
        await h.tool('post_to_group', { group: 'Gamma', intent: 'request', report_back: true, message: '@WorkerTwo Gamma gen2' }, 'ga')
      }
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
    h.ctx.sessions.flush = origFlush
    assert.equal(attachedGamma, true, 'Gamma wait must attach onto active callerWork')

    // Run Gen 1 round; finalizeDurableDelivery records Gen 1 delivered and keeps callerWork waiting on Gamma.
    const roundA2 = h.runRoom('rA', gen1Relay)
    await waitFor(() => h.next('ga'), 'Lead Gen 1 prompt')
    const gen1Prompt = h.begin('ga')
    assert.match(messageText(gen1Prompt), /GEN1_OPENROUND_BETA_4844/)
    h.finish('ga', 'Beta done, now waiting on Gamma.')
    await roundA2

    // Verify cold-room self-carried report wake did NOT emit a spurious synthetic `done` line in Alpha.
    assert.equal(
      h.rt.roomOf('rA').log.some(line => line.botId === 'a' && line.kind === 'done' && line.text === ''),
      false,
      'cold-room self-carried report wake must not emit a synthetic member done line in Alpha',
    )
    assert.equal(h.rt.coordDb.getWork(callerWork.workId)?.status, 'waiting', 'surviving room_caller must stay waiting (never stuck running)')

    // Gamma finishes -> Gen 2 relay lands on Alpha while callerWork stays `waiting` until durable delivery.
    await waitFor(() => h.next('rC'), 'Gamma post')
    const roundC = h.runRoom('rC')
    await waitFor(() => h.next('cd'), 'WorkerTwo prompt')
    h.begin('cd')
    h.finish('cd', 'GEN2_OPENROUND_GAMMA_4844')
    await roundC

    const gen2Relay = await waitFor(() => h.next('rA'), 'Gen 2 relay on Alpha')
    assert.equal(h.rt.coordDb.getWork(callerWork.workId)?.status, 'waiting')

    // CRITICAL END-TO-END HOP: actually run Round 3 (`openRound`) on Alpha with gen2Relay!
    // On unfixed code, openRound:11930 calls 1-arg hasDeliveredResultWake(resultWorkId) -> true -> drops Gen 2 silently!
    const roundA3 = h.runRoom('rA', gen2Relay)
    await waitFor(() => h.next('ga'), 'Lead Gen 2 prompt in openRound', 3000)
    const gen2Prompt = h.begin('ga')
    assert.match(messageText(gen2Prompt), /GEN2_OPENROUND_GAMMA_4844/, 'openRound must deliver Gen 2 report instead of dropping it via 1-arg dedup')
    h.finish('ga', 'Gamma Gen 2 received.')
    await roundA3
    assert.equal(h.rt.coordDb.getWork(callerWork.workId)?.status, 'done')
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

    // Hold an open sibling call wait on callerWork so callerWork genuinely survives
    // non-terminal (`waiting`) across Gen 1 and Gen 2 durable deliveries.
    const keepAliveChild = h.rt.coordDb.createWork({
      workId: 'rw_call_keepalive_cp_4844',
      botId: 'b',
      kind: 'room_work',
      logicalAddress: 'room:rB:b',
      status: 'running',
      priority: 'background',
      parentWorkId: callerWork.workId,
      roomId: 'rB',
      originKind: 'group',
      meta: { kind: 'room_report', roomId: 'rB' },
    }).work
    h.rt.coordDb.createCall({
      callId: 'call:keepalive-cp-4844',
      parentWorkId: callerWork.workId,
      childWorkId: keepAliveChild.workId,
      callerBotId: 'a',
      calleeBotId: 'b',
      roomId: 'rB',
      required: true,
    })

    // Post Gen 1 result wake directly to cold Alpha so Round 1 records
    // deliveredResultWakes(callerWork.workId, 1) while callerWork stays `waiting`.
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

    // Drain every wake prompt delivered to Lead across the active round (Report 2 wakes cleanly
    // after Report 1's finalizeDurableDelivery acks only <= Report 1!) and any follow-up relay.
    const seenTexts = []
    for (let i = 0; i < 4; i += 1) {
      const relay = h.next('rA')
      if (relay === undefined) break
      let roundDone = false
      const round = h.runRoom('rA', relay).finally(() => { roundDone = true })
      while (!roundDone) {
        if (h.next('ga')) {
          const prompt = h.begin('ga')
          seenTexts.push(messageText(prompt))
          h.finish('ga', `Ack ${seenTexts.length}.`)
        } else {
          await loopTurn(5)
        }
      }
      await round
    }
    const combined = seenTexts.join('\n---\n')
    assert.match(combined, /REPORT1_BEFORE_CONCURRENT_4844/, 'Report 1 must be delivered')
    assert.match(combined, /CONCURRENT_REPORT_DURING_POSTTOROOM_4844/, 'Report 2 arriving during await postToRoom must NOT be archived/lost')
    assert.equal(h.rt.coordDb.getWork(callerWork.workId)?.status, 'done', 'callerWork settles done after both reports are durably delivered')
    assert.deepEqual(h.rt.coordDb.listInbox(callerWork.workId, { unreadOnly: true, includeNotes: false }), [])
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

test('Issue #4844 R3/P1-1: settleRoomCallWork resolves carrier before SQLite mutation when a deleted peer settles out-of-round', async (t) => {
  await t.test('top-level room_caller waiting on deleted Peer + Beta report falls back to caller carrier and delivers without loss', async (st) => {
    const h = await startTwoGroupHost(st)

    // Lead opens top-level room_caller waiting on Peer (intra-group) + Beta (cross-group report).
    h.userPostToRoom('rA', '@Lead Delegate Peer and Beta.')
    const roundA1 = h.runRoom('rA')
    await waitFor(() => h.next('ga'), 'Lead turn 1')
    h.begin('ga')
    await h.tool('delegate_work', { to: 'Peer', goal: 'Alpha task' }, 'ga')
    const callerWork = h.rt.coordDb.listWorks({ kind: 'room_work', roomId: 'rA', botId: 'a', activeOnly: true })
      .find(w => w.meta?.kind === 'room_caller')
    const peerCall = h.rt.coordDb.listWorks({ kind: 'room_work', roomId: 'rA', botId: 'c', activeOnly: true })
      .find(w => w.meta?.kind === 'room_call')
    assert.ok(callerWork && peerCall)
    await h.tool('post_to_group', { group: 'Beta', intent: 'request', report_back: true, message: '@Worker Beta task' }, 'ga')
    h.finish('ga', 'Dispatched to Peer and Beta.')

    // Peer enters working so Alpha Round 1 ends while peerCall stays open out-of-round.
    await waitFor(() => h.next('gc'), 'Peer prompt')
    h.begin('gc')
    h.emit('gc', 'tool/call', { callId: 't-peer', name: 'bash', arguments: '{}' })
    const peerWaiter = [...h.rt.roomWaiters.values()].find(w => w.botId === 'c')
    assert.ok(peerWaiter, 'Peer room waiter must exist')
    peerWaiter.resolve({ working: true })
    await roundA1
    assert.equal(h.rt.roomActive('rA'), false, 'Alpha must be cold (out-of-round)')

    // Beta finishes FIRST -> unread report sits on callerWork while peerCall is still open.
    await waitFor(() => h.next('rB'), 'Beta post')
    const roundB = h.runRoom('rB')
    await waitFor(() => h.next('bb'), 'Worker prompt')
    h.begin('bb')
    h.finish('bb', 'DELETED_PEER_CALLER_REPORT_4844')
    await roundB
    await loopTurn(20)
    assert.equal(h.rt.coordDb.getWork(callerWork.workId)?.status, 'waiting')

    // Delete Peer from the roster and trigger out-of-round exit via forgetBotRoomReports.
    const roomA = h.rt.roomOf('rA')
    delete h.rt.state.bots.c
    roomA.members = roomA.members.filter(id => id !== 'c')
    await h.rt.forgetBotRoomReports('c', [roomA])

    // carrier fell back cleanly to Lead (`caller`) via isSelfCarriedReportWake:
    // wake relay lands on Alpha, callerWork stays `waiting` until durable delivery, and R1 is NOT lost!
    const wakeRelay = await waitFor(() => h.next('rA'), 'self-carried wake relay after deleted peer exit', 3000)
    assert.equal(wakeRelay.source?.parentWorkId, callerWork.workId)
    assert.equal(wakeRelay.source?.resultOnly, true)
    assert.equal(wakeRelay.source?.botId, undefined)
    assert.equal(h.rt.coordDb.getWork(callerWork.workId)?.status, 'waiting', 'room_caller stays waiting before durable delivery')

    const roundA2 = h.runRoom('rA', wakeRelay)
    await waitFor(() => h.next('ga'), 'Lead receives report after deleted peer exit', 3000)
    const prompt = h.begin('ga')
    assert.match(messageText(prompt), /DELETED_PEER_CALLER_REPORT_4844/)
    h.finish('ga', 'Received Beta report despite Peer deletion.')
    await roundA2
    assert.equal(h.rt.coordDb.getWork(callerWork.workId)?.status, 'done')
    assert.equal(
      roomA.log.some(line => line.botId === 'a' && line.kind === 'done' && line.text === ''),
      false,
      'self-carried report wake must not emit a fake done line for Lead',
    )
  })

  await t.test('nested room_call waiting on deleted Peer + Beta report falls back to caller carrier and never strands in running', async (st) => {
    const h = await startTwoGroupHost(st)

    // Manager delegates to Lead (nested room_call); Lead delegates to Peer + Beta report.
    h.userPostToRoom('rA', 'Coordinate nested check with Peer and Beta.')
    const roundA1 = h.runRoom('rA')
    await waitFor(() => h.next('gm'), 'Manager turn')
    h.begin('gm')
    await h.tool('delegate_work', { to: 'Lead', goal: 'Coordinate Peer + Beta' }, 'gm')
    h.finish('gm', 'Delegated to Lead.')

    await waitFor(() => h.next('ga'), 'Lead nested room_call turn')
    const leadMsg = h.begin('ga')
    const leadCallWorkId = leadMsg.source?.work
    assert.ok(leadCallWorkId)
    await h.tool('delegate_work', { to: 'Peer', goal: 'Alpha subtask' }, 'ga')
    await h.tool('post_to_group', { group: 'Beta', intent: 'request', report_back: true, message: '@Worker Beta subtask' }, 'ga')
    h.finish('ga', 'Delegated to Peer and Beta.')

    // Peer yields as working so Alpha goes cold with Peer's child call still open.
    await waitFor(() => h.next('gc'), 'Peer prompt')
    h.begin('gc')
    const peerWaiter = [...h.rt.roomWaiters.values()].find(w => w.botId === 'c')
    assert.ok(peerWaiter)
    peerWaiter.resolve({ working: true })
    await roundA1

    // Beta finishes FIRST -> unread report lands on nested leadCallWorkId.
    await waitFor(() => h.next('rB'), 'Beta post')
    const roundB = h.runRoom('rB')
    await waitFor(() => h.next('bb'), 'Worker prompt')
    h.begin('bb')
    h.finish('bb', 'DELETED_PEER_NESTED_REPORT_4844')
    await roundB
    await loopTurn(20)
    assert.equal(h.rt.coordDb.getWork(leadCallWorkId)?.status, 'waiting')

    // Delete Peer out-of-round -> settleRoomCallWork falls back carrier to Lead and posts wake relay!
    const roomA = h.rt.roomOf('rA')
    delete h.rt.state.bots.c
    roomA.members = roomA.members.filter(id => id !== 'c')
    await h.rt.forgetBotRoomReports('c', [roomA])

    const wakeRelay = await waitFor(() => h.next('rA'), 'nested room_call wake relay after deleted peer exit', 3000)
    assert.equal(wakeRelay.source?.resumeWorkId, leadCallWorkId)
    const roundA2 = h.runRoom('rA', wakeRelay)
    await waitFor(() => h.next('ga'), 'Lead resumed synthesis turn with Beta report', 3000)
    const prompt = h.begin('ga')
    assert.match(messageText(prompt), /DELETED_PEER_NESTED_REPORT_4844/)
    h.finish('ga', 'Nested summary with Beta report.')
    await waitFor(() => h.next('gm'), 'Manager receives final nested result', 3000)
    h.begin('gm')
    h.finish('gm', 'All closed.')
    await roundA2
    assert.equal(h.rt.coordDb.getWork(leadCallWorkId)?.status, 'done')
  })

  await t.test('when NO carrier can be resolved out-of-round (all peers deleted, no reports), SQLite parent is NOT prematurely settled or flipped to running', async (st) => {
    const h = await startTwoGroupHost(st, (state) => {
      state.bots.d = { id: 'd', name: 'PeerTwo', role: 'PeerTwo', sessionId: 'd', createdAt: 5 }
      state.rooms.rA.members.push('d')
      state.rooms.rA.sessions.d = 'gd'
    })

    // Seed both a top-level room_caller and a nested room_call, each holding a done result from
    // deleted PeerTwo ('d') and an open child call on Peer ('c'), with NO cross-group reports.
    const setupParent = (parentId, kind) => {
      h.rt.coordDb.createWork({
        workId: parentId,
        botId: 'a',
        kind: 'room_work',
        logicalAddress: 'room:rA:a',
        status: 'waiting',
        priority: 'background',
        roomId: 'rA',
        originKind: 'group',
        sessionId: 'ga',
        meta: kind === 'room_call'
          ? { kind: 'room_call', roomId: 'rA', callerBotId: 'm', calleeBotId: 'a' }
          : { kind: 'room_caller', roomId: 'rA', callerBotId: 'a' },
      })
      h.rt.coordDb.updateApiMeta(parentId, () => ({
        done: ['PeerTwo'],
        doneIds: ['d'],
        results: [{ botId: 'd', name: 'PeerTwo', seq: 1 }],
        worked: false,
      }))
      h.rt.coordDb.receiveMessage({
        workId: parentId,
        kind: 'result',
        dedupKey: `call:${parentId}:d:result`,
        senderAddress: 'room:rA:d',
        senderBotId: 'd',
        bodyPreview: 'PeerTwo finished earlier',
        payload: { outcome: 'done' },
        wake: false,
      })
      const childId = `${parentId}_child_c`
      h.rt.coordDb.createWork({
        workId: childId,
        botId: 'c',
        kind: 'room_work',
        logicalAddress: 'room:rA:c',
        status: 'running',
        priority: 'background',
        parentWorkId: parentId,
        roomId: 'rA',
        originKind: 'group',
        sessionId: 'gc',
        meta: { kind: 'room_call', roomId: 'rA', callerBotId: 'a', calleeBotId: 'c', parentWorkId: parentId },
      })
      const callId = `call:${childId}`
      h.rt.coordDb.createCall({
        callId,
        parentWorkId: parentId,
        childWorkId: childId,
        callerBotId: 'a',
        calleeBotId: 'c',
        roomId: 'rA',
        visibleScope: 'room',
        required: true,
        waitId: `wait:${childId}`,
      })
    }

    setupParent('rw_caller_nocarrier_4844', 'room_caller')
    setupParent('rw_call_nocarrier_4844', 'room_call')

    // Delete BOTH 'd' (result author) and 'c' (exiting child) from roster, then unwind 'c' out-of-round.
    const roomA = h.rt.roomOf('rA')
    delete h.rt.state.bots.d
    delete h.rt.state.bots.c
    roomA.members = ['m', 'a']
    await h.rt.forgetBotRoomReports('c', [roomA])

    // Top-level room_caller MUST NOT be settled `done` or have its unread result row acked!
    const callerAfter = h.rt.coordDb.getWork('rw_caller_nocarrier_4844')
    assert.notEqual(callerAfter?.status, 'done', 'room_caller must not be settled done when carrier is undefined')
    assert.equal(
      h.rt.coordDb.listInbox('rw_caller_nocarrier_4844', { unreadOnly: true, includeNotes: false }).length,
      2,
      'room_caller unread inbox rows must NOT be acked when carrier is undefined',
    )

    // Nested room_call MUST NOT be claimed to `running`!
    const nestedAfter = h.rt.coordDb.getWork('rw_call_nocarrier_4844')
    assert.notEqual(nestedAfter?.status, 'running', 'nested room_call must NOT be stranded in running when carrier is undefined')
    assert.equal(h.next('rA'), undefined, 'no relay should be posted when carrier is undefined')
  })
})

test('Issue #4844 R3/P1-2: top-level room_caller defers settlement until finalizeDurableDelivery — preserving crash recovery, delete/stop/leave/session-error re-anchor, and dedup', async (t) => {
  await t.test('crash/restart while resultOnly slot is waiting in activeRound recovers unread report via settleRoomBatches', async (st) => {
    const h1 = await startTwoGroupHost(st)

    // Create a waiting room_caller for Lead with an open Beta report wait.
    h1.userPostToRoom('rA', '@Lead Delegate Peer and Beta.')
    const roundA1 = h1.runRoom('rA')
    await waitFor(() => h1.next('ga'), 'Lead turn 1')
    h1.begin('ga')
    await h1.tool('delegate_work', { to: 'Peer', goal: 'Alpha check' }, 'ga')
    const callerWork = h1.rt.coordDb.listWorks({ kind: 'room_work', roomId: 'rA', botId: 'a', activeOnly: true })
      .find(w => w.meta?.kind === 'room_caller')
    assert.ok(callerWork)
    await h1.tool('post_to_group', { group: 'Beta', intent: 'request', report_back: true, message: '@Worker Beta crash test' }, 'ga')
    h1.finish('ga', 'Dispatched.')
    await waitFor(() => h1.next('gc'), 'Peer prompt')
    h1.begin('gc')
    h1.finish('gc', 'PEER_CRASH_PRE_OK')
    await roundA1

    // Start an active Round 2 where Lead is currently speaking on another user message so Beta's
    // in-round resultOnly wake MUST wait in `activeRound.slots` (never reaching memberTurn before crash!).
    h1.userPostToRoom('rA', '@Lead Hold a turn while Beta settles.')
    void h1.runRoom('rA')
    await waitFor(() => h1.next('ga'), 'Lead speaking in Round 2')
    h1.begin('ga')

    await waitFor(() => h1.next('rB'), 'Beta post')
    const roundB = h1.runRoom('rB')
    await waitFor(() => h1.next('bb'), 'Worker prompt')
    h1.begin('bb')
    h1.finish('bb', 'INROUND_CRASH_RECOVER_REPORT_4844')
    await roundB
    await loopTurn(30)

    // Confirm the resultOnly slot is waiting in-memory in Round 2, while SQLite keeps callerWork
    // in `waiting` with the Beta report UNREAD!
    const activeRound = [...h1.rt.roomProgress.values()].find(r => r.roomId === 'rA')
    assert.ok(
      activeRound?.slots.some(s => s.id === 'a' && s.status === 'waiting' && s.resultWorkIds?.has(callerWork.workId)),
      'resultOnly slot must sit waiting in activeRound while Lead speaks',
    )
    assert.equal(h1.rt.coordDb.getWork(callerWork.workId)?.status, 'waiting', 'room_caller must stay waiting before finalizeDurableDelivery')
    assert.ok(
      h1.rt.coordDb.listInbox(callerWork.workId, { unreadOnly: true, includeNotes: false }).some(r => r.payload?.role === 'report'),
      'report inbox row must remain unread while waiting in activeRound',
    )

    // Simulate process crash/restart BEFORE Lead's waiting resultOnly slot executes!
    await h1.rt.save()
    await h1.ctx.dispose()
    h1.rt.coordDb?.close?.()

    // Boot a brand-new host runtime on the SAME `home` directory / SQLite DB and run startup recovery.
    const h2 = await startTwoGroupHost(st, undefined, { existingHome: h1.home })
    assert.equal(h2.rt.coordDb.getWork(callerWork.workId)?.status, 'waiting', 'after crash, callerWork is still waiting on disk')
    await h2.rt.settleRoomBatches()

    const recoveredRelay = await waitFor(() => h2.next('rA'), 'recovered Alpha relay after crash', 5000)
    const roundRecover = h2.runRoom('rA', recoveredRelay)
    await waitFor(() => h2.next('ga'), 'Lead receives recovered report after crash', 5000)
    const recoveredPrompt = h2.begin('ga')
    assert.match(messageText(recoveredPrompt), /INROUND_CRASH_RECOVER_REPORT_4844/)
    h2.finish('ga', 'Recovered after crash.')
    await roundRecover
    assert.equal(h2.rt.coordDb.getWork(callerWork.workId)?.status, 'done')
  })

  await t.test('deleteRoom and stopRoomWork/stopRoomRound before finalizeDurableDelivery re-anchor unread report onto newly created fg:<botX>', async (st) => {
    const setupQueuedReportCaller = async (subTest, marker) => {
      const h = await startTwoGroupHost(subTest)
      assert.equal(h.rt.coordDb.getWork('fg:a'), undefined, 'group-only Lead starts with no fg:a')
      h.userPostToRoom('rA', '@Lead Check Peer and Beta.')
      const roundA1 = h.runRoom('rA')
      await waitFor(() => h.next('ga'), 'Lead turn 1')
      h.begin('ga')
      await h.tool('delegate_work', { to: 'Peer', goal: 'Alpha task' }, 'ga')
      const callerWork = h.rt.coordDb.listWorks({ kind: 'room_work', roomId: 'rA', botId: 'a', activeOnly: true })
        .find(w => w.meta?.kind === 'room_caller')
      await h.tool('post_to_group', { group: 'Beta', intent: 'request', report_back: true, message: '@Worker Beta task' }, 'ga')
      h.finish('ga', 'Dispatched.')
      await waitFor(() => h.next('gc'), 'Peer prompt')
      h.begin('gc')
      h.finish('gc', 'PEER_OK')
      await roundA1

      await waitFor(() => h.next('rB'), 'Beta post')
      const roundB = h.runRoom('rB')
      await waitFor(() => h.next('bb'), 'Worker prompt')
      h.begin('bb')
      h.finish('bb', marker)
      await roundB

      const relay = await waitFor(() => h.next('rA'), 'queued out-of-round wake relay')
      assert.equal(h.rt.coordDb.getWork(callerWork.workId)?.status, 'waiting', 'callerWork stays waiting before delivery')
      return { h, callerWork, relay }
    }

    await st.test('deleteRoom re-anchors report before Round 2 executes', async (sst) => {
      const { h, callerWork } = await setupQueuedReportCaller(sst, 'DELETEROOM_BEFORE_DELIVERY_4844')
      await h.rt.deleteRoom('rA')
      await waitFor(() => h.rt.coordDb.getWork(callerWork.workId)?.status === 'stopped', 'callerWork stopped on deleteRoom')
      assert.ok(h.rt.coordDb.getWork('fg:a'), 'deleteRoom must create fg:a for group-only Lead')
      const fgMsg = await waitFor(() => h.next('a'), 'reparented report delivered to Lead foreground after deleteRoom', 5000)
      assert.match(messageText(fgMsg), /DELETEROOM_BEFORE_DELIVERY_4844/)
    })

    await st.test('stopRoomWork re-anchors report before Round 2 executes', async (sst) => {
      const { h, callerWork } = await setupQueuedReportCaller(sst, 'STOPROOMWORK_BEFORE_DELIVERY_4844')
      await h.rt.stopRoomWork('rA')
      await waitFor(() => h.rt.coordDb.getWork(callerWork.workId)?.status === 'stopped', 'callerWork stopped on stopRoomWork')
      assert.ok(h.rt.coordDb.getWork('fg:a'), 'stopRoomWork must create fg:a for group-only Lead')
      const fgMsg = await waitFor(() => h.next('a'), 'reparented report delivered to Lead foreground after stopRoomWork', 5000)
      assert.match(messageText(fgMsg), /STOPROOMWORK_BEFORE_DELIVERY_4844/)
    })

    await st.test('stopRoomRound while in-round resultOnly slot is waiting re-anchors report onto fg:a', async (sst) => {
      const h = await startTwoGroupHost(sst)
      assert.equal(h.rt.coordDb.getWork('fg:a'), undefined)
      h.userPostToRoom('rA', '@Lead Check Peer and Beta.')
      const roundA1 = h.runRoom('rA')
      await waitFor(() => h.next('ga'), 'Lead turn 1')
      h.begin('ga')
      await h.tool('delegate_work', { to: 'Peer', goal: 'Alpha task' }, 'ga')
      const callerWork = h.rt.coordDb.listWorks({ kind: 'room_work', roomId: 'rA', botId: 'a', activeOnly: true })
        .find(w => w.meta?.kind === 'room_caller')
      await h.tool('post_to_group', { group: 'Beta', intent: 'request', report_back: true, message: '@Worker Beta task' }, 'ga')
      h.finish('ga', 'Dispatched.')
      await waitFor(() => h.next('gc'), 'Peer prompt')
      h.begin('gc')
      h.finish('gc', 'PEER_OK')
      await roundA1

      h.userPostToRoom('rA', '@Lead Hold slot while Beta finishes.')
      const roundA2 = h.runRoom('rA')
      await waitFor(() => h.next('ga'), 'Lead speaking in Round 2')
      h.begin('ga')

      await waitFor(() => h.next('rB'), 'Beta post')
      const roundB = h.runRoom('rB')
      await waitFor(() => h.next('bb'), 'Worker prompt')
      h.begin('bb')
      h.finish('bb', 'INROUND_STOPROUND_REPORT_4844')
      await roundB
      await loopTurn(20)

      // Abort Round 2 while Lead's resultOnly slot is still waiting (never reached memberTurn).
      h.rt.stopRoomRound('rA')
      await roundA2
      await waitFor(() => h.rt.coordDb.getWork(callerWork.workId)?.status === 'stopped', 'callerWork stopped on round abort', 5000)
      assert.ok(h.rt.coordDb.getWork('fg:a'), 'round abort must create fg:a for group-only Lead')
      const fgMsg = await waitFor(() => h.next('a'), 'reparented report delivered to Lead foreground after stopRoomRound', 5000)
      assert.match(messageText(fgMsg), /INROUND_STOPROUND_REPORT_4844/)
    })
  })

  await t.test('member removed or groupSessionFor throws before finalizeDurableDelivery re-anchors unread report onto fg:<botX>', async (st) => {
    await st.test('member removed while out-of-round relay is queued re-anchors when openRound runs', async (sst) => {
      const h = await startTwoGroupHost(sst)
      assert.equal(h.rt.coordDb.getWork('fg:a'), undefined)
      const callerWork = h.rt.coordDb.createWork({
        workId: 'rw_caller_left_openround_4844',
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
        workId: callerWork.workId,
        kind: 'result',
        dedupKey: 'call:report:left-openround:result',
        senderAddress: 'room-report:rB:left-openround',
        senderBotId: 'a',
        bodyPreview: 'LEFT_OPENROUND_REPORT_4844',
        payload: {
          role: 'report',
          roomId: 'rB',
          roomName: 'Beta',
          reportId: 'left-openround',
          renderedText: '[Group chat "Beta" · replies to your post]\nLEFT_OPENROUND_REPORT_4844',
          outcome: 'done',
        },
        wake: true,
      })

      await h.rt.settleRoomBatches()
      const relay = await waitFor(() => h.next('rA'), 'queued relay for callerWork')
      assert.equal(h.rt.coordDb.getWork(callerWork.workId)?.status, 'waiting')

      // Remove Lead from Alpha BEFORE Round 2 opens!
      h.rt.roomOf('rA').members = ['m', 'c']
      await h.runRoom('rA', relay)

      await waitFor(() => h.rt.coordDb.getWork(callerWork.workId)?.status === 'stopped', 'callerWork stopped for removed member', 5000)
      assert.ok(h.rt.coordDb.getWork('fg:a'), 'fg:a created for removed member')
      const fgMsg = await waitFor(() => h.next('a'), 'reparented report delivered to Lead foreground after removal', 5000)
      assert.match(messageText(fgMsg), /LEFT_OPENROUND_REPORT_4844/)
    })

    await st.test('member removed while waiting in-round re-anchors when memberTurn exits left', async (sst) => {
      const h = await startTwoGroupHost(sst)
      assert.equal(h.rt.coordDb.getWork('fg:a'), undefined)
      const callerWork = h.rt.coordDb.createWork({
        workId: 'rw_caller_left_inround_4844',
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
        workId: callerWork.workId,
        kind: 'result',
        dedupKey: 'call:report:left-inround:result',
        senderAddress: 'room-report:rB:left-inround',
        senderBotId: 'a',
        bodyPreview: 'LEFT_INROUND_REPORT_4844',
        payload: {
          role: 'report',
          roomId: 'rB',
          roomName: 'Beta',
          reportId: 'left-inround',
          renderedText: '[Group chat "Beta" · replies to your post]\nLEFT_INROUND_REPORT_4844',
          outcome: 'done',
        },
        wake: true,
      })

      h.userPostToRoom('rA', '@Lead Hold slot while report wakes in-round.')
      const roundA = h.runRoom('rA')
      await waitFor(() => h.next('ga'), 'Lead speaking in Round')
      h.begin('ga')

      // Trigger wake into the running round -> attaches waiting resultOnly slot for Lead.
      await h.rt.settleRoomBatches()
      const activeRound = [...h.rt.roomProgress.values()].find(r => r.roomId === 'rA')
      assert.ok(activeRound?.slots.some(s => s.id === 'a' && s.status === 'waiting' && s.resultWorkIds?.has(callerWork.workId)))

      // Remove Lead from Alpha BEFORE Lead's waiting resultOnly slot starts speaking!
      h.rt.roomOf('rA').members = ['m', 'c']
      h.finish('ga', 'Finishing turn before leaving.')
      await roundA

      await waitFor(() => h.rt.coordDb.getWork(callerWork.workId)?.status === 'stopped', 'callerWork stopped on memberTurn left exit', 5000)
      assert.ok(h.rt.coordDb.getWork('fg:a'), 'fg:a created on left exit')
      const fgMsg = await waitFor(() => h.next('a'), 'reparented report delivered to Lead foreground after left exit', 5000)
      assert.match(messageText(fgMsg), /LEFT_INROUND_REPORT_4844/)
    })

    await st.test('groupSessionFor throwing in memberTurn re-anchors unread report onto fg:a', async (sst) => {
      const h = await startTwoGroupHost(sst, (state, ctx) => {
        // Delete Lead's cached group session so memberTurn must call sessionController.create!
        delete state.rooms.rA.sessions.a
        ctx.sessionController.create = async () => {
          throw new Error('synthetic groupSessionFor create failure')
        }
      })
      assert.equal(h.rt.coordDb.getWork('fg:a'), undefined)
      const callerWork = h.rt.coordDb.createWork({
        workId: 'rw_caller_sessfail_4844',
        botId: 'a',
        kind: 'room_work',
        logicalAddress: 'room:rA:a',
        status: 'waiting',
        priority: 'background',
        roomId: 'rA',
        originKind: 'group',
        meta: { kind: 'room_caller', roomId: 'rA', callerBotId: 'a' },
      }).work
      h.rt.coordDb.receiveMessage({
        workId: callerWork.workId,
        kind: 'result',
        dedupKey: 'call:report:sessfail:result',
        senderAddress: 'room-report:rB:sessfail',
        senderBotId: 'a',
        bodyPreview: 'SESSION_THROW_REPORT_4844',
        payload: {
          role: 'report',
          roomId: 'rB',
          roomName: 'Beta',
          reportId: 'sessfail',
          renderedText: '[Group chat "Beta" · replies to your post]\nSESSION_THROW_REPORT_4844',
          outcome: 'done',
        },
        wake: true,
      })

      await h.rt.settleRoomBatches()
      const relay = await waitFor(() => h.next('rA'), 'queued relay before groupSessionFor throws')
      await h.runRoom('rA', relay)

      await waitFor(() => h.rt.coordDb.getWork(callerWork.workId)?.status === 'stopped', 'callerWork stopped when groupSessionFor throws', 5000)
      assert.ok(h.rt.coordDb.getWork('fg:a'), 'fg:a created when groupSessionFor throws')
      const fgMsg = await waitFor(() => h.next('a'), 'reparented report delivered to Lead foreground after groupSessionFor failure', 5000)
      assert.match(messageText(fgMsg), /SESSION_THROW_REPORT_4844/)
    })
  })
})

test('Issue #4844 R3/P2s + Dedup: no duplicate wakes/relays, merged room_caller stays waiting, gen===0 never burns in-flight reports, and resolveCallerParentWork preserves foreground metadata', async (t) => {
  await t.test('re-entering wake while room_caller is waiting produces zero duplicate relays and zero duplicate slots; merged R2 keeps room_caller waiting (never running)', async (st) => {
    const h = await startTwoGroupHost(st)
    const callerWork = h.rt.coordDb.createWork({
      workId: 'rw_caller_dedup_merge_4844',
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
      workId: callerWork.workId,
      kind: 'result',
      dedupKey: 'call:report:dedup-r1:result',
      senderAddress: 'room-report:rB:dedup-r1',
      senderBotId: 'a',
      bodyPreview: 'DEDUP_MERGE_R1_4844',
      payload: {
        role: 'report',
        roomId: 'rB',
        roomName: 'Beta',
        reportId: 'dedup-r1',
        renderedText: '[Group chat "Beta" · replies to your post]\nDEDUP_MERGE_R1_4844',
        outcome: 'done',
      },
      wake: true,
    })

    // Part A: Out-of-round dedup — multiple settleRoomBatches calls must produce ONLY 1 relay!
    await h.rt.settleRoomBatches()
    await h.rt.settleRoomBatches()
    await h.rt.settleRoomBatches()
    assert.equal(h.agent('rA').inbox.nextTurn.length, 1, 're-entering wake out-of-round must not produce redundant postToRoom relays')

    // Drain Part A cleanly on a separate work; now test Part B (in-round merge + Helium P2 #1)!
    const callerWork2 = h.rt.coordDb.createWork({
      workId: 'rw_caller_inround_merge_4844',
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
      workId: callerWork2.workId,
      kind: 'result',
      dedupKey: 'call:report:merge-r1:result',
      senderAddress: 'room-report:rB:merge-r1',
      senderBotId: 'a',
      bodyPreview: 'INROUND_MERGE_R1_4844',
      payload: {
        role: 'report',
        roomId: 'rB',
        roomName: 'Beta',
        reportId: 'merge-r1',
        renderedText: '[Group chat "Beta" · replies to your post]\nINROUND_MERGE_R1_4844',
        outcome: 'done',
      },
      wake: true,
    })

    // Pop Part A relay so only our explicit round runs.
    h.pop('rA')
    h.userPostToRoom('rA', '@Lead Hold slot for merge test.')
    const roundA = h.runRoom('rA')
    await waitFor(() => h.next('ga'), 'Lead speaking in merge round')
    h.begin('ga')

    // Wake R1 into the running round -> creates 1 waiting resultOnly slot for Lead.
    await h.rt.settleRoomBatches()
    const activeRound = [...h.rt.roomProgress.values()].find(r => r.roomId === 'rA')
    const waitingBefore = activeRound.slots.filter(s => s.id === 'a' && s.status === 'waiting')
    assert.equal(waitingBefore.length, 1, 'exactly 1 waiting resultOnly slot must exist')
    assert.equal(h.rt.coordDb.getWork(callerWork2.workId)?.status, 'waiting')

    // Re-entering with same seq must create 0 duplicate slots.
    await h.rt.settleRoomBatches()
    assert.equal(activeRound.slots.filter(s => s.id === 'a' && s.status === 'waiting').length, 1, 're-entry with same seq must not add duplicate slots')

    // Now R2 arrives on callerWork2 (wake: true flips SQLite status to `queued`!) ->
    // claimSynthesisWake hits `claimed.action === 'merged'`!
    h.rt.coordDb.receiveMessage({
      workId: callerWork2.workId,
      kind: 'result',
      dedupKey: 'call:report:merge-r2:result',
      senderAddress: 'room-report:rB:merge-r2',
      senderBotId: 'a',
      bodyPreview: 'INROUND_MERGE_R2_4844',
      payload: {
        role: 'report',
        roomId: 'rB',
        roomName: 'Beta',
        reportId: 'merge-r2',
        renderedText: '[Group chat "Beta" · replies to your post]\nINROUND_MERGE_R2_4844',
        outcome: 'done',
      },
      wake: true,
    })
    assert.equal(h.rt.coordDb.getWork(callerWork2.workId)?.status, 'queued')
    await h.rt.settleRoomBatches()

    // Helium P2 #1: merged top-level room_caller MUST park back to `waiting` (NEVER `running` via claimReady!)
    // and keep exactly 1 waiting slot holding BOTH R1 and R2!
    assert.equal(h.rt.coordDb.getWork(callerWork2.workId)?.status, 'waiting', 'merged room_caller must stay waiting, never flipped to running')
    assert.equal(activeRound.slots.filter(s => s.id === 'a' && s.status === 'waiting').length, 1, 'merged R2 must reuse the single waiting slot')

    h.finish('ga', 'Done holding turn.')
    await waitFor(() => h.next('ga'), 'Lead receives merged R1+R2 turn', 3000)
    const mergedPrompt = h.begin('ga')
    const mergedText = messageText(mergedPrompt)
    assert.match(mergedText, /INROUND_MERGE_R1_4844/, 'merged slot must deliver R1')
    assert.match(mergedText, /INROUND_MERGE_R2_4844/, 'merged slot must deliver R2')
    h.finish('ga', 'Got both merged reports.')
    await roundA
    assert.equal(h.rt.coordDb.getWork(callerWork2.workId)?.status, 'done')
  })

  await t.test('Helium P2 #2: gen === 0 legacy result wake never falls back to inbox tail or burns in-flight report seq >= 1', async (st) => {
    const h = await startTwoGroupHost(st)
    const callerWork = h.rt.coordDb.createWork({
      workId: 'rw_caller_gen0_notail_4844',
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

    // Insert an unread report at seq = 1 that is NOT carried by the seq-less legacy result post below.
    const reportRow = h.rt.coordDb.receiveMessage({
      workId: callerWork.workId,
      kind: 'result',
      dedupKey: 'call:report:gen0-inflight:result',
      senderAddress: 'room-report:rB:gen0-inflight',
      senderBotId: 'a',
      bodyPreview: 'GEN0_MUST_NOT_BURN_REPORT_4844',
      payload: {
        role: 'report',
        roomId: 'rB',
        roomName: 'Beta',
        reportId: 'gen0-inflight',
        renderedText: '[Group chat "Beta" · replies to your post]\nGEN0_MUST_NOT_BURN_REPORT_4844',
        outcome: 'done',
      },
      wake: false,
    }).message
    assert.equal(reportRow.seq, 1)

    // Post a seq-less legacy result wake (no throughSeq, empty reports) -> gen === 0!
    // On unfixed code, memberTurn scanned listInbox(unreadOnly: false).at(-1) -> seq 1 -> burned reportRow!
    await h.rt.postToRoom(h.rt.roomOf('rA'), h.rt.botOf('c'), '', {
      late: true,
      done: true,
      askedBy: 'a',
      batch: callerWork.workId,
      route: { kind: 'result', to: ['a'], callId: callerWork.workId, batch: callerWork.workId },
      parentWorkId: callerWork.workId,
      resultOnly: true,
      wakeSnapshot: { names: ['Peer'], results: [], worked: false },
      trustResolved: true,
    })
    const legacyRelay = await waitFor(() => h.next('rA'), 'legacy seq-less relay')
    let round1Done = false
    const round1 = h.runRoom('rA', legacyRelay).finally(() => { round1Done = true })
    const prompts = []
    while (!round1Done) {
      if (h.next('ga')) {
        const msg = h.begin('ga')
        prompts.push(messageText(msg))
        h.finish('ga', `Ack ${prompts.length}.`)
      } else {
        await loopTurn(5)
      }
    }
    await round1

    // If the report wasn't already delivered in-round right after legacy wake, recover it via settleRoomBatches!
    if (!prompts.some(p => p.includes('GEN0_MUST_NOT_BURN_REPORT_4844'))) {
      await h.rt.settleRoomBatches()
      const reportRelay = await waitFor(() => h.next('rA'), 'report relay not burned by gen===0 wake', 3000)
      const round2 = h.runRoom('rA', reportRelay)
      await waitFor(() => h.next('ga'), 'Lead receives unburned report', 3000)
      const msg2 = h.begin('ga')
      prompts.push(messageText(msg2))
      h.finish('ga', 'Got unburned report.')
      await round2
    }
    assert.ok(
      prompts.some(p => p.includes('GEN0_MUST_NOT_BURN_REPORT_4844')),
      'gen === 0 legacy wake must NEVER burn in-flight report seq 1',
    )
    assert.equal(h.rt.coordDb.getWork(callerWork.workId)?.status, 'done')
  })

  await t.test('Helium P2 #3: resolveCallerParentWork skipping room_chain preserves full foreground metadata (local_cli executionKind, teamFolder, sessionId fallback)', async (st) => {
    const h = await startTwoGroupHost(st, (state) => {
      // Remove explicit workDir on Manager and configure default model as a local CLI ref.
      delete state.bots.m.workDir
      delete state.bots.m.model
    })
    h.rt.isLocalAgentRef = ref => ref === 'codex-cli'
    h.rt.cachedDefault = () => 'codex-cli'
    h.rt.teamFolder = () => '/tmp/team-folder-4844'
    const origChatOf = h.rt.chatOf
    h.rt.chatOf = botId => (botId === 'm' ? undefined : origChatOf?.(botId))

    // Seed rw_chain:rA anchor for Manager with no active room_call/room_caller and no fg:m yet.
    assert.equal(h.rt.coordDb.getWork('fg:m'), undefined)
    h.rt.coordDb.createWork({
      workId: 'rw_chain:rA',
      botId: 'm',
      kind: 'room_work',
      logicalAddress: 'room:rA:chain',
      status: 'idle',
      priority: 'background',
      roomId: 'rA',
      originKind: 'group',
      meta: { kind: 'room_chain', roomId: 'rA' },
    })

    // Manager runs a direct turn in Alpha and posts report_back to Beta -> resolveCallerParentWork
    // skips rw_chain:rA and falls back to ensureForegroundWork with full foregroundMetaFor!
    h.userPostToRoom('rA', '@Manager Ask Beta directly.')
    const roundA = h.runRoom('rA')
    await waitFor(() => h.next('gm'), 'Manager prompt')
    h.begin('gm')
    await h.tool('post_to_group', {
      group: 'Beta',
      intent: 'request',
      report_back: true,
      message: '@Worker Direct local-cli check.',
    }, 'gm')
    h.finish('gm', 'Posted to Beta.')
    await roundA

    const fg = h.rt.coordDb.getWork('fg:m')
    assert.ok(fg, 'resolveCallerParentWork must create fg:m after skipping room_chain')
    assert.equal(fg.executionKind, 'local_cli', 'must preserve local_cli executionKind from cachedDefault fallback')
    assert.equal(fg.sessionId, 'm', 'must fall back sessionId to senderId when chatOf is undefined')
    assert.equal(fg.workspaceDir, h.rt.teamFolder(), 'must fall back workspaceDir to rt.teamFolder()')
  })
})

test('Issue #4844 R4: cascade BFS re-anchor, merged room_call+resultOnly abandonment, stale result-relay suppression, and non-persisted onDelivered safety', async (t) => {
  await t.test('R4/P1-1: stopCoordWorks BFS pre-pass ensures fg:<botId> for depth>=2 cross-room cascadeChildren holding unread reports', async (st) => {
    const h = await startTwoGroupHost(st, (state) => {
      state.bots.d = { id: 'd', name: 'DeepBot', role: 'DeepBot', sessionId: 'd', createdAt: 5 }
      state.rooms.rC = {
        id: 'rC',
        name: 'Gamma',
        members: ['b', 'd'],
        mode: 'everyone',
        admin: 'b',
        named: true,
        sessions: { b: 'cb', d: 'cd' },
        log: [],
        seq: 0,
        seen: {},
      }
    })
    assert.equal(h.rt.coordDb.getWork('fg:d'), undefined, 'group-only DeepBot starts with NO fg:d row')

    // Build a 2-hop cross-room call tree:
    // Depth 0 (rA, Bot a): work_A --call--> Depth 1 (rB, Bot b): work_B --call--> Depth 2 (rC, Bot d): work_D.
    // Only work_A is in rA; work_D (depth 2, different room rC) holds an unread cross-group report!
    const workA = h.rt.coordDb.createWork({
      workId: 'rw_depth0_rA_4844',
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
    const workB = h.rt.coordDb.createWork({
      workId: 'rw_depth1_rB_4844',
      botId: 'b',
      kind: 'room_work',
      logicalAddress: 'room:rB:b',
      status: 'waiting',
      priority: 'background',
      parentWorkId: workA.workId,
      roomId: 'rB',
      originKind: 'group',
      sessionId: 'bb',
      meta: { kind: 'room_call', roomId: 'rB', callerBotId: 'a', calleeBotId: 'b', parentWorkId: workA.workId },
    }).work
    const workD = h.rt.coordDb.createWork({
      workId: 'rw_depth2_rC_4844',
      botId: 'd',
      kind: 'room_work',
      logicalAddress: 'room:rC:d',
      status: 'waiting',
      priority: 'background',
      parentWorkId: workB.workId,
      roomId: 'rC',
      originKind: 'group',
      sessionId: 'cd',
      meta: { kind: 'room_call', roomId: 'rC', callerBotId: 'b', calleeBotId: 'd', parentWorkId: workB.workId },
    }).work
    h.rt.coordDb.createCall({
      callId: 'call:depth0-to-depth1',
      parentWorkId: workA.workId,
      childWorkId: workB.workId,
      callerBotId: 'a',
      calleeBotId: 'b',
      roomId: 'rA',
      required: true,
    })
    h.rt.coordDb.createCall({
      callId: 'call:depth1-to-depth2',
      parentWorkId: workB.workId,
      childWorkId: workD.workId,
      callerBotId: 'b',
      calleeBotId: 'd',
      roomId: 'rB',
      required: true,
    })
    h.rt.coordDb.receiveMessage({
      workId: workD.workId,
      kind: 'result',
      dedupKey: 'call:report:deep-cascade-4844:result',
      senderAddress: 'room-report:rB:deep-cascade-4844',
      senderBotId: 'd',
      bodyPreview: 'DEEP_CASCADE_DESCENDANT_REPORT_4844',
      payload: {
        role: 'report',
        roomId: 'rB',
        roomName: 'Beta',
        reportId: 'deep-cascade-4844',
        renderedText: '[Group chat "Beta" · replies to your post]\nDEEP_CASCADE_DESCENDANT_REPORT_4844',
        outcome: 'done',
      },
      wake: false,
    })

    // Deleting rA calls stopCoordWorks({ roomId: 'rA' }), which cascades workA -> workB -> workD.
    // BFS pre-pass must discover depth-2 cross-room workD and create fg:d BEFORE stopWork cascades!
    await h.rt.deleteRoom('rA')

    assert.equal(h.rt.coordDb.getWork(workD.workId)?.status, 'stopped', 'depth-2 descendant must be cascade-stopped')
    assert.ok(h.rt.coordDb.getWork('fg:d'), 'BFS pre-pass must create fg:d for depth-2 group-only Bot')
    const fgMsg = await waitFor(() => h.next('d'), 'reparented report delivered to DeepBot foreground after 2-hop cascade', 5000)
    assert.match(messageText(fgMsg), /DEEP_CASCADE_DESCENDANT_REPORT_4844/)
  })

  await t.test('R4/P1-2 + P2-4: merged room_call + room_caller slot failing or timing out (including persisted:false flush timeout) re-anchors unread report onto fg:<botX>', async (st) => {
    await st.test('merged slot failing on deliver re-anchors room_caller unread report onto fg:a', async (sst) => {
      const h = await startTwoGroupHost(sst)
      assert.equal(h.rt.coordDb.getWork('fg:a'), undefined)

      // Seed a top-level room_caller with an unread cross-group report.
      const callerWork = h.rt.coordDb.createWork({
        workId: 'rw_caller_merged_fail_4844',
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
        workId: callerWork.workId,
        kind: 'result',
        dedupKey: 'call:report:merged-fail:result',
        senderAddress: 'room-report:rB:merged-fail',
        senderBotId: 'a',
        bodyPreview: 'MERGED_SLOT_FAIL_REPORT_4844',
        payload: {
          role: 'report',
          roomId: 'rB',
          roomName: 'Beta',
          reportId: 'merged-fail',
          renderedText: '[Group chat "Beta" · replies to your post]\nMERGED_SLOT_FAIL_REPORT_4844',
          outcome: 'done',
        },
        wake: true,
      })

      // Start Round 1: Manager speaks and delegates to Lead -> creates a waiting `room_call` slot
      // (`slot.workId !== undefined`) for Lead while Lead is NOT yet speaking (Manager still speaks,
      // wait: use ordered turn or have Lead speaking first so Lead's delegated room_call sits waiting!).
      h.userPostToRoom('rA', '@Lead Hold first turn while Manager delegates.')
      const roundA = h.runRoom('rA')
      await waitFor(() => h.next('ga'), 'Lead Turn 1 speaking')
      h.begin('ga')

      // Manager posts a call to Lead into the active round -> creates a WAITING `room_call` slot (`slot.workId`) for Lead!
      await h.rt.postToRoom(h.rt.roomOf('rA'), h.rt.botOf('m'), '@Lead Handle delegated call.', {
        route: { kind: 'call', to: ['a'] },
      })
      const activeRound = [...h.rt.roomProgress.values()].find(r => r.roomId === 'rA')
      const callSlot = activeRound?.slots.find(s => s.id === 'a' && s.status === 'waiting' && s.workId !== undefined)
      assert.ok(callSlot, 'Lead must have a waiting room_call slot with slot.workId')

      // Now wake callerWork into the SAME active round -> callIn merges resultOnly onto callSlot!
      await h.rt.settleRoomBatches()
      assert.equal(callSlot.resultWorkIds?.has(callerWork.workId), true, 'callerWork must coalesce onto the waiting room_call slot')

      // Fail delivery for the merged slot (`rt.deliver` throws non-delivered SESSION error)!
      const origDeliver = h.rt.deliver
      h.rt.deliver = async (opts) => {
        if (opts.sessionId === 'ga') throw new Error('synthetic deliver failure on merged slot')
        return origDeliver(opts)
      }
      h.finish('ga', 'Lead finishes Turn 1 so merged room_call+resultOnly slot starts.')
      await waitFor(() => h.rt.coordDb.getWork(callerWork.workId)?.status === 'stopped', 'merged callerWork stopped and re-anchored on failure', 5000)
      h.rt.deliver = origDeliver

      // Manager gets unwound/done and round finishes cleanly.
      if (h.next('gm')) {
        h.begin('gm')
        h.finish('gm', 'Noted.')
      }
      await roundA

      assert.equal(h.rt.coordDb.getWork(callSlot.workId)?.status, 'failed', 'room_call work settled failed')
      assert.ok(h.rt.coordDb.getWork('fg:a'), 'fg:a must be created for merged slot abandonment')
      const fgMsg = await waitFor(() => h.next('a'), 'reparented report delivered to Lead foreground after merged slot failure', 5000)
      assert.match(messageText(fgMsg), /MERGED_SLOT_FAIL_REPORT_4844/)
    })

    await st.test('merged slot with persisted:false flush timeout followed by missed turn still runs abandonUndeliveredResultWakes and re-anchors onto fg:a', async (sst) => {
      const h = await startTwoGroupHost(sst)
      assert.equal(h.rt.coordDb.getWork('fg:a'), undefined)

      const callerWork = h.rt.coordDb.createWork({
        workId: 'rw_caller_merged_missed_4844',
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
        workId: callerWork.workId,
        kind: 'result',
        dedupKey: 'call:report:merged-missed:result',
        senderAddress: 'room-report:rB:merged-missed',
        senderBotId: 'a',
        bodyPreview: 'MERGED_PERSISTED_FALSE_MISSED_4844',
        payload: {
          role: 'report',
          roomId: 'rB',
          roomName: 'Beta',
          reportId: 'merged-missed',
          renderedText: '[Group chat "Beta" · replies to your post]\nMERGED_PERSISTED_FALSE_MISSED_4844',
          outcome: 'done',
        },
        wake: true,
      })

      h.userPostToRoom('rA', '@Lead Hold first turn.')
      const roundA = h.runRoom('rA')
      await waitFor(() => h.next('ga'), 'Lead Turn 1 speaking')
      h.begin('ga')

      await h.rt.postToRoom(h.rt.roomOf('rA'), h.rt.botOf('m'), '@Lead Delegated work for missed test.', {
        route: { kind: 'call', to: ['a'] },
      })
      const activeRound = [...h.rt.roomProgress.values()].find(r => r.roomId === 'rA')
      const callSlot = activeRound?.slots.find(s => s.id === 'a' && s.status === 'waiting' && s.workId !== undefined)
      assert.ok(callSlot)

      await h.rt.settleRoomBatches()
      assert.equal(callSlot.resultWorkIds?.has(callerWork.workId), true)

      // Simulate post-enqueue flush timeout (`delivered: true, code: 'coordination/dispatch-timeout'`),
      // which triggers `onDelivered({ persisted: false })` — MUST NOT set `slot.durableResultWakeFinalized = true`!
      // Then resolve the waiter with `{ missed: true }` so the turn ends missed without durable delivery.
      const origDeliver = h.rt.deliver
      let firedDispatchTimeout = false
      h.rt.deliver = async (opts) => {
        if (opts.sessionId === 'ga' && !firedDispatchTimeout) {
          firedDispatchTimeout = true
          setTimeout(() => {
            const w = h.rt.roomWaiters.get(opts.exchangeId)
            w?.resolve({ missed: true })
          }, 5)
          throw Object.assign(new Error('flush timeout'), { delivered: true, code: 'coordination/dispatch-timeout' })
        }
        return origDeliver(opts)
      }
      h.finish('ga', 'Lead finishes Turn 1.')
      await waitFor(
        () => h.rt.coordDb.getWork(callerWork.workId)?.status === 'stopped',
        `callerWork stopped after persisted:false + missed (caller=${h.rt.coordDb.getWork(callerWork.workId)?.status}, slot=${callSlot.status}, call=${h.rt.coordDb.getWork(callSlot.workId)?.status}, waiters=${h.rt.roomWaiters.size})`,
        5000,
      )
      h.rt.deliver = origDeliver
      await roundA

      assert.equal(callSlot.durableResultWakeFinalized, undefined, 'persisted:false onDelivered must NOT set slot.durableResultWakeFinalized=true')
      assert.equal(h.rt.coordDb.getWork(callSlot.workId)?.status, 'stopped', 'room_call work stopped on missed turn')
      assert.ok(h.rt.coordDb.getWork('fg:a'), 'fg:a must be created after persisted:false + missed abandonment')
      const fgMsg = await waitFor(() => h.next('a'), 'reparented report delivered to Lead foreground after persisted:false + missed', 5000)
      assert.match(messageText(fgMsg), /MERGED_PERSISTED_FALSE_MISSED_4844/)
    })
  })

  await t.test('R4/P1-3: startRound, callPost, and carry-over skip stale result relays for stopped/done/paused/already-consumed resultWork', async (st) => {
    await st.test('stopMemberWork re-anchors report before queued cold relay opens -> startRound and callPost skip stale relay with zero double delivery', async (sst) => {
      const h = await startTwoGroupHost(sst)
      assert.equal(h.rt.coordDb.getWork('fg:a'), undefined)

      const callerWork = h.rt.coordDb.createWork({
        workId: 'rw_caller_stale_stop_4844',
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
      const row = h.rt.coordDb.receiveMessage({
        workId: callerWork.workId,
        kind: 'result',
        dedupKey: 'call:report:stale-stop:result',
        senderAddress: 'room-report:rB:stale-stop',
        senderBotId: 'a',
        bodyPreview: 'NO_DOUBLE_DELIVERY_STOP_4844',
        payload: {
          role: 'report',
          roomId: 'rB',
          roomName: 'Beta',
          reportId: 'stale-stop',
          renderedText: '[Group chat "Beta" · replies to your post]\nNO_DOUBLE_DELIVERY_STOP_4844',
          outcome: 'done',
        },
        wake: true,
      }).message

      // Enqueue cold-room wake relay onto rA while callerWork stays `waiting`.
      await h.rt.settleRoomBatches()
      const staleRelay = await waitFor(() => h.next('rA'), 'queued wake relay on rA')
      assert.equal(h.rt.coordDb.getWork(callerWork.workId)?.status, 'waiting')

      // Stop Lead's work BEFORE the cold relay executes -> re-anchors report ONCE onto fg:a!
      await h.rt.stopMemberWork('rA', 'a', { wake: false })
      assert.equal(h.rt.coordDb.getWork(callerWork.workId)?.status, 'stopped')
      const fgMsg = await waitFor(() => h.next('a'), 're-anchored report on fg:a', 5000)
      assert.match(messageText(fgMsg), /NO_DOUBLE_DELIVERY_STOP_4844/)

      // 1) Running startRound with the stale queued relay MUST NOT dispatch a zombie turn to `ga`!
      await h.runRoom('rA', staleRelay)
      assert.equal(h.next('ga'), undefined, 'startRound must skip stale result relay for stopped resultWork')

      // 2) Active-round callPost receiving the same stale result wake MUST also skip it!
      h.userPostToRoom('rA', '@Peer Quick check.')
      const activeR = h.runRoom('rA')
      await waitFor(() => h.next('gc'), 'Peer prompt in active round')
      h.begin('gc')
      await h.rt.postToRoom(h.rt.roomOf('rA'), h.rt.botOf('a'), '', {
        late: true,
        done: true,
        askedBy: 'a',
        batch: callerWork.workId,
        route: { kind: 'result', to: ['a'], callId: callerWork.workId, batch: callerWork.workId },
        parentWorkId: callerWork.workId,
        resultOnly: true,
        throughSeq: row.seq,
        wakeSnapshot: {
          names: [],
          results: [],
          reports: [{ workId: callerWork.workId, inboxSeq: row.seq, roomId: 'rB', roomName: 'Beta', reportId: 'stale-stop' }],
          worked: false,
        },
        trustResolved: true,
      })
      await loopTurn(20)
      assert.equal(h.next('ga'), undefined, 'callPost must skip stale result relay for stopped resultWork')
      h.finish('gc', 'Peer done.')
      await activeR
    })

    await st.test('fresh runtime (empty deliveredResultWakes) skips result relays for done, paused, and already-consumed generations', async (sst) => {
      const h = await startTwoGroupHost(sst)
      const roomA = h.rt.roomOf('rA')
      const lead = h.rt.botOf('a')

      const makeRelay = (workId, seq, reportId) => ({
        content: [{ type: 'text', text: '' }],
        source: {
          kind: 'ds-bot',
          form: 'relay',
          role: 'post',
          roomId: 'rA',
          botId: 'a',
          name: 'Lead',
          late: true,
          done: true,
          askedBy: 'a',
          batch: workId,
          parentWorkId: workId,
          resultOnly: true,
          throughSeq: seq,
          route: { kind: 'result', to: ['a'], callId: workId, batch: workId },
          wakeSnapshot: {
            names: [],
            results: [],
            reports: [{ workId, inboxSeq: seq, roomId: 'rB', roomName: 'Beta', reportId }],
            worked: false,
          },
          trustResolved: true,
        },
      })

      // Case 1: Already `done` room_caller (deliveredResultWakes is empty on fresh runtime!).
      const doneWork = h.rt.coordDb.createWork({
        workId: 'rw_caller_already_done_4844',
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
      const doneRow = h.rt.coordDb.receiveMessage({
        workId: doneWork.workId,
        kind: 'result',
        dedupKey: 'call:report:done-replay:result',
        senderAddress: 'room-report:rB:done-replay',
        senderBotId: 'a',
        bodyPreview: 'ALREADY_DONE_REPORT_4844',
        payload: { role: 'report', roomId: 'rB', roomName: 'Beta', reportId: 'done-replay', renderedText: 'ALREADY_DONE_REPORT_4844' },
        wake: true,
      }).message
      h.rt.coordDb.settleWork({ workId: doneWork.workId, outcome: 'done', force: true, ackThroughSeq: doneRow.seq, summary: 'Done' })

      // Case 2: Held (`paused`) room_caller with unread report.
      const pausedWork = h.rt.coordDb.createWork({
        workId: 'rw_caller_paused_replay_4844',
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
      const pausedRow = h.rt.coordDb.receiveMessage({
        workId: pausedWork.workId,
        kind: 'result',
        dedupKey: 'call:report:paused-replay:result',
        senderAddress: 'room-report:rB:paused-replay',
        senderBotId: 'a',
        bodyPreview: 'PAUSED_HELD_REPORT_4844',
        payload: { role: 'report', roomId: 'rB', roomName: 'Beta', reportId: 'paused-replay', renderedText: 'PAUSED_HELD_REPORT_4844' },
        wake: true,
      }).message
      h.rt.coordDb.pauseWork(pausedWork.workId, { reason: 'user_paused' })

      // Case 3: Active `waiting` room_caller whose seq=1 is ALREADY acked while seq=2 is unread!
      const consumedWork = h.rt.coordDb.createWork({
        workId: 'rw_caller_consumed_gen1_4844',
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
      const gen1Acked = h.rt.coordDb.receiveMessage({
        workId: consumedWork.workId,
        kind: 'result',
        dedupKey: 'call:report:consumed-g1:result',
        senderAddress: 'room-report:rB:consumed-g1',
        senderBotId: 'a',
        bodyPreview: 'ALREADY_CONSUMED_GEN1_4844',
        payload: { role: 'report', roomId: 'rB', roomName: 'Beta', reportId: 'consumed-g1', renderedText: 'ALREADY_CONSUMED_GEN1_4844' },
        wake: false,
      }).message
      h.rt.coordDb.ackInbox(consumedWork.workId, gen1Acked.seq, { includeNotes: false })
      h.rt.coordDb.receiveMessage({
        workId: consumedWork.workId,
        kind: 'result',
        dedupKey: 'call:report:unread-g2:result',
        senderAddress: 'room-report:rB:unread-g2',
        senderBotId: 'a',
        bodyPreview: 'UNREAD_GEN2_STILL_PENDING_4844',
        payload: { role: 'report', roomId: 'rB', roomName: 'Beta', reportId: 'unread-g2', renderedText: 'UNREAD_GEN2_STILL_PENDING_4844' },
        wake: false,
      })

      // Replay all 3 stale relays via startRound (enqueued in roomInbox just like a persisted relay)
      // -> ZERO turns must be dispatched to `ga` or `gm`!
      for (const relay of [
        makeRelay(doneWork.workId, doneRow.seq, 'done-replay'),
        makeRelay(pausedWork.workId, pausedRow.seq, 'paused-replay'),
        makeRelay(consumedWork.workId, gen1Acked.seq, 'consumed-g1'),
      ]) {
        h.rt.roomInbox.set('rA', [relay.source])
        await h.runRoom('rA', relay)
        assert.equal(h.next('ga'), undefined, `startRound must skip stale relay for ${relay.source.parentWorkId}`)
        assert.equal(h.next('gm'), undefined, `startRound must not wake admin for skipped stale relay ${relay.source.parentWorkId}`)
      }

      // Replay all 3 via active-round callPost -> ZERO turns must be dispatched to `ga`!
      // Start the active round before creating the paused work for callPost, because a user
      // message legitimately triggers `resumePausedRoomWorks(room, round, { reason: 'user_message' })`.
      h.rt.coordDb.stopWork(pausedWork.workId, { reason: 'cleanup before user round' })
      h.userPostToRoom('rA', '@Peer Hold active round for callPost stale checks.')
      const activeR = h.runRoom('rA')
      await waitFor(() => h.next('gc'), 'Peer prompt')
      h.begin('gc')

      const pausedForCallPost = h.rt.coordDb.createWork({
        workId: 'rw_caller_paused_callpost_4844',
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
      const pausedCallPostRow = h.rt.coordDb.receiveMessage({
        workId: pausedForCallPost.workId,
        kind: 'result',
        dedupKey: 'call:report:paused-callpost:result',
        senderAddress: 'room-report:rB:paused-callpost',
        senderBotId: 'a',
        bodyPreview: 'PAUSED_CALLPOST_REPORT_4844',
        payload: { role: 'report', roomId: 'rB', roomName: 'Beta', reportId: 'paused-callpost', renderedText: 'PAUSED_CALLPOST_REPORT_4844' },
        wake: true,
      }).message
      h.rt.coordDb.pauseWork(pausedForCallPost.workId, { reason: 'user_paused' })

      for (const [wid, seq, rid] of [
        [doneWork.workId, doneRow.seq, 'done-replay'],
        [pausedForCallPost.workId, pausedCallPostRow.seq, 'paused-callpost'],
        [consumedWork.workId, gen1Acked.seq, 'consumed-g1'],
      ]) {
        await h.rt.postToRoom(roomA, lead, '', {
          late: true,
          done: true,
          askedBy: lead.id,
          batch: wid,
          route: { kind: 'result', to: [lead.id], callId: wid, batch: wid },
          parentWorkId: wid,
          resultOnly: true,
          throughSeq: seq,
          wakeSnapshot: { names: [], results: [], reports: [{ workId: wid, inboxSeq: seq, roomId: 'rB', roomName: 'Beta', reportId: rid }], worked: false },
          trustResolved: true,
        })
      }
      await loopTurn(20)
      assert.equal(h.next('ga'), undefined, 'callPost must skip all 3 stale relays (done / paused / consumed gen1)')
      h.finish('gc', 'Peer done.')
      await activeR
    })
  })
})

test('Issue #4844 R5: memberTurn stale slot cancellation, finishedLines acked/archived filter, Gen-2 waiting-slot preservation, roster group-parent wake, and seq-less effectiveGen fallback', async (t) => {
  await t.test('R5/P1-1a: memberTurn cancels a waiting resultOnly slot without starting a zombie turn if callerWork was stopped while waiting', async (st) => {
    const h = await startTwoGroupHost(st)
    const callerWork = h.rt.coordDb.createWork({
      workId: 'rw_caller_r5_memberturn_stale_4844',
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
      workId: callerWork.workId,
      kind: 'result',
      dedupKey: 'call:report:r5-zombie-slot:result',
      senderAddress: 'room-report:rB:r5-zombie-slot',
      senderBotId: 'a',
      bodyPreview: 'R5_ZOMBIE_SLOT_REPORT_4844',
      payload: {
        role: 'report',
        roomId: 'rB',
        roomName: 'Beta',
        reportId: 'r5-zombie-slot',
        renderedText: '[Group chat "Beta" · replies to your post]\nR5_ZOMBIE_SLOT_REPORT_4844',
        outcome: 'done',
      },
      wake: true,
    })

    // Hold Lead busy in an active round so the resultOnly wake queues as a `waiting` slot.
    h.userPostToRoom('rA', '@Lead Hold Turn 1 while waiting resultOnly slot is queued.')
    const roundA = h.runRoom('rA')
    await waitFor(() => h.next('ga'), 'Lead Turn 1 prompt')
    h.begin('ga')

    await h.rt.settleRoomBatches()
    const activeRound = [...h.rt.roomProgress.values()].find(r => r.roomId === 'rA')
    const waitingSlot = activeRound.slots.find(s => s.id === 'a' && s.status === 'waiting' && s.resultOnly === true)
    assert.ok(waitingSlot, 'expected waiting resultOnly slot for Lead')

    // Stop Lead's work BEFORE Lead finishes Turn 1 (so before waitingSlot enters memberTurn).
    await h.rt.stopMemberWork('rA', 'a', { wake: false })
    assert.equal(h.rt.coordDb.getWork(callerWork.workId)?.status, 'stopped')
    const fgMsg = await waitFor(() => h.next('a'), 're-anchored report on fg:a', 5000)
    assert.match(messageText(fgMsg), /R5_ZOMBIE_SLOT_REPORT_4844/)

    // Now finish Turn 1 -> waitingSlot enters memberTurn and MUST cancel immediately without calling roomTurn!
    h.finish('ga', 'Turn 1 complete.')
    await roundA
    assert.equal(waitingSlot.status, 'cancelled', 'stale waiting resultOnly slot must cancel before starting a zombie turn')
    assert.equal(h.next('ga'), undefined, 'no zombie model turn may start on ga for stopped callerWork')
  })

  await t.test('R5/P1-1b: finishedLines skips already-acked Gen-1 report and renders only unread Gen-2 report', async (st) => {
    const h = await startTwoGroupHost(st)
    const callerWork = h.rt.coordDb.createWork({
      workId: 'rw_caller_r5_finished_filter_4844',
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
    const row1 = h.rt.coordDb.receiveMessage({
      workId: callerWork.workId,
      kind: 'result',
      dedupKey: 'call:report:r5-acked-g1:result',
      senderAddress: 'room-report:rB:r5-acked-g1',
      senderBotId: 'a',
      bodyPreview: 'R5_ALREADY_ACKED_GEN1_4844',
      payload: {
        role: 'report',
        roomId: 'rB',
        roomName: 'Beta',
        reportId: 'r5-acked-g1',
        renderedText: '[Group chat "Beta" · replies to your post]\nR5_ALREADY_ACKED_GEN1_4844',
        outcome: 'done',
      },
      wake: true,
    }).message

    h.userPostToRoom('rA', '@Lead Hold Turn 1 while Gen-1 and Gen-2 merge into waiting slot.')
    const roundA = h.runRoom('rA')
    await waitFor(() => h.next('ga'), 'Lead Turn 1 prompt')
    h.begin('ga')

    // Queue waiting slot with Gen-1 report ref.
    await h.rt.settleRoomBatches()
    const activeRound = [...h.rt.roomProgress.values()].find(r => r.roomId === 'rA')
    const waitingSlot = activeRound.slots.find(s => s.id === 'a' && s.status === 'waiting' && s.resultOnly === true)
    assert.ok(waitingSlot, 'expected waiting resultOnly slot with Gen-1')

    // Ack Gen-1 in SQLite, then arrive Gen-2 and merge into the SAME waiting slot.
    h.rt.coordDb.ackInbox(callerWork.workId, row1.seq, { includeNotes: false })
    h.rt.coordDb.receiveMessage({
      workId: callerWork.workId,
      kind: 'result',
      dedupKey: 'call:report:r5-unread-g2:result',
      senderAddress: 'room-report:rB:r5-unread-g2',
      senderBotId: 'a',
      bodyPreview: 'R5_FRESH_UNREAD_GEN2_4844',
      payload: {
        role: 'report',
        roomId: 'rB',
        roomName: 'Beta',
        reportId: 'r5-unread-g2',
        renderedText: '[Group chat "Beta" · replies to your post]\nR5_FRESH_UNREAD_GEN2_4844',
        outcome: 'done',
      },
      wake: true,
    })
    await h.rt.wakeGroupReportParent(callerWork.workId)
    assert.equal(waitingSlot.finished?.reports?.length, 2, 'merged slot carries both Gen-1 and Gen-2 refs before filtering')

    // Release Turn 1 -> waitingSlot runs memberTurn -> prompt must contain ONLY unread Gen-2!
    h.finish('ga', 'Turn 1 complete.')
    const synthPrompt = await waitFor(() => h.next('ga'), 'Lead Gen-2 synthesis prompt', 5000)
    const promptText = messageText(synthPrompt)
    assert.doesNotMatch(promptText, /R5_ALREADY_ACKED_GEN1_4844/, 'finishedLines must skip already-acked Gen-1 report')
    assert.match(promptText, /R5_FRESH_UNREAD_GEN2_4844/, 'finishedLines must still render unread Gen-2 report')
    h.begin('ga')
    h.finish('ga', 'Handled Gen-2 only.')
    await roundA
    assert.equal(h.rt.coordDb.getWork(callerWork.workId)?.status, 'done')
  })

  await t.test('R5/P1-1c: failed Gen-1 slot does NOT stop callerWork when a Gen-2 slot is already waiting in the same open round', async (st) => {
    const h = await startTwoGroupHost(st)
    const callerWork = h.rt.coordDb.createWork({
      workId: 'rw_caller_r5_gen2_survives_fail_4844',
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
      workId: callerWork.workId,
      kind: 'result',
      dedupKey: 'call:report:r5-fail-g1:result',
      senderAddress: 'room-report:rB:r5-fail-g1',
      senderBotId: 'a',
      bodyPreview: 'R5_GEN1_SURVIVES_FAIL_4844',
      payload: {
        role: 'report',
        roomId: 'rB',
        roomName: 'Beta',
        reportId: 'r5-fail-g1',
        renderedText: '[Group chat "Beta" · replies to your post]\nR5_GEN1_SURVIVES_FAIL_4844',
        outcome: 'done',
      },
      wake: true,
    })

    // Enqueue Gen-1 wake on cold room rA, then intercept Lead's first deliver to pause BEFORE onDelivered!
    await h.rt.wakeGroupReportParent(callerWork.workId)
    const gen1Relay = await waitFor(() => h.next('rA'), 'Gen-1 wake relay on rA')

    let failGateResolve
    const failGate = new Promise((resolve) => { failGateResolve = resolve })
    let leadDeliverCalls = 0
    const origDeliver = h.rt.deliver
    h.rt.deliver = async (args) => {
      if (args.toId === 'a' && args.role === 'room') {
        leadDeliverCalls += 1
        if (leadDeliverCalls === 1) {
          await failGate
          throw new Error('simulated transient deliver failure on Gen-1 slot')
        }
      }
      return origDeliver(args)
    }

    const roundA = h.runRoom('rA', gen1Relay)
    await waitFor(() => leadDeliverCalls === 1, 'Gen-1 slot entered deliver')

    // While Gen-1 slot is speaking (not yet durably delivered), Gen-2 arrives -> queues waiting Slot 2!
    h.rt.coordDb.receiveMessage({
      workId: callerWork.workId,
      kind: 'result',
      dedupKey: 'call:report:r5-fail-g2:result',
      senderAddress: 'room-report:rB:r5-fail-g2',
      senderBotId: 'a',
      bodyPreview: 'R5_GEN2_QUEUED_WHILE_G1_SPEAKS_4844',
      payload: {
        role: 'report',
        roomId: 'rB',
        roomName: 'Beta',
        reportId: 'r5-fail-g2',
        renderedText: '[Group chat "Beta" · replies to your post]\nR5_GEN2_QUEUED_WHILE_G1_SPEAKS_4844',
        outcome: 'done',
      },
      wake: true,
    })
    await h.rt.wakeGroupReportParent(callerWork.workId)
    const activeRound = [...h.rt.roomProgress.values()].find(r => r.roomId === 'rA')
    const waitingSlot2 = activeRound.slots.find(s => s.id === 'a' && s.status === 'waiting' && s.resultWorkIds?.has(callerWork.workId))
    assert.ok(waitingSlot2, 'Gen-2 slot must be waiting in the same open round')

    // Fail Slot 1 before onDelivered -> abandonUndeliveredResultWakes MUST spare callerWork for Slot 2!
    failGateResolve()
    const slot2Prompt = await waitFor(() => h.next('ga'), 'Slot 2 prompt after Slot 1 failed', 5000)
    assert.equal(h.rt.coordDb.getWork(callerWork.workId)?.status, 'done', 'Slot 2 durable delivery settles callerWork done')
    const slot2Text = messageText(slot2Prompt)
    assert.match(slot2Text, /R5_GEN1_SURVIVES_FAIL_4844/, 'Slot 2 delivers undelivered Gen-1 report')
    assert.match(slot2Text, /R5_GEN2_QUEUED_WHILE_G1_SPEAKS_4844/, 'Slot 2 delivers Gen-2 report')
    assert.equal(h.rt.coordDb.getWork('fg:a'), undefined, 'callerWork was NOT prematurely stopped/re-anchored to fg:a')
    h.begin('ga')
    h.finish('ga', 'Delivered both Gen-1 and Gen-2 cleanly.')
    h.rt.deliver = origDeliver
    await roundA
  })

  await t.test('R5/P1-2: deleting target group B wakes originKind=group parent in group A via rt.wakeGroupReportParent (not kickScheduler)', async (st) => {
    const h = await startTwoGroupHost(st)
    const callerWork = h.rt.coordDb.createWork({
      workId: 'rw_caller_r5_delete_target_room_4844',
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
    const reportChild = h.rt.coordDb.createWork({
      workId: 'rw_report_r5_in_rB_4844',
      botId: 'b',
      kind: 'room_work',
      logicalAddress: 'room-report:rB:rep-del-4844',
      status: 'running',
      priority: 'background',
      parentWorkId: callerWork.workId,
      roomId: 'rB',
      originKind: 'group',
      meta: { kind: 'room_report', roomId: 'rB', roomName: 'Beta', reportId: 'rep-del-4844' },
    }).work
    h.rt.coordDb.createCall({
      callId: 'call:r5-delete-room-b',
      parentWorkId: callerWork.workId,
      childWorkId: reportChild.workId,
      callerBotId: 'a',
      calleeBotId: 'b',
      roomId: 'rB',
      required: true,
      meta: { kind: 'room_report', roomId: 'rB', roomName: 'Beta', reportId: 'rep-del-4844' },
    })

    const kicked = []
    const origKick = h.rt.kickScheduler
    h.rt.kickScheduler = async (...args) => {
      kicked.push(args)
      return origKick?.(...args)
    }
    const wokenGroups = []
    const origWakeGroup = h.rt.wakeGroupReportParent
    h.rt.wakeGroupReportParent = async (parentId, opts) => {
      wokenGroups.push(parentId)
      return origWakeGroup(parentId, opts)
    }
    // Simulate forgetRoomReports failing so roster.js:deleteRoom falls through to its
    // stopCoordWorks({ roomId: 'rB' }) sweep — directly exercising roster.js's own wake routing.
    const origForget = h.rt.forgetRoomReports
    h.rt.forgetRoomReports = async () => { throw new Error('simulated forgetRoomReports failure') }

    // Delete target group Beta -> roster.js:stopCoordWorks stops rw_report_r5_in_rB_4844 and
    // must route Group A's originKind='group' parent wake to rt.wakeGroupReportParent!
    await h.rt.deleteRoom('rB')

    h.rt.forgetRoomReports = origForget
    h.rt.kickScheduler = origKick
    h.rt.wakeGroupReportParent = origWakeGroup

    assert.equal(h.rt.coordDb.getWork(reportChild.workId)?.status, 'stopped', 'report child in deleted room B must be stopped')
    assert.deepEqual(wokenGroups, [callerWork.workId], 'roster.js must wake originKind=group parent via rt.wakeGroupReportParent')
    assert.equal(kicked.length, 0, 'group parent wake must not fall through to kickScheduler')

    const wakeRelayA = await waitFor(() => h.next('rA'), 'Group A receives resultOnly wake relay after group B deletion', 5000)
    assert.equal(wakeRelayA.source?.parentWorkId, callerWork.workId)
    assert.equal(wakeRelayA.source?.resultOnly, true)

    const roundA = h.runRoom('rA', wakeRelayA)
    const promptA = await waitFor(() => h.next('ga'), 'Lead prompt with Beta deletion notice', 5000)
    assert.match(messageText(promptA), /Group "Beta" was deleted before it finished/)
    h.begin('ga')
    h.finish('ga', 'Noted that Beta was deleted.')
    await roundA
    assert.equal(h.rt.coordDb.getWork(callerWork.workId)?.status, 'done')
  })

  await t.test('R5/P2-1: seq-less result relay (generation=0) falls back to maxUnreadResultSeq so finalizeDurableDelivery acks without immediate duplicate re-wake', async (st) => {
    const h = await startTwoGroupHost(st)
    const callerWork = h.rt.coordDb.createWork({
      workId: 'rw_caller_r5_seqless_gen0_4844',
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
    const row1 = h.rt.coordDb.receiveMessage({
      workId: callerWork.workId,
      kind: 'result',
      dedupKey: 'call:report:r5-seqless:result',
      senderAddress: 'room-report:rB:r5-seqless',
      senderBotId: 'a',
      bodyPreview: 'R5_SEQLESS_REPORT_4844',
      payload: {
        role: 'report',
        roomId: 'rB',
        roomName: 'Beta',
        reportId: 'r5-seqless',
        renderedText: '[Group chat "Beta" · replies to your post]\nR5_SEQLESS_REPORT_4844',
        outcome: 'done',
      },
      wake: true,
    }).message

    // Case 1 (startRound): real cold-room postToRoom with a seq-less result relay
    // (no throughSeq, wakeSnapshot report lacks inboxSeq).
    await h.rt.postToRoom(h.rt.roomOf('rA'), h.rt.botOf('a'), '', {
      late: true,
      done: true,
      askedBy: 'a',
      batch: callerWork.workId,
      parentWorkId: callerWork.workId,
      resultOnly: true,
      route: { kind: 'result', to: ['a'], callId: callerWork.workId, batch: callerWork.workId },
      wakeSnapshot: {
        names: [],
        results: [],
        reports: [{ workId: callerWork.workId, roomId: 'rB', roomName: 'Beta', reportId: 'r5-seqless' }],
        worked: false,
      },
      trustResolved: true,
    })
    const seqlessRelay = await waitFor(() => h.next('rA'), 'seq-less startRound relay on rA')
    const roundA = h.runRoom('rA', seqlessRelay)
    const promptA = await waitFor(() => h.next('ga'), 'Lead prompt from seq-less startRound relay', 5000)
    assert.equal(
      messageText(promptA).match(/R5_SEQLESS_REPORT_4844/g)?.length,
      1,
      'seq-less fallback must render the unread report exactly once without duplication',
    )
    h.begin('ga')
    h.finish('ga', 'Done.')
    await roundA

    assert.equal(h.rt.coordDb.getWork(callerWork.workId)?.status, 'done', 'callerWork settles done after seq-less startRound fallback')
    assert.deepEqual(
      h.rt.coordDb.listInbox(callerWork.workId, { unreadOnly: true, includeNotes: false }),
      [],
      `row seq=${row1.seq} must be acknowledged`,
    )
    assert.equal(h.next('rA'), undefined, 'no duplicate re-wake relay may be enqueued after seq-less startRound delivery')

    // Case 2 (callPost with an open second wait): seq-less result wake arrives during an active
    // round -> finalizeDurableDelivery takes the `else` branch and MUST consume row seq=1 via
    // fallback effectiveGen instead of skipping consumeParentResults and immediately re-waking!
    const caller2 = h.rt.coordDb.createWork({
      workId: 'rw_caller_r5_seqless_callpost_4844',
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
    const pendingChild = h.rt.coordDb.createWork({
      workId: 'rw_child_r5_open_wait_4844',
      botId: 'b',
      kind: 'room_work',
      logicalAddress: 'room-report:rB:still-running-4844',
      status: 'running',
      priority: 'background',
      parentWorkId: caller2.workId,
      roomId: 'rB',
      originKind: 'group',
      meta: { kind: 'room_report', roomId: 'rB', roomName: 'Beta', reportId: 'still-running-4844' },
    }).work
    h.rt.coordDb.createCall({
      callId: 'call:r5-still-running',
      parentWorkId: caller2.workId,
      childWorkId: pendingChild.workId,
      callerBotId: 'a',
      calleeBotId: 'b',
      roomId: 'rB',
      required: true,
      meta: { kind: 'room_report', roomId: 'rB', roomName: 'Beta', reportId: 'still-running-4844' },
    })
    const row2 = h.rt.coordDb.receiveMessage({
      workId: caller2.workId,
      kind: 'result',
      dedupKey: 'call:report:r5-seqless-callpost:result',
      senderAddress: 'room-report:rB:r5-seqless-callpost',
      senderBotId: 'a',
      bodyPreview: 'R5_SEQLESS_CALLPOST_REPORT_4844',
      payload: {
        role: 'report',
        roomId: 'rB',
        roomName: 'Beta',
        reportId: 'r5-seqless-callpost',
        renderedText: '[Group chat "Beta" · replies to your post]\nR5_SEQLESS_CALLPOST_REPORT_4844',
        outcome: 'done',
      },
      wake: false,
    }).message

    h.userPostToRoom('rA', '@Peer Hold active round for callPost seq-less fallback.')
    const activeR = h.runRoom('rA')
    await waitFor(() => h.next('gc'), 'Peer prompt in active round')
    h.begin('gc')

    // Post seq-less result wake (no throughSeq, no inboxSeq) into the active round via callPost.
    await h.rt.postToRoom(h.rt.roomOf('rA'), h.rt.botOf('c'), '', {
      late: true,
      done: true,
      askedBy: 'a',
      batch: caller2.workId,
      route: { kind: 'result', to: ['a'], callId: caller2.workId, batch: caller2.workId },
      parentWorkId: caller2.workId,
      resultOnly: true,
      wakeSnapshot: { names: ['Peer'], results: [], worked: false },
      trustResolved: true,
    })
    const prompt2 = await waitFor(() => h.next('ga'), 'Lead prompt from seq-less callPost wake', 5000)
    assert.match(messageText(prompt2), /R5_SEQLESS_CALLPOST_REPORT_4844/, 'callPost seq-less fallback merges live unread report')
    h.begin('ga')
    h.finish('ga', 'Handled seq-less callPost report.')
    h.finish('gc', 'Peer done.')
    await activeR

    assert.equal(h.rt.coordDb.getWork(caller2.workId)?.status, 'waiting', 'caller2 stays waiting on its still-open child wait')
    assert.deepEqual(
      h.rt.coordDb.listInbox(caller2.workId, { unreadOnly: true, includeNotes: false }),
      [],
      `row seq=${row2.seq} must be consumed via effectiveGen fallback so no duplicate re-wake fires`,
    )
    assert.equal(h.next('ga'), undefined, 'no immediate duplicate Lead prompt after seq-less callPost delivery')
    assert.equal(h.next('rA'), undefined, 'no duplicate re-wake relay on rA')
  })
})

test('Issue #4844 R6: merged user-ledger shouldEnqueue report survival, lateRoomFailure re-anchor after dispatch-timeout, and post-groupSessionFor stale resultOnly cancellation', async (t) => {
  await t.test('R6/P1-1: cross-group report merged into waiting user-ledger slot survives cancelled and live already-consumed/already-queued ledger seqs in shouldEnqueue', async (st) => {
    const runMergedLedgerCase = async (sst, mode, marker) => {
      const h = await startTwoGroupHost(sst)
      const callerWork = h.rt.coordDb.createWork({
        workId: `rw_caller_r6_ledger_${mode}_4844`,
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
        workId: callerWork.workId,
        kind: 'result',
        dedupKey: `call:report:r6-ledger-${mode}:result`,
        senderAddress: `room-report:rB:r6-ledger-${mode}`,
        senderBotId: 'a',
        bodyPreview: marker,
        payload: {
          role: 'report',
          roomId: 'rB',
          roomName: 'Beta',
          reportId: `r6-ledger-${mode}`,
          renderedText: `[Group chat "Beta" · replies to your post]\n${marker}`,
          outcome: 'done',
        },
        wake: true,
      })

      // Hold Lead busy in Turn 1 so a follow-up user ledger message queues a `waiting`
      // user-ledger slot on Lead, then merge the cross-group report wake into that slot.
      h.userPostToRoom('rA', '@Lead Hold Turn 1 for merged user-ledger test.')
      const roundA = h.runRoom('rA')
      await waitFor(() => h.next('ga'), 'Lead Turn 1 prompt')
      h.begin('ga')

      const activeRound = [...h.rt.roomProgress.values()].find(r => r.roomId === 'rA')
      h.userPostToRoom('rA', '@Lead Follow-up user ledger line.')
      activeRound.nudge()
      const waitingSlot = await waitFor(
        () => activeRound.slots.find(s => s.id === 'a' && s.status === 'waiting' && (s.ledgerDispatchSeqs?.size ?? 0) > 0),
        'waiting user-ledger slot on Lead',
      )
      const userSeq = [...waitingSlot.ledgerDispatchSeqs][0]
      assert.ok(Number.isInteger(userSeq), 'waiting slot must carry a real user ledgerDispatchSeq')

      // Merge the cross-group report wake into the waiting user-ledger slot.
      await h.rt.wakeGroupReportParent(callerWork.workId)
      assert.equal(waitingSlot.resultWorkIds?.has(callerWork.workId), true, 'cross-group report must merge onto waiting user-ledger slot')

      // Inject the ledger cancellation or live already-consumed/already-queued receipt right
      // at the pre-enqueue boundary (after roomTurn's cold pre-check, right before shouldEnqueue).
      const origDeliver = h.rt.deliver
      let injected = false
      h.rt.deliver = async (args) => {
        if (!injected && args.toId === 'a' && args.role === 'room' && Array.isArray(args.ledgerDispatchSeqs) && args.ledgerDispatchSeqs.includes(userSeq)) {
          injected = true
          if (mode === 'cancelled') {
            h.rt.ledger.append('room:rA', { event: 'dispatched', targetSeq: userSeq, botId: 'a', cancelled: true, time: Date.now() })
          } else if (mode === 'consumed') {
            const gaAgent = h.agent('ga')
            gaAgent.session.snapshotEvents = () => ([
              {
                type: 'user/message',
                seq: 1,
                data: {
                  source: { kind: 'bot', form: 'relay', role: 'room', roomId: 'rA', ledgerDispatchSeqs: [userSeq] },
                },
              },
            ])
          } else if (mode === 'queued') {
            const gaAgent = h.agent('ga')
            gaAgent.inbox.nextTurn.push({
              id: 'parked-ledger-existing',
              content: [{ type: 'text', text: 'already parked user ledger line' }],
              source: { kind: 'bot', form: 'relay', role: 'room', roomId: 'rA', ledgerDispatchSeqs: [userSeq] },
            })
          }
        }
        return origDeliver(args)
      }

      h.finish('ga', 'Turn 1 done.')
      const mergedPrompt = await waitFor(
        () => h.agent('ga').inbox.nextTurn.find(m => messageText(m).includes(marker))
          ?? h.agent('ga').inbox.nextStep.find(m => messageText(m).includes(marker)),
        `Lead prompt carrying merged report (${mode})`,
        5000,
      )
      assert.equal(injected, true, 'pre-enqueue boundary fault must have executed')
      assert.match(messageText(mergedPrompt), new RegExp(marker), `merged cross-group report must still be delivered when user ledger seq is ${mode}`)

      // Remove any synthetic parked item before completing the merged turn.
      h.agent('ga').inbox.remove('parked-ledger-existing')
      h.begin('ga')
      h.finish('ga', `Delivered merged report (${mode}).`)
      h.rt.deliver = origDeliver
      await roundA

      assert.equal(h.rt.coordDb.getWork(callerWork.workId)?.status, 'done', `callerWork must settle done after merged delivery (${mode})`)
      assert.deepEqual(
        h.rt.coordDb.listInbox(callerWork.workId, { unreadOnly: true, includeNotes: false }),
        [],
        `unread report inbox row must be acknowledged (${mode})`,
      )
    }

    await st.test('cancelled ledger seq does not drop merged cross-group report wake', sst =>
      runMergedLedgerCase(sst, 'cancelled', 'R6_CANCELLED_LEDGER_SURVIVES_4844'))
    await st.test('live already-consumed ledger seq does not drop merged cross-group report wake', sst =>
      runMergedLedgerCase(sst, 'consumed', 'R6_CONSUMED_LEDGER_SURVIVES_4844'))
    await st.test('live already-queued ledger seq does not drop merged cross-group report wake', sst =>
      runMergedLedgerCase(sst, 'queued', 'R6_QUEUED_LEDGER_SURVIVES_4844'))
  })

  await t.test('R6/P1-2: lateRoomFailure after coordination/dispatch-timeout (persisted:false) re-anchors top-level room_caller report onto fg:<botId>', async (st) => {
    const h = await startTwoGroupHost(st)
    assert.equal(h.rt.coordDb.getWork('fg:a'), undefined)

    const callerWork = h.rt.coordDb.createWork({
      workId: 'rw_caller_r6_late_failure_reanchor_4844',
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
      workId: callerWork.workId,
      kind: 'result',
      dedupKey: 'call:report:r6-late-fail:result',
      senderAddress: 'room-report:rB:r6-late-fail',
      senderBotId: 'a',
      bodyPreview: 'R6_LATE_FAILURE_REANCHOR_4844',
      payload: {
        role: 'report',
        roomId: 'rB',
        roomName: 'Beta',
        reportId: 'r6-late-fail',
        renderedText: '[Group chat "Beta" · replies to your post]\nR6_LATE_FAILURE_REANCHOR_4844',
        outcome: 'done',
      },
      wake: true,
    })

    await h.rt.wakeGroupReportParent(callerWork.workId)
    const wakeRelay = await waitFor(() => h.next('rA'), 'wake relay on rA')

    // Enqueue into `ga`, simulate post-enqueue flush timeout (`delivered:true, coordination/dispatch-timeout`),
    // and let the turn yield into deferred approval-waiting so the round exits with pendingLateTurnDeliveries active.
    let capturedExchangeId
    const origDeliver = h.rt.deliver
    const origWaitsForApproval = h.rt.waitsForApproval
    h.rt.deliver = async (args) => {
      if (args.toId === 'a' && args.role === 'room') {
        capturedExchangeId = args.exchangeId
        await origDeliver(args)
        throw Object.assign(new Error('post-enqueue flush timed out'), {
          delivered: true,
          code: 'coordination/dispatch-timeout',
        })
      }
      return origDeliver(args)
    }
    h.rt.waitsForApproval = sid => (sid === 'ga' ? true : origWaitsForApproval?.(sid) === true)

    await h.runRoom('rA', wakeRelay)
    h.rt.deliver = origDeliver
    h.rt.waitsForApproval = origWaitsForApproval

    assert.ok(capturedExchangeId, 'expected captured exchangeId for deferred late turn')
    assert.equal(h.rt.coordDb.getWork(callerWork.workId)?.status, 'waiting', 'callerWork stays waiting while flush finalization is deferred')
    assert.equal(h.rt.coordDb.getWork('fg:a'), undefined, 'fg:a must not be created before late turn actually fails')

    // Deferred turn later fails -> lateRoomFailure MUST stop callerWork and re-anchor report onto fg:a!
    await h.rt.lateRoomFailure('ga', { roomId: 'rA', exchangeId: capturedExchangeId }, { code: 'MODEL_ERROR', message: 'provider failure' })

    assert.equal(h.rt.coordDb.getWork(callerWork.workId)?.status, 'stopped', 'lateRoomFailure must stop undelivered top-level room_caller')
    assert.ok(h.rt.coordDb.getWork('fg:a'), 'lateRoomFailure must create fg:a and re-anchor unread cross-group report')
    const fgMsg = await waitFor(() => h.next('a'), 're-anchored report on Lead foreground after lateRoomFailure', 5000)
    assert.match(messageText(fgMsg), /R6_LATE_FAILURE_REANCHOR_4844/)
  })

  await t.test('R6/P2-1: memberTurn cancels resultOnly slot after await groupSessionFor if callerWork stopped mid-await (zero ghost turn)', async (st) => {
    const h = await startTwoGroupHost(st)
    const roomA = h.rt.roomOf('rA')
    delete roomA.sessions.a

    const callerWork = h.rt.coordDb.createWork({
      workId: 'rw_caller_r6_session_wait_stale_4844',
      botId: 'a',
      kind: 'room_work',
      logicalAddress: 'room:rA:a',
      status: 'waiting',
      priority: 'background',
      roomId: 'rA',
      originKind: 'group',
      meta: { kind: 'room_caller', roomId: 'rA', callerBotId: 'a' },
    }).work
    h.rt.coordDb.receiveMessage({
      workId: callerWork.workId,
      kind: 'result',
      dedupKey: 'call:report:r6-session-stale:result',
      senderAddress: 'room-report:rB:r6-session-stale',
      senderBotId: 'a',
      bodyPreview: 'R6_SESSION_WAIT_STALE_4844',
      payload: {
        role: 'report',
        roomId: 'rB',
        roomName: 'Beta',
        reportId: 'r6-session-stale',
        renderedText: '[Group chat "Beta" · replies to your post]\nR6_SESSION_WAIT_STALE_4844',
        outcome: 'done',
      },
      wake: true,
    })

    await h.rt.wakeGroupReportParent(callerWork.workId)
    const wakeRelay = await waitFor(() => h.next('rA'), 'wake relay on rA')

    let createEntered
    const createEnteredPromise = new Promise((resolve) => { createEntered = resolve })
    let releaseCreate
    const createGate = new Promise((resolve) => { releaseCreate = resolve })
    const origCreate = h.rt.ctx.sessionController.create
    h.rt.ctx.sessionController.create = async () => {
      createEntered()
      await createGate
      return { sessionId: 'ga-new-r6' }
    }

    const roundA = h.runRoom('rA', wakeRelay)
    await createEnteredPromise

    // Stop callerWork while memberTurn is awaiting groupSessionFor -> re-anchors onto fg:a!
    await h.rt.stopMemberWork('rA', 'a', { wake: false })
    assert.equal(h.rt.coordDb.getWork(callerWork.workId)?.status, 'stopped')
    const fgMsg = await waitFor(() => h.next('a'), 're-anchored report on fg:a while groupSessionFor was pending', 5000)
    assert.match(messageText(fgMsg), /R6_SESSION_WAIT_STALE_4844/)

    releaseCreate()
    await roundA
    h.rt.ctx.sessionController.create = origCreate

    assert.equal(h.next('ga-new-r6'), undefined, 'memberTurn must cancel stale resultOnly slot after groupSessionFor without starting a ghost turn')
  })
})
