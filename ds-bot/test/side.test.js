import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { SIDE_MARKER } from '../src/host/side.js'
import { fakeContext } from './fake-ctx.js'

const user = text => ({ role: 'user', content: [{ type: 'text', text }] })
const assistant = (...blocks) => ({ role: 'assistant', content: blocks })
const call = (id, name = 'read') => ({ type: 'tool-call', id, name, arguments: '{}' })
const result = (id, text = 'ok') => ({ role: 'tool', toolCallId: id, content: [{ type: 'text', text }] })
const stop = text => [{ type: 'text-delta', index: 0, text }, { type: 'finish', reason: { kind: 'stop' } }]
const toolCall = (id = 'c1') => [
  { type: 'tool-call-delta', index: 0, id, name: 'read', argumentsDelta: '{}' },
  { type: 'finish', reason: { kind: 'tool-calls' } },
]
const promptOf = request => request.messages.at(-1).content.find(block => block.type === 'text').text

const team = (extra = {}) => ({
  version: 1,
  mainBotIds: ['b1'],
  whaleStored: true,
  revision: 3,
  bots: {
    b1: {
      id: 'b1', sessionId: 's-now', name: 'Chief', capabilities: [], color: 'deepseek', createdAt: 1,
      segments: [{ sessionId: 's-old', endedAt: 1 }],
    },
  },
  rooms: {
    r1: {
      id: 'r1', named: true, name: 'Launch', members: ['b1'], admin: 'b1', mode: 'everyone', notice: '',
      sessions: { b1: 'g-now' }, segments: { b1: [{ sessionId: 'g-old', endedAt: 1 }] },
    },
  },
  agents: {},
  capabilities: { items: {} },
  exchanges: [],
  exchangeTurns: {},
  works: {},
  questions: {},
  views: {},
  prefs: {},
  ...extra,
})

function makeSession(id, { messages, header, seq = 4, toolHistory, events }) {
  // The anchor fold reads this log. `eventAt` is closed to new callers.
  const history = events ?? []
  const session = {
    id,
    seq,
    events: events ?? [{ seq: 1, type: 'user/message' }],
    writes: 0,
    derived: 0,
    messages,
    header,
    history: toolHistory,
    inheritedEventCount: 0,
    deriveMessages() {
      session.derived += 1
      return session.messages.map(message => ({
        ...message,
        content: Array.isArray(message.content) ? message.content.map(block => ({ ...block })) : message.content,
      }))
    },
    toolHistory() { return session.history },
    requestHeader() { return session.header },
    snapshotEvents() { return history },
    eventAt() { throw new Error('eventAt is closed to new callers') },
    append() { session.writes += 1; session.events.push({ type: 'append' }) },
    followup() { session.writes += 1; session.events.push({ type: 'followup' }) },
  }
  return session
}

// The same register / stateOf face as ctx.sessionProjections: fold the unit
// the host registers over snapshotEvents().
function projectionRegistry(ctx) {
  const units = new Map()
  return {
    register(definition) {
      ctx.effect(() => {
        units.set(definition.key, definition)
        return () => { units.delete(definition.key) }
      }, 'sessionProjections.register()')
    },
    stateOf(session, key) {
      const definition = units.get(key)
      if (definition === undefined) return undefined
      let state = definition.init(session.header, session.inheritedEventCount)
      for (const event of session.snapshotEvents()) state = definition.apply(state, event)
      return state
    },
  }
}

function deferred() {
  let resolve
  let reject
  let settled = false
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail })
  return {
    promise,
    resolve() { if (!settled) { settled = true; resolve() } },
    reject(error) { if (!settled) { settled = true; reject(error) } },
  }
}

// `gate` holds each model call open so a test can see the entry while it is
// still answering. `scripts` are the chunk lists for successive calls; anything
// further gets a short stop. `side` seeds chat files: { botId: [chats] }.
async function setup({ state = team(), scripts = [], gate = false, messages, seq = 4, events, foreignLock = false, side = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-side-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  for (const [botId, chats] of Object.entries(side)) {
    mkdirSync(join(home, 'side'), { recursive: true })
    writeFileSync(join(home, 'side', `${botId}.json`), JSON.stringify(chats))
  }
  if (foreignLock) writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other' }))
  const header = {
    config: { provider: 'deepseek', model: 'aside-model', reasoningEffort: 'high', maxTokens: 8000, temperature: 0.2, stop: ['END'] },
    tools: [{ name: 'read' }, { name: 'pwsh' }],
  }
  const toolHistory = [{ name: 'read' }]
  const session = makeSession('s-now', { messages: messages ?? [user('Look at the file')], header, seq, toolHistory, events })
  const sessions = new Map([[session.id, session]])
  const requests = []
  const resolved = []
  const gates = []
  const queue = [...scripts]
  const services = {}
  const ctx = fakeContext({ services })
  services.sessionProjections = projectionRegistry(ctx)
  ctx.llm = {
    listProviders: () => [],
    listModels: async () => [],
    resolveModelInfo: async () => ({ reasoning: { efforts: [] } }),
    async* stream(options) {
      requests.push(options)
      if (gate) {
        const hold = deferred()
        gates.push(hold)
        const abort = () => hold.reject(Object.assign(new Error('This aside was cancelled.'), { name: 'AbortError' }))
        options.signal?.addEventListener('abort', abort, { once: true })
        try {
          if (options.signal?.aborted) abort()
          await hold.promise
        } finally {
          options.signal?.removeEventListener('abort', abort)
        }
      }
      for (const chunk of queue.shift() ?? stop('Because of the snapshot.')) yield chunk
    },
  }
  ctx.sessionController = {
    resolveAgent: async (sessionId) => {
      resolved.push(sessionId)
      const found = sessions.get(sessionId)
      if (found === undefined) throw new Error(`no session ${sessionId}`)
      return { agent: { id: sessionId, session: found } }
    },
    list: async () => ({ items: [] }),
    projections: async () => null,
    page: async () => ({ records: [], hasMore: false }),
    selectModel: async () => {},
    prompt: async () => {},
  }
  ctx.sessions = { flush: async () => {}, messageProjections: [] }
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  ctx.sessionTitle = { rename: async () => {} }
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => { route = options; return register(options) }
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  let notices = 0
  const saved = rt.stateSaved
  rt.stateSaved = () => { notices += 1; saved?.() }
  await rt.load()
  const callEndpoint = async (endpoint, payload) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
    return response.json()
  }
  const stopRuntime = async () => {
    for (const hold of gates) hold.resolve()
    for (const entry of Object.values(rt.sideView?.() ?? {}).flatMap(chats => chats.flatMap(chat => chat.entries ?? []))) await rt.sideJoin(entry.id)
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { home, ctx, rt, session, sessions, header, toolHistory, requests, resolved, gates, call: callEndpoint, notices: () => notices, stop: stopRuntime }
}

const chatsOf = (rt, botId = 'b1') => rt.sideView?.()[botId] ?? []
const chatOf = (rt, chatId, botId = 'b1') => chatsOf(rt, botId).find(chat => chat.id === chatId)
const chatsFile = (home, botId = 'b1') => JSON.parse(readFileSync(join(home, 'side', `${botId}.json`), 'utf8'))
const totals = (view) => {
  const sums = {}
  for (const [, owner, , kind, input, cacheRead, cacheWrite, output] of view.rows) {
    const name = view.owners[owner].name ?? view.owners[owner].key
    sums[`${name}/${view.kinds[kind]}`] = (sums[`${name}/${view.kinds[kind]}`] ?? 0) + input + cacheRead + cacheWrite + output
  }
  return sums
}

test('a new side chat persists an empty list of entries', async (t) => {
  const env = await setup()
  t.after(() => env.stop())
  const response = await env.call('side-new', { sessionId: 's-now' })
  assert.equal(response.ok, true, response.error?.message)
  const chat = chatOf(env.rt, response.value.chatId)
  assert.equal(chat.botId, 'b1')
  assert.deepEqual(chat.entries, [])
  assert.equal(typeof chat.createdAt, 'number')
  const file = chatsFile(env.home)
  assert.equal(file.length, 1)
  assert.equal(file[0].id, chat.id)
  const saved = JSON.parse(readFileSync(join(env.home, 'state.json'), 'utf8'))
  assert.equal('sideChats' in saved, false)
  const view = await env.call('state', {})
  assert.equal(view.ok, true)
  assert.equal(view.value.sideChats.b1.length, 1)
  assert.equal(view.value.sideChats.b1[0].id, chat.id)
})

test('a side question answers from a snapshot and writes nothing into the session', async (t) => {
  const env = await setup({
    gate: true,
    messages: [user('Look at the file'), assistant({ type: 'text', text: 'Reading it.' }, call('c1'))],
  })
  t.after(() => env.stop())
  const { rt, session, requests, header, toolHistory } = env
  const before = JSON.stringify(session.events)
  const response = await env.call('side-ask', { sessionId: 's-now', text: 'what changed?' })
  assert.equal(response.ok, true, response.error?.message)
  assert.equal(typeof response.value.chatId, 'string')
  assert.equal(typeof response.value.entryId, 'string')
  const chat = chatOf(rt, response.value.chatId)
  const [entry] = chat.entries
  assert.equal(entry.id, response.value.entryId)
  assert.equal(entry.status, 'answering')
  assert.equal(entry.question, 'what changed?')
  assert.equal(entry.answer, '')
  assert.equal(session.writes, 0)
  assert.equal(JSON.stringify(session.events), before)
  assert.equal(requests.length, 1)
  const request = requests[0]
  assert.equal(request.provider, 'deepseek')
  assert.equal(request.model, 'aside-model')
  assert.equal(request.reasoningEffort, 'high')
  assert.equal(request.maxTokens, header.config.maxTokens)
  assert.equal(request.temperature, 0.2)
  assert.deepEqual(request.stop, ['END'])
  assert.equal(request.sessionId, 's-now')
  assert.equal(request.toolHistory, toolHistory)
  assert.notEqual(request.tools, header.tools)
  assert.deepEqual(request.tools.map(tool => tool.name), ['read', 'pwsh'])
  // The pending tool call did not make the snapshot; the pair list is empty.
  assert.deepEqual(request.messages.slice(0, -1).map(message => message.role), ['user'])
  assert.equal(request.messages[0].content[0].text, 'Look at the file')
  const prompt = promptOf(request)
  assert.equal(prompt.startsWith(`${SIDE_MARKER}\n`), true)
  for (const line of [
    'Answer from the conversation so far, based on progress up to this snapshot, and from this side chat.',
    'Do not call any tool.',
    'If the answer needs information that is not in the conversation, say so.',
    'Never claim to have done anything.',
  ]) assert.ok(prompt.includes(line), line)
  assert.ok(prompt.endsWith('what changed?'))
  assert.equal(rt.ownRequest(request), true)
  env.gates[0].resolve()
  await rt.sideJoin(entry.id)
  assert.equal(entry.status, 'done')
  assert.equal(entry.answer, 'Because of the snapshot.')
  assert.equal(typeof entry.finishedAt, 'number')
  assert.equal(entry.error, undefined)
  assert.equal(chat.updatedAt, entry.finishedAt)
  assert.equal(session.writes, 0)
  assert.equal(JSON.stringify(session.events), before)
  const file = chatsFile(env.home)
  assert.equal(file.length, 1)
  assert.equal(file[0].entries[0].status, 'done')
  const meter = env.ctx.listeners.get('llm/stream').at(-1)
  for (const options of requests) {
    for await (const chunk of meter(options, async function* () {
      yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 3 } }
    })) assert.equal(chunk.type, 'usage')
  }
  const usage = await env.call('usage', { timeZone: 'UTC' })
  assert.equal(usage.ok, true)
  assert.equal(totals(usage.value)['Chief/side'], 15)
})

test('a finished tool batch and its tool history go through unchanged', async (t) => {
  const env = await setup({
    messages: [user('Look'), assistant(call('a'), call('b')), result('a'), result('b'), user('Thanks')],
  })
  t.after(() => env.stop())
  const response = await env.call('side-ask', { sessionId: 's-now', text: 'status?' })
  await env.rt.sideJoin(response.value.entryId)
  assert.deepEqual(env.requests[0].messages.slice(0, -1).map(message => [message.role, message.toolCallId]), [
    ['user', undefined], ['assistant', undefined], ['tool', 'a'], ['tool', 'b'], ['user', undefined],
  ])
  assert.equal(env.requests[0].toolHistory, env.toolHistory)
})

test('a Bot id or an earlier private part asks the current part', async (t) => {
  const env = await setup({ seq: 0 })
  t.after(() => env.stop())
  const past = await env.call('side-ask', { sessionId: 's-old', text: 'from the old part' })
  const bot = await env.call('side-ask', { sessionId: 'b1', chatId: past.value.chatId, text: 'from the bot' })
  await env.rt.sideJoin(past.value.entryId)
  await env.rt.sideJoin(bot.value.entryId)
  assert.deepEqual(env.resolved, ['s-now', 's-now'])
})

test('group chats, an empty question, and a missing route are refused', async (t) => {
  const env = await setup({ gate: true })
  t.after(() => env.stop())
  const { session } = env
  const refuse = async (endpoint, payload, message, code = 'bot/refused') => {
    const response = await env.call(endpoint, payload)
    assert.equal(response.ok, false)
    assert.equal(response.error.message, message)
    assert.equal(response.error.code, code)
  }
  await refuse('side-ask', { sessionId: 'g-now', text: 'in the group' }, "Side chat is only available in a Bot's private chat.")
  await refuse('side-ask', { sessionId: 'g-old', text: 'in the old group part' }, "Side chat is only available in a Bot's private chat.")
  await refuse('side-ask', { sessionId: 'r1', text: 'in the room' }, "Side chat is only available in a Bot's private chat.")
  await refuse('side-new', { sessionId: 'g-now' }, "Side chat is only available in a Bot's private chat.")
  await refuse('side-ask', { text: 'no session' }, 'Nothing to ask', 'bot/invalid')
  await refuse('side-new', {}, 'Nothing to open', 'bot/invalid')
  await refuse('side-ask', { sessionId: 's-now', text: '   ' }, 'Write a question.', 'bot/invalid')
  await refuse('side-ask', { sessionId: 'missing', text: 'hello' }, 'Unknown Bot')
  assert.equal(session.derived, 0)
  assert.deepEqual(env.resolved, [])
  assert.equal(env.requests.length, 0)
  const saved = env.header.config
  env.header.config = {}
  await refuse('side-ask', { sessionId: 's-now', text: 'hello' }, 'This Bot has not called a model yet. Send a normal message first.')
  env.header.config = saved
  assert.equal(env.requests.length, 0)
  assert.equal(chatsOf(env.rt).length, 0)
  assert.equal(session.writes, 0)
})

test('a chat answering one question refuses a second, and recent skips it', async (t) => {
  const env = await setup({ gate: true })
  t.after(() => env.stop())
  const first = await env.call('side-ask', { sessionId: 's-now', text: 'one' })
  assert.equal(first.ok, true)
  const chat = chatOf(env.rt, first.value.chatId)
  assert.equal(chat.entries[0].status, 'answering')
  const busy = await env.call('side-ask', { sessionId: 's-now', chatId: first.value.chatId, text: 'two' })
  assert.equal(busy.ok, false)
  assert.equal(busy.error.message, 'Wait for the answer, or cancel it.')
  // `recent` sees the answering last entry and starts a fresh chat instead.
  const recent = await env.call('side-ask', { sessionId: 's-now', recent: true, text: 'two' })
  assert.equal(recent.ok, true)
  assert.notEqual(recent.value.chatId, first.value.chatId)
  env.gates.forEach(hold => hold.resolve())
  await env.rt.sideJoin(first.value.entryId)
  await env.rt.sideJoin(recent.value.entryId)
  assert.equal(chat.entries[0].status, 'done')
  assert.equal(chatsOf(env.rt).length, 2)
})

test('recent reuses the most recently updated quiet chat', async (t) => {
  const chats = [
    { id: 'older', botId: 'b1', sessionId: 's-now', createdAt: 1, updatedAt: 2, entries: [{ id: 'e1', question: 'old', answer: 'a', status: 'done', createdAt: 1, finishedAt: 2 }] },
    { id: 'newer', botId: 'b1', sessionId: 's-now', createdAt: 2, updatedAt: 5, entries: [{ id: 'e2', question: 'new', answer: 'b', status: 'done', createdAt: 4, finishedAt: 5 }] },
  ]
  const env = await setup({ side: { b1: chats }, gate: true })
  t.after(() => env.stop())
  // 'newer' ends in an answering entry while its question is still open.
  const held = await env.call('side-ask', { sessionId: 's-now', chatId: 'newer', text: 'wait' })
  assert.equal(held.ok, true)
  const picked = await env.call('side-ask', { sessionId: 's-now', recent: true, text: 'follow-up' })
  assert.equal(picked.ok, true)
  assert.equal(picked.value.chatId, 'older')
  env.gates.forEach(hold => hold.resolve())
  await env.rt.sideJoin(picked.value.entryId)
  await env.rt.sideJoin(held.value.entryId)
})

test('a follow-up carries the chat\'s finished pairs in order and skips the rest', async (t) => {
  const chats = [
    { id: 'chat', botId: 'b1', createdAt: 1, updatedAt: 9, entries: [
      { id: 'e1', question: 'first', answer: 'one.', status: 'done', createdAt: 1, finishedAt: 2 },
      { id: 'e2', question: 'second', answer: 'two.', status: 'done', createdAt: 3, finishedAt: 4 },
      { id: 'e3', question: 'failed', answer: '', status: 'failed', error: 'oops', createdAt: 5, finishedAt: 6 },
      { id: 'e4', question: 'cancelled', answer: '', status: 'cancelled', createdAt: 7, finishedAt: 8 },
    ] },
    { id: 'other', botId: 'b1', createdAt: 2, updatedAt: 3, entries: [
      { id: 'o1', question: 'not this chat', answer: 'nope', status: 'done', createdAt: 2, finishedAt: 3 },
    ] },
  ]
  const env = await setup({ side: { b1: chats } })
  t.after(() => env.stop())
  const response = await env.call('side-ask', { sessionId: 's-now', chatId: 'chat', text: 'follow-up' })
  await env.rt.sideJoin(response.value.entryId)
  const messages = env.requests[0].messages
  assert.deepEqual(messages.slice(0, -1).map(message => [message.role, message.content[0].text]), [
    ['user', 'Look at the file'],
    ['user', 'first'],
    ['assistant', 'one.'],
    ['user', 'second'],
    ['assistant', 'two.'],
  ])
  // The assembler reads `source` on every assistant message.
  assert.deepEqual(messages[2].source, { kind: 'model', provider: 'deepseek', model: 'aside-model' })
  assert.ok(promptOf(env.requests[0]).endsWith('follow-up'))
})

test('every question takes a fresh snapshot of the main chat', async (t) => {
  const env = await setup()
  t.after(() => env.stop())
  const first = await env.call('side-ask', { sessionId: 's-now', text: 'one' })
  await env.rt.sideJoin(first.value.entryId)
  env.session.messages.push(user('A new turn landed'))
  const second = await env.call('side-ask', { sessionId: 's-now', chatId: first.value.chatId, text: 'two' })
  await env.rt.sideJoin(second.value.entryId)
  assert.equal(env.requests.length, 2)
  const texts = request => request.messages.slice(0, -1).map(message => message.content[0].text)
  assert.equal(texts(env.requests[0]).includes('A new turn landed'), false)
  assert.equal(texts(env.requests[1]).includes('A new turn landed'), true)
})

test('cancel aborts the call and marks the entry cancelled', async (t) => {
  const env = await setup({ gate: true })
  t.after(() => env.stop())
  const asked = await env.call('side-ask', { sessionId: 's-now', text: 'hold' })
  assert.equal(asked.ok, true)
  const entry = chatOf(env.rt, asked.value.chatId).entries[0]
  assert.equal(entry.status, 'answering')
  const cancelled = await env.call('side-cancel', { chatId: asked.value.chatId, entryId: entry.id })
  assert.deepEqual(cancelled, { ok: true, value: { answering: true } })
  assert.equal(entry.status, 'cancelled')
  assert.equal(typeof entry.finishedAt, 'number')
  assert.equal(env.requests[0].signal.aborted, true)
  await env.rt.sideJoin(entry.id)
  assert.equal(entry.status, 'cancelled')
  assert.equal(env.session.writes, 0)
  const again = await env.call('side-cancel', { chatId: asked.value.chatId, entryId: entry.id })
  assert.deepEqual(again, { ok: true, value: { answering: false } })
  const missing = await env.call('side-cancel', { chatId: asked.value.chatId, entryId: 'gone' })
  assert.equal(missing.ok, false)
  assert.equal(missing.error.message, 'This side question is no longer here.')
  const gone = await env.call('side-cancel', { chatId: 'gone', entryId: 'gone' })
  assert.equal(gone.error.message, 'This side chat is no longer here.')
  const blank = await env.call('side-cancel', { chatId: asked.value.chatId })
  assert.equal(blank.error.message, 'Nothing to cancel')
})

test('closing a chat deletes it and rewrites the file', async (t) => {
  const env = await setup({ gate: true })
  t.after(() => env.stop())
  const asked = await env.call('side-ask', { sessionId: 's-now', text: 'hold' })
  assert.equal(asked.ok, true)
  const other = await env.call('side-new', { sessionId: 's-now' })
  assert.equal(other.ok, true)
  assert.equal(chatsOf(env.rt).length, 2)
  const signal = env.requests[0].signal
  const closed = await env.call('side-close', { chatId: asked.value.chatId })
  assert.deepEqual(closed, { ok: true, value: {} })
  assert.equal(signal.aborted, true)
  assert.equal(chatsOf(env.rt).length, 1)
  assert.equal(chatsOf(env.rt)[0].id, other.value.chatId)
  const file = chatsFile(env.home)
  assert.equal(file.length, 1)
  assert.equal(file[0].id, other.value.chatId)
  const again = await env.call('side-close', { chatId: 'gone' })
  assert.deepEqual(again, { ok: true, value: {} })
})

test('a restart marks an entry that was still answering as failed', async (t) => {
  const env = await setup({
    side: {
      b1: [
        { id: 'chat', botId: 'b1', createdAt: 1, updatedAt: 10, entries: [
          { id: 'live', question: 'Still going?', answer: '', status: 'answering', createdAt: 10 },
          { id: 'old', question: 'Earlier?', answer: 'Yes.', status: 'done', createdAt: 8, finishedAt: 9 },
        ] },
      ],
    },
  })
  t.after(() => env.stop())
  const [live, old] = chatOf(env.rt, 'chat').entries
  assert.equal(live.status, 'failed')
  assert.equal(live.error, 'DS Bot restarted before this answer finished.')
  assert.equal(typeof live.finishedAt, 'number')
  assert.equal(old.status, 'done')
  const file = chatsFile(env.home)
  assert.equal(file[0].entries[0].status, 'failed')
  assert.equal(file[0].entries[1].status, 'done')
  const saved = JSON.parse(readFileSync(join(env.home, 'state.json'), 'utf8'))
  assert.equal('sideChats' in saved, false)
  assert.equal(saved.revision, 3)
})

test('a tool call is asked again once, then the entry fails if it calls a tool again', async (t) => {
  const once = await setup({ scripts: [toolCall('c1'), stop('The file is ready.')] })
  t.after(() => once.stop())
  const asked = await once.call('side-ask', { sessionId: 's-now', text: 'where is it?' })
  await once.rt.sideJoin(asked.value.entryId)
  assert.equal(once.requests.length, 2)
  assert.equal(promptOf(once.requests[0]).includes('Answer in text only.'), false)
  assert.equal(promptOf(once.requests[1]).includes('Do not call any tool. Answer in text only.'), true)
  assert.equal(promptOf(once.requests[1]).startsWith(`${SIDE_MARKER}\n`), true)
  const entry = chatOf(once.rt, asked.value.chatId).entries[0]
  assert.equal(entry.status, 'done')
  assert.equal(entry.answer, 'The file is ready.')

  const twice = await setup({ scripts: [toolCall('c1'), toolCall('c2')] })
  t.after(() => twice.stop())
  const again = await twice.call('side-ask', { sessionId: 's-now', text: 'try the tool' })
  await twice.rt.sideJoin(again.value.entryId)
  const failed = chatOf(twice.rt, again.value.chatId).entries[0]
  assert.equal(twice.requests.length, 2)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.answer, '')
  assert.equal(failed.error, 'The model called a tool again after being told not to, so this aside was not answered.')
})

test('an empty answer, a provider abort, and a cut-off answer fail the entry', async (t) => {
  const empty = await setup({ scripts: [[{ type: 'text-delta', index: 0, text: '  \n' }, { type: 'finish', reason: { kind: 'stop' } }]] })
  t.after(() => empty.stop())
  const blank = await empty.call('side-ask', { sessionId: 's-now', text: 'anything?' })
  await empty.rt.sideJoin(blank.value.entryId)
  assert.equal(chatOf(empty.rt, blank.value.chatId).entries[0].status, 'failed')
  assert.equal(chatOf(empty.rt, blank.value.chatId).entries[0].error, 'The model wrote nothing.')

  const aborted = await setup({
    scripts: [[{ type: 'finish', reason: { kind: 'aborted', failure: { message: 'the provider stopped' } } }]],
  })
  t.after(() => aborted.stop())
  const stopped = await aborted.call('side-ask', { sessionId: 's-now', text: 'hello' })
  await aborted.rt.sideJoin(stopped.value.entryId)
  assert.equal(chatOf(aborted.rt, stopped.value.chatId).entries[0].status, 'failed')
  assert.equal(chatOf(aborted.rt, stopped.value.chatId).entries[0].error, 'the provider stopped')

  const cut = await setup({
    scripts: [[
      { type: 'text-delta', index: 0, text: 'Partial answer' },
      { type: 'finish', reason: { kind: 'max-tokens' } },
    ]],
  })
  t.after(() => cut.stop())
  const partial = await cut.call('side-ask', { sessionId: 's-now', text: 'go on' })
  await cut.rt.sideJoin(partial.value.entryId)
  const entry = chatOf(cut.rt, partial.value.chatId).entries[0]
  assert.equal(entry.status, 'failed')
  assert.equal(entry.answer, 'Partial answer')
  assert.equal(entry.error, 'Answer cut off at the output limit.')
  assert.equal(entry.finish, 'max-tokens')
})

test('deleting a Bot aborts its flights and removes the chat file', async (t) => {
  const state = team()
  state.bots.b2 = { id: 'b2', sessionId: 's-b2', name: 'Side', capabilities: [], color: 'deepseek', createdAt: 2 }
  const env = await setup({ state, gate: true })
  t.after(() => env.stop())
  env.sessions.set('s-b2', makeSession('s-b2', {
    messages: [user('Side work')],
    header: env.header,
    seq: 3,
    toolHistory: [],
  }))
  const response = await env.call('side-ask', { sessionId: 'b2', text: 'hold this' })
  assert.equal(response.ok, true, response.error?.message)
  const signal = env.requests[0].signal
  assert.equal(chatOf(env.rt, response.value.chatId, 'b2').entries[0].status, 'answering')
  await env.rt.deleteBot('b2')
  assert.equal(signal.aborted, true)
  assert.equal(env.rt.botOf('b2'), undefined)
  assert.equal(env.rt.sideView().b2, undefined)
  assert.equal(existsSync(join(env.home, 'side', 'b2.json')), false)
  const saved = JSON.parse(readFileSync(join(env.home, 'state.json'), 'utf8'))
  assert.equal(saved.bots.b2, undefined)
  assert.equal(saved.bots.b1.id, 'b1')
})

test('unloading the plugin aborts a question that is still answering', async (t) => {
  const env = await setup({ gate: true })
  t.after(() => env.stop())
  const response = await env.call('side-ask', { sessionId: 's-now', text: 'hold this' })
  assert.equal(response.ok, true, response.error?.message)
  const entry = chatOf(env.rt, response.value.chatId).entries[0]
  const signal = env.requests[0].signal
  await env.ctx.dispose()
  assert.equal(signal.aborted, true)
  await env.rt.sideJoin(entry.id)
  assert.equal(entry.status, 'answering')
  const file = chatsFile(env.home)
  assert.equal(file[0].entries[0].status, 'answering')
})

test('a second host reads chats but never writes or answers', async (t) => {
  const env = await setup({
    foreignLock: true,
    side: {
      b1: [
        { id: 'chat', botId: 'b1', createdAt: 1, updatedAt: 10, entries: [
          { id: 'live', question: 'Still going?', answer: '', status: 'answering', createdAt: 10 },
          { id: 'old', question: 'Earlier?', answer: 'Yes.', status: 'done', createdAt: 8, finishedAt: 9 },
        ] },
      ],
    },
  })
  t.after(() => env.stop())
  assert.equal(typeof env.rt.readOnly(), 'string')
  const [live, old] = chatOf(env.rt, 'chat').entries
  assert.equal(live.status, 'answering')
  assert.equal(live.error, undefined)
  assert.equal(old.status, 'done')
  const file = chatsFile(env.home)
  assert.equal(file[0].entries[0].status, 'answering')
  const made = await env.call('side-new', { sessionId: 's-now' })
  assert.equal(made.ok, false)
  assert.equal(made.error.code, 'bot/read-only')
  const asked = await env.call('side-ask', { sessionId: 's-now', text: 'hello' })
  assert.equal(asked.ok, false)
  assert.equal(asked.error.code, 'bot/read-only')
  assert.equal(env.requests.length, 0)
  assert.equal(existsSync(join(env.home, 'side', 'b1.json')), true)
})

test('a side question retries transient TRANSPORT failures and stops immediately if aborted in backoff', async (t) => {
  const recovered = await setup({
    scripts: [
      [
        { type: 'text-delta', index: 0, text: 'broken partial ' },
        { type: 'finish', reason: { kind: 'error', failure: { code: 'TRANSPORT', message: 'DeepSeek Messages transport failed' } } },
      ],
      [
        { type: 'text-delta', index: 0, text: 'Clean answer.' },
        { type: 'finish', reason: { kind: 'stop' } },
      ],
    ],
  })
  recovered.rt.config.llmRetryBackoff = { initialDelayMs: 1, maxDelayMs: 5 }
  t.after(() => recovered.stop())
  const asked = await recovered.call('side-ask', { sessionId: 's-now', text: 'quick check' })
  await recovered.rt.sideJoin(asked.value.entryId)
  const entry = chatOf(recovered.rt, asked.value.chatId).entries[0]
  assert.equal(recovered.requests.length, 2)
  assert.equal(entry.status, 'done')
  assert.equal(entry.answer, 'Clean answer.')
})


test('a chat being cleared refuses new side questions until clearing ends', async (t) => {
  const h = await setup()
  t.after(h.stop)
  const { rt } = h
  const asked = await rt.sideNew({ sessionId: 's-now' })
  await rt.sideAsk({ sessionId: 's-now', chatId: asked.chatId, text: 'before clear' })
  assert.equal(chatsOf(rt, 'b1').length, 1)
  rt.isClearingBot = () => true
  await assert.rejects(rt.sideNew({ sessionId: 's-now' }), error => error?.code === 'bot/busy')
  await assert.rejects(rt.sideAsk({ sessionId: 's-now', chatId: asked.chatId, text: 'during clear' }), error => error?.code === 'bot/busy')
  rt.isClearingBot = () => false
  await rt.sideAsk({ sessionId: 's-now', chatId: asked.chatId, text: 'after clear' })
  await rt.sideJoin(chatOf(rt, asked.chatId).entries.at(-1).id)
  assert.equal(chatsOf(rt, 'b1').length, 1, 'the chat keeps working once clearing ends')
})

test('a clear that starts while a side chat is being read does not create a ghost chat', async (t) => {
  const h = await setup()
  t.after(h.stop)
  const { rt } = h
  const made = await rt.sideNew({ sessionId: 's-now' })
  await rt.sideAsk({ sessionId: 's-now', chatId: made.chatId, text: 'before clear' })
  const chatsBefore = chatsOf(rt, 'b1').length
  const fileBefore = chatsFile(h.home)
  const outcomes = [false, false, true]
  rt.isClearingBot = () => (outcomes.length > 0 ? outcomes.shift() : true)
  await assert.rejects(rt.sideNew({ sessionId: 's-now' }), error => error?.code === 'bot/busy')
  assert.equal(chatsOf(rt, 'b1').length, chatsBefore, 'no chat is created once the clear has started')
  assert.deepEqual(chatsFile(h.home), fileBefore, 'the saved chats are untouched')
})

test('a side question that races the clear fails instead of returning a dead entry', async (t) => {
  const h = await setup()
  t.after(h.stop)
  const { rt } = h
  const made = await rt.sideNew({ sessionId: 's-now' })
  const origSave = rt.save
  let flipped = false
  rt.save = async (...args) => {
    const out = await origSave(...args)
    if (!flipped) {
      flipped = true
      rt.isClearingBot = () => true
    }
    return out
  }
  await assert.rejects(rt.sideAsk({ sessionId: 's-now', chatId: made.chatId, text: 'racing the clear' }), error => error?.code === 'bot/busy')
  rt.isClearingBot = () => false
  const chat = chatOf(rt, made.chatId)
  assert.equal((chat.entries ?? []).length, 0, 'the racing entry does not stay in the chat')
  assert.equal(chatsFile(h.home).at(-1).entries.length, 0, 'the saved file has no racing entry either')
})

test('a side question whose list a completed clear detached is refused as busy, not orphaned', async (t) => {
  const h = await setup({ side: { b1: [{ id: 'chat', botId: 'b1', createdAt: 1, updatedAt: 10, entries: [{ id: 'e1', question: 'Q?', answer: 'A', status: 'done', createdAt: 5 }] }] } })
  t.after(h.stop)
  const { rt, home } = h
  await rt.sideView()
  const asking = rt.sideAsk({ sessionId: 's-now', chatId: 'chat', text: 'racing the completed clear' })
  asking.catch(() => {})
  await rt.clearBotSideChats('b1')
  await assert.rejects(asking, error => error?.code === 'bot/busy')
  assert.equal(chatsOf(rt, 'b1').length, 0, 'the cleared side chats stay gone')
  assert.equal(existsSync(join(home, 'side', 'b1.json')), false, 'no orphan entry or file is written after the clear')
})

test('a side question whose chat switched to a new part while it was being prepared is refused as stale', async (t) => {
  const h = await setup()
  t.after(h.stop)
  const { rt } = h
  const made = await rt.sideNew({ sessionId: 's-now' })
  const first = await rt.sideAsk({ sessionId: 's-now', chatId: made.chatId, text: 'before switch' })
  await rt.sideJoin(first.entryId)
  const origResolve = rt.resolveAgent
  let raced = false
  rt.resolveAgent = async (...args) => {
    if (!raced) {
      raced = true
      rt.state.bots.b1.sessionId = 's-next'
      rt.chatOwners.set('s-next', 'b1')
    }
    return origResolve(...args)
  }
  await assert.rejects(rt.sideAsk({ sessionId: 's-now', chatId: made.chatId, text: 'racing the part switch' }), error => error?.code === 'bot/stale')
  const chat = chatOf(rt, made.chatId)
  assert.equal((chat.entries ?? []).length, 1, 'the stale entry does not stay in the chat')
})

test('a side new chat whose save races a completed clear is refused and leaves no ghost chat', async (t) => {
  const h = await setup()
  t.after(h.stop)
  const { rt, home } = h
  const origSave = rt.save
  let raced = false
  rt.save = async (...args) => {
    const out = await origSave(...args)
    if (!raced) {
      raced = true
      await rt.clearBotSideChats('b1')
    }
    return out
  }
  await assert.rejects(rt.sideNew({ sessionId: 's-now' }), error => error?.code === 'bot/busy')
  assert.equal(chatsOf(rt, 'b1').length, 0, 'the cleared side chats stay gone')
  assert.equal(existsSync(join(home, 'side', 'b1.json')), false, 'the racing new chat is not saved back')
})

test('side chats that cannot be deleted do not come back from the file', async (t) => {
  const h = await setup({
    side: {
      b1: [{ id: 'chat', botId: 'b1', createdAt: 1, updatedAt: 10, entries: [{ id: 'e1', question: 'Q?', answer: 'A', status: 'done', createdAt: 5 }] }],
    },
  })
  t.after(h.stop)
  const { rt, home } = h
  rmSync(join(home, 'side', 'b1.json'), { force: true })
  mkdirSync(join(home, 'side', 'b1.json'))
  await rt.clearBotSideChats('b1')
  assert.equal(chatsOf(rt, 'b1').length, 0, 'the in-memory chats are gone even when the file cannot be removed')
})

test('a scoped side-chat clear keeps a concurrently created fresh chat and writes no ghost', async (t) => {
  const h = await setup({
    side: {
      b1: [{ id: 'old', botId: 'b1', sessionId: 's-old', createdAt: 1, updatedAt: 2, entries: [{ id: 'e-old', question: 'Old?', answer: 'Yes', status: 'done', createdAt: 3 }] }],
    },
  })
  t.after(h.stop)
  const { rt, home } = h
  assert.equal(chatsOf(rt, 'b1').length, 1)
  const origSave = rt.save
  let raced = false
  rt.save = async (...args) => {
    const out = await origSave(...args)
    if (!raced) {
      raced = true
      await rt.clearBotSideChats('b1', ['s-old'])
    }
    return out
  }
  const made = await rt.sideNew({ sessionId: 's-now' })
  rt.save = origSave
  assert.equal(raced, true, 'the clear ran while sideNew was persisting')
  const chats = chatsOf(rt, 'b1')
  assert.deepEqual(chats.map(chat => chat.id), [made.chatId], 'the old chat is removed and the fresh chat stays')
  assert.deepEqual(chatsFile(home).map(chat => chat.id), [made.chatId], 'no ghost chat is written to disk')
})

test('a scoped side-chat clear keeps an entry being persisted for the fresh chat', async (t) => {
  const h = await setup({
    side: {
      b1: [
        { id: 'old', botId: 'b1', sessionId: 's-old', createdAt: 1, updatedAt: 2, entries: [{ id: 'e-old', question: 'Old?', answer: 'Yes', status: 'done', createdAt: 3 }] },
        { id: 'fresh', botId: 'b1', sessionId: 's-now', createdAt: 1, updatedAt: 2, entries: [] },
      ],
    },
  })
  t.after(h.stop)
  const { rt, home } = h
  assert.equal(chatsOf(rt, 'b1').length, 2)
  const origSave = rt.save
  let raced = false
  rt.save = async (...args) => {
    const out = await origSave(...args)
    if (!raced) {
      raced = true
      await rt.clearBotSideChats('b1', ['s-old'])
    }
    return out
  }
  const asked = await rt.sideAsk({ sessionId: 's-now', chatId: 'fresh', text: 'fresh question' })
  rt.save = origSave
  await rt.sideJoin(asked.entryId)
  assert.equal(raced, true, 'the clear ran while sideAsk was persisting')
  const chats = chatsOf(rt, 'b1')
  assert.deepEqual(chats.map(chat => chat.id), ['fresh'], 'the old chat is removed and the fresh chat stays')
  assert.deepEqual(chats[0].entries.map(entry => entry.id), [asked.entryId], 'the fresh entry survives')
  assert.deepEqual(chatsFile(home).map(chat => chat.id), ['fresh'], 'no old chat is left on disk')
  assert.deepEqual(chatsFile(home)[0].entries.map(entry => entry.id), [asked.entryId], 'no ghost answering entry is left on disk')
})

test('a scoped side-chat clear whose file cannot be removed still rewrites an empty list', async (t) => {
  const h = await setup({
    side: {
      b1: [{ id: 'chat-old', botId: 'b1', sessionId: 's-old', createdAt: 1, updatedAt: 2, entries: [{ id: 'e1', question: 'Q?', answer: 'A', status: 'done', createdAt: 5 }] }],
    },
  })
  t.after(h.stop)
  const { rt, home, ctx } = h
  assert.equal(chatsOf(rt, 'b1').length, 1)
  rmSync(join(home, 'side', 'b1.json'), { force: true })
  mkdirSync(join(home, 'side', 'b1.json'))
  writeFileSync(join(home, 'side', 'b1.json', 'keep.txt'), 'blocked')
  const warnings = []
  const origWarn = ctx.logger.warn
  ctx.logger.warn = (...args) => warnings.push(args.map(String).join(' '))
  try {
    await rt.clearBotSideChats('b1', ['s-old'])
  } finally {
    ctx.logger.warn = origWarn
  }
  assert.equal(chatsOf(rt, 'b1').length, 1, 'the chat is restored in memory so the failed clear can be retried')
  assert.ok(warnings.some(line => line.includes('side chats of b1 not removed')), warnings.join('\n'))
  assert.ok(warnings.some(line => line.includes('side chats of b1 not saved')), `the empty list rewrite was attempted: ${warnings.join('\n')}`)
})

test('a scoped side-chat clear retries the disk write after a failed save', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const h = await setup({
    side: {
      b1: [
        { id: 'old', botId: 'b1', sessionId: 's-old', createdAt: 1, updatedAt: 2, entries: [{ id: 'e-old', question: 'Old?', answer: 'Yes', status: 'done', createdAt: 3 }] },
        { id: 'fresh', botId: 'b1', sessionId: 's-now', createdAt: 1, updatedAt: 2, entries: [] },
      ],
    },
  })
  t.after(h.stop)
  const { rt, home } = h
  assert.equal(chatsOf(rt, 'b1').length, 2)
  const sideDir = join(home, 'side')
  chmodSync(sideDir, 0o555)
  t.after(() => { try { chmodSync(sideDir, 0o755) } catch {} })
  const first = await rt.clearBotSideChats('b1', ['s-old'])
  chmodSync(sideDir, 0o755)
  assert.equal(first, false, 'the failed write is reported')
  assert.equal(chatsOf(rt, 'b1').length, 2, 'the removed old chat is put back so a retry sees it')
  const second = await rt.clearBotSideChats('b1', ['s-old'])
  assert.equal(second, true)
  assert.deepEqual(chatsOf(rt, 'b1').map(chat => chat.id), ['fresh'])
  assert.deepEqual(chatsFile(home).map(chat => chat.id), ['fresh'], 'the retry removes the old chat from disk')
})

test('a scoped side-chat clear whose delete fails puts the chats back and retries', async (t) => {
  const h = await setup({
    side: {
      b1: [{ id: 'old', botId: 'b1', sessionId: 's-old', createdAt: 1, updatedAt: 2, entries: [{ id: 'e-old', question: 'Old?', answer: 'Yes', status: 'done', createdAt: 3 }] }],
    },
  })
  t.after(h.stop)
  const { rt, home } = h
  assert.equal(chatsOf(rt, 'b1').length, 1)
  const file = join(home, 'side', 'b1.json')
  rmSync(file, { force: true })
  mkdirSync(file)
  writeFileSync(join(file, 'keep.txt'), 'blocked')
  const first = await rt.clearBotSideChats('b1', ['s-old'])
  assert.equal(first, false, 'the failed delete is reported')
  assert.equal(chatsOf(rt, 'b1').length, 1, 'the chat is restored for the retry')
  rt.state.bots.b1.retiredChatSessions = ['s-old']
  assert.equal(chatsOf(rt, 'b1').length, 0, 'a restored chat whose Session was retired stays hidden from the panel')
  rmSync(file, { recursive: true, force: true })
  writeFileSync(file, JSON.stringify([{ id: 'old', botId: 'b1', sessionId: 's-old', createdAt: 1, updatedAt: 2, entries: [] }]))
  const second = await rt.clearBotSideChats('b1', ['s-old'])
  assert.equal(second, true)
  assert.equal(chatsOf(rt, 'b1').length, 0)
  assert.equal(existsSync(file), false, 'the retry removes the old chat file left on disk')
})

test('a scoped side-chat clear reads the disk file even while the Bot clear guard is held', async (t) => {
  const h = await setup({
    side: {
      b1: [{ id: 'chat-old', botId: 'b1', sessionId: 's-old', createdAt: 1, updatedAt: 2, entries: [{ id: 'e1', question: 'Q?', answer: 'A', status: 'done', createdAt: 5 }] }],
    },
  })
  t.after(h.stop)
  const { rt, home } = h
  // A Bot unknown to this host's cache (e.g. created on the previous writer) whose
  // file exists on disk while the clear guard is active.
  rt.state.bots.b2 = { id: 'b2', sessionId: 's-b2', name: 'Second', capabilities: [], color: 'deepseek', createdAt: 2 }
  writeFileSync(join(home, 'side', 'b2.json'), JSON.stringify([
    { id: 'chat-old', botId: 'b2', sessionId: 's-old', createdAt: 1, updatedAt: 2, entries: [{ id: 'e1', question: 'Q?', answer: 'A', status: 'done', createdAt: 5 }] },
  ]))
  const realClearing = rt.isClearingBot
  rt.isClearingBot = (botId) => botId === 'b2' || realClearing?.(botId) === true
  try {
    const ok = await rt.clearBotSideChats('b2', ['s-old'])
    assert.equal(ok, true)
  } finally {
    rt.isClearingBot = realClearing
  }
  assert.equal(existsSync(join(home, 'side', 'b2.json')), false, 'the on-disk side chats are removed despite the clearing guard')
  assert.equal(chatsOf(rt, 'b2').length, 0)
})

test('sideAsk skips restored retired chats for recent and rejects them by chatId', async (t) => {
  const h = await setup({
    side: {
      b1: [{ id: 'old', botId: 'b1', sessionId: 's-old', createdAt: 1, updatedAt: 10, entries: [{ id: 'e-old', question: 'Old?', answer: 'Yes', status: 'done', createdAt: 5 }] }],
    },
  })
  t.after(h.stop)
  const { rt, home } = h
  rt.state.bots.b1.retiredChatSessions = ['s-old']
  const explicit = await rt.sideAsk({ sessionId: 's-now', chatId: 'old', text: 'explicit on retired' }).then(() => null, error => error)
  assert.ok(explicit, 'an explicit retired chatId is refused')
  assert.match(explicit.message, /no longer here/)
  const stale = chatsFile(home).find(chat => chat.id === 'old')
  assert.equal(stale.entries.length, 1, 'the retired chat takes no new entry')

  const asked = await rt.sideAsk({ sessionId: 's-now', recent: true, text: 'fresh question' })
  assert.notEqual(asked.chatId, 'old', 'recent does not reuse the retired restored chat')
  await rt.sideJoin(asked.entryId)
  const file = chatsFile(home)
  const old = file.find(chat => chat.id === 'old')
  assert.equal(old.entries.length, 1, 'the retired chat is untouched')
  const fresh = file.find(chat => chat.id === asked.chatId)
  assert.equal(fresh.sessionId, 's-now', 'the new chat is bound to the current Session')
  assert.equal(fresh.entries.length, 1)
  assert.deepEqual(chatsOf(rt, 'b1').map(chat => chat.id), [asked.chatId], 'only the live chat is visible')
})

test('sideNew refuses a Session that stops being current while the side-chat file is read', async (t) => {
  const h = await setup({ side: { b2: [] } })
  t.after(h.stop)
  const { rt, home } = h
  rt.state.bots.b2 = { id: 'b2', sessionId: 's-b2old', name: 'Second', capabilities: [], color: 'deepseek', createdAt: 2 }
  rt.chatOwners.set('s-b2old', 'b2')
  const origClearing = rt.isClearingBot
  let calls = 0
  rt.isClearingBot = (botId) => {
    if (botId === 'b2') {
      calls += 1
      if (calls === 2) {
        rt.state.bots.b2.sessionId = 's-b2fresh'
        rt.chatOwners.set('s-b2fresh', 'b2')
      }
    }
    return origClearing?.(botId) === true
  }
  try {
    const error = await rt.sideNew({ sessionId: 's-b2old' }).then(() => null, failure => failure)
    assert.equal(error?.code, 'bot/stale', `the orphan side chat is refused as stale: ${error?.code} ${error?.message}`)
  } finally {
    rt.isClearingBot = origClearing
  }
  assert.deepEqual(chatsFile(home, 'b2'), [], 'no orphan chat is written to disk')
})

test('sideNew refuses a Session that stops being current while its chat is persisted', async (t) => {
  const h = await setup()
  t.after(h.stop)
  const { rt, home } = h
  const origSave = rt.save
  let raced = false
  rt.save = async (...args) => {
    const out = await origSave(...args)
    if (!raced) {
      raced = true
      rt.state.bots.b1.sessionId = 's-next'
      rt.chatOwners.set('s-next', 'b1')
    }
    return out
  }
  try {
    const error = await rt.sideNew({ sessionId: 's-now' }).then(() => null, failure => failure)
    assert.equal(raced, true)
    assert.equal(error?.code, 'bot/stale', 'the chat bound to the old Session is refused')
  } finally {
    rt.save = origSave
  }
  assert.deepEqual(chatsFile(home), [], 'the orphan chat is removed from disk')
})

test('a scoped side-chat clear recovers stale answering entries before caching the remaining chats', async (t) => {
  const h = await setup()
  t.after(h.stop)
  const { rt, home } = h
  rt.state.bots.b2 = { id: 'b2', sessionId: 's-b2fresh', name: 'Second', capabilities: [], color: 'deepseek', createdAt: 2 }
  rt.chatOwners.set('s-b2fresh', 'b2')
  mkdirSync(join(home, 'side'), { recursive: true })
  writeFileSync(join(home, 'side', 'b2.json'), JSON.stringify([
    { id: 'old', botId: 'b2', sessionId: 's-b2old', createdAt: 1, updatedAt: 2, entries: [] },
    { id: 'fresh', botId: 'b2', sessionId: 's-b2fresh', createdAt: 1, updatedAt: 3, entries: [{ id: 'stale-entry', question: 'q', answer: '', status: 'answering', createdAt: 4 }] },
  ]))
  const ok = await rt.clearBotSideChats('b2', ['s-b2old'])
  assert.equal(ok, true)
  const file = chatsFile(home, 'b2')
  assert.deepEqual(file.map(chat => chat.id), ['fresh'])
  assert.equal(file[0].entries[0].status, 'failed', 'the stale answering entry is failed on disk')
  assert.equal(file[0].entries[0].error, 'DS Bot restarted before this answer finished.')
  assert.equal(chatsOf(rt, 'b2')[0].entries[0].status, 'failed', 'the cached list holds the recovered entry')
})

test('a deferred scoped side-chat clear shares the live list with a concurrent sideNew', async (t) => {
  const h = await setup()
  t.after(h.stop)
  const { rt, home } = h
  rt.state.bots.b2 = { id: 'b2', sessionId: 's-b2fresh', name: 'Second', capabilities: [], color: 'deepseek', createdAt: 2 }
  rt.chatOwners.set('s-b2fresh', 'b2')
  mkdirSync(join(home, 'side'), { recursive: true })
  writeFileSync(join(home, 'side', 'b2.json'), JSON.stringify([
    { id: 'old', botId: 'b2', sessionId: 's-b2old', createdAt: 1, updatedAt: 2, entries: [] },
  ]))
  const [cleared, created] = await Promise.all([
    rt.clearBotSideChats('b2', ['s-b2old']),
    rt.sideNew({ sessionId: 's-b2fresh' }),
  ])
  assert.equal(cleared, true)
  assert.ok(created.chatId)
  const file = chatsFile(home, 'b2')
  assert.deepEqual(file.map(chat => chat.id), [created.chatId], 'the fresh chat survives the deferred clear on disk')
  assert.equal(file[0].sessionId, 's-b2fresh')
  assert.deepEqual(chatsOf(rt, 'b2').map(chat => chat.id), [created.chatId], 'the fresh chat stays in the live list')
})

test('legacy side chats without a sessionId are retired while a clear is pending, and kept otherwise', async (t) => {
  const h = await setup({
    side: {
      b1: [{ id: 'legacy', botId: 'b1', createdAt: 1, updatedAt: 2, entries: [{ id: 'e1', question: 'Q?', answer: 'A', status: 'done', createdAt: 5 }] }],
    },
  })
  t.after(h.stop)
  const { rt, home } = h
  assert.deepEqual(chatsOf(rt, 'b1').map(chat => chat.id), ['legacy'], 'a legacy chat stays visible before any clear')
  rt.state.bots.b1.retiredChatSessions = ['s-old']
  assert.deepEqual(chatsOf(rt, 'b1'), [], 'the legacy chat is hidden while retired sessions exist')
  const refused = await rt.sideAsk({ sessionId: 's-now', chatId: 'legacy', text: 'follow-up' }).then(() => null, error => error)
  assert.ok(refused, 'the legacy chat is refused while a clear is pending')
  assert.match(refused.message, /no longer here/)
  assert.equal(chatsFile(home)[0].entries.length, 1, 'the legacy chat takes no new entry')
  delete rt.state.bots.b1.retiredChatSessions
  assert.deepEqual(chatsOf(rt, 'b1').map(chat => chat.id), ['legacy'], 'the legacy chat is visible again with no retired sessions')
})

test('a failed scoped side-chat clear does not resurrect a chat sideClose removed meanwhile', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const h = await setup({
    gate: true,
    side: {
      b1: [
        { id: 'old', botId: 'b1', sessionId: 's-old', createdAt: 1, updatedAt: 2, entries: [] },
        { id: 'fresh', botId: 'b1', sessionId: 's-now', createdAt: 1, updatedAt: 3, entries: [] },
      ],
    },
  })
  t.after(h.stop)
  const { rt, home } = h
  const asked = await rt.sideAsk({ sessionId: 's-now', chatId: 'old', text: 'hold' })
  while (h.gates.length === 0) await new Promise(resolve => setTimeout(resolve, 0))
  const sideDir = join(home, 'side')
  chmodSync(sideDir, 0o555)
  t.after(() => { try { chmodSync(sideDir, 0o755) } catch {} })
  const closing = rt.sideClose({ chatId: 'old' })
  const clearing = rt.clearBotSideChats('b1', ['s-old'])
  await closing
  const cleared = await clearing
  chmodSync(sideDir, 0o755)
  assert.equal(cleared, false, 'the failed write is reported')
  assert.deepEqual(chatsOf(rt, 'b1').map(chat => chat.id), ['fresh'], 'the chat sideClose removed is not restored')
  assert.ok(!rt.sideView().b1.some(chat => chat.id === 'old'))
  await rt.sideJoin(asked.entryId)
})

test('sideClose called after a scoped clear starts still keeps the chat closed when the clear fails', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const h = await setup({
    gate: true,
    side: {
      b1: [
        { id: 'old', botId: 'b1', sessionId: 's-old', createdAt: 1, updatedAt: 2, entries: [] },
        { id: 'fresh', botId: 'b1', sessionId: 's-now', createdAt: 1, updatedAt: 3, entries: [] },
      ],
    },
  })
  t.after(h.stop)
  const { rt, home } = h
  await rt.sideAsk({ sessionId: 's-now', chatId: 'old', text: 'hold' })
  while (h.gates.length === 0) await new Promise(resolve => setTimeout(resolve, 0))
  const sideDir = join(home, 'side')
  chmodSync(sideDir, 0o555)
  t.after(() => { try { chmodSync(sideDir, 0o755) } catch {} })
  const clearing = rt.clearBotSideChats('b1', ['s-old'])
  const closing = rt.sideClose({ chatId: 'old' })
  await closing
  const cleared = await clearing
  chmodSync(sideDir, 0o755)
  assert.equal(cleared, false)
  assert.deepEqual(chatsOf(rt, 'b1').map(chat => chat.id), ['fresh'], 'the closed chat is not restored by the failed clear')
})

test('a failed whole-Bot side-chat clear does not cache an empty list over the saved file', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const h = await setup({
    side: {
      b1: [{ id: 'old', botId: 'b1', sessionId: 's-old', createdAt: 1, updatedAt: 2, entries: [] }],
    },
  })
  t.after(h.stop)
  const { rt, home } = h
  const sideDir = join(home, 'side')
  chmodSync(sideDir, 0o555)
  t.after(() => { try { chmodSync(sideDir, 0o755) } catch {} })
  const first = await rt.clearBotSideChats('b1')
  chmodSync(sideDir, 0o755)
  assert.equal(first, false)
  assert.equal(existsSync(join(sideDir, 'b1.json')), true, 'the old file stayed on disk')
  const second = await rt.clearBotSideChats('b1', ['s-old'])
  assert.equal(second, true)
  assert.equal(existsSync(join(sideDir, 'b1.json')), false, 'the scoped retry finds the saved file on disk and removes it')
})

test('a scoped side-chat clear disk re-check keeps a concurrently created fresh chat', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const h = await setup({
    side: {
      b1: [{ id: 'old', botId: 'b1', sessionId: 's-old', createdAt: 1, updatedAt: 2, entries: [{ id: 'e-old', question: 'CANARY_OLD_SIDE', answer: 'a', status: 'done', createdAt: 3 }] }],
    },
  })
  t.after(h.stop)
  const { rt, home } = h
  const sideDir = join(home, 'side')
  const sideFile = join(sideDir, 'b1.json')
  // Leave the cache empty while the file still holds the old chat: a failed sideClose write.
  chmodSync(sideDir, 0o555)
  t.after(() => { try { chmodSync(sideDir, 0o755) } catch {} })
  await rt.sideClose({ chatId: 'old' })
  chmodSync(sideDir, 0o755)
  assert.deepEqual(chatsOf(rt, 'b1'), [], 'the failed close emptied the cache only')
  assert.deepEqual(chatsFile(home).map(chat => chat.id), ['old'], 'the old chat is still on disk')
  const realReadFile = fsp.readFile
  let armed = true
  let releaseRead
  let readCaptured
  const captured = new Promise(resolve => { readCaptured = resolve })
  const release = new Promise(resolve => { releaseRead = resolve })
  fsp.readFile = async (path, ...rest) => {
    if (armed && path === sideFile) {
      armed = false
      const bytes = await realReadFile(path, ...rest)
      readCaptured()
      await release
      return bytes
    }
    return realReadFile(path, ...rest)
  }
  syncBuiltinESMExports()
  try {
    const clearing = rt.clearBotSideChats('b1', ['s-old'])
    await captured
    const created = await rt.sideNew({ sessionId: 's-now' })
    releaseRead()
    const cleared = await clearing
    assert.equal(cleared, true)
    assert.deepEqual(chatsOf(rt, 'b1').map(chat => chat.id), [created.chatId], 'the fresh chat stays in the live list')
    assert.deepEqual(chatsFile(home).map(chat => chat.id), [created.chatId], 'the fresh chat survives on disk')
    assert.equal(readFileSync(sideFile, 'utf8').includes('CANARY_OLD_SIDE'), false, 'the old chat is gone from disk')
  } finally {
    armed = false
    releaseRead()
    fsp.readFile = realReadFile
    syncBuiltinESMExports()
  }
})

test('a scoped side-chat clear removes a closed chat still on disk while another chat stays cached', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const h = await setup({
    side: {
      b1: [
        { id: 'old', botId: 'b1', sessionId: 's-old', createdAt: 1, updatedAt: 2, entries: [{ id: 'e-old', question: 'CANARY_OLD_SIDE', answer: 'a', status: 'done', createdAt: 3 }] },
        { id: 'fresh', botId: 'b1', sessionId: 's-now', createdAt: 1, updatedAt: 3, entries: [{ id: 'e-fresh', question: 'fresh q', answer: 'fresh a', status: 'done', createdAt: 5 }] },
      ],
    },
  })
  t.after(h.stop)
  const { rt, home } = h
  const sideDir = join(home, 'side')
  chmodSync(sideDir, 0o555)
  t.after(() => { try { chmodSync(sideDir, 0o755) } catch {} })
  await rt.sideClose({ chatId: 'old' })
  chmodSync(sideDir, 0o755)
  assert.deepEqual(chatsOf(rt, 'b1').map(chat => chat.id), ['fresh'], 'the cache dropped the closed chat')
  assert.deepEqual(chatsFile(home).map(chat => chat.id), ['old', 'fresh'], 'the failed close left the old chat on disk')
  const cleared = await rt.clearBotSideChats('b1', ['s-old'])
  assert.equal(cleared, true)
  assert.deepEqual(chatsOf(rt, 'b1').map(chat => chat.id), ['fresh'], 'the cached fresh chat stays')
  assert.deepEqual(chatsFile(home).map(chat => chat.id), ['fresh'], 'the stale closed chat is removed from disk')
  assert.equal(readFileSync(join(sideDir, 'b1.json'), 'utf8').includes('CANARY_OLD_SIDE'), false)
})
