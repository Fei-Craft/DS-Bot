import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

let rt

const TEAM = {
  version: 1,
  mainBotIds: ['chief'],
  bots: {
    chief: { id: 'chief', name: 'Chief', role: 'Lead', sessionId: 'chief', createdAt: 1 },
    writer: { id: 'writer', name: 'Writer', role: 'Write', sessionId: 'writer', createdAt: 2 },
  },
  rooms: {},
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
}

async function start(existingHome) {
  const home = existingHome ?? mkdtempSync(join(tmpdir(), 'ds-bot-questions-'))
  if (!existingHome) writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  const followups = []
  Object.assign(ctx, {
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {} },
    sessionController: { create: async () => ({ sessionId: 's1' }), resolveAgent: async sessionId => ({ agent: { session: { id: sessionId }, followup: message => followups.push(message) } }), selectModel: async () => {} },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  rt = createRuntime(ctx, { home })
  let seq = 0
  const emit = (id, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id }, { type, seq: ++seq, data })
    }
  }
  const ask = (sessionId, callId) => rt.teamTools.find(d => d.name === 'ask_user').execute(
    { question: 'Which name?', options: [{ label: 'Lookout' }, { label: 'Scout' }] },
    { agent: { id: sessionId }, callId, concludeTurn() {} },
  )
  const call = async (endpoint, payload) => (await route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST', body: JSON.stringify({ endpoint, payload }),
  }))).json()
  const questions = async () => (await call('state', {})).value.questions
  // Loading once fills the Session-owner indexes turns.js filters events by.
  await rt.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: { id: 'chief' } })
  return { home, ctx, close: () => ctx.dispose(), emit, ask, call, questions, followups, stop: async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) } }
}

const text = value => [{ type: 'text', text: value }]

test('an earlier queued user message cannot answer a later decision, even when its text matches (#4747)', async t => {
  const { emit, ask, questions, call, followups, stop } = await start()
  t.after(stop)
  const queued = { content: text('Scout'), source: { kind: 'user', rpcId: 'queued-before-card' } }
  emit('writer', 'turn/start', { turn: 1 })
  emit('writer', 'agent/inbox/spliced', { inserted: [queued] })
  await ask('writer', 'decision')
  const card = (await questions()).writer
  assert.ok(card?.id)
  emit('writer', 'turn/end', { reason: { kind: 'completed' } })
  emit('writer', 'turn/start', { turn: 2 })
  emit('writer', 'user/message', queued)
  assert.equal((await questions()).writer?.id, card.id)
  assert.equal(followups.length, 0)
  const result = await call('answer-question', { sessionId: 'writer', questionId: card.id, answer: { selected: ['Lookout'] } })
  assert.equal(result.ok, true)
  assert.equal((await questions()).writer, undefined)
  assert.equal(followups.length, 1)
  assert.deepEqual(JSON.parse(followups[0].content[0].text).answers[0], { id: card.id, selected: ['Lookout'] })
})

test('a card asked in a hidden Bot-to-Bot turn keeps its call id, and closing it records at that call', async (t) => {
  const { emit, ask, call, questions, stop } = await start()
  t.after(stop)
  emit('writer', 'turn/start', { turn: 1 })
  emit('writer', 'user/message', { content: text('[Message from Chief]\nThe user wants a new Bot; ask them for its name'), source: { kind: 'bot', role: 'request', senderSessionId: 'chief', senderName: 'Chief', exchangeId: 'x1', hop: 0 } })
  await ask('writer', 'call-1')
  const asked = (await questions()).writer
  assert.equal(asked.question, 'Which name?')
  assert.equal(asked.callId, 'call-1')
  assert.equal((await call('dismiss-question', { sessionId: 'writer', questionId: asked.id })).ok, true)
  assert.equal((await questions()).writer, undefined)
  assert.deepEqual(rt.state.closedCards, { writer: { 'call-1': 'dismissed' } })
})

test('a message or image never claims an ordinary question, even if the text matches an option (#4130)', async t => {
  const { emit, ask, call, questions, followups, stop } = await start()
  t.after(stop)
  emit('writer', 'turn/start', { turn: 1 })
  await ask('writer', 'call-1')
  const { id } = (await questions()).writer
  for (const content of [text('Another task'), [{ type: 'image', mimeType: 'image/png', data: 'AA==' }], text('Scout')]) {
    emit('writer', 'user/message', { content, source: { kind: 'user' } })
    assert.equal((await questions()).writer?.id, id)
    assert.deepEqual(rt.state.closedCards, {})
    assert.deepEqual(followups, [])
  }
  const pick = label => call('answer-question', { sessionId: 'writer', questionId: id, answer: { selected: [label] } })
  assert.equal((await pick('Lookout')).ok, true)
  assert.equal((await questions()).writer, undefined)
  const late = await pick('Scout')
  assert.equal(late.ok, false)
  assert.equal(late.error.code, 'bot/stale')
  assert.equal(followups.length, 1)
  const reply = JSON.parse(followups[0].content[0].text)
  assert.equal(reply.kind, 'answer_to_pending_question')
  assert.deepEqual(reply.answers, [{ id, selected: ['Lookout'] }])
})

test('the custom field explicitly answers its card even when chat already contains that text (#4130)', async t => {
  const { emit, call, questions, followups, stop } = await start()
  t.after(stop)
  await rt.teamTools.find(d => d.name === 'ask_user').execute(
    { question: 'Which name?', options: [{ label: 'Lookout' }, { label: 'Scout' }], allowCustom: true },
    { agent: { id: 'writer' }, callId: 'custom-name', concludeTurn() {} },
  )
  const { id } = (await questions()).writer
  emit('writer', 'user/message', { content: text('Compass'), source: { kind: 'user' } })
  assert.equal((await questions()).writer.id, id)
  const result = await call('answer-question', { sessionId: 'writer', questionId: id, answer: { custom: 'Compass' } })
  assert.equal(result.ok, true)
  assert.equal((await questions()).writer, undefined)
  assert.deepEqual(JSON.parse(followups[0].content[0].text).answers, [{ id, selected: [], custom: 'Compass' }])
})

test('a legacy dismissal without a target cannot take the first of several questions', async t => {
  const { ask, call, questions, stop } = await start()
  t.after(stop)
  await ask('writer', 'one')
  await ask('writer', 'two')
  const before = (await questions()).writer
  const legacy = await call('dismiss-question', { sessionId: 'writer' })
  assert.equal(legacy.error?.code, 'bot/stale')
  assert.deepEqual((await questions()).writer, before)
  assert.equal((await call('dismiss-question', { sessionId: 'writer', questionId: before.queued[0].id })).ok, true)
  assert.equal((await questions()).writer.id, before.id)
  assert.equal((await call('dismiss-question', { sessionId: 'writer' })).ok, true)
  assert.equal((await questions()).writer, undefined)
})

test('a later question keeps the first set of options answerable (#2172)', async (t) => {
  const { emit, ask, questions, stop } = await start()
  t.after(stop)
  emit('writer', 'turn/start', { turn: 1 })
  emit('writer', 'user/message', { content: text('Help me name a Bot'), source: { kind: 'user' } })
  await ask('writer', 'call-1')
  emit('writer', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  // A message from another Bot, not the user, starts the next turn: the card stays open.
  emit('writer', 'turn/start', { turn: 2 })
  emit('writer', 'user/message', { content: text('[Message from Chief]\nCheck the draft'), source: { kind: 'bot', role: 'request', senderSessionId: 'chief', senderName: 'Chief', exchangeId: 'x1', hop: 0 } })
  await ask('writer', 'call-2')
  const open = (await questions()).writer
  assert.equal(open.callId, 'call-1')
  assert.equal(open.queued[0].callId, 'call-2')
  assert.deepEqual(rt.state.closedCards, {})
})

test('a card asked in a visible turn stays at its call', async (t) => {
  const { emit, ask, questions, stop } = await start()
  t.after(stop)
  emit('writer', 'turn/start', { turn: 1 })
  emit('writer', 'user/message', { content: text('Help me name a Bot'), source: { kind: 'user' } })
  await ask('writer', 'call-2')
  assert.equal((await questions()).writer.callId, 'call-2')

  // A message that asks for an answer in the recipient's own chat is visible too.
  emit('writer', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  emit('writer', 'turn/start', { turn: 2 })
  emit('writer', 'user/message', { content: text('[Message from Chief · the user sees your reply here]\nIntroduce yourself'), source: { kind: 'bot', role: 'request', audience: 'user', senderSessionId: 'chief', senderName: 'Chief', exchangeId: 'x2', hop: 0 } })
  await ask('writer', 'call-3')
  assert.equal((await questions()).writer.queued[0].callId, 'call-3')
})

test('an earlier segment retains its question when the new segment reuses the call id', async (t) => {
  const { ask, questions, stop } = await start()
  t.after(stop)
  // Simulate an open question carried over from an earlier segment (`writer-old`) onto `writer`.
  rt.state.questions.writer = {
    id: 'q-carried',
    callId: 'call-dup',
    callSessionId: 'writer-old',
    question: 'Old question?',
    options: [{ label: 'A' }],
    askedAt: 1,
  }
  await ask('writer', 'call-dup')
  assert.equal((await questions()).writer.callId, 'call-dup')
  const head = (await questions()).writer
  assert.equal(head.callSessionId, 'writer-old')
  assert.equal(head.queued[0].callSessionId, undefined)
  assert.deepEqual(rt.state.closedCards, {})

  // Same-segment same-callId re-entry must NOT mark itself dismissed.
  await ask('writer', 'call-dup')
  assert.deepEqual((await questions()).writer.queued.map(q => q.id), [head.queued[0].id])
  assert.equal(rt.state.closedCards.writer, undefined)
})

test('two works asking in one chat keep both questions and receive only their own answers (#2186)', async (t) => {
  const { emit, ask, call, questions, followups, stop } = await start()
  t.after(stop)
  emit('writer', 'turn/start', { turn: 1 })
  emit('writer', 'user/message', { content: text('Start work A'), source: { kind: 'user' } })
  await ask('writer', 'call-A')
  const a = (await questions()).writer
  const db = rt.coordDb
  const workA = db.listWaits({ targetId: 'question:' + a.id })[0].workId
  emit('writer', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  const { work: bWork } = db.createWork({ botId: 'writer', sessionId: 'writer', kind: 'task', logicalAddress: 'task:second', status: 'waiting' })
  emit('writer', 'turn/start', { turn: 2 })
  emit('writer', 'user/message', { content: text('[Message from Chief]\nStart work B'), source: { kind: 'bot', role: 'request', senderSessionId: 'chief', senderName: 'Chief', exchangeId: bWork.workId, coordWorkId: bWork.workId, hop: 0 } })
  assert.equal(rt.resolveWorkForSession('writer').workId, bWork.workId)
  await ask('writer', 'call-B')
  const waitFor = workId => db.listWaits({ workId, kind: 'user_question' })[0]
  assert.equal((await questions()).writer.id, a.id)
  assert.equal(waitFor(workA).status, 'open')
  assert.equal(waitFor(bWork.workId).status, 'open')
  const b = waitFor(bWork.workId).meta.questionId
  assert.deepEqual((await questions()).writer.queued.map(q => q.id), [b])
  assert.deepEqual(new Set(rt.inboxView().items.filter(item => item.kind === 'question').map(item => item.ref)), new Set([a.id, b]))
  const reply = (id, label) => call('answer-question', { sessionId: 'writer', questionId: id, answer: { selected: [label] } })
  assert.equal((await reply(a.id, 'Scout')).ok, true)
  assert.equal((await questions()).writer.id, b)
  assert.equal(followups[0].source.coordWorkId, workA)
  assert.deepEqual(JSON.parse(followups[0].content[0].text).answers, [{ id: a.id, selected: ['Scout'] }])
  emit('writer', 'user/message', { content: followups[0].content, source: followups[0].source })
  assert.equal((await questions()).writer.id, b)
  assert.equal(waitFor(bWork.workId).status, 'open')
  assert.equal((await reply(a.id, 'Lookout')).error.code, 'bot/stale')
  const resumed = []
  rt.sendDirectContinuation = async request => { resumed.push(request) }
  assert.equal((await reply(b, 'Lookout')).ok, true)
  assert.equal(resumed.length, 1)
  assert.equal(resumed[0].workId, bWork.workId)
  assert.deepEqual(JSON.parse(resumed[0].content[0].text).answers, [{ id: b, selected: ['Lookout'] }])
  assert.equal((await questions()).writer, undefined)
  assert.equal(waitFor(workA).status, 'resolved')
  assert.equal(waitFor(bWork.workId).status, 'resolved')
})

test('queued forms survive a host restart and can be answered first without settling the foreground form', async (t) => {
  const first = await start()
  let host = first
  t.after(() => host.stop())
  const sessionId = 'writer'
  const form = (title, callId) => rt.teamTools.find(d => d.name === 'show_view').execute({
    title, view: { type: 'options', id: 'pick', options: [{ label: 'One' }, { label: 'Two' }] },
  }, { agent: { id: sessionId }, callId, concludeTurn() {} })
  await form('Foreground', 'view-A')
  const a = rt.state.views.writer.id
  const { work } = rt.coordDb.createWork({ botId: 'writer', sessionId, kind: 'task', logicalAddress: 'task:form', status: 'waiting' })
  first.emit(sessionId, 'turn/start', { turn: 1 })
  first.emit(sessionId, 'user/message', { content: text('Show form B'), source: { kind: 'bot', role: 'request', senderSessionId: 'chief', senderName: 'Chief', exchangeId: work.workId, coordWorkId: work.workId } })
  await form('Delegated', 'view-B')
  const b = rt.state.viewBacklog.writer[0].id
  // The host can restart after saving both cards, before either answer.
  await rt.save({ required: true })
  await first.close()
  host = await start(first.home)
  const views = async () => (await host.call('state', {})).value.views.writer
  const before = await views()
  assert.equal(before.id, a)
  assert.deepEqual(before.queued.map(card => card.id), [b])
  assert.equal(Object.hasOwn(before.queued[0], 'imOrigin'), false)
  let attempts = 0
  rt.sendDirectContinuation = async request => {
    attempts++
    assert.equal(request.workId, work.workId)
    if (attempts === 1) throw new Error('test delivery interrupted')
  }
  const answer = () => host.call('view-reply', { sessionId, viewId: b, action: 'pick', values: { selected: ['Two'] } })
  assert.equal((await answer()).ok, false)
  assert.equal((await views()).id, a)
  assert.deepEqual((await views()).queued.map(card => card.id), [b])
  assert.equal((await answer()).ok, true)
  assert.equal(attempts, 2)
  assert.equal((await views()).id, a)
  assert.equal((await host.call('dismiss-view', { sessionId, viewId: b })).error.code, 'bot/stale')
  assert.equal((await views()).id, a)
  assert.equal((await host.call('dismiss-view', { sessionId, viewId: a })).ok, true)
  assert.equal(await views(), undefined)
})

test('answer the newer question first, then choose an original option after unrelated chat (#2172)', async (t) => {
  const { ask, emit, call, followups, questions, stop } = await start()
  t.after(stop)
  const sessionId = 'writer'
  await ask(sessionId, 'old')
  const a = (await questions()).writer
  emit(sessionId, 'user/message', { content: text('I also have another question.'), source: { kind: 'user' } })
  await ask(sessionId, 'new')
  const b = (await questions()).writer.queued[0]
  assert.deepEqual(a.options, b.options)
  // The same listed response is valid for both; plain text cannot identify its card.
  emit(sessionId, 'user/message', { content: text('Scout'), source: { kind: 'user' } })
  assert.equal((await questions()).writer.id, a.id)
  assert.equal((await questions()).writer.queued[0].id, b.id)
  const reply = (id, label) => call('answer-question', { sessionId, questionId: id, answer: { selected: [label] } })
  assert.equal((await reply(b.id, 'Scout')).ok, true)
  emit(sessionId, 'user/message', { source: followups[0].source, content: followups[0].content })
  assert.deepEqual((await questions()).writer.options, a.options)
  assert.equal((await reply(a.id, 'Lookout')).ok, true)
  assert.deepEqual(followups.map(m => JSON.parse(m.content[0].text).answers[0]), [
    { id: b.id, selected: ['Scout'] }, { id: a.id, selected: ['Lookout'] },
  ])
  assert.equal((await questions()).writer, undefined)
})

test('only the asking work can explicitly revise or withdraw its still-pending decision', async t => {
  const { ask, emit, call, followups, questions, stop } = await start()
  t.after(stop)
  const tool = rt.teamTools.find(d => d.name === 'ask_user')
  const review = (card, options, detail, callId) => tool.execute({
    revises: card.id, question: card.question, options, detail,
  }, { agent: { id: 'writer' }, callId, concludeTurn() {} })
  await ask('writer', 'original')
  const first = (await questions()).writer
  await ask('writer', 'unrelated')
  const other = (await questions()).writer.queued[0]
  await review(first, [], '', 'no-evidence')
  assert.equal((await questions()).writer.id, first.id)
  const choices = labels => labels.map(label => ({ label }))
  await review(first, choices(['Scout']), 'Only Scout is available.', 'narrow')
  let head = (await questions()).writer
  assert.equal(head.id, other.id)
  const narrowed = head.queued[0]
  assert.deepEqual(narrowed.options, choices(['Scout']))
  assert.notEqual(narrowed.id, first.id)
  const answer = card => call('answer-question', { sessionId: 'writer', questionId: card.id, answer: { selected: ['Scout'] } })
  assert.equal((await answer(first)).error.code, 'bot/stale')
  await review(narrowed, choices(['Local', 'Remote']), 'The plan now requires a location.', 'replace')
  const replacement = (await questions()).writer.queued[0]
  assert.deepEqual(replacement.options, choices(['Local', 'Remote']))
  assert.equal((await answer(narrowed)).error.code, 'bot/stale')
  const db = rt.coordDb
  const { work } = db.createWork({ botId: 'writer', sessionId: 'writer', kind: 'task', logicalAddress: 'task:peer', status: 'waiting' })
  emit('writer', 'turn/start', { turn: 1 })
  emit('writer', 'user/message', { content: text('Review'), source: { kind: 'bot', role: 'request', senderSessionId: 'chief', senderName: 'Chief', exchangeId: work.workId, coordWorkId: work.workId } })
  await review(replacement, [], 'Peer suggestion.', 'wrong-owner')
  assert.equal((await questions()).writer.queued[0].id, replacement.id)
  await ask('writer', 'peer-question')
  head = (await questions()).writer
  const peer = head.queued[1]
  await review(peer, [], 'The later answer covers this question.', 'withdraw')
  assert.equal((await answer(peer)).error.code, 'bot/stale')
  assert.deepEqual(rt.state.closedCards.writer['peer-question'], { kind: 'withdrawn', reason: 'The later answer covers this question.' })
  assert.equal(db.listWaits({ targetId: 'question:' + peer.id })[0].status, 'cancelled')
  assert.deepEqual([head.id, replacement.id], [(await questions()).writer.id, (await questions()).writer.queued[0].id])
  assert.deepEqual(followups, [])
})


test('an orphaned decision cannot redirect an answer to the foreground or ask for endless retries', async t => {
  const { call, followups, stop } = await start()
  t.after(stop)
  rt.state.questions.writer = { id: 'orphan', question: 'Continue?', options: [{ label: 'Yes' }], workId: 'expired-delegation' }
  // Open the coordination store so this is a conclusive lookup.
  rt.ensureForegroundWorkForBot('writer')
  const result = await call('answer-question', { sessionId: 'writer', questionId: 'orphan', answer: { selected: ['Yes'] } })
  assert.equal(result.error?.code, 'bot/stale')
  assert.deepEqual(followups, [])
})

test('confirming a failed flush never resends an admitted question (#2186)', async t => {
  const { ctx, ask, call, questions, followups, stop } = await start()
  t.after(stop)
  await ask('writer', 'a')
  await ask('writer', 'b')
  const first = (await questions()).writer
  const second = first.queued[0]
  let durable = false
  ctx.sessions.flush = async () => durable
  const submit = () => call('answer-question', { sessionId: 'writer', questionId: second.id, answer: { selected: ['Scout'] } })
  assert.equal((await submit()).ok, false)
  assert.equal(followups.length, 1)
  assert.equal((await questions()).writer.id, first.id)
  assert.equal((await submit()).ok, false)
  durable = true
  assert.equal((await submit()).ok, true)
  assert.equal(followups.length, 1)
  assert.equal((await questions()).writer.queued, undefined)
})

test('a failed claim follows its siblings across chat parts (#2186)', async t => {
  const { moveCards } = await import('../src/host/pending-cards.js')
  const { ask, questions, call, stop } = await start()
  t.after(stop)
  await ask('writer', 'a')
  await ask('writer', 'b')
  const first = (await questions()).writer
  const second = first.queued[0]
  const original = rt.ensureCapabilities
  rt.ensureCapabilities = async () => {
    moveCards(rt.state, 'question', 'writer', 'next-part')
    moveCards(rt.state, 'question', 'next-part', 'latest-part')
    throw new Error('injected preparation failure')
  }
  const attempt = await call('answer-question', { sessionId: 'writer', questionId: second.id, answer: { selected: ['Scout'] } })
  rt.ensureCapabilities = original
  assert.equal(attempt.ok, false)
  assert.equal(rt.state.questions.writer, undefined)
  assert.equal(rt.state.questions['latest-part'].id, first.id)
  const restored = rt.state.questionBacklog['latest-part'][0]
  assert.equal(restored.id, second.id)
  assert.equal(restored.callSessionId, 'writer')
})

test('a revision cannot collapse distinct choices to one trimmed label (#2186)', async t => {
  const { ask, questions, stop } = await start()
  t.after(stop)
  await ask('writer', 'q')
  const first = (await questions()).writer
  const tool = rt.teamTools.find(d => d.name === 'ask_user')
  await tool.execute({ question: 'Which?', revises: first.id, detail: 'Findings', options: [
    { label: ' A ', description: 'First' }, { label: 'A', description: 'Second' },
  ] }, { agent: { id: 'writer' }, callId: 'revise', concludeTurn() {} })
  assert.equal((await questions()).writer.id, first.id)
  assert.equal(rt.coordDb.findUserQuestionWaitsByCard({ cardKind: 'question', cardId: first.id }).length, 1)
})

test('after reload an unconfirmed answer needs its original receipt, not another followup (#2186)', async t => {
  const first = await start()
  await first.ask('writer', 'choice')
  const { id } = (await first.questions()).writer
  first.ctx.sessions.flush = async () => false
  const payload = { sessionId: 'writer', questionId: id, answer: { selected: ['Scout'] } }
  assert.equal((await first.call('answer-question', payload)).ok, false)
  const rpcId = first.followups[0].source.rpcId
  assert.ok(rpcId)
  assert.equal((await first.questions()).writer.pendingDelivery, undefined)
  await first.close()
  const second = await start(first.home)
  t.after(second.stop)
  let durable = false
  rt.findAdmittedForSend = async ({ sessionId, requestId, targetOnly }) => {
    assert.equal(sessionId, 'writer')
    assert.equal(requestId, rpcId)
    assert.equal(targetOnly, true)
    return { admitted: durable, durable, sessionId }
  }
  assert.equal((await second.call('answer-question', payload)).error.code, 'bot/unavailable')
  durable = true
  assert.equal((await second.call('answer-question', payload)).ok, true)
  assert.equal(second.followups.length, 0)
  assert.equal((await second.questions()).writer, undefined)
})
