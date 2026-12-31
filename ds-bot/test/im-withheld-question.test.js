import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { adapters } from '../src/host/im/platforms/index.js'
import { fakeContext } from './fake-ctx.js'

const fakeAdapter = () => {
  const sent = []
  let nextMessage = 0
  const adapter = {
    id: 'fake',
    sent,
    handlers: null,
    buttons: true,
    async check() { return { account: { id: 'bot1', name: '@feishubot' } } },
    connect(_fields, _env, handlers) {
      adapter.handlers = handlers
      handlers.onStatus({ state: 'ready', account: { id: 'bot1', name: '@feishubot' } })
      return {
        send: async (chat, body) => {
          await adapter.beforeSend?.()
          const messageId = String(++nextMessage)
          sent.push({ chat, messageId, ...body })
          return { messageId }
        },
        edit: async () => {},
        sendImage: async () => {},
        typing: async () => {},
        stop: () => {},
      }
    },
  }
  return adapter
}

const TEAM = () => ({
  version: 1,
  mainBotIds: ['a'],
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
  },
  rooms: { r1: { id: 'r1', name: 'Ops', members: ['a', 'b'], mode: 'everyone', admin: 'a', named: true, log: [], seq: 0 } },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
})

async function start({ platform = 'feishu', home: restored } = {}) {
  const home = restored ?? mkdtempSync(join(tmpdir(), 'dsb-im-withheld-'))
  if (!restored) writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM()))
  const ctx = fakeContext()
  const prompts = []
  const agents = new Map()
  const agentOf = (id) => {
    if (!agents.has(id)) {
      agents.set(id, {
        id,
        session: { id, requestHeader: () => undefined },
        followup() {},
        steer() {},
        cancel() {},
        inbox: { nextStep: [], nextTurn: [], remove: () => false },
        async whenIdle() {},
      })
    }
    return agents.get(id)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [] },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
    sessionController: {
      prompt: async (request) => {
        prompts.push(request)
        // Record the admission on the receiving session the way a live DSH Session
        // exposes it, so the real confirmSessionFlushed can verify durability.
        const session = agentOf(request.sessionId).session
        if (session !== undefined && !Array.isArray(session.promptEvents)) {
          session.promptEvents = []
          session.snapshotEvents = () => [...session.promptEvents]
        }
        session?.promptEvents.push({ type: 'user/message', data: { content: request.content, source: { kind: 'user', rpcId: request.requestId } } })
        return { ok: true }
      },
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
    },
    sessions: { flush: async () => true },
  })
  const imDurabilityGet = ctx.get
  ctx.get = name => (name === 'agents' ? agents : imDurabilityGet(name))
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    if (options.path === '/api/bot') route = options
    return register(options)
  }
  const fake = fakeAdapter()
  const real = adapters[platform]
  adapters[platform] = fake
  const rt = createRuntime(ctx, { home })
  const emitEvent = (sessionId, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id: sessionId }, { type, data, time: Date.now() })
    }
  }
  const call = async (endpoint, payload = {}) => (await route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST', body: JSON.stringify({ endpoint, payload }),
  }))).json()
  const questions = async () => (await call('state', {})).value.questions
  const ask = (sessionId, question = 'Which option?') => rt.teamTools.find(tool => tool.name === 'ask_user').execute(
    { question, options: [{ label: 'Option A' }, { label: 'Option B' }] },
    { agent: { id: sessionId }, callId: `call-${Date.now()}`, concludeTurn() {} },
  )
  const dm = (senderId, text) => fake.handlers.onMessage({
    chat: { key: `dm-${senderId}`, kind: 'direct', title: senderId },
    sender: { id: senderId, name: `User ${senderId}` },
    text,
  })
  const imTurn = (sessionId = 'a') => {
    const requestId = prompts.at(-1)?.requestId
    emitEvent(sessionId, 'turn/start', { turn: prompts.length })
    emitEvent(sessionId, 'user/message', { source: { kind: 'user', rpcId: requestId }, content: [{ type: 'text', text: 'from feishu' }] })
  }
  const addAndPair = async (senders = ['u1']) => {
    await rt.imEndpoint('im-add', { platform, botId: 'a', fields: { domain: 'feishu', appId: 'app-1', appSecret: 'sec-1' } })
    const one = Object.values(rt.state.im.connections)[0]
    for (const senderId of senders) {
      await dm(senderId, 'hello')
      await rt.imEndpoint('im-pair', { id: one.id, senderId, allow: true })
    }
    fake.sent.length = 0
    return one
  }
  const flush = async () => {
    await rt.imWhenIdle()
    await delay(10)
    await rt.imWhenIdle()
  }
  const dispose = async () => {
    adapters[platform] = real
    await ctx.dispose()
  }
  const stop = async () => {
    await dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
  return { rt, home, fake, prompts, emitEvent, call, questions, ask, dm, imTurn, addAndPair, flush, dispose, stop }
}

test('withheld Feishu private question on conflicting IM claims stays in app with explanation and never persists imWithheld', async (t) => {
  const s = await start()
  t.after(s.stop)
  await s.addAndPair(['u1', 'u2'])
  const warnings = []
  s.rt.warn = (...args) => warnings.push(args)

  await s.dm('u1', 'start from u1')
  s.imTurn('a')
  await s.dm('u2', 'conflict from u2')
  s.emitEvent('a', 'user/message', {
    source: { kind: 'user', rpcId: s.prompts.at(-1).requestId },
    content: [{ type: 'text', text: 'conflict from u2' }],
  })

  await s.ask('a', 'Approve deployment?')
  await s.flush()

  // Before turn/end: never sent to Feishu, app state explains why.
  assert.deepEqual(s.fake.sent, [], 'must not guess an IM destination for a mixed turn')
  const duringTurn = await s.questions()
  assert.deepEqual(duringTurn.a?.imWithheld, { reason: 'mixed-origin', platform: 'feishu' })

  // After turn/end resets origins/mixed/withheldOrigins, the open card still carries the explanation.
  s.emitEvent('a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await s.flush()
  const afterTurn = await s.questions()
  assert.deepEqual(afterTurn.a?.imWithheld, { reason: 'mixed-origin', platform: 'feishu' })
  assert.deepEqual(s.fake.sent, [], 'still never sent to Feishu after turn end')

  // Stored state.json must not persist imWithheld.
  const persisted = JSON.parse(readFileSync(join(s.home, 'state.json'), 'utf8'))
  assert.equal(persisted.questions.a.imWithheld, undefined)
  assert.equal(s.rt.state.questions.a.imWithheld, undefined)

  // Diagnostic warning is deduplicated to once per turn.
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0][1], 'turn origin was dropped or mixed')
})

test('withheld Feishu private question after earlier withheld text in the same turn keeps reason and deduplicates warning', async (t) => {
  const s = await start()
  t.after(s.stop)
  await s.addAndPair(['u1'])
  const warnings = []
  s.rt.warn = (...args) => warnings.push(args)

  s.emitEvent('a', 'turn/start', { turn: 2 })
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: 'im:feishu:unknown-req-id' } })
  s.emitEvent('a', 'assistant/message', { turn: 2, message: { content: [{ type: 'text', text: 'Let me ask you.' }] } })
  await s.ask('a', 'Which environment?')
  s.emitEvent('a', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await s.flush()

  assert.deepEqual(s.fake.sent, [])
  assert.deepEqual((await s.questions()).a?.imWithheld, { reason: 'unknown-request', platform: 'feishu' })
  assert.equal(warnings.length, 1, 'text + ask_user in the same turn warns only once')
  assert.equal(warnings[0][1], 'unknown IM request')
})

for (const change of ['unpairing', 'rebinding']) {
  test(`a private question stays on Web after ${change} and restoring the original chat (#4337)`, async t => {
    const s = await start()
    t.after(s.stop)
    const one = await s.addAndPair(['u1'])

    await s.dm('u1', 'please ask me')
    s.imTurn('a')
    const paired = one.paired
    const chat = one.chats['dm-u1']
    const target = chat.target
    if (change === 'unpairing') one.paired = []
    else chat.target = { botId: 'b' }
    await s.ask('a', 'Proceed?')
    s.emitEvent('a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    await s.flush()

    assert.deepEqual(s.fake.sent, [])
    assert.deepEqual((await s.questions()).a?.imWithheld, { reason: 'unroutable', platform: 'feishu' })

    one.paired = paired
    chat.target = target
    await s.rt.save()
    await s.flush()
    assert.deepEqual(s.fake.sent, [], 'restoring the route must not revive a withheld question')
    assert.equal((await s.questions()).a.imWithheld.reason, 'unroutable')
    assert.equal(JSON.parse(readFileSync(join(s.home, 'state.json'), 'utf8')).questions.a.imOrigin, null)
  })
}

test('a stopped Feishu runner alone does not revoke a pending private question (#4337)', async t => {
  const s = await start()
  t.after(s.stop)
  const conn = await s.addAndPair()
  await s.dm('u1', 'please ask me')
  s.imTurn('a')
  await s.rt.imEndpoint('im-update', { id: conn.id, enabled: false })
  await s.ask('a', 'Retry on reconnect?')
  await s.flush()
  assert.deepEqual(s.fake.sent, [])
  assert.equal(s.rt.state.questions.a.imOrigin?.chatKey, 'dm-u1')
  await s.rt.imEndpoint('im-update', { id: conn.id, enabled: true })
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => entry.chat.key), ['dm-u1'])
  assert.match(s.fake.sent[0].text, /Retry on reconnect/)
})

test('withheld Feishu private question on an API turn that also received an IM message explains api-turn', async (t) => {
  const s = await start()
  t.after(s.stop)
  await s.addAndPair(['u1'])

  s.emitEvent('a', 'turn/start', { turn: 1 })
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: 'api:key:run-1' }, content: [{ type: 'text', text: 'API prompt' }] })
  await s.dm('u1', 'me too')
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: s.prompts.at(-1).requestId }, content: [{ type: 'text', text: 'me too' }] })
  await s.ask('a', 'Confirm?')
  s.emitEvent('a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await s.flush()

  assert.deepEqual(s.fake.sent, [])
  assert.deepEqual((await s.questions()).a?.imWithheld, { reason: 'api-turn', platform: 'feishu' })
})

test('normal Feishu private turn (including desktop input joining) delivers card and does not mark imWithheld', async (t) => {
  const s = await start()
  t.after(s.stop)
  const one = await s.addAndPair(['u1'])

  await s.dm('u1', 'ask me')
  s.imTurn('a')
  // Normal desktop input joining an already-claimed private IM turn preserves the origin.
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: '1790000000001' }, content: [{ type: 'text', text: 'also from desktop' }] })
  await s.ask('a', 'Pick one')
  await s.flush()

  assert.equal(s.fake.sent.length, 1, 'card is delivered to the authorized Feishu DM')
  assert.equal(s.fake.sent[0].chat.key, 'dm-u1')
  assert.equal((await s.questions()).a?.imWithheld, undefined)

  // Unpairing later does not retroactively mark an already-sent card as withheld.
  one.paired = []
  s.emitEvent('a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await s.flush()
  assert.equal((await s.questions()).a?.imWithheld, undefined)
})

test('desktop-only turns and desktop turns with unowned notices never mark imWithheld', async (t) => {
  const s = await start()
  t.after(s.stop)
  await s.addAndPair(['u1'])

  // Pure desktop turn.
  s.emitEvent('a', 'turn/start', { turn: 1 })
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: '1790000000001' }, content: [{ type: 'text', text: 'desktop only' }] })
  await s.ask('a', 'Desktop choice?')
  s.emitEvent('a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await s.flush()
  assert.equal((await s.questions()).a?.imWithheld, undefined)

  // Desktop turn receiving an unowned background job notice (sets mixed without IM origin).
  s.emitEvent('a', 'turn/start', { turn: 2 })
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: '1790000000002' }, content: [{ type: 'text', text: 'desktop again' }] })
  s.emitEvent('a', 'user/message', { source: { kind: 'job', jobId: 'job-unknown' }, content: [{ type: 'text', text: 'done' }] })
  await s.ask('a', 'Still desktop?')
  s.emitEvent('a', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await s.flush()
  assert.equal((await s.questions()).a?.imWithheld, undefined)
})

test('withheld state survives part switch and clears when dismissed or replaced by a fresh turn', async (t) => {
  const s = await start()
  t.after(s.stop)
  await s.addAndPair(['u1'])

  s.emitEvent('a', 'turn/start', { turn: 1 })
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: 'im:feishu:unregistered' } })
  await s.ask('a', 'Before part switch?')
  s.emitEvent('a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await s.flush()
  assert.deepEqual((await s.questions()).a?.imWithheld, { reason: 'unknown-request', platform: 'feishu' })

  // Simulate part switch carrying the open question card (same id) to the fresh part session.
  const moved = { ...s.rt.state.questions.a, callSessionId: 'a' }
  s.rt.state.questions['a-part-2'] = moved
  delete s.rt.state.questions.a
  s.rt.state.bots.a.sessionId = 'a-part-2'
  await s.rt.save()
  await s.flush()
  assert.deepEqual((await s.questions())['a-part-2']?.imWithheld, { reason: 'unknown-request', platform: 'feishu' })

  // Dismissing clears it, and a new desktop question has no stale imWithheld.
  await s.call('dismiss-question', { sessionId: 'a-part-2' })
  s.emitEvent('a-part-2', 'turn/start', { turn: 2 })
  s.emitEvent('a-part-2', 'user/message', { source: { kind: 'user', rpcId: '1790000000009' } })
  await s.ask('a-part-2', 'Fresh desktop question?')
  s.emitEvent('a-part-2', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await s.flush()
  assert.equal((await s.questions())['a-part-2']?.imWithheld, undefined)
})

test('group ask_user cards stay separate and do not receive private imWithheld state', async (t) => {
  const s = await start()
  t.after(s.stop)
  await s.addAndPair(['u1'])
  s.rt.state.rooms.r1 = {
    id: 'r1',
    name: 'Ops',
    sessionId: 'r1',
    members: ['b'],
    sessions: { b: 'member-b' },
  }
  s.rt.groupOwners.set('member-b', { botId: 'b', roomId: 'r1' })
  s.rt.state.questions['member-b'] = {
    id: 'q-group-1',
    question: 'Group choice?',
    options: [{ label: 'Yes' }, { label: 'No' }],
    multiSelect: false,
    imOrigin: { connId: 'missing-conn', chatKey: 'g1', binding: 'room:r1' },
    askedAt: Date.now(),
  }
  await s.rt.save()
  await s.flush()
  const projected = (await s.questions())['member-b']
  assert.equal(projected?.id, 'q-group-1')
  assert.equal(projected?.imWithheld, undefined)
  assert.equal(projected?.imOrigin, undefined)
})

test('a private Feishu question keeps its buttons when its turn ends before IM delivery (#4337)', async t => {
  const s = await start()
  t.after(s.stop)
  await s.addAndPair()
  s.emitEvent('a', 'turn/start', { turn: 0 })
  s.emitEvent('a', 'user/message', { source: { kind: 'web' } })
  s.emitEvent('a', 'turn/end', { turn: 0, reason: { kind: 'completed' } })
  await s.dm('u1', 'ask me')
  s.imTurn()
  // Deliver turn/end on the save boundary, before the asynchronous IM scan.
  let ended = false
  s.rt.onSaved(() => {
    if (ended || !s.rt.state.questions.a) return
    ended = true
    s.emitEvent('a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  })
  await s.ask('a', 'Pick a format')
  assert.ok(ended)
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => entry.chat.key), ['dm-u1'])
  assert.match(s.fake.sent[0].text, /Pick a format/)
  assert.ok(s.fake.sent[0].buttons?.length)
  const question = (await s.questions()).a
  assert.equal(question.imOrigin, undefined)
  await s.fake.handlers.onAction({ chat: { key: 'dm-u1', kind: 'direct' }, sender: { id: 'u1' }, data: `q:${question.id}:1` })
  assert.equal((await s.questions()).a, undefined)
})

test('a later Feishu turn cannot adopt a Web question or send it to another paired chat (#4337)', async t => {
  const s = await start()
  t.after(s.stop)
  await s.addAndPair(['u1', 'u2'])
  await s.dm('u2', 'queued IM request')
  s.emitEvent('a', 'turn/start', { turn: 0 })
  s.emitEvent('a', 'user/message', { source: { kind: 'web' } })
  await s.ask('a', 'Desktop only')
  const desktop = s.rt.state.questions.a
  assert.equal(desktop.question, 'Desktop only')
  assert.equal(desktop.imOrigin, null, 'the Web turn records an explicit absence of IM delivery')
  s.emitEvent('a', 'turn/end', { turn: 0, reason: { kind: 'completed' } })
  s.imTurn()
  await s.rt.save()
  await s.flush()
  assert.deepEqual(s.fake.sent, [])
  // The lifetime of Web cards is independent of delivery to a paired chat.
  assert.equal(desktop.imOrigin, null, 'the later turn cannot adopt the Web card')
  await s.ask('a', 'From the paired chat')
  await s.flush()
  assert.equal(s.fake.sent.length, 1)
  assert.equal(s.fake.sent[0].chat.key, 'dm-u2')
  assert.match(s.fake.sent[0].text, /From the paired chat/)
  assert.doesNotMatch(s.fake.sent[0].text, /Desktop only/)
})

test('unpairing while a private question waits behind another send cancels its delivery (#4337)', async t => {
  const s = await start()
  t.after(s.stop)
  const conn = await s.addAndPair()
  await s.dm('u1', 'ask me')
  s.imTurn()
  const paired = conn.paired
  const started = Promise.withResolvers()
  const gate = Promise.withResolvers()
  s.fake.beforeSend = async () => {
    started.resolve()
    await gate.promise
  }
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'First reply' }] } })
  await started.promise
  try {
    await s.ask('a', 'Still paired?')
    conn.paired = []
  } finally {
    gate.resolve()
  }
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => entry.text), ['First reply'])
  assert.deepEqual((await s.questions()).a.imWithheld, { reason: 'unroutable', platform: 'feishu' })
  conn.paired = paired
  await s.rt.save()
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => entry.text), ['First reply'], 're-pairing must not resend a withheld card')
  assert.equal((await s.questions()).a.imWithheld.reason, 'unroutable')
  assert.equal(JSON.parse(readFileSync(join(s.home, 'state.json'), 'utf8')).questions.a.imOrigin, null)
  await s.ask('a', 'A new question')
  await s.flush()
  assert.equal(s.fake.sent.length, 2)
  assert.match(s.fake.sent[1].text, /A new question/)
})

test('a dropped question behind image staging cannot be delivered after unpair and reconnect (#4337)', async t => {
  const s = await start()
  t.after(s.stop)
  const conn = await s.addAndPair()
  await s.dm('u1', 'ask me')
  s.imTurn()
  const started = Promise.withResolvers()
  const gate = Promise.withResolvers()
  s.rt.mobileEndpoint = async endpoint => {
    assert.equal(endpoint, 'markdown-image')
    started.resolve()
    await gate.promise
    return { error: 'image unavailable' }
  }
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'Preview ![A](./output/a.png)' }] } })
  await started.promise
  try {
    await s.ask('a', 'Question behind the image')
    await s.rt.imEndpoint('im-update', { id: conn.id, enabled: false })
  } finally {
    gate.resolve()
  }
  await s.flush()
  assert.equal(s.rt.state.questions.a.imOrigin?.chatKey, 'dm-u1', 'stopping alone preserves the route')
  await s.rt.imEndpoint('im-unpair', { id: conn.id, senderId: 'u1' })
  await s.flush()
  await s.rt.imEndpoint('im-update', { id: conn.id, enabled: true })
  await s.dm('u1', 'pair again')
  await s.rt.imEndpoint('im-pair', { id: conn.id, senderId: 'u1', allow: true })
  await s.flush()
  assert.ok(!s.fake.sent.some(entry => entry.text.includes('Question behind the image')),
    'an unsent question cannot cross a pairing change')
  assert.deepEqual((await s.questions()).a.imWithheld, { reason: 'unroutable', platform: 'feishu' })
  assert.equal(JSON.parse(readFileSync(join(s.home, 'state.json'), 'utf8')).questions.a.imOrigin, null)
})

for (const receipt of ['delivered', 'legacy', 'reservation', 'incomplete', 'other binding', 'other chat']) {
  test(`restart checks the original private question receipt before revocation: ${receipt} (#4337)`, async t => {
    let s = await start()
    t.after(() => s.stop())
    const conn = await s.addAndPair()
    await s.dm('u1', 'ask me')
    s.imTurn()
    await s.ask('a', 'Keep my answer?')
    await s.flush()
    assert.equal(s.fake.sent.length, 1)
    const { id, imOrigin } = s.rt.state.questions.a
    await s.rt.imEndpoint('im-unpair', { id: conn.id, senderId: 'u1' })
    await s.flush()
    await s.dispose()

    const file = join(s.home, 'im', `${conn.id}.json`)
    const data = JSON.parse(readFileSync(file, 'utf8'))
    const entry = data.cards[`q:${id}`][0]
    assert.equal(entry.delivered, true)
    if (receipt === 'legacy') delete entry.delivered
    if (receipt === 'reservation') {
      delete entry.messageId
      delete entry.delivered
    }
    if (receipt === 'incomplete') entry.delivered = false
    if (receipt === 'delivered') delete entry.messageId
    if (receipt === 'other binding') entry.binding = 'bot:b'
    if (receipt === 'other chat') entry.chatKey = 'dm-u2'
    writeFileSync(file, JSON.stringify(data))

    s = await start({ home: s.home })
    await s.questions()
    await s.rt.save()
    await s.flush()
    const delivered = receipt === 'delivered' || receipt === 'legacy'
    assert.deepEqual(s.rt.state.questions.a.imOrigin, delivered ? imOrigin : null)
    assert.equal((await s.questions()).a.imWithheld?.reason, delivered ? undefined : 'unroutable')
    await s.dm('u1', 'pair again')
    await s.rt.imEndpoint('im-pair', { id: conn.id, senderId: 'u1', allow: true })
    await s.flush()
    assert.ok(!s.fake.sent.some(item => item.text.includes('Keep my answer?')))
    if (delivered) {
      await s.fake.handlers.onAction({ chat: { key: 'dm-u1', kind: 'direct' }, sender: { id: 'u1' }, data: `q:${id}:1` })
      assert.equal((await s.questions()).a, undefined, 'the original button works after pairing is restored')
    }
  })
}

for (const mode of ['live', 'disabled', 'receipt write failure']) {
  test(`a positive receipt after unpair preserves only the original private question route: ${mode} (#4337)`, async t => {
    const s = await start()
    t.after(s.stop)
    const conn = await s.addAndPair()
    await s.dm('u1', 'ask me')
    s.imTurn()
    const started = Promise.withResolvers()
    const gate = Promise.withResolvers()
    s.fake.beforeSend = () => { started.resolve(); return gate.promise }
    const asking = s.ask('a', 'Deliver once?')
    await started.promise
    const { id, imOrigin } = s.rt.state.questions.a
    const savedOrigin = () => JSON.parse(readFileSync(join(s.home, 'state.json'), 'utf8')).questions.a.imOrigin
    const warnings = []
    s.rt.warn = (...args) => warnings.push(args.join(' '))
    let failed = false
    try {
      await s.rt.imEndpoint('im-unpair', { id: conn.id, senderId: 'u1' })
      if (mode === 'disabled') await s.rt.imEndpoint('im-update', { id: conn.id, enabled: false })
      // Drain the route revocation before allowing an acknowledgement.
      await s.rt.save()
      assert.equal(savedOrigin(), null)
      if (mode === 'receipt write failure') {
        s.rt.imRuntimeWriteBarrier = (connId, temp) => {
          if (failed || connId !== conn.id) return
          const record = JSON.parse(readFileSync(temp, 'utf8')).cards[`q:${id}`]?.[0]
          if (!record?.delivered) return
          failed = true
          throw new Error('test delivery write failed')
        }
      }
    } finally {
      gate.resolve()
    }
    await asking
    await s.flush()
    assert.equal(s.fake.sent.length, 1)
    if (mode === 'receipt write failure') {
      assert.equal(failed, true)
      assert.ok(warnings.some(line => line.includes('test delivery write failed')))
    } else {
      const runtime = JSON.parse(readFileSync(join(s.home, 'im', `${conn.id}.json`), 'utf8'))
      assert.equal(runtime.cards[`q:${id}`][0].delivered, true)
    }
    assert.deepEqual(s.rt.state.questions.a.imOrigin, imOrigin)
    assert.deepEqual(savedOrigin(), imOrigin)
    if (mode === 'disabled') await s.rt.imEndpoint('im-update', { id: conn.id, enabled: true })
    await s.dm('u1', 'pair again')
    await s.rt.imEndpoint('im-pair', { id: conn.id, senderId: 'u1', allow: true })
    await s.flush()
    assert.equal(s.fake.sent.filter(item => item.text.includes('Deliver once?')).length, 1)
    await s.fake.handlers.onAction({ chat: { key: 'dm-u1', kind: 'direct' }, sender: { id: 'u1' }, data: `q:${id}:1` })
    assert.equal((await s.questions()).a, undefined)
  })
}

test('a failed question-route save is reported and retried on the next card diff (#4337)', async t => {
  const s = await start()
  t.after(s.stop)
  const conn = await s.addAndPair()
  await s.dm('u1', 'ask me')
  s.imTurn()
  await s.ask('a', 'Original?')
  await s.flush()
  const question = s.rt.state.questions.a
  question.id += '-unsent'
  conn.paired = []
  const save = s.rt.save
  const warnings = []
  s.rt.warn = (...args) => warnings.push(args.join(' '))
  let tries = 0
  s.rt.save = async (...args) => {
    tries++
    if (tries === 1) throw new Error('test route write failed')
    return save(...args)
  }
  await save()
  await s.flush()
  assert.equal(question.imOrigin, null)
  assert.ok(warnings.some(line => line.includes('test route write failed')))
  await save()
  await s.flush()
  assert.ok(tries >= 2)
  assert.equal(JSON.parse(readFileSync(join(s.home, 'state.json'), 'utf8')).questions.a.imOrigin, null)
})
