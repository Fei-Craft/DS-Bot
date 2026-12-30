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
  const sessionMap = new Map()
  const sessionOf = (sessionId) => {
    if (!sessionMap.has(sessionId)) {
      const events = []
      sessionMap.set(sessionId, { id: sessionId, events, snapshotEvents() { return [...events] } })
    }
    return sessionMap.get(sessionId)
  }
  let flushResult
  Object.assign(ctx, {
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {} },
    sessionController: {
      create: async () => ({ sessionId: 's1' }),
      resolveAgent: async sessionId => ({
        agent: {
          session: sessionOf(sessionId),
          followup: (message, options) => {
            followups.push(message)
            followupOptions.push(options)
            sessionOf(sessionId).events.push({
              type: 'agent/inbox/spliced',
              data: {
                target: 'next-turn',
                start: 0,
                removedCount: 0,
                inserted: [{
                  id: options?.idempotencyKey ?? message.id,
                  content: message.content,
                  source: message.source ?? {},
                }],
              },
            })
          },
        },
      }),
      selectModel: async () => {},
    },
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
    home, emit, ask, call, questions, followups, followupOptions, sessionOf,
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

test('IM card confirmation never flushes or settles from another session of the same Bot', async (t) => {
  const { home, emit, ask, stop } = await start()
  t.after(stop)
  emit('writer', 'turn/start', { turn: 1 })
  emit('writer', 'user/message', { content: text('Help me name a Bot'), source: { kind: 'user' } })
  await ask('writer', 'call-1')
  const asked = rt.state.questions.writer
  const requestId = `im:telegram:c1:action:bot1:act-q-cross-${asked.id}`
  const { wait, resolvedWaits, db } = fakeQuestionWait(asked.id, 'wt-im-cross')
  const previousExistingCoordDb = rt.existingCoordDb
  rt.existingCoordDb = db
  t.after(() => { rt.existingCoordDb = previousExistingCoordDb })

  // Register a group member session, a worker session, and a task session for the same Bot.
  rt.state.rooms.room1 = { id: 'room1', name: 'Ops', members: ['writer'], sessions: { writer: 'grp-writer' }, log: [], seq: 0 }
  rt.groupOwners.set('grp-writer', { botId: 'writer', roomId: 'room1' })
  rt.workerOwners.set('wrk-writer', { botId: 'writer' })
  rt.chatOwners.set('tsk-writer', 'writer')
  rt.taskOwners.set('tsk-writer', { botId: 'writer', taskId: 't1' })
  t.after(() => {
    rt.groupOwners.delete('grp-writer')
    rt.workerOwners.delete('wrk-writer')
    rt.chatOwners.delete('tsk-writer')
    rt.taskOwners.delete('tsk-writer')
    delete rt.state.rooms.room1
  })

  const flushedIds = []
  let failWriterFlush = true
  const originalFlush = rt.ctx.sessions.flush
  rt.ctx.sessions.flush = async (session) => {
    const sid = typeof session === 'string' ? session : session?.id
    flushedIds.push(sid)
    return sid === 'writer' ? !failWriterFlush : true
  }
  t.after(() => { rt.ctx.sessions.flush = originalFlush })

  await assert.rejects(
    () => rt.answerQuestion('writer', asked.id, { selected: ['Lookout'] }, requestId),
    error => error?.code === 'session/flush-failed',
  )
  assert.deepEqual(flushedIds, ['writer'])

  // Pre-observed: same-Bot group/worker/task sessions must never match or flush.
  for (const otherSid of ['grp-writer', 'wrk-writer', 'tsk-writer']) {
    emit(otherSid, 'user/message', { content: text('Lookout'), source: { kind: 'user', rpcId: requestId } })
  }
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(wait.status, 'open', 'non-DM sessions of the same Bot must not observe or settle DM claim')
  assert.deepEqual(flushedIds, ['writer'])

  // Observe user/message on the actual DM session while its flush still fails.
  emit('writer', 'user/message', { content: text('Lookout'), source: { kind: 'user', rpcId: requestId } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(wait.status, 'open')
  assert.deepEqual(flushedIds, ['writer', 'writer'])

  // Even after DM rotates to a newer part, once observed on `writer`, events on
  // group/worker/task/newer-part must NOT flush those sessions or settle `writer`.
  const prevOwner = rt.chatOwners.get('writer')
  rt.chatOwners.delete('writer')
  rt.pastOwners.set('writer', { botId: 'writer' })
  rt.chatOwners.set('writer-next', 'writer')
  t.after(() => {
    rt.chatOwners.delete('writer-next')
    rt.pastOwners.delete('writer')
    if (prevOwner !== undefined) rt.chatOwners.set('writer', prevOwner)
  })
  for (const otherSid of ['grp-writer', 'wrk-writer', 'tsk-writer', 'writer-next']) {
    emit(otherSid, 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  }
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(wait.status, 'open', 'events on other sessions must not flush them or settle observed writer claim')
  assert.ok(flushedIds.every(id => id === 'writer'), `expected only writer flushes, got ${JSON.stringify(flushedIds)}`)

  // Explicit confirmImCardClaim passed a wrong session must still flush `writer`, never `grp-writer`.
  const wrongConfirm = await rt.confirmImCardClaim(requestId, { session: { id: 'grp-writer' }, sessionId: 'grp-writer' })
  assert.equal(wrongConfirm, false)
  assert.equal(wait.status, 'open')
  assert.ok(flushedIds.every(id => id === 'writer'), `wrong session arg must not be flushed: ${JSON.stringify(flushedIds)}`)

  // Once `writer`'s own flush recovers, `writer`'s turn/end settles the claim.
  failWriterFlush = false
  emit('writer', 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(wait.status, 'resolved')
  assert.deepEqual(resolvedWaits.map(item => item.waitId), ['wt-im-cross'])
  await rt.save()
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer, undefined)
})

test('concurrent rt.save() while IM answerQuestion is awaiting flush preserves card on disk and drops it on success', async (t) => {
  const { home, emit, ask, stop } = await start()
  t.after(stop)
  emit('writer', 'turn/start', { turn: 1 })
  emit('writer', 'user/message', { content: text('Help me name a Bot'), source: { kind: 'user' } })
  await ask('writer', 'call-1')
  const asked = rt.state.questions.writer
  const requestId = `im:telegram:c1:action:bot1:act-q-inflight-${asked.id}`

  // 1) Failure before agent.followup restores card and forgets the in-flight claim.
  const originalEnsure = rt.ensureCapabilities
  rt.ensureCapabilities = async () => { throw new Error('capabilities boom') }
  await assert.rejects(
    () => rt.answerQuestion('writer', asked.id, { selected: ['Lookout'] }, requestId),
    /capabilities boom/,
  )
  rt.ensureCapabilities = originalEnsure
  assert.equal(rt.state.questions.writer?.id, asked.id)
  assert.equal(await rt.confirmImCardClaim(requestId, { sessionId: 'writer' }), undefined,
    'rolled-back claim must not linger in pendingImCardClaims')

  // 2) Concurrent rt.save() while flushReplySession is still pending keeps the card in state.json.
  let flushEntered
  const entered = new Promise(resolve => { flushEntered = resolve })
  let finishFlush
  const flushGate = new Promise(resolve => { finishFlush = resolve })
  const originalFlush = rt.ctx.sessions.flush
  rt.ctx.sessions.flush = async () => {
    flushEntered()
    return flushGate
  }
  t.after(() => { rt.ctx.sessions.flush = originalFlush })

  const pendingAnswer = rt.answerQuestion('writer', asked.id, { selected: ['Lookout'] }, requestId)
  await entered
  assert.equal(rt.state.questions.writer, undefined, 'card is claimed in memory while flush is pending')
  await rt.save()
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer?.id, asked.id,
    'concurrent rt.save() before flush resolves must preserve the unconfirmed question on disk')

  finishFlush(true)
  assert.equal(await pendingAnswer, true)
  assert.equal(await rt.confirmImCardClaim(requestId, { sessionId: 'writer' }), undefined)
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer, undefined,
    'successful answerQuestion must clear the claim before rt.save() so state.json drops the card')
})

test('IM card claims enforce room liveness, missing flush fail-closed, and sessionId/cardId scoping on card close', async (t) => {
  const { home, emit, ask, setFlushResult, stop } = await start()
  t.after(stop)

  // P2-3: deleted room drops group-member card snapshot even while Bot still exists.
  rt.state.rooms.roomDel = { id: 'roomDel', name: 'Temp', members: ['writer'], sessions: { writer: 'grp-del' }, log: [], seq: 0 }
  rt.state.questions['grp-del'] = { id: 'q-grp-del', callId: 'c-grp', question: 'Group Q?', options: [{ label: 'Yes' }], askedAt: 1 }
  await rt.save()
  rt.groupOwners.set('grp-del', { botId: 'writer', roomId: 'roomDel' })
  setFlushResult(false)
  const grpReqId = 'im:telegram:c1:action:bot1:act-grp-del'
  await assert.rejects(
    () => rt.answerQuestion('grp-del', 'q-grp-del', { selected: ['Yes'] }, grpReqId),
    error => error?.code === 'session/flush-failed',
  )
  await rt.save()
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions['grp-del']?.id, 'q-grp-del',
    'live room keeps unconfirmed group-member question in serialized state.json')
  delete rt.state.rooms.roomDel
  await rt.save()
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions['grp-del'], undefined,
    'deleted room must stop unconfirmed card snapshot provider from resurrecting group-member card')

  // P2-4 & P2-5: missing ctx.sessions.flush fails closed; offCardClosed requires matching sessionId & non-empty card.id.
  emit('writer', 'turn/start', { turn: 1 })
  emit('writer', 'user/message', { content: text('Help me name a Bot'), source: { kind: 'user' } })
  await ask('writer', 'call-1')
  const asked = rt.state.questions.writer
  const reqId = `im:telegram:c1:action:bot1:act-p2-${asked.id}`
  const { wait, resolvedWaits, db } = fakeQuestionWait(asked.id, 'wt-im-p2')
  const previousExistingCoordDb = rt.existingCoordDb
  rt.existingCoordDb = db
  t.after(() => { rt.existingCoordDb = previousExistingCoordDb })

  setFlushResult(false)
  await assert.rejects(
    () => rt.answerQuestion('writer', asked.id, { selected: ['Lookout'] }, reqId),
    error => error?.code === 'session/flush-failed',
  )

  // P2-4: missing flush function must NOT confirm durability.
  const savedFlush = rt.ctx.sessions.flush
  rt.ctx.sessions.flush = undefined
  try {
    const confirmedWithoutFlush = await rt.confirmImCardClaim(reqId, { sessionId: 'writer' })
    assert.equal(confirmedWithoutFlush, false, 'missing ctx.sessions.flush must return false without settling')
    assert.equal(wait.status, 'open')
    assert.equal(resolvedWaits.length, 0)
  } finally {
    rt.ctx.sessions.flush = savedFlush
  }
  setFlushResult(true)
  assert.equal(await rt.confirmImCardClaim(reqId, { sessionId: 'writer' }), true)
  assert.equal(wait.status, 'resolved')
  assert.deepEqual(resolvedWaits.map(item => item.waitId), ['wt-im-p2'])

  // P2-5: offCardClosed requires matching sessionId and non-empty card.id.
  await ask('writer', 'call-p2-5')
  const scoped = rt.state.questions.writer
  const scopedReqId = `im:telegram:c1:action:bot1:act-p2-scope-${scoped.id}`
  setFlushResult(false)
  await assert.rejects(
    () => rt.answerQuestion('writer', scoped.id, { selected: ['Lookout'] }, scopedReqId),
    error => error?.code === 'session/flush-failed',
  )
  rt.closeCard('chief', { id: scoped.id, callId: 'c-other' }, 'dismissed')
  rt.closeCard('writer', { id: '', callId: 'c-empty' }, 'dismissed')
  rt.closeCard('writer', { callId: 'c-missing' }, 'dismissed')
  await rt.save()
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer?.id, scoped.id,
    'mismatched sessionId or empty card.id close must not drop writer pending claim')
  setFlushResult(true)
  assert.equal(await rt.confirmImCardClaim(scopedReqId, { sessionId: 'writer' }), true,
    'claim must still exist and settle after unrelated closeCard calls')
  await rt.save()
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer, undefined)

  // Matching sessionId + non-empty card.id closeCard DOES clear the pending claim.
  await ask('writer', 'call-p2-5-match')
  const matched = rt.state.questions.writer
  const matchedReqId = `im:telegram:c1:action:bot1:act-p2-match-${matched.id}`
  setFlushResult(false)
  await assert.rejects(
    () => rt.answerQuestion('writer', matched.id, { selected: ['Lookout'] }, matchedReqId),
    error => error?.code === 'session/flush-failed',
  )
  rt.closeCard('writer', { id: matched.id, callId: matched.callId }, 'dismissed')
  await rt.save()
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer, undefined)
  setFlushResult(true)
  assert.equal(await rt.confirmImCardClaim(matchedReqId, { sessionId: 'writer' }), undefined)
})

test('non-deterministic IM requestId without :action: restores question on flush failure without registering a claim', async (t) => {
  const { home, emit, ask, setFlushResult, stop } = await start()
  t.after(stop)
  emit('writer', 'turn/start', { turn: 1 })
  emit('writer', 'user/message', { content: text('Help me name a Bot'), source: { kind: 'user' } })
  await ask('writer', 'call-1')
  const asked = rt.state.questions.writer
  const randomRequestId = 'im:telegram:550e8400-e29b-41d4-a716-446655440000'

  setFlushResult(false)
  await assert.rejects(
    () => rt.answerQuestion('writer', asked.id, { selected: ['Lookout'] }, randomRequestId),
    error => error?.code === 'session/flush-failed' && error?.durable === false,
  )
  assert.equal(rt.state.questions.writer?.id, asked.id, 'non-deterministic IM request must restore state.questions')
  setFlushResult(true)
  assert.equal(await rt.confirmImCardClaim(randomRequestId, { sessionId: 'writer' }), undefined,
    'non-deterministic IM request must not register in pendingImCardClaims')
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer?.id, asked.id)
})

test('answerQuestion skips duplicate resolveUserQuestionWait when imClaim is concurrently settled before flush returns', async (t) => {
  const { home, emit, ask, stop } = await start()
  t.after(stop)
  emit('writer', 'turn/start', { turn: 1 })
  emit('writer', 'user/message', { content: text('Help me name a Bot'), source: { kind: 'user' } })
  await ask('writer', 'call-1')
  const asked = rt.state.questions.writer
  const requestId = `im:telegram:c1:action:bot1:act-q-concurrent-settle-${asked.id}`

  let lookupCalls = 0
  const resolvedWaits = []
  const wait = { waitId: 'wt-q-conc', workId: 'fg-writer', kind: 'user_question', status: 'open', targetId: `question:${asked.id}`, required: true }
  const previousExistingCoordDb = rt.existingCoordDb
  rt.existingCoordDb = () => ({
    readonly: false,
    isClosed: () => false,
    findUserQuestionWaitsByCard: ({ cardId }) => {
      lookupCalls += 1
      return cardId === asked.id && wait.status === 'open' ? [wait] : []
    },
    getWork: id => (id === wait.workId ? { workId: id, kind: 'foreground', status: 'waiting' } : undefined),
    getForegroundWork: () => undefined,
    getWorkBySessionId: () => undefined,
    listWorks: () => [],
    peekReady: () => undefined,
    transaction: fn => fn(),
    resolveWait: ({ waitId, status, resolution }) => {
      resolvedWaits.push({ waitId, status, resolution })
      wait.status = status
    },
    listWaits: () => [],
    listInbox: () => [],
  })
  t.after(() => { rt.existingCoordDb = previousExistingCoordDb })

  let flushCalls = 0
  let releaseAnswerFlush
  const answerFlushEntered = new Promise(resolve => { releaseAnswerFlush = resolve })
  let finishAnswerFlush
  const answerFlushGate = new Promise(resolve => { finishAnswerFlush = resolve })
  const originalFlush = rt.ctx.sessions.flush
  rt.ctx.sessions.flush = async () => {
    flushCalls += 1
    if (flushCalls === 1) {
      releaseAnswerFlush()
      return answerFlushGate
    }
    return true
  }
  t.after(() => { rt.ctx.sessions.flush = originalFlush })

  const pendingAnswer = rt.answerQuestion('writer', asked.id, { selected: ['Lookout'] }, requestId)
  await answerFlushEntered
  // userQuestionReplySource called findUserQuestionWaitsByCard once before followup.
  const lookupsBeforeSettle = lookupCalls
  assert.equal(await rt.confirmImCardClaim(requestId, { sessionId: 'writer' }), true)
  assert.equal(wait.status, 'resolved')
  assert.equal(resolvedWaits.length, 1)
  const lookupsAfterConcurrentSettle = lookupCalls
  assert.equal(lookupsAfterConcurrentSettle, lookupsBeforeSettle + 1)

  finishAnswerFlush(true)
  assert.equal(await pendingAnswer, true)
  assert.equal(lookupCalls, lookupsAfterConcurrentSettle,
    'alreadySettled === true must skip calling settleQuestionWait / resolveUserQuestionWait a second time')
  assert.equal(resolvedWaits.length, 1)
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer, undefined)
})

test('same-run External API question answers use distinct per-card idempotencyKeys while keeping run-level source.rpcId', async (t) => {
  const { emit, ask, followups, followupOptions, stop } = await start()
  t.after(stop)
  emit('writer', 'turn/start', { turn: 1 })
  emit('writer', 'user/message', { content: text('Run two questions'), source: { kind: 'user' } })

  const runRpcId = 'api:key-1:run-42:q'
  await ask('writer', 'call-q1')
  const q1 = rt.state.questions.writer
  assert.ok(q1)
  assert.equal(await rt.answerQuestion('writer', q1.id, { selected: ['Lookout'] }, runRpcId), true)

  await ask('writer', 'call-q2')
  const q2 = rt.state.questions.writer
  assert.ok(q2 && q2.id !== q1.id)
  assert.equal(await rt.answerQuestion('writer', q2.id, { selected: ['Lookout'] }, runRpcId), true)

  assert.equal(followups.length, 2)
  assert.deepEqual(followupOptions.map(options => options?.idempotencyKey), [
    `card:question:writer:${q1.id}`,
    `card:question:writer:${q2.id}`,
  ], 'non-IM run-level requestId must use per-card idempotencyKey so Q1 and Q2 never collide')
  assert.deepEqual(followups.map(message => message.source?.rpcId), [runRpcId, runRpcId],
    'source.rpcId must continue preserving the caller-supplied run requestId')
})

test('removed group member does not resurrect deferred card snapshot in state.json while bot and room stay alive', async (t) => {
  const { home, setFlushResult, stop } = await start()
  t.after(stop)

  rt.state.rooms.roomKeep = { id: 'roomKeep', name: 'Active Room', members: ['writer'], sessions: { writer: 'grp-removed' }, log: [], seq: 0 }
  rt.state.questions['grp-removed'] = { id: 'q-grp-rem', callId: 'c-grp-rem', question: 'Still in group?', options: [{ label: 'Yes' }], askedAt: 1 }
  await rt.save()
  rt.groupOwners.set('grp-removed', { botId: 'writer', roomId: 'roomKeep' })

  setFlushResult(false)
  const grpReqId = 'im:telegram:c1:action:bot1:act-grp-removed'
  await assert.rejects(
    () => rt.answerQuestion('grp-removed', 'q-grp-rem', { selected: ['Yes'] }, grpReqId),
    error => error?.code === 'session/flush-failed',
  )
  await rt.save()
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions['grp-removed']?.id, 'q-grp-rem',
    'active group member preserves unconfirmed question snapshot on disk')

  // Remove the member from the room while BOTH the Bot (`writer`) and the room (`roomKeep`) remain alive.
  rt.state.rooms.roomKeep.members = []
  delete rt.state.rooms.roomKeep.sessions.writer
  rt.groupOwners.delete('grp-removed')
  assert.ok(rt.botOf('writer'), 'Bot remains alive')
  assert.ok(rt.roomOf('roomKeep'), 'Room remains alive')

  await rt.save()
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions['grp-removed'], undefined,
    'removed group member card must not be written back to state.json')
})

test('coordDirectContinuation question reply rejects durability on sessions.flush() === false for both Web/API and IM callers', async (t) => {
  const { home, emit, ask, followups, setFlushResult, stop } = await start()
  t.after(stop)
  emit('writer', 'turn/start', { turn: 1 })
  emit('writer', 'user/message', { content: text('Delegated work'), source: { kind: 'user' } })

  // 1) Web/API caller on a waiting delegated task work (coordDirectContinuation: true).
  await ask('writer', 'call-direct-web')
  const askedWeb = rt.state.questions.writer
  const { work: webWork } = rt.coordDb.createWork({ botId: 'writer', kind: 'task', sessionId: 'writer', priority: 'interactive' })
  rt.coordDb.parkWaiting(webWork.workId)
  rt.coordDb.addWait({ workId: webWork.workId, kind: 'user_question', targetId: `question:${askedWeb.id}`, required: true })

  setFlushResult(false)
  await assert.rejects(
    () => rt.answerQuestion('writer', askedWeb.id, { selected: ['Lookout'] }),
    error => error?.code === 'session/flush-failed' && error?.delivered === true && error?.durable === false,
  )
  assert.equal(rt.state.questions.writer?.id, askedWeb.id, 'Web/API direct continuation must restore open question on flush === false')
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer?.id, askedWeb.id)
  assert.equal(rt.coordDb.listWaits({ workId: webWork.workId, status: 'open' }).length, 1, 'wait stays open on flush === false')
  assert.equal(followups.length, 1)

  // Retrying while flush is STILL false must continue rejecting instead of succeeding on alreadyEnqueued.
  await assert.rejects(
    () => rt.answerQuestion('writer', askedWeb.id, { selected: ['Lookout'] }),
    error => error?.code === 'session/flush-failed' && error?.durable === false,
  )
  assert.equal(rt.state.questions.writer?.id, askedWeb.id)
  assert.equal(rt.coordDb.listWaits({ workId: webWork.workId, status: 'open' }).length, 1)
  assert.equal(followups.length, 1, 'retry reuses the already-enqueued continuation without duplicating followup')

  // Once flush recovers, retry succeeds cleanly without duplicating followup.
  setFlushResult(true)
  assert.equal(await rt.answerQuestion('writer', askedWeb.id, { selected: ['Lookout'] }), true)
  assert.equal(rt.state.questions.writer, undefined)
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer, undefined)
  assert.equal(rt.coordDb.listWaits({ workId: webWork.workId, status: 'open' }).length, 0)
  assert.equal(followups.length, 1)

  // 2) Deterministic IM action on a waiting delegated task work keeps deferred claim & disk snapshot.
  emit('chief', 'turn/start', { turn: 1 })
  emit('chief', 'user/message', { content: text('Delegated IM work'), source: { kind: 'user' } })
  await ask('chief', 'call-direct-im')
  const askedIm = rt.state.questions.chief
  const { work: imWork } = rt.coordDb.createWork({ botId: 'chief', kind: 'task', sessionId: 'chief', priority: 'interactive' })
  rt.coordDb.parkWaiting(imWork.workId)
  rt.coordDb.addWait({ workId: imWork.workId, kind: 'user_question', targetId: `question:${askedIm.id}`, required: true })
  const imReqId = `im:telegram:c1:action:bot1:act-direct-im-${askedIm.id}`

  setFlushResult(false)
  await assert.rejects(
    () => rt.answerQuestion('chief', askedIm.id, { selected: ['Lookout'] }, imReqId),
    error => error?.code === 'session/flush-failed' && error?.delivered === true && error?.durable === false,
  )
  assert.equal(rt.state.questions.chief, undefined, 'deterministic IM direct continuation keeps memory claim')
  assert.equal(rt.matchesPendingImCardClaim(imReqId, 'question', askedIm.id), true)
  await rt.save()
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.chief?.id, askedIm.id,
    'state.json preserves unconfirmed IM card snapshot during direct continuation flush failure')
  assert.equal(rt.coordDb.listWaits({ workId: imWork.workId, status: 'open' }).length, 1)

  setFlushResult(true)
  assert.equal(await rt.confirmImCardClaim(imReqId, { sessionId: 'chief', alreadyDurable: true }), true)
  assert.equal(rt.coordDb.listWaits({ workId: imWork.workId, status: 'open' }).length, 0)
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.chief, undefined)
})

test('flushReplySession normalizes thrown flush errors and confirmImCardClaim never passes string sessionId to sessions.flush()', async (t) => {
  const { home, emit, ask, stop } = await start()
  t.after(stop)
  emit('writer', 'turn/start', { turn: 1 })
  emit('writer', 'user/message', { content: text('Flush throw & cold settle'), source: { kind: 'user' } })

  // 1) Throwing ctx.sessions.flush() after agent.followup normalizes to session/flush-failed (durable: false).
  await ask('writer', 'call-flush-throw')
  const asked = rt.state.questions.writer
  const imReqId = `im:telegram:c1:action:bot1:act-throw-${asked.id}`
  const { wait, resolvedWaits, db } = fakeQuestionWait(asked.id, 'wt-flush-throw')
  const prevExisting = rt.existingCoordDb
  rt.existingCoordDb = db
  t.after(() => { rt.existingCoordDb = prevExisting })

  const flushArgs = []
  const origFlush = rt.ctx.sessions.flush
  let flushMode = 'throw'
  rt.ctx.sessions.flush = async (arg) => {
    flushArgs.push(arg)
    if (flushMode === 'throw') throw new Error('disk io timeout')
    return true
  }
  t.after(() => { rt.ctx.sessions.flush = origFlush })

  await assert.rejects(
    () => rt.answerQuestion('writer', asked.id, { selected: ['Lookout'] }, imReqId),
    error => error?.code === 'session/flush-failed'
      && error?.delivered === true
      && error?.durable === false
      && error?.sessionId === 'writer'
      && error?.cause?.message === 'disk io timeout',
  )
  assert.equal(rt.state.questions.writer, undefined, 'IM claim stays removed in memory on thrown flush')
  assert.equal(wait.status, 'open')
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer?.id, asked.id)

  // 2) Simulate retired/evicted part: no live Session object exists for the observed rotated sessionId.
  // confirmImCardClaim must NEVER pass a raw string sessionId to ctx.sessions.flush(), and settles
  // cleanly once called with alreadyDurable: true (as IM confirmDurableCardClaim does).
  rt.chatOwners.set('writer-retired', 'writer')
  emit('writer-retired', 'user/message', { content: text('Lookout'), source: { kind: 'user', rpcId: imReqId } })
  // Replace observedSession with a cold scenario by emitting string session id on a fresh claim.
  flushMode = 'ok'
  assert.equal(await rt.confirmImCardClaim(imReqId, { sessionId: 'writer-retired', alreadyDurable: true }), true)
  assert.equal(wait.status, 'resolved')
  assert.deepEqual(resolvedWaits.map(item => item.waitId), ['wt-flush-throw'])
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer, undefined)

  // Explicit no-live-Session claim: resolveAgent returns session: null so claim.session is undefined,
  // and ctx.sessions.get is absent; confirmImCardClaim(alreadyDurable: false) returns false without
  // passing any string to flush, while alreadyDurable: true settles cleanly without calling flush(string).
  await ask('writer', 'call-cold-claim')
  const coldAsked = rt.state.questions.writer
  const coldReqId = `im:telegram:c1:action:bot1:act-cold-${coldAsked.id}`
  const origResolveAgent = rt.resolveAgent
  rt.resolveAgent = async () => ({ session: null, followup: () => {} })
  flushMode = 'throw'
  await assert.rejects(
    () => rt.answerQuestion('writer', coldAsked.id, { selected: ['Lookout'] }, coldReqId),
    error => error?.code === 'session/flush-failed' && error?.durable === false,
  )
  rt.resolveAgent = origResolveAgent
  const origReadEvidence = rt.readSessionEvidence
  rt.readSessionEvidence = async () => ({ status: 'not_found', events: [], persisted: true, source: 'persisted' })
  t.after(() => { rt.readSessionEvidence = origReadEvidence })

  const flushCountBeforeCold = flushArgs.length
  assert.equal(await rt.confirmImCardClaim(coldReqId, { sessionId: 'writer' }), false,
    'without live Session or persisted evidence or alreadyDurable, confirmImCardClaim fails closed')
  assert.equal(flushArgs.length, flushCountBeforeCold, 'must never invoke ctx.sessions.flush with raw string sessionId')
  assert.equal(await rt.confirmImCardClaim(coldReqId, { sessionId: 'writer', alreadyDurable: true }), true,
    'alreadyDurable: true settles cold/retired claim without invoking ctx.sessions.flush(string)')
  assert.equal(flushArgs.length, flushCountBeforeCold, 'alreadyDurable cold settle must not call ctx.sessions.flush(string)')
  assert.ok(flushArgs.every(arg => typeof arg !== 'string'),
    `ctx.sessions.flush must never receive a string, got ${JSON.stringify(flushArgs)}`)
})

test('R6 P1-1: stale/unloaded claim.session does not shadow alreadyDurable or persisted readSessionEvidence fallback', async (t) => {
  const { home, emit, ask, stop } = await start()
  t.after(stop)
  emit('writer', 'turn/start', { turn: 1 })
  emit('writer', 'user/message', { content: text('Stale session test'), source: { kind: 'user' } })

  // Expose a live `agents` registry so unloading a session is distinguishable from a live session.
  const agents = new Map()
  const staleSession = { id: 'writer', stale: true }
  agents.set('writer', { id: 'writer', session: staleSession, status: 'idle' })
  const origCtxGet = rt.ctx.get
  rt.ctx.get = name => (name === 'agents' ? agents : origCtxGet?.(name))
  const origResolveAgent = rt.resolveAgent
  rt.resolveAgent = async (sid) => ({
    session: agents.get(sid)?.session ?? { id: sid },
    followup: () => {},
  })
  const origFlush = rt.ctx.sessions.flush
  const flushedSessions = []
  rt.ctx.sessions.flush = async (session) => {
    flushedSessions.push(session)
    return false
  }
  t.after(() => {
    rt.ctx.get = origCtxGet
    rt.resolveAgent = origResolveAgent
    rt.ctx.sessions.flush = origFlush
  })

  // Subcase A: session is unloaded from `agents` after flush failed; stale claim.session
  // must NOT block `confirmImCardClaim(..., { alreadyDurable: true })`.
  await ask('writer', 'call-r6-stale-a')
  const askedA = rt.state.questions.writer
  const reqA = `im:telegram:c1:action:bot1:act-r6-stale-a-${askedA.id}`
  const { wait: waitA, db: dbA } = fakeQuestionWait(askedA.id, 'wt-r6-stale-a')
  const prevDb = rt.existingCoordDb
  rt.existingCoordDb = dbA
  t.after(() => { rt.existingCoordDb = prevDb })

  await assert.rejects(
    () => rt.answerQuestion('writer', askedA.id, { selected: ['Lookout'] }, reqA),
    error => error?.code === 'session/flush-failed' && error?.durable === false,
  )
  // Unload writer from live agents; flush() would still return false if called on staleSession.
  agents.delete('writer')
  const flushesBeforeA = flushedSessions.length
  assert.equal(await rt.confirmImCardClaim(reqA, { sessionId: 'writer', alreadyDurable: true }), true,
    'alreadyDurable: true must settle immediately without being shadowed by stale claim.session')
  assert.equal(flushedSessions.length, flushesBeforeA, 'alreadyDurable: true must not re-flush stale/unloaded session')
  assert.equal(waitA.status, 'resolved')
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer, undefined)

  // Subcase B: non-alreadyDurable confirm where flush() returns false on live session still falls
  // through to persisted readSessionEvidence and settles when disk proves durability.
  agents.set('writer', { id: 'writer', session: staleSession, status: 'idle' })
  await ask('writer', 'call-r6-stale-b')
  const askedB = rt.state.questions.writer
  const reqB = `im:telegram:c1:action:bot1:act-r6-stale-b-${askedB.id}`
  const { wait: waitB, db: dbB } = fakeQuestionWait(askedB.id, 'wt-r6-stale-b')
  rt.existingCoordDb = dbB

  await assert.rejects(
    () => rt.answerQuestion('writer', askedB.id, { selected: ['Lookout'] }, reqB),
    error => error?.code === 'session/flush-failed' && error?.durable === false,
  )
  const origReadEvidence = rt.readSessionEvidence
  let readCalls = 0
  rt.readSessionEvidence = async (sid) => {
    readCalls += 1
    if (sid !== 'writer') return { status: 'not_found', events: [], persisted: true, source: 'persisted' }
    return {
      status: 'ok',
      persisted: true,
      source: 'persisted',
      events: [{ type: 'user/message', data: { content: text('Lookout'), source: { kind: 'user', rpcId: reqB } } }],
    }
  }
  t.after(() => { rt.readSessionEvidence = origReadEvidence })

  assert.equal(await rt.confirmImCardClaim(reqB, { sessionId: 'writer' }), true,
    'flush() === false must fall through to persisted readSessionEvidence and settle once on disk')
  assert.equal(readCalls, 1)
  assert.equal(waitB.status, 'resolved')
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer, undefined)
})

test('R6 P1-2: coordDirectContinuation enqueued retry fails closed when flush is missing, session is unloaded, paused, or retired', async (t) => {
  const { home, emit, ask, sessionOf, setFlushResult, stop } = await start()
  t.after(stop)
  emit('writer', 'turn/start', { turn: 1 })
  emit('writer', 'user/message', { content: text('Direct retry fail-closed'), source: { kind: 'user' } })

  const agents = new Map()
  const liveSession = sessionOf('writer')
  agents.set('writer', { id: 'writer', session: liveSession, status: 'idle', inbox: { nextStep: [], nextTurn: [] } })
  const origCtxGet = rt.ctx.get
  rt.ctx.get = name => (name === 'agents' ? agents : origCtxGet?.(name))
  const origReadEvidence = rt.readSessionEvidence
  rt.readSessionEvidence = async () => ({ status: 'not_found', events: [], persisted: true, source: 'persisted' })
  t.after(() => {
    rt.ctx.get = origCtxGet
    rt.readSessionEvidence = origReadEvidence
  })

  await ask('writer', 'call-r6-enq')
  const asked = rt.state.questions.writer
  const { work } = rt.coordDb.createWork({ botId: 'writer', kind: 'task', sessionId: 'writer', priority: 'interactive' })
  rt.coordDb.parkWaiting(work.workId)
  rt.coordDb.addWait({ workId: work.workId, kind: 'user_question', targetId: `question:${asked.id}`, required: true })

  // 1) Initial flush === false parks continuation as state: 'enqueued'.
  setFlushResult(false)
  await assert.rejects(
    () => rt.answerQuestion('writer', asked.id, { selected: ['Lookout'] }),
    error => error?.code === 'session/flush-failed' && error?.durable === false,
  )
  assert.equal(rt.state.questions.writer?.id, asked.id)
  assert.equal(rt.coordDb.listWaits({ workId: work.workId, status: 'open' }).length, 1)

  // 2) Missing ctx.sessions.flush must NOT fail-open on alreadyEnqueued retry.
  const origFlush = rt.ctx.sessions.flush
  rt.ctx.sessions.flush = undefined
  try {
    await assert.rejects(
      () => rt.answerQuestion('writer', asked.id, { selected: ['Lookout'] }),
      error => error?.code === 'session/flush-failed' && error?.durable === false,
    )
    assert.equal(rt.state.questions.writer?.id, asked.id)
    assert.equal(rt.coordDb.listWaits({ workId: work.workId, status: 'open' }).length, 1)
  } finally {
    rt.ctx.sessions.flush = origFlush
  }

  // 3) Unloaded live session (agents Map empty) must NOT fail-open on alreadyEnqueued retry.
  setFlushResult(true)
  agents.delete('writer')
  await assert.rejects(
    () => rt.answerQuestion('writer', asked.id, { selected: ['Lookout'] }),
    error => error?.code === 'session/flush-failed' && error?.durable === false,
  )
  assert.equal(rt.state.questions.writer?.id, asked.id)
  assert.equal(rt.coordDb.listWaits({ workId: work.workId, status: 'open' }).length, 1)

  // 4) Paused work with state: 'enqueued' must return durable: false and reject.
  agents.set('writer', { id: 'writer', session: liveSession, status: 'idle', inbox: { nextStep: [], nextTurn: [] } })
  rt.coordDb.pauseWork(work.workId, { reason: 'manual-pause' })
  await assert.rejects(
    () => rt.answerQuestion('writer', asked.id, { selected: ['Lookout'] }),
    error => error?.code === 'session/flush-failed' && error?.durable === false,
  )
  assert.equal(rt.state.questions.writer?.id, asked.id)
  assert.equal(rt.coordDb.listWaits({ workId: work.workId, status: 'open' }).length, 1)

  // 5) Once resumed with live session and flush === true, retry succeeds cleanly.
  rt.coordDb.resumeWork(work.workId, { resumeChain: false })
  assert.equal(await rt.answerQuestion('writer', asked.id, { selected: ['Lookout'] }), true)
  assert.equal(rt.state.questions.writer, undefined)
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer, undefined)
  assert.equal(rt.coordDb.listWaits({ workId: work.workId, status: 'open' }).length, 0)
})

test('R6 P2-1: answerQuestion retains flushed imClaim when rt.save() transiently throws so redelivery persists deletion', async (t) => {
  const { home, emit, ask, setFlushResult, stop } = await start()
  t.after(stop)
  emit('writer', 'turn/start', { turn: 1 })
  emit('writer', 'user/message', { content: text('Save failure after flush'), source: { kind: 'user' } })
  await ask('writer', 'call-r6-save')
  const asked = rt.state.questions.writer
  const imReqId = `im:telegram:c1:action:bot1:act-r6-save-${asked.id}`
  const { wait, resolvedWaits, db } = fakeQuestionWait(asked.id, 'wt-r6-save')
  const prevDb = rt.existingCoordDb
  rt.existingCoordDb = db
  t.after(() => { rt.existingCoordDb = prevDb })

  setFlushResult(true)
  const origSave = rt.save
  let failSaveOnce = true
  rt.save = async (...args) => {
    if (failSaveOnce) {
      failSaveOnce = false
      throw new Error('transient save boom')
    }
    return origSave.apply(rt, args)
  }
  await assert.rejects(
    () => rt.answerQuestion('writer', asked.id, { selected: ['Lookout'] }, imReqId),
    /transient save boom/,
  )
  rt.save = origSave

  assert.equal(rt.state.questions.writer, undefined)
  assert.equal(rt.matchesPendingImCardClaim(imReqId, 'question', asked.id), true,
    'imClaim must remain in pendingImCardClaims when rt.save() fails after flush')
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer?.id, asked.id,
    'state.json still contains old card before retry save succeeds')
  assert.equal(wait.status, 'resolved')
  assert.equal(resolvedWaits.length, 1)

  // Redelivery confirms claim: retries rt.save(), deletes claim, and does NOT double-resolve wait.
  assert.equal(await rt.confirmImCardClaim(imReqId, { sessionId: 'writer', throwOnSaveError: true, alreadyDurable: true }), true)
  assert.equal(rt.matchesPendingImCardClaim(imReqId, 'question', asked.id), false)
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer, undefined)
  assert.equal(resolvedWaits.length, 1, 'retry save must not resolve user_question wait a second time')
})

test('R7 P1: pumpDirectContinuation post-followup throw, enqueued activation failure, and stopped/unavailable all reject without settling', async (t) => {
  const { home, emit, ask, stop } = await start()
  t.after(stop)
  emit('writer', 'turn/start', { turn: 1 })
  emit('writer', 'user/message', { content: text('R7 direct continuation branches'), source: { kind: 'user' } })

  // 1) agent.followup enqueues into live inbox and then throws (enters !enqueued & sendAttempted -> status === queued -> markPendingContinuationEnqueued):
  // must return durable: false so answerQuestion rejects with session/flush-failed and restores the card.
  await ask('writer', 'call-r7-post-throw')
  const asked1 = rt.state.questions.writer
  const { work: w1 } = rt.coordDb.createWork({ botId: 'writer', kind: 'task', sessionId: 'writer', priority: 'interactive' })
  rt.coordDb.parkWaiting(w1.workId)
  rt.coordDb.addWait({ workId: w1.workId, kind: 'user_question', targetId: `question:${asked1.id}`, required: true })

  const liveInbox = { nextStep: [], nextTurn: [] }
  const agents = new Map([['writer', { id: 'writer', session: { id: 'writer' }, status: 'idle', inbox: liveInbox }]])
  const origCtxGet = rt.ctx.get
  rt.ctx.get = name => (name === 'agents' ? agents : origCtxGet?.(name))
  const origResolveAgent = rt.resolveAgent
  rt.resolveAgent = async () => ({
    session: { id: 'writer' },
    followup: (msg) => {
      liveInbox.nextTurn.push(msg)
      throw new Error('followup post-enqueue boom')
    },
  })
  t.after(() => {
    rt.ctx.get = origCtxGet
    rt.resolveAgent = origResolveAgent
  })

  await assert.rejects(
    () => rt.answerQuestion('writer', asked1.id, { selected: ['Lookout'] }),
    error => error?.code === 'session/flush-failed' && error?.durable === false,
  )
  assert.equal(rt.state.questions.writer?.id, asked1.id, 'post-followup throw must restore question')
  assert.equal(rt.coordDb.listWaits({ workId: w1.workId, status: 'open' }).length, 1, 'wait stays open')
  assert.equal((rt.coordDb.getWork(w1.workId).meta?.pendingDirectContinuations ?? [])[0]?.state, 'enqueued')

  // 2) On another work where item.state === 'enqueued' (no in-memory activeClaim, e.g. post-restart),
  // ensureCapabilities throwing after adoptDirectContinuation must still return durable: false.
  emit('chief', 'turn/start', { turn: 1 })
  emit('chief', 'user/message', { content: text('R7 enqueued activation error'), source: { kind: 'user' } })
  await ask('chief', 'call-r7-enq-cap')
  const asked2 = rt.state.questions.chief
  const { work: w2 } = rt.coordDb.createWork({ botId: 'chief', kind: 'task', sessionId: 'chief', priority: 'interactive' })
  rt.coordDb.parkWaiting(w2.workId)
  rt.coordDb.addWait({ workId: w2.workId, kind: 'user_question', targetId: `question:${asked2.id}`, required: true })
  const enqKey = `coord-direct:${w2.workId}:question:${asked2.id}`
  rt.coordDb.updateWorkMeta(w2.workId, meta => ({
    ...meta,
    pendingDirectContinuations: [{
      idempotencyKey: enqKey,
      continuationToken: 'tok-r7-enq',
      sessionId: 'chief',
      workId: w2.workId,
      coordWaitTarget: `question:${asked2.id}`,
      content: text('Lookout'),
      source: { kind: 'ds-bot:reply', coordContinuationToken: 'tok-r7-enq' },
      state: 'enqueued',
      createdAt: Date.now(),
    }],
  }))
  const origEnsure = rt.ensureCapabilities
  rt.ensureCapabilities = async () => { throw new Error('activation cap boom') }
  try {
    await assert.rejects(
      () => rt.answerQuestion('chief', asked2.id, { selected: ['Lookout'] }),
      error => error?.code === 'session/flush-failed' && error?.durable === false,
    )
    assert.equal(rt.state.questions.chief?.id, asked2.id, 'enqueued ensureCapabilities failure must restore question')
    assert.equal(rt.coordDb.listWaits({ workId: w2.workId, status: 'open' }).length, 1)
  } finally {
    rt.ensureCapabilities = origEnsure
  }

  // 3) stopped: true and unavailable: true from sendDirectContinuation must reject and restore card.
  const origSendDirect = rt.sendDirectContinuation
  t.after(() => { rt.sendDirectContinuation = origSendDirect })

  rt.sendDirectContinuation = async () => ({ sent: false, held: false, stopped: true })
  await assert.rejects(
    () => rt.answerQuestion('chief', asked2.id, { selected: ['Lookout'] }),
    error => error?.code === 'ELOCKLOST',
  )
  assert.equal(rt.state.questions.chief?.id, asked2.id, 'stopped continuation must restore question')
  assert.equal(rt.coordDb.listWaits({ workId: w2.workId, status: 'open' }).length, 1)

  // Lease loss combined with durable: false must preserve ELOCKLOST + durable: false
  // and must NOT retain a deferred IM claim in pendingImCardClaims.
  const imLockLostReqId = `im:telegram:c1:action:bot1:act-r9-locklost-${asked2.id}`
  rt.sendDirectContinuation = async () => ({ sent: false, held: false, stopped: true, durable: false })
  await assert.rejects(
    () => rt.answerQuestion('chief', asked2.id, { selected: ['Lookout'] }, imLockLostReqId),
    error => error?.code === 'ELOCKLOST' && error?.durable === false,
  )
  assert.equal(rt.state.questions.chief?.id, asked2.id, 'stopped+undurable continuation must restore question')
  assert.equal(rt.matchesPendingImCardClaim(imLockLostReqId, 'question', asked2.id), false,
    'lease loss must not retain a deferred IM card claim')

  rt.sendDirectContinuation = async () => ({ sent: false, held: false, unavailable: true })
  await assert.rejects(
    () => rt.answerQuestion('chief', asked2.id, { selected: ['Lookout'] }),
    error => error?.code === 'bot/unavailable',
  )
  assert.equal(rt.state.questions.chief?.id, asked2.id, 'unavailable continuation must restore question')
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.chief?.id, asked2.id)
  assert.equal(rt.coordDb.listWaits({ workId: w2.workId, status: 'open' }).length, 1)
})

test('R10 P1: sendDirectContinuation preserves deterministic idempotencyKey from top-level or source across pending retries', async (t) => {
  const { emit, ask, followups, followupOptions, stop } = await start()
  t.after(stop)
  emit('writer', 'turn/start', { turn: 1 })
  emit('writer', 'user/message', { content: text('R10 deterministic key'), source: { kind: 'user' } })
  await ask('writer', 'call-r10-det')
  const asked = rt.state.questions.writer
  const { work } = rt.coordDb.createWork({ botId: 'writer', kind: 'task', sessionId: 'writer', priority: 'interactive' })
  rt.coordDb.parkWaiting(work.workId)
  rt.coordDb.addWait({ workId: work.workId, kind: 'user_question', targetId: `question:${asked.id}`, required: true })

  const expectedKey = `coord-direct:${work.workId}:question:${asked.id}`
  // First attempt fails before enqueue (ensureCapabilities throws) -> item stays in state: 'pending'.
  const origEnsure = rt.ensureCapabilities
  let failEnsureOnce = true
  rt.ensureCapabilities = async (...args) => {
    if (failEnsureOnce) {
      failEnsureOnce = false
      throw new Error('transient cap fail before enqueue')
    }
    return origEnsure.apply(rt, args)
  }
  t.after(() => { rt.ensureCapabilities = origEnsure })

  const contBefore = await rt.answerQuestion('writer', asked.id, { selected: ['Lookout'] }).then(() => 'ok', err => err)
  assert.equal(contBefore, 'ok', 'pre-enqueue held continuation stays queued cleanly')
  const pending1 = rt.coordDb.getWork(work.workId).meta?.pendingDirectContinuations ?? []
  assert.equal(pending1.length, 1)
  assert.equal(pending1[0].state, 'pending')
  assert.equal(pending1[0].idempotencyKey, expectedKey, 'pendingDirectContinuations must use deterministic coord-direct key')

  // Direct retry without top-level `idempotencyKey` (only `source.idempotencyKey`) must reuse the EXACT same key
  // instead of generating a random UUID or duplicating `pendingDirectContinuations`.
  const directRes = await rt.sendDirectContinuation({
    sessionId: 'writer',
    workId: work.workId,
    coordWaitTarget: `question:${asked.id}`,
    content: text('Lookout'),
    source: {
      kind: 'ds-bot:reply',
      coordDirectContinuation: true,
      coordWorkId: work.workId,
      coordWaitTarget: `question:${asked.id}`,
      idempotencyKey: expectedKey,
    },
  })
  assert.equal(directRes.sent, true)
  const pending2 = rt.coordDb.getWork(work.workId).meta?.pendingDirectContinuations ?? []
  assert.equal(pending2.length, 1, 'retrying via source.idempotencyKey must deduplicate pendingDirectContinuations')
  assert.equal(pending2[0].idempotencyKey, expectedKey)
  assert.equal(pending2[0].state, 'enqueued')
  assert.equal(followups.length, 1)
  assert.equal(followupOptions[0]?.idempotencyKey, expectedKey, 'agent.followup must receive deterministic idempotencyKey')
  assert.equal(followups[0]?.source?.idempotencyKey, expectedKey, 'source.idempotencyKey must remain deterministic')
})

test('R10 P2: persisted agent/inbox/spliced confirms durability when still pending (fail-closed if spliced out), and durable: false schedules retry', async (t) => {
  const { home, emit, ask, sessionOf, setFlushResult, stop } = await start()
  t.after(stop)
  emit('writer', 'turn/start', { turn: 1 })
  emit('writer', 'user/message', { content: text('R10 persisted spliced + retry'), source: { kind: 'user' } })

  // 1) confirmAlreadyEnqueuedFlush: persisted agent/inbox/spliced fallback (pending vs spliced-out) + background retry scheduling.
  await ask('writer', 'call-r10-spliced')
  const asked = rt.state.questions.writer
  const { work } = rt.coordDb.createWork({ botId: 'writer', kind: 'task', sessionId: 'writer', priority: 'interactive' })
  rt.coordDb.parkWaiting(work.workId)
  rt.coordDb.addWait({ workId: work.workId, kind: 'user_question', targetId: `question:${asked.id}`, required: true })

  const liveSession = sessionOf('writer')
  const agents = new Map([['writer', { id: 'writer', session: liveSession, status: 'idle', inbox: { nextStep: [], nextTurn: [] } }]])
  const origCtxGet = rt.ctx.get
  const origReadEvidence = rt.readSessionEvidence
  const origFlush = rt.ctx.sessions.flush
  const origRetryInitialMs = rt.schedulerRetryInitialMs
  rt.ctx.get = name => (name === 'agents' ? agents : origCtxGet?.(name))
  t.after(() => {
    rt.ctx.get = origCtxGet
    rt.readSessionEvidence = origReadEvidence
    rt.ctx.sessions.flush = origFlush
    rt.schedulerRetryInitialMs = origRetryInitialMs
  })

  // 1a) schedulePendingContinuationRetry: initial flush === false schedules automatic retry that re-flushes once healthy.
  rt.schedulerRetryInitialMs = 20
  let flushAttempts = 0
  let allowFlush = false
  rt.ctx.sessions.flush = async () => {
    flushAttempts += 1
    return allowFlush
  }
  await assert.rejects(
    () => rt.answerQuestion('writer', asked.id, { selected: ['Lookout'] }),
    error => error?.code === 'session/flush-failed' && error?.durable === false,
  )
  const initialFlushAttempts = flushAttempts
  allowFlush = true
  const deadline = Date.now() + 1_000
  while (flushAttempts <= initialFlushAttempts && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  assert.ok(flushAttempts > initialFlushAttempts,
    'durable: false in pumpDirectContinuation must schedulePendingContinuationRetry without external events')

  // 1b) confirmAlreadyEnqueuedFlush persisted agent/inbox/spliced check when live session is unloaded:
  const entry = (rt.coordDb.getWork(work.workId).meta?.pendingDirectContinuations ?? [])[0]
  assert.ok(entry?.state === 'enqueued')
  agents.delete('writer')
  // Spliced in THEN spliced out without user/message -> must FAIL CLOSED.
  rt.readSessionEvidence = async () => ({
    status: 'ok',
    persisted: true,
    events: [
      {
        type: 'agent/inbox/spliced',
        data: {
          target: 'next-turn',
          start: 0,
          removedCount: 0,
          inserted: [{ id: entry.idempotencyKey, source: { idempotencyKey: entry.idempotencyKey, coordContinuationToken: entry.continuationToken } }],
        },
      },
      {
        type: 'agent/inbox/spliced',
        data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] },
      },
    ],
  })
  await assert.rejects(
    () => rt.answerQuestion('writer', asked.id, { selected: ['Lookout'] }),
    error => error?.code === 'session/flush-failed' && error?.durable === false,
    'spliced-out inbox entry with no user/message must fail closed',
  )
  assert.equal(rt.state.questions.writer?.id, asked.id)

  // Still pending in persisted next-turn inbox -> must confirm durability and settle card + wait.
  rt.readSessionEvidence = async () => ({
    status: 'ok',
    persisted: true,
    events: [
      {
        type: 'agent/inbox/spliced',
        data: {
          target: 'next-turn',
          start: 0,
          removedCount: 0,
          inserted: [{ id: entry.idempotencyKey, source: { idempotencyKey: entry.idempotencyKey, coordContinuationToken: entry.continuationToken } }],
        },
      },
    ],
  })
  assert.equal(await rt.answerQuestion('writer', asked.id, { selected: ['Lookout'] }), true)
  assert.equal(rt.state.questions.writer, undefined)
  assert.equal(rt.coordDb.listWaits({ workId: work.workId, status: 'open' }).length, 0)

  // 2) confirmImCardClaim persisted agent/inbox/spliced fallback (pending vs spliced-out).
  rt.ctx.sessions.flush = origFlush
  emit('chief', 'turn/start', { turn: 1 })
  emit('chief', 'user/message', { content: text('R10 IM spliced'), source: { kind: 'user' } })
  await ask('chief', 'call-r10-im-spliced')
  const askedIm = rt.state.questions.chief
  const imReqId = `im:telegram:c1:action:bot1:act-r10-spliced-${askedIm.id}`
  setFlushResult(false)
  await assert.rejects(
    () => rt.answerQuestion('chief', askedIm.id, { selected: ['Lookout'] }, imReqId),
    error => error?.code === 'session/flush-failed' && error?.durable === false,
  )
  assert.equal(rt.matchesPendingImCardClaim(imReqId, 'question', askedIm.id), true)

  // Spliced in then spliced out without user/message -> fail closed (returns false).
  rt.readSessionEvidence = async () => ({
    status: 'ok',
    persisted: true,
    events: [
      {
        type: 'agent/inbox/spliced',
        data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: imReqId, source: { rpcId: imReqId } }] },
      },
      {
        type: 'agent/inbox/spliced',
        data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] },
      },
    ],
  })
  assert.equal(await rt.confirmImCardClaim(imReqId, { sessionId: 'chief' }), false,
    'confirmImCardClaim must fail closed when inbox entry was spliced out without user/message')
  assert.equal(rt.matchesPendingImCardClaim(imReqId, 'question', askedIm.id), true)

  // Still pending in persisted next-turn inbox -> confirms durability, persists state.json, clears claim.
  rt.readSessionEvidence = async () => ({
    status: 'ok',
    persisted: true,
    events: [
      {
        type: 'agent/inbox/spliced',
        data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: imReqId, source: { rpcId: imReqId } }] },
      },
    ],
  })
  assert.equal(await rt.confirmImCardClaim(imReqId, { sessionId: 'chief' }), true,
    'confirmImCardClaim must confirm durability when rpcId is still pending in persisted agent/inbox/spliced')
  assert.equal(rt.matchesPendingImCardClaim(imReqId, 'question', askedIm.id), false)
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.chief, undefined)
})

test('R11 P1-1: confirmImCardClaim preserves coalesced alreadyDurable flag written during yieldBeforeFlush microtask', async (t) => {
  const { home, emit, ask, setFlushResult, stop } = await start()
  t.after(stop)
  emit('writer', 'turn/start', { turn: 1 })
  emit('writer', 'user/message', { content: text('R11 yieldBeforeFlush coalesce'), source: { kind: 'user' } })
  await ask('writer', 'call-r11-yield')
  const asked = rt.state.questions.writer
  const imReqId = `im:telegram:c1:action:bot1:act-r11-yield-${asked.id}`
  const { wait, resolvedWaits, db } = fakeQuestionWait(asked.id, 'wt-r11-yield')
  const prevDb = rt.existingCoordDb
  rt.existingCoordDb = db
  t.after(() => { rt.existingCoordDb = prevDb })

  // Keep live sessions.flush() returning false throughout: only the coalesced
  // `alreadyDurable: true` caller can settle the claim.
  setFlushResult(false)
  await assert.rejects(
    () => rt.answerQuestion('writer', asked.id, { selected: ['Lookout'] }, imReqId),
    error => error?.code === 'session/flush-failed' && error?.durable === false,
  )
  assert.equal(rt.matchesPendingImCardClaim(imReqId, 'question', asked.id), true)

  // Start a yielded confirmation, then synchronously (before the microtask
  // resumes) coalesce a second call with `alreadyDurable: true`.
  const yieldedPromise = rt.confirmImCardClaim(imReqId, { sessionId: 'writer', yieldBeforeFlush: true })
  const durablePromise = rt.confirmImCardClaim(imReqId, { sessionId: 'writer', alreadyDurable: true })
  const [r1, r2] = await Promise.all([yieldedPromise, durablePromise])

  assert.equal(r1, true, 'yielded call must preserve coalesced alreadyDurable and finalize')
  assert.equal(r2, true, 'coalesced alreadyDurable caller must observe true settlement')
  assert.equal(rt.matchesPendingImCardClaim(imReqId, 'question', asked.id), false)
  assert.equal(wait.status, 'resolved')
  assert.equal(resolvedWaits.length, 1)
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer, undefined)
})

test('R11 P1-2: confirmAlreadyEnqueuedFlush never matches bare run-level source.rpcId from an earlier question', async (t) => {
  const { home, emit, ask, followups, sessionOf, setFlushResult, stop } = await start()
  t.after(stop)
  emit('writer', 'turn/start', { turn: 1 })
  emit('writer', 'user/message', { content: text('R11 shared rpcId'), source: { kind: 'user' } })

  const sharedRunRpcId = 'api:k1:run1:q'
  const { work } = rt.coordDb.createWork({ botId: 'writer', kind: 'task', sessionId: 'writer', priority: 'interactive' })
  rt.coordDb.parkWaiting(work.workId)

  const liveSession = sessionOf('writer')
  const agents = new Map([['writer', { id: 'writer', session: liveSession, status: 'idle', inbox: { nextStep: [], nextTurn: [] } }]])
  const origCtxGet = rt.ctx.get
  const origReadEvidence = rt.readSessionEvidence
  rt.ctx.get = name => (name === 'agents' ? agents : origCtxGet?.(name))
  t.after(() => {
    rt.ctx.get = origCtxGet
    rt.readSessionEvidence = origReadEvidence
  })

  // 1) First question `q1` in the run succeeds with `sharedRunRpcId` and finishes its turn.
  await ask('writer', 'call-r11-q1')
  const q1 = rt.state.questions.writer
  rt.coordDb.addWait({ workId: work.workId, kind: 'user_question', targetId: `question:${q1.id}`, required: true })
  setFlushResult(true)
  assert.equal(await rt.answerQuestion('writer', q1.id, { selected: ['Lookout'] }, sharedRunRpcId), true)
  const q1Key = `coord-direct:${work.workId}:question:${q1.id}`
  const q1Source = followups[0].source
  assert.equal(q1Source.rpcId, sharedRunRpcId)
  assert.equal(q1Source.idempotencyKey, q1Key)
  // Turn 2 consumes q1's reply, asks q2 in the SAME run, and yields waiting on q2.
  emit('writer', 'turn/start', { turn: 2 })
  emit('writer', 'user/message', { content: followups[0].content, source: q1Source })
  await ask('writer', 'call-r11-q2')
  const q2 = rt.state.questions.writer
  assert.notEqual(q2.id, q1.id)
  rt.coordDb.addWait({ workId: work.workId, kind: 'user_question', targetId: `question:${q2.id}`, required: true })
  emit('writer', 'turn/end', { turn: 2, reason: { kind: 'yielded' } })
  await Promise.resolve()

  // 2) Second question `q2` in the SAME run reuses `sharedRunRpcId`, fails flush (state: 'enqueued').

  setFlushResult(false)
  await assert.rejects(
    () => rt.answerQuestion('writer', q2.id, { selected: ['Scout'] }, sharedRunRpcId),
    error => error?.code === 'session/flush-failed' && error?.durable === false,
  )
  assert.equal(rt.state.questions.writer?.id, q2.id)

  // Unload live session so retry falls into persisted-evidence verification,
  // where ONLY q1's persisted user/message (sharing `sharedRunRpcId`) exists.
  agents.delete('writer')
  rt.readSessionEvidence = async () => ({
    status: 'ok',
    persisted: true,
    events: [
      {
        type: 'user/message',
        data: {
          id: q1Key,
          content: followups[0].content,
          source: q1Source,
        },
      },
    ],
  })

  await assert.rejects(
    () => rt.answerQuestion('writer', q2.id, { selected: ['Scout'] }, sharedRunRpcId),
    error => error?.code === 'session/flush-failed' && error?.durable === false,
    'q1 persisted event sharing bare source.rpcId must NEVER confirm unflushed q2',
  )
  assert.equal(rt.state.questions.writer?.id, q2.id)
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer?.id, q2.id)
  assert.equal(rt.coordDb.listWaits({ workId: work.workId, status: 'open' }).length, 1)

  // Once q2's own per-continuation idempotencyKey is persisted, retry confirms cleanly.
  const q2Key = `coord-direct:${work.workId}:question:${q2.id}`
  rt.readSessionEvidence = async () => ({
    status: 'ok',
    persisted: true,
    events: [
      {
        type: 'user/message',
        data: {
          id: q2Key,
          content: text('Scout'),
          source: {
            kind: 'ds-bot:reply',
            rpcId: sharedRunRpcId,
            idempotencyKey: q2Key,
            coordDeliveryKey: q2Key,
          },
        },
      },
    ],
  })
  assert.equal(await rt.answerQuestion('writer', q2.id, { selected: ['Scout'] }, sharedRunRpcId), true)
  assert.equal(rt.state.questions.writer, undefined)
  assert.equal(rt.coordDb.listWaits({ workId: work.workId, status: 'open' }).length, 0)
})

test('R12 P2: offCardClosed with outcome=replied propagates rt.save() failures to confirmImCardClaim(throwOnSaveError) and retries cleanly', async (t) => {
  const { home, emit, ask, setFlushResult, stop } = await start()
  t.after(stop)
  emit('writer', 'turn/start', { turn: 1 })
  emit('writer', 'user/message', { content: text('R12 offCardClosed save error'), source: { kind: 'user' } })
  await ask('writer', 'call-r12-close')
  const asked = rt.state.questions.writer
  const imReqId = `im:telegram:c1:action:bot1:act-r12-close-${asked.id}`
  const { wait, resolvedWaits, db } = fakeQuestionWait(asked.id, 'wt-r12-close')
  const prevDb = rt.existingCoordDb
  rt.existingCoordDb = db
  t.after(() => { rt.existingCoordDb = prevDb })

  setFlushResult(false)
  await assert.rejects(
    () => rt.answerQuestion('writer', asked.id, { selected: ['Lookout'] }, imReqId),
    error => error?.code === 'session/flush-failed' && error?.durable === false,
  )
  assert.equal(rt.matchesPendingImCardClaim(imReqId, 'question', asked.id), true)

  const origSave = rt.save
  let saveGate
  const saveEntered = new Promise(resolve => { saveGate = { entered: resolve } })
  let finishSave
  const savePromise = new Promise((resolve, reject) => { finishSave = { resolve, reject } })
  let failSaves = true
  let saveCalls = 0
  rt.save = async (...args) => {
    saveCalls += 1
    if (saveCalls === 1) {
      saveGate.entered()
      return savePromise
    }
    if (failSaves) throw new Error('disk full on retry save')
    return origSave.apply(rt, args)
  }
  t.after(() => { rt.save = origSave })

  // Trigger offCardClosed with outcome === 'replied' while rt.save() fails.
  rt.closeCard('writer', asked, 'replied')
  await saveEntered
  assert.equal(wait.status, 'resolved')
  assert.equal(resolvedWaits.length, 1)

  // Concurrent confirmImCardClaim(throwOnSaveError: true) joins the in-flight save and MUST receive the rejection.
  const concurrentConfirm = rt.confirmImCardClaim(imReqId, { sessionId: 'writer', throwOnSaveError: true, alreadyDurable: true })
  finishSave.reject(new Error('disk full on close save'))
  await assert.rejects(() => concurrentConfirm, /disk full on close save/)
  assert.equal(rt.matchesPendingImCardClaim(imReqId, 'question', asked.id), true,
    'failed rt.save() in offCardClosed must keep claim pending instead of deleting it')

  // Subsequent retry while rt.save() still fails also propagates the save error.
  await assert.rejects(
    () => rt.confirmImCardClaim(imReqId, { sessionId: 'writer', throwOnSaveError: true, alreadyDurable: true }),
    /disk full on retry save/,
  )
  assert.equal(rt.matchesPendingImCardClaim(imReqId, 'question', asked.id), true)

  // Once rt.save() recovers, retry persists state.json deletion, clears claim, and does NOT double-resolve wait.
  failSaves = false
  assert.equal(await rt.confirmImCardClaim(imReqId, { sessionId: 'writer', throwOnSaveError: true, alreadyDurable: true }), true)
  assert.equal(rt.matchesPendingImCardClaim(imReqId, 'question', asked.id), false)
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer, undefined)
  assert.equal(resolvedWaits.length, 1)
})

test('R13 P1-1: terminal and missing sendDirectContinuation outcomes reject instead of silently succeeding, and held IM question defers claim', async (t) => {
  const { home, emit, ask, stop } = await start()
  t.after(stop)
  emit('writer', 'turn/start', { turn: 1 })
  emit('writer', 'user/message', { content: text('R13 terminal/missing/held'), source: { kind: 'user' } })
  await ask('writer', 'call-r13-tmh')
  const asked = rt.state.questions.writer
  const { work } = rt.coordDb.createWork({ botId: 'writer', kind: 'task', sessionId: 'writer', priority: 'interactive' })
  rt.coordDb.parkWaiting(work.workId)
  rt.coordDb.addWait({ workId: work.workId, kind: 'user_question', targetId: `question:${asked.id}`, required: true })

  const origSendDirect = rt.sendDirectContinuation
  t.after(() => { rt.sendDirectContinuation = origSendDirect })

  // 1) terminal: true must throw bot/stale (not silently delete card or resolve wait).
  rt.sendDirectContinuation = async () => ({ sent: false, held: false, terminal: true, discarded: false })
  await assert.rejects(
    () => rt.answerQuestion('writer', asked.id, { selected: ['Lookout'] }),
    error => error?.code === 'bot/stale' && error?.terminal === true,
  )
  assert.equal(rt.state.questions.writer?.id, asked.id)
  assert.equal(rt.coordDb.listWaits({ workId: work.workId, status: 'open' }).length, 1)

  // 2) missing: true must throw bot/unavailable (not silently delete card or resolve wait).
  rt.sendDirectContinuation = async () => ({ sent: false, held: false, missing: true })
  await assert.rejects(
    () => rt.answerQuestion('writer', asked.id, { selected: ['Lookout'] }),
    error => error?.code === 'bot/unavailable' && error?.missing === true,
  )
  assert.equal(rt.state.questions.writer?.id, asked.id)
  assert.equal(rt.coordDb.listWaits({ workId: work.workId, status: 'open' }).length, 1)

  // 3) held: true on deterministic IM action must defer claim (preserving state.json) and reject durable: false.
  const imReqId = `im:telegram:c1:action:bot1:act-r13-held-${asked.id}`
  rt.sendDirectContinuation = async () => ({ sent: false, held: true, status: 'paused' })
  await assert.rejects(
    () => rt.answerQuestion('writer', asked.id, { selected: ['Lookout'] }, imReqId),
    error => error?.code === 'session/flush-failed' && error?.durable === false && error?.held === true,
  )
  assert.equal(rt.state.questions.writer, undefined, 'IM claim keeps question removed in memory')
  assert.equal(rt.matchesPendingImCardClaim(imReqId, 'question', asked.id), true)
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer?.id, asked.id)
  assert.equal(rt.coordDb.listWaits({ workId: work.workId, status: 'open' }).length, 1)
})

test('R14 P1-1: confirmAlreadyEnqueuedFlush fails closed when inbox is spliced out or inbox-only on a superseded part, and settles once user/message is recorded', async (t) => {
  const { home, emit, ask, followups, sessionOf, setFlushResult, stop } = await start()
  t.after(stop)
  emit('writer', 'turn/start', { turn: 1 })
  emit('writer', 'user/message', { content: text('R14 P1-1'), source: { kind: 'user' } })
  await ask('writer', 'call-r14-p1-1')
  const asked = rt.state.questions.writer
  const imReqId = `im:telegram:c1:action:bot1:act-r14-p1-1-${asked.id}`
  const { work } = rt.coordDb.createWork({ botId: 'writer', kind: 'task', sessionId: 'writer', priority: 'interactive' })
  rt.coordDb.parkWaiting(work.workId)
  rt.coordDb.addWait({ workId: work.workId, kind: 'user_question', targetId: `question:${asked.id}`, required: true })

  const liveSession = sessionOf('writer')
  const agents = new Map([['writer', { id: 'writer', session: liveSession, status: 'idle', inbox: { nextStep: [], nextTurn: [] } }]])
  const origCtxGet = rt.ctx.get
  const origReadEvidence = rt.readSessionEvidence
  const origIsSuperseded = rt.isSupersededPart
  let superseded = false
  rt.ctx.get = name => (name === 'agents' ? agents : origCtxGet?.(name))
  rt.readSessionEvidence = async () => ({ status: 'not_found', events: [], persisted: true, source: 'persisted' })
  rt.isSupersededPart = sid => (superseded && sid === 'writer')
  t.after(() => {
    rt.ctx.get = origCtxGet
    rt.readSessionEvidence = origReadEvidence
    rt.isSupersededPart = origIsSuperseded
  })

  // Initial flush === false -> continuation stays state: 'enqueued', IM claim deferred.
  setFlushResult(false)
  await assert.rejects(
    () => rt.answerQuestion('writer', asked.id, { selected: ['Lookout'] }, imReqId),
    error => error?.code === 'session/flush-failed' && error?.durable === false && error?.held === true,
  )
  assert.equal(rt.matchesPendingImCardClaim(imReqId, 'question', asked.id), true)
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer?.id, asked.id)
  assert.equal(rt.coordDb.listWaits({ workId: work.workId, status: 'open' }).length, 1)

  const expectedKey = `coord-direct:${work.workId}:question:${asked.id}`
  const retryArgs = {
    sessionId: 'writer',
    workId: work.workId,
    coordWaitTarget: `question:${asked.id}`,
    content: text('Lookout'),
    idempotencyKey: expectedKey,
    source: {
      kind: 'ds-bot:reply',
      rpcId: imReqId,
      coordDirectContinuation: true,
      coordWorkId: work.workId,
      coordWaitTarget: `question:${asked.id}`,
      idempotencyKey: expectedKey,
    },
  }

  // 1) DSH splices/claims the inbox entry before emitting `user/message` -> live kind is `'none'`.
  // Even with `flush() === true`, confirmAlreadyEnqueuedFlush MUST fail closed and NOT settle card/wait.
  liveSession.events.push({ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } })
  setFlushResult(true)
  const splicedRes = await rt.sendDirectContinuation(retryArgs)
  assert.equal(splicedRes.sent, false)
  assert.equal(splicedRes.held, true)
  assert.equal(splicedRes.durable, false)
  assert.equal(rt.matchesPendingImCardClaim(imReqId, 'question', asked.id), true,
    'spliced-out inbox without user/message must NOT notifyDeferredImCardConfirmed')
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer?.id, asked.id)
  assert.equal(rt.coordDb.listWaits({ workId: work.workId, status: 'open' }).length, 1)

  // 2) Re-queued inbox-only evidence on a superseded part (`isSupersededPart('writer') === true`)
  // MUST ALSO fail closed even when `flush() === true`.
  const sentSource = followups[0].source
  liveSession.events.push({
    type: 'agent/inbox/spliced',
    data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: expectedKey, content: followups[0].content, source: sentSource }] },
  })
  superseded = true
  const supersededInboxRes = await rt.sendDirectContinuation(retryArgs)
  assert.equal(supersededInboxRes.sent, false)
  assert.equal(supersededInboxRes.held, true)
  assert.equal(supersededInboxRes.durable, false)
  assert.equal(rt.matchesPendingImCardClaim(imReqId, 'question', asked.id), true,
    'inbox-only evidence on superseded part must NOT confirm durability')
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer?.id, asked.id)
  assert.equal(rt.coordDb.listWaits({ workId: work.workId, status: 'open' }).length, 1)

  // 3) Once `user/message` is recorded and flushed, durability is confirmed EVEN on a superseded part!
  liveSession.events.push({
    type: 'user/message',
    data: { id: expectedKey, content: followups[0].content, source: sentSource },
  })
  const confirmedRes = await rt.sendDirectContinuation(retryArgs)
  assert.equal(confirmedRes.sent, true)
  assert.equal(confirmedRes.alreadyEnqueued, true)
  // Wait for async notifyDeferredImCardConfirmed settlement microtasks/save.
  const deadline = Date.now() + 1_000
  while (rt.matchesPendingImCardClaim(imReqId, 'question', asked.id) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(rt.matchesPendingImCardClaim(imReqId, 'question', asked.id), false)
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer, undefined)
  assert.equal(rt.coordDb.listWaits({ workId: work.workId, status: 'open' }).length, 0)
})

test('R14 P1-2: confirmImCardClaim rejects inbox-only evidence on a superseded part and accepts user/message', async (t) => {
  const { home, emit, ask, sessionOf, setFlushResult, stop } = await start()
  t.after(stop)
  emit('writer', 'turn/start', { turn: 1 })
  emit('writer', 'user/message', { content: text('R14 P1-2'), source: { kind: 'user' } })
  await ask('writer', 'call-r14-p1-2')
  const asked = rt.state.questions.writer
  const imReqId = `im:telegram:c1:action:bot1:act-r14-p1-2-${asked.id}`
  const { wait, db } = fakeQuestionWait(asked.id, 'wt-r14-p1-2')
  const prevDb = rt.existingCoordDb
  rt.existingCoordDb = db
  t.after(() => { rt.existingCoordDb = prevDb })

  const liveSession = sessionOf('writer')
  const agents = new Map([['writer', { id: 'writer', session: liveSession, status: 'idle', inbox: { nextStep: [], nextTurn: [] } }]])
  const origCtxGet = rt.ctx.get
  const origReadEvidence = rt.readSessionEvidence
  const origIsSuperseded = rt.isSupersededPart
  rt.ctx.get = name => (name === 'agents' ? agents : origCtxGet?.(name))
  rt.isSupersededPart = sid => sid === 'writer'
  t.after(() => {
    rt.ctx.get = origCtxGet
    rt.readSessionEvidence = origReadEvidence
    rt.isSupersededPart = origIsSuperseded
  })

  setFlushResult(false)
  await assert.rejects(
    () => rt.answerQuestion('writer', asked.id, { selected: ['Lookout'] }, imReqId),
    error => error?.code === 'session/flush-failed' && error?.durable === false,
  )
  assert.equal(rt.matchesPendingImCardClaim(imReqId, 'question', asked.id), true)

  // Both live session flush (inbox-only) AND persisted readSessionEvidence (inbox-only)
  // on a superseded part MUST return false!
  setFlushResult(true)
  rt.readSessionEvidence = async () => ({
    status: 'ok',
    persisted: true,
    events: [
      {
        type: 'agent/inbox/spliced',
        data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: imReqId, source: { rpcId: imReqId } }] },
      },
    ],
  })
  assert.equal(await rt.confirmImCardClaim(imReqId, { sessionId: 'writer' }), false,
    'live flush with inbox-only events on a superseded part must not settle claim')
  assert.equal(wait.status, 'open')
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer?.id, asked.id)

  // Unload live session -> persisted fallback alone with inbox-only on superseded part MUST return false.
  agents.delete('writer')
  assert.equal(await rt.confirmImCardClaim(imReqId, { sessionId: 'writer' }), false,
    'persisted inbox-only evidence on a superseded part must be rejected')
  assert.equal(rt.matchesPendingImCardClaim(imReqId, 'question', asked.id), true)
  assert.equal(wait.status, 'open')

  // Once persisted evidence contains `user/message` on the superseded part, confirm succeeds.
  rt.readSessionEvidence = async () => ({
    status: 'ok',
    persisted: true,
    events: [
      { type: 'user/message', data: { content: text('Lookout'), source: { kind: 'ds-bot:reply', rpcId: imReqId } } },
    ],
  })
  assert.equal(await rt.confirmImCardClaim(imReqId, { sessionId: 'writer' }), true,
    'persisted user/message on a superseded part proves durability')
  assert.equal(rt.matchesPendingImCardClaim(imReqId, 'question', asked.id), false)
  assert.equal(wait.status, 'resolved')
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer, undefined)
})

test('R14 P1-3: flush === false on coordDirectContinuation preserves error.held and keeps claim coordHeld across session unload until background pump confirms', async (t) => {
  const { home, emit, ask, sessionOf, setFlushResult, stop } = await start()
  t.after(stop)
  emit('writer', 'turn/start', { turn: 1 })
  emit('writer', 'user/message', { content: text('R14 P1-3'), source: { kind: 'user' } })
  await ask('writer', 'call-r14-p1-3')
  const asked = rt.state.questions.writer
  const imReqId = `im:telegram:c1:action:bot1:act-r14-p1-3-${asked.id}`
  const { work } = rt.coordDb.createWork({ botId: 'writer', kind: 'task', sessionId: 'writer', priority: 'interactive' })
  rt.coordDb.parkWaiting(work.workId)
  rt.coordDb.addWait({ workId: work.workId, kind: 'user_question', targetId: `question:${asked.id}`, required: true })

  const liveSession = sessionOf('writer')
  const liveAgent = { id: 'writer', session: liveSession, status: 'idle', inbox: { nextStep: [], nextTurn: [] } }
  const agents = new Map([['writer', liveAgent]])
  const origCtxGet = rt.ctx.get
  const origReadEvidence = rt.readSessionEvidence
  const origFindAdmitted = rt.findAdmittedForSend
  rt.ctx.get = name => (name === 'agents' ? agents : origCtxGet?.(name))
  rt.readSessionEvidence = async () => ({ status: 'not_found', events: [], persisted: true, source: 'persisted' })
  rt.findAdmittedForSend = async () => ({ admitted: false })
  t.after(() => {
    rt.ctx.get = origCtxGet
    rt.readSessionEvidence = origReadEvidence
    rt.findAdmittedForSend = origFindAdmitted
  })

  // Flush fails after enqueue -> pumpDirectContinuation returns { sent: false, held: true, durable: false, error }.
  // throwContinuationFailure MUST preserve `error.held === true` so markImCardClaimDeferred records `coordHeld: true`.
  setFlushResult(false)
  await assert.rejects(
    () => rt.answerQuestion('writer', asked.id, { selected: ['Lookout'] }, imReqId),
    error => error?.code === 'session/flush-failed' && error?.durable === false && error?.held === true,
  )
  assert.equal(rt.state.questions.writer, undefined)
  assert.equal(rt.matchesPendingImCardClaim(imReqId, 'question', asked.id), true)
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer?.id, asked.id)

  // Unload live session while pendingDirectContinuation is still held in coordDb:
  // reconcileAbsentImCardClaim MUST see hasPendingDirectContinuation === true and return 'unconfirmed'
  // (NOT restore the card into live memory or forget the claim!).
  agents.delete('writer')
  const reconciled = await rt.reconcileAbsentImCardClaim(imReqId)
  assert.deepEqual(reconciled, { status: 'unconfirmed' })
  assert.equal(rt.state.questions.writer, undefined, 'coordHeld claim must NOT restore live card while continuation is held')
  assert.equal(rt.matchesPendingImCardClaim(imReqId, 'question', asked.id), true)
  assert.equal(rt.coordDb.listWaits({ workId: work.workId, status: 'open' }).length, 1)

  // Restore live session and healthy flush -> background scan confirms and settles deferred IM claim.
  agents.set('writer', liveAgent)
  setFlushResult(true)
  await rt.scanPendingDirectContinuations()
  const deadline = Date.now() + 1_000
  while (rt.matchesPendingImCardClaim(imReqId, 'question', asked.id) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(rt.matchesPendingImCardClaim(imReqId, 'question', asked.id), false)
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).questions.writer, undefined)
  assert.equal(rt.coordDb.listWaits({ workId: work.workId, status: 'open' }).length, 0)
})
