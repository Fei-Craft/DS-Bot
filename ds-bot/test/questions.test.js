import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

async function start() {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-questions-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  const followups = []
  const followupOptions = []
  let flushResult
  Object.assign(ctx, {
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {} },
    sessionController: { create: async () => ({ sessionId: 's1' }), resolveAgent: async sessionId => ({ agent: { session: { id: sessionId }, followup: (message, options) => { followups.push(message); followupOptions.push(options) } } }), selectModel: async () => {} },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => flushResult },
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
  return {
    home, emit, ask, call, questions, followups, followupOptions,
    setFlushResult(value) { flushResult = value },
    stop: async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) },
  }
}

const text = value => [{ type: 'text', text: value }]

function fakeQuestionWait(cardId, waitId, workId = 'fg-writer') {
  const resolvedWaits = []
  const wait = { waitId, workId, kind: 'user_question', status: 'open', targetId: `question:${cardId}`, required: true }
  return {
    wait,
    resolvedWaits,
    db: () => ({
      readonly: false,
      isClosed: () => false,
      findUserQuestionWaitsByCard: ({ cardId: id }) => (id === cardId && wait.status === 'open' ? [wait] : []),
      getWork: id => (id === workId ? { workId, kind: 'foreground', status: 'waiting' } : undefined),
      getForegroundWork: () => undefined,
      getWorkBySessionId: () => undefined,
      listWorks: () => [],
      peekReady: () => undefined,
      transaction: fn => fn(),
      resolveWait: ({ waitId: id, status, resolution }) => {
        resolvedWaits.push({ waitId: id, status, resolution })
        wait.status = status
      },
      listWaits: () => [],
      listInbox: () => [],
    }),
  }
}

test('a card asked in a hidden Bot-to-Bot turn keeps its call id, and closing it records at that call', async (t) => {
  const { emit, ask, questions, stop } = await start()
  t.after(stop)
  emit('writer', 'turn/start', { turn: 1 })
  emit('writer', 'user/message', { content: text('[Message from Chief]\nThe user wants a new Bot; ask them for its name'), source: { kind: 'bot', role: 'request', senderSessionId: 'chief', senderName: 'Chief', exchangeId: 'x1', hop: 0 } })
  await ask('writer', 'call-1')
  const asked = (await questions()).writer
  assert.equal(asked.question, 'Which name?')
  assert.equal(asked.callId, 'call-1')
  emit('writer', 'user/message', { content: text('Call it Scout'), source: { kind: 'user' } })
  assert.equal((await questions()).writer, undefined)
  assert.deepEqual(rt.state.closedCards, { writer: { 'call-1': 'replied' } })
})

// The user's message already answered the card, so a later click on it is refused
// rather than sent as a second, contradicting answer (#2357).
test('answering a card after the user wrote in the chat is refused as stale and sends nothing', async (t) => {
  const { emit, ask, call, questions, followups, stop } = await start()
  t.after(stop)
  emit('writer', 'turn/start', { turn: 1 })
  emit('writer', 'user/message', { content: text('Help me name a Bot'), source: { kind: 'user' } })
  await ask('writer', 'call-1')
  const { id } = (await questions()).writer
  emit('writer', 'user/message', { content: text('Call it Scout'), source: { kind: 'user' } })
  const late = await call('answer-question', { sessionId: 'writer', questionId: id, answer: { selected: ['Lookout'] } })
  assert.equal(late.ok, false)
  assert.equal(late.error.code, 'bot/stale')
  assert.deepEqual(followups, [])
  assert.deepEqual(rt.state.closedCards, { writer: { 'call-1': 'replied' } })
})

test('a card asked over one still open closes the earlier card instead of dropping it (#2172)', async (t) => {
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
  assert.equal((await questions()).writer.callId, 'call-2')
  assert.deepEqual(rt.state.closedCards, { writer: { 'call-1': 'dismissed' } })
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
  assert.equal((await questions()).writer.callId, 'call-3')
})

test('a card carried from an earlier segment closes as dismissed even when the new card reuses the same callId', async (t) => {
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
  assert.equal((await questions()).writer.callSessionId, undefined)
  assert.deepEqual(rt.state.closedCards, { 'writer-old': { 'call-dup': 'dismissed' } })

  // Same-segment same-callId re-entry must NOT mark itself dismissed.
  await ask('writer', 'call-dup')
  assert.equal(rt.state.closedCards.writer, undefined)
})

test('answering a question with sessions.flush() === false restores the open card and skips resolution', async (t) => {
  const { home, emit, ask, call, questions, followups, followupOptions, setFlushResult, stop } = await start()
  t.after(stop)
  emit('writer', 'turn/start', { turn: 1 })
  emit('writer', 'user/message', { content: text('Help me name a Bot'), source: { kind: 'user' } })
  await ask('writer', 'call-1')
  const asked = (await questions()).writer

  setFlushResult(false)
  const failed = await call('answer-question', { sessionId: 'writer', questionId: asked.id, answer: { selected: ['Lookout'] } })
  assert.equal(failed.ok, false)
  assert.match(failed.error.message, /flush/i)
  assert.equal(followups.length, 1, 'answer reply was enqueued before flush returned false')
  assert.equal((await questions()).writer.id, asked.id, 'failed flush must restore the open question card')
  const saved = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(saved.questions.writer.id, asked.id, 'failed flush must not save the question as resolved')

  setFlushResult(undefined)
  const answered = await call('answer-question', { sessionId: 'writer', questionId: asked.id, answer: { selected: ['Lookout'] } })
  assert.equal(answered.ok, true)
  assert.equal((await questions()).writer, undefined)
  assert.equal(followups.length, 2)
  assert.deepEqual(followupOptions.map(options => options?.idempotencyKey), [
    `card:question:writer:${asked.id}`,
    `card:question:writer:${asked.id}`,
  ], 'the initial attempt and the retry share the deterministic card idempotency key')
})

test('IM question flush failure keeps the claim without saving or settling until user/message confirms', async (t) => {
  const { home, emit, ask, followups, followupOptions, setFlushResult, stop } = await start()
  t.after(stop)
  emit('writer', 'turn/start', { turn: 1 })
  emit('writer', 'user/message', { content: text('Help me name a Bot'), source: { kind: 'user' } })
  await ask('writer', 'call-1')
  const asked = rt.state.questions.writer
  assert.ok(asked)
  const requestId = `im:telegram:c1:action:bot1:act-q-${asked.id}`
  const resolvedWaits = []
  const questionWait = {
    waitId: 'wt-im-question',
    workId: 'fg-writer',
    kind: 'user_question',
    status: 'open',
    targetId: `question:${asked.id}`,
    required: true,
  }
  const previousExistingCoordDb = rt.existingCoordDb
  rt.existingCoordDb = () => ({
    readonly: false,
    isClosed: () => false,
    findUserQuestionWaitsByCard: ({ cardId }) => (cardId === asked.id && questionWait.status === 'open' ? [questionWait] : []),
    getWork: workId => (workId === questionWait.workId ? { workId: questionWait.workId, kind: 'foreground', status: 'waiting' } : undefined),
    getForegroundWork: () => undefined,
    transaction: fn => fn(),
    resolveWait: ({ waitId, status, resolution }) => {
      resolvedWaits.push({ waitId, status, resolution })
      questionWait.status = status
    },
    listWaits: () => [],
    listInbox: () => [],
  })
  t.after(() => { rt.existingCoordDb = previousExistingCoordDb })

  setFlushResult(false)
  const originalSave = rt.save
  let saveCalls = 0
  rt.save = async () => {
    saveCalls += 1
    throw new Error('simulated save failure while the session flush is false')
  }
  let failure
  try {
    failure = await rt.answerQuestion('writer', asked.id, { selected: ['Lookout'] }, requestId).then(() => null, error => error)
  } finally {
    rt.save = originalSave
  }
  assert.equal(failure?.code, 'session/flush-failed')
  assert.equal(failure?.durable, false, 'a failing save must not mask durable: false')
  assert.equal(saveCalls, 0, 'the failed flush catch must not save the card deletion')
  assert.equal(rt.state.questions.writer, undefined, 'the in-memory claim is kept while the flush is unconfirmed')
  assert.equal(followups.length, 1)
  assert.deepEqual(followupOptions.map(options => options?.idempotencyKey), [requestId])
  const onDisk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(onDisk.questions.writer.id, asked.id, 'state.json keeps the open card for crash recovery')
  assert.equal(resolvedWaits.length, 0, 'the user_question wait stays open until confirmation')
  assert.equal(questionWait.status, 'open')

  let confirmedSave
  const confirmedSaved = new Promise((resolve, reject) => { confirmedSave = { resolve, reject } })
  const savedBeforeConfirm = rt.save
  rt.save = async (...args) => {
    try {
      const result = await savedBeforeConfirm.apply(rt, args)
      confirmedSave.resolve()
      return result
    } catch (error) {
      confirmedSave.reject(error)
      throw error
    }
  }
  t.after(() => { rt.save = savedBeforeConfirm })
  setFlushResult(true)
  emit('writer', 'user/message', { content: text('Lookout'), source: { kind: 'user', rpcId: requestId } })
  await confirmedSaved
  assert.equal(questionWait.status, 'resolved', 'the observed user/message settles the pending wait')
  assert.deepEqual(resolvedWaits.map(item => item.waitId), ['wt-im-question'])
  const savedAfterConfirm = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(savedAfterConfirm.questions.writer, undefined, 'the confirmed IM answer persists the card deletion')
})

test('IM question confirmation waits for sessions.flush recovery before settling or saving', async (t) => {
  const { home, emit, ask, setFlushResult, stop } = await start()
  t.after(stop)
  emit('writer', 'turn/start', { turn: 1 })
  emit('writer', 'user/message', { content: text('Help me name a Bot'), source: { kind: 'user' } })
  await ask('writer', 'call-1')
  const asked = rt.state.questions.writer
  const requestId = `im:telegram:c1:action:bot1:act-q-recover-${asked.id}`
  const { wait, resolvedWaits, db } = fakeQuestionWait(asked.id, 'wt-im-recover')
  const previousExistingCoordDb = rt.existingCoordDb
  rt.existingCoordDb = db
  t.after(() => { rt.existingCoordDb = previousExistingCoordDb })
  setFlushResult(false)
  await assert.rejects(
    () => rt.answerQuestion('writer', asked.id, { selected: ['Lookout'] }, requestId),
    error => error?.code === 'session/flush-failed',
  )

  const originalSave = rt.save
  let saveCalls = 0
  let allowSave = false
  let resolveSaved
  const saved = new Promise(resolve => { resolveSaved = resolve })
  rt.save = async (...args) => {
    saveCalls += 1
    if (!allowSave) throw new Error('save must not run before flush recovers')
    const result = await originalSave.apply(rt, args)
    resolveSaved(result)
    return result
  }
  t.after(() => { rt.save = originalSave })

  emit('writer', 'user/message', { content: text('Lookout'), source: { kind: 'user', rpcId: requestId } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(saveCalls, 0, 'a still-failing flush must not save the card deletion')
  assert.equal(wait.status, 'open', 'the wait stays open while flush still returns false')
  assert.equal(resolvedWaits.length, 0)
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer.id, asked.id)

  setFlushResult(true)
  allowSave = true
  emit('writer', 'user/message', { content: text('Lookout'), source: { kind: 'user', rpcId: requestId } })
  await saved
  assert.equal(wait.status, 'resolved', 'a later confirmed flush settles the wait')
  assert.deepEqual(resolvedWaits.map(item => item.waitId), ['wt-im-recover'])
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer, undefined)
})

test('IM card confirmation matches a successor part session of the same Bot', async (t) => {
  const { home, emit, ask, setFlushResult, stop } = await start()
  t.after(stop)
  emit('writer', 'turn/start', { turn: 1 })
  emit('writer', 'user/message', { content: text('Help me name a Bot'), source: { kind: 'user' } })
  await ask('writer', 'call-1')
  const asked = rt.state.questions.writer
  const requestId = `im:telegram:c1:action:bot1:act-q-part-${asked.id}`
  const { wait, resolvedWaits, db } = fakeQuestionWait(asked.id, 'wt-im-part')
  const previousExistingCoordDb = rt.existingCoordDb
  rt.existingCoordDb = db
  t.after(() => { rt.existingCoordDb = previousExistingCoordDb })
  setFlushResult(false)
  await assert.rejects(
    () => rt.answerQuestion('writer', asked.id, { selected: ['Lookout'] }, requestId),
    error => error?.code === 'session/flush-failed',
  )

  const previousOwner = rt.chatOwners.get('writer')
  rt.chatOwners.delete('writer')
  rt.pastOwners.set('writer', { botId: 'writer' })
  rt.chatOwners.set('writer-next', 'writer')
  t.after(() => {
    rt.chatOwners.delete('writer-next')
    rt.pastOwners.delete('writer')
    if (previousOwner !== undefined) rt.chatOwners.set('writer', previousOwner)
  })

  emit('chief', 'user/message', { content: text('other'), source: { kind: 'user', rpcId: requestId } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(wait.status, 'open', 'another Bot session must not settle the claim')

  const originalSave = rt.save
  let resolveSaved
  const saved = new Promise(resolve => { resolveSaved = resolve })
  rt.save = async (...args) => {
    const result = await originalSave.apply(rt, args)
    resolveSaved(result)
    return result
  }
  t.after(() => { rt.save = originalSave })
  setFlushResult(true)
  emit('writer-next', 'user/message', { content: text('Lookout'), source: { kind: 'user', rpcId: requestId } })
  await saved
  assert.equal(wait.status, 'resolved', 'the successor part session settles the pending claim')
  assert.deepEqual(resolvedWaits.map(item => item.waitId), ['wt-im-part'])
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer, undefined)
})

test('IM card claim observed during flush-failed window settles once on subsequent turn/end without IM redelivery', async (t) => {
  const { home, emit, ask, setFlushResult, stop } = await start()
  t.after(stop)
  emit('writer', 'turn/start', { turn: 1 })
  emit('writer', 'user/message', { content: text('Help me name a Bot'), source: { kind: 'user' } })
  await ask('writer', 'call-1')
  const asked = rt.state.questions.writer
  const requestId = `im:telegram:c1:action:bot1:act-q-turnend-${asked.id}`
  const { wait, resolvedWaits, db } = fakeQuestionWait(asked.id, 'wt-im-turnend')
  const previousExistingCoordDb = rt.existingCoordDb
  rt.existingCoordDb = db
  t.after(() => { rt.existingCoordDb = previousExistingCoordDb })

  setFlushResult(false)
  await assert.rejects(
    () => rt.answerQuestion('writer', asked.id, { selected: ['Lookout'] }, requestId),
    error => error?.code === 'session/flush-failed',
  )

  const originalSave = rt.save
  let saveCalls = 0
  let resolveSaved
  let settledSavePromise
  const armSettledSave = () => {
    settledSavePromise = new Promise(resolve => { resolveSaved = resolve })
  }
  rt.save = async (...args) => {
    saveCalls += 1
    const result = await originalSave.apply(rt, args)
    if (wait.status === 'resolved' && resolveSaved !== undefined) {
      const done = resolveSaved
      resolveSaved = undefined
      done(result)
    }
    return result
  }
  t.after(() => { rt.save = originalSave })

  // user/message fires while flush() is still failing: must neither save nor settle.
  emit('writer', 'user/message', { content: text('Lookout'), source: { kind: 'user', rpcId: requestId } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(saveCalls, 0, 'still-failing flush must not trigger rt.save on user/message')

  // turn/end fires while flush() throws and while flush() returns false: even though
  // unrelated turn/end handlers (e.g. initiative) invoke rt.save(), the unconfirmed card
  // must stay preserved in state.json on disk and the wait must stay open.
  const originalFlush = rt.ctx.sessions.flush
  rt.ctx.sessions.flush = async () => { throw new Error('transient flush I/O error') }
  emit('writer', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await new Promise(resolve => setImmediate(resolve))
  rt.ctx.sessions.flush = originalFlush
  emit('writer', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await originalSave.call(rt)
  assert.equal(wait.status, 'open', 'still-failing or throwing flush must not settle wait')
  assert.equal(resolvedWaits.length, 0)
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer?.id, asked.id,
    'unrelated rt.save() while flush is still failing must preserve the unconfirmed card in state.json')

  // Flush recovers; an unrelated Bot turn/end must not settle writer's claim.
  setFlushResult(true)
  emit('chief', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await originalSave.call(rt)
  assert.equal(wait.status, 'open', 'an unrelated Bot session event must not settle writer claim')
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer?.id, asked.id)

  // A subsequent turn/end on the observed session settles the claim without IM redelivery.
  armSettledSave()
  emit('writer', 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  await Promise.race([
    settledSavePromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timed out waiting for turn/end settlement save')), 5000)),
  ])
  await originalSave.call(rt)
  assert.equal(wait.status, 'resolved', 'subsequent turn/end settles the observed pending claim')
  assert.deepEqual(resolvedWaits.map(item => item.waitId), ['wt-im-turnend'])
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer, undefined,
    'once confirmed, state.json durably drops the answered question card')

  // Further events and explicit confirmImCardClaim calls must be idempotent no-ops.
  const savesBeforeRepeat = saveCalls
  assert.equal(await rt.confirmImCardClaim?.(requestId, { sessionId: 'writer' }), undefined)
  assert.equal(saveCalls, savesBeforeRepeat, 'explicit confirmImCardClaim after settlement must not call rt.save again')
  emit('writer', 'turn/end', { turn: 4, reason: { kind: 'completed' } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(resolvedWaits.length, 1, 'resolveUserQuestionWait must execute at most once')
})

test('IM observed pending claim survives 100+ newer unobserved claims and handles concurrent flush recheck', async (t) => {
  const { home, emit, ask, setFlushResult, stop } = await start()
  t.after(stop)
  emit('writer', 'turn/start', { turn: 1 })
  emit('writer', 'user/message', { content: text('Help me name a Bot'), source: { kind: 'user' } })
  await ask('writer', 'call-1')
  const asked = rt.state.questions.writer
  const observedReqId = `im:telegram:c1:action:bot1:act-q-lru-${asked.id}`
  const { wait, resolvedWaits, db } = fakeQuestionWait(asked.id, 'wt-im-lru')
  const previousExistingCoordDb = rt.existingCoordDb
  rt.existingCoordDb = db
  t.after(() => { rt.existingCoordDb = previousExistingCoordDb })

  setFlushResult(false)
  await assert.rejects(
    () => rt.answerQuestion('writer', asked.id, { selected: ['Lookout'] }, observedReqId),
    error => error?.code === 'session/flush-failed',
  )
  // Observe user/message while flush() still returns false.
  emit('writer', 'user/message', { content: text('Lookout'), source: { kind: 'user', rpcId: observedReqId } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(wait.status, 'open')

  // Register 105 newer unobserved IM claims on another session so naive FIFO/LRU would evict the observed claim.
  for (let i = 0; i < 105; i += 1) {
    rt.state.questions.chief = {
      id: `q-flood-${i}`,
      callId: `call-flood-${i}`,
      question: 'Flood?',
      options: [{ label: 'Yes' }],
      askedAt: i + 1,
    }
    await assert.rejects(
      () => rt.answerQuestion('chief', `q-flood-${i}`, { selected: ['Yes'] }, `im:telegram:c1:action:bot1:flood-${i}`),
      error => error?.code === 'session/flush-failed',
    )
  }

  // Test concurrent flush recheck: first flush in flight resolves false AFTER flush recovers,
  // while confirmImCardClaim arrives mid-flight and triggers the recheck pass.
  let flushCalls = 0
  let releaseFirstFlush
  const firstFlushEntered = new Promise(resolve => { releaseFirstFlush = resolve })
  let finishFirstFlush
  const firstFlushGate = new Promise(resolve => { finishFirstFlush = resolve })
  const originalFlush = rt.ctx.sessions.flush
  rt.ctx.sessions.flush = async () => {
    flushCalls += 1
    if (flushCalls === 1) {
      releaseFirstFlush()
      return firstFlushGate
    }
    return true
  }
  t.after(() => { rt.ctx.sessions.flush = originalFlush })

  emit('writer', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await Promise.race([
    firstFlushEntered,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timed out waiting for turn/end flush retry')), 5000)),
  ])
  const confirmPromise = rt.confirmImCardClaim(observedReqId, { sessionId: 'writer' })
  finishFirstFlush(false)
  const confirmed = await confirmPromise
  assert.equal(confirmed, true, 'recheck pass must confirm and settle the surviving observed claim')
  assert.equal(flushCalls, 2, 'initial stale flush returned false, then bounded recheck ran once and succeeded')
  assert.equal(wait.status, 'resolved', 'observed claim must survive 105 unobserved claims and settle wait once')
  assert.deepEqual(resolvedWaits.map(item => item.waitId), ['wt-im-lru'])
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer, undefined)
})
