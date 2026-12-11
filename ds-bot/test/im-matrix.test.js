import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import matrix from '../src/host/im/platforms/matrix.js'

const USER_ID = '@chief:example.test'
const TOKEN = 'TOKEN'
const ROOM = '!crew:example.test'

// A fake Matrix homeserver: sync answers come from a queue the test pushes to,
// and every other endpoint is answered inline.
function fakeMatrix({ userId = USER_ID } = {}) {
  const session = {
    calls: [],
    syncCalls: [],
    stateEvents: {},
    media: {},
    batches: [],
    waiting: [],
    failures: [],
    sentCount: 0,
  }
  const respond = (res, status, payload) => {
    const at = session.waiting.indexOf(res)
    if (at !== -1) session.waiting.splice(at, 1)
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(payload))
  }
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => { chunks.push(chunk) })
    req.on('end', () => {
      const url = new URL(req.url, 'http://x')
      const raw = Buffer.concat(chunks)
      const segments = url.pathname.split('/').filter(Boolean).map(segment => decodeURIComponent(segment))
      const call = { method: req.method, path: url.pathname, segments, query: url.searchParams, body: raw.length === 0 ? undefined : String(raw) }
      session.calls.push(call)
      if (req.headers.authorization !== `Bearer ${TOKEN}`) {
        respond(res, 401, { errcode: 'M_UNKNOWN_TOKEN', error: 'Invalid access token' })
        return
      }
      const failure = session.failures.find(entry => entry.match(call))
      if (failure !== undefined) {
        session.failures.splice(session.failures.indexOf(failure), 1)
        respond(res, failure.status, failure.body)
        return
      }
      const path = url.pathname
      if (path === '/_matrix/client/v3/account/whoami') {
        respond(res, 200, { user_id: userId })
        return
      }
      if (path === '/_matrix/client/v3/sync') {
        session.syncCalls.push({ since: url.searchParams.get('since'), timeout: url.searchParams.get('timeout') })
        session.waiting.push(res)
        // A stopped adapter aborts its long poll: the socket closes, and the answer
        // queued for it must not be handed to the next connection.
        res.on('close', () => {
          const at = session.waiting.indexOf(res)
          if (at !== -1) session.waiting.splice(at, 1)
        })
        flush()
        return
      }
      if (segments[3] === 'rooms' && segments[5] === 'state' && req.method === 'GET') {
        const events = session.stateEvents[segments[4]]
        if (events === undefined) respond(res, 404, { errcode: 'M_NOT_FOUND', error: 'Unknown room' })
        else respond(res, 200, events)
        return
      }
      if (segments[3] === 'rooms' && segments[5] === 'send') {
        session.sentCount += 1
        respond(res, 200, { event_id: `$sent-${session.sentCount}` })
        return
      }
      if (segments[3] === 'rooms' && segments[5] === 'typing') {
        respond(res, 200, {})
        return
      }
      if (path.startsWith('/_matrix/media/v3/upload')) {
        respond(res, 200, { content_uri: 'mxc://example.test/uploaded' })
        return
      }
      if (path.startsWith('/_matrix/media/v3/download/')) {
        const bytes = session.media[segments.join('/')]
        if (bytes === undefined) {
          respond(res, 404, { errcode: 'M_NOT_FOUND', error: 'Unknown media' })
          return
        }
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(bytes.length) })
        res.end(bytes)
        return
      }
      respond(res, 404, { errcode: 'M_UNRECOGNIZED', error: `No fake for ${path}` })
    })
  })
  function flush() {
    while (session.batches.length > 0) {
      // The newest wait belongs to the adapter running now; an older one whose
      // client was stopped is skipped instead of swallowing the batch.
      let picked
      while (session.waiting.length > 0) {
        const res = session.waiting.pop()
        if (res.destroyed || res.writableEnded || res.socket === null || res.socket?.destroyed === true) continue
        picked = res
        break
      }
      if (picked === undefined) break
      respond(picked, 200, session.batches.shift())
    }
  }
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    const api = `http://127.0.0.1:${server.address().port}`
    session.api = api
    session.push = (payload) => { session.batches.push(payload); flush() }
    // A stopped adapter leaves its long poll behind; drop it so the next
    // connection cannot answer a socket whose client is gone.
    session.dropWaits = () => {
      for (const res of session.waiting.splice(0)) {
        res.destroy()
      }
    }
    session.fail = (match, status, body) => session.failures.push({ match, status, body })
    session.close = () => new Promise(done => {
      for (const res of session.waiting.splice(0)) res.destroy()
      server.closeAllConnections?.()
      server.close(() => done())
    })
    resolve(session)
  }))
}

// The connection runtime the host persists; one object survives a reconnect.
// A `since` is pre-set so a test starts as an established connection; the first
// connection (no cursor) is covered by its own test.
const makeRuntime = (data = { since: 'test-start' }) => ({
  data,
  get: () => data,
  set: patch => { Object.assign(data, patch) },
})

const envFor = (api, runtime, config = {}) => ({
  fetch: globalThis.fetch,
  config: { homeserver: api, ...config },
  runtime,
  log: { warn: () => {} },
})

const until = async (fn, timeoutMs = 10_000) => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await fn()
    if (value !== undefined && value !== false) return value
    if (Date.now() >= deadline) throw new Error('timed out waiting')
    await new Promise(done => setTimeout(done, 15))
  }
}

const textEvent = (id, body, { sender = '@ann:example.test', mentions } = {}) => ({
  type: 'm.room.message',
  event_id: id,
  sender,
  origin_server_ts: 1,
  content: { msgtype: 'm.text', body, ...(mentions === undefined ? {} : { 'm.mentions': mentions }) },
})

const batch = (next, roomEvents, { state, roomId = ROOM } = {}) => ({
  next_batch: next,
  rooms: {
    join: {
      [roomId]: {
        ...(state === undefined ? {} : { state: { events: state } }),
        timeline: { events: roomEvents },
      },
    },
  },
})

const crewState = [
  { type: 'm.room.name', state_key: '', content: { name: 'Crew' } },
  { type: 'm.room.member', state_key: '@ann:example.test', content: { membership: 'join' } },
  { type: 'm.room.canonical_alias', state_key: '', content: { alias: '#crew:example.test' } },
]

const fields = { homeserver: undefined, userId: USER_ID, accessToken: TOKEN, roomId: '' }

test('check validates every field and the token before a connection starts', async () => {
  const api = await fakeMatrix()
  try {
    const env = envFor(api.api, makeRuntime())
    const bareEnv = { fetch: globalThis.fetch, config: {}, runtime: makeRuntime(), log: { warn: () => {} } }
    await assert.rejects(matrix.check({ ...fields, homeserver: '' }, bareEnv), /homeserver URL/)
    await assert.rejects(matrix.check({ ...fields, homeserver: 'not a url' }, env), /not a valid URL/)
    await assert.rejects(matrix.check({ ...fields, homeserver: 'ftp://example.test' }, env), /http:\/\//)
    await assert.rejects(matrix.check({ ...fields, homeserver: api.api, userId: '' }, env), /user id first/)
    await assert.rejects(matrix.check({ ...fields, homeserver: api.api, userId: 'chief' }, env), /user id looks wrong/)
    await assert.rejects(matrix.check({ ...fields, homeserver: api.api, accessToken: '' }, env), /access token/)
    await assert.rejects(matrix.check({ ...fields, homeserver: api.api, roomId: 'crew' }, env), /room id looks wrong/)
    await assert.rejects(
      matrix.check({ ...fields, homeserver: api.api, userId: '@other:example.test' }, env),
      /belongs to @chief:example.test/,
    )
    const account = await matrix.check({ ...fields, homeserver: api.api }, env)
    assert.deepEqual(account.account, { id: USER_ID, name: USER_ID })
    assert.equal(api.calls.at(-1).segments[4], 'whoami')
  } finally { await api.close() }
})

test('a first connection records the cursor without answering the old backlog', async () => {
  const api = await fakeMatrix()
  const runtime = makeRuntime({})
  const got = []
  const statuses = []
  const handle = matrix.connect(fields, envFor(api.api, runtime), {
    onMessage: msg => got.push(msg),
    onStatus: status => statuses.push(status),
  })
  try {
    api.push(batch('s1', [textEvent('$old', 'a message from long ago', { mentions: { user_ids: [USER_ID] } })], { state: crewState }))
    await until(() => runtime.data.since === 's1')
    assert.deepEqual(got, [], 'the backlog is never answered as a fresh message')
    await until(() => statuses.some(status => status.state === 'ready'))
    api.push(batch('s2', [textEvent('$new', 'a new message', { mentions: { user_ids: [USER_ID] } })], { state: crewState }))
    await until(() => got.length === 1)
    assert.equal(got[0].messageId, '$new')
  } finally { handle.stop(); await api.close() }
})

test('a group message with m.mentions becomes a message with the mention stripped', async () => {
  const api = await fakeMatrix()
  const runtime = makeRuntime()
  const got = { messages: [], statuses: [] }
  const handle = matrix.connect(fields, envFor(api.api, runtime), {
    onMessage: msg => got.messages.push(msg),
    onStatus: status => got.statuses.push(status),
  })
  try {
    api.push(batch('s1', [textEvent('$e1', `@${USER_ID.slice(1)} look at this`, {
      mentions: { user_ids: [USER_ID] },
    })], { state: crewState }))
    await until(() => got.messages.length === 1)
    const [msg] = got.messages
    assert.deepEqual({ key: msg.chat.key, kind: msg.chat.kind, title: msg.chat.title }, { key: ROOM, kind: 'group', title: 'Crew' })
    assert.deepEqual(msg.sender, { id: '@ann:example.test', name: '@ann:example.test' })
    assert.equal(msg.text, 'look at this', 'the bot user id is stripped from the body')
    assert.equal(msg.mentioned, true)
    assert.equal(msg.messageId, '$e1')
    await until(() => got.statuses.some(status => status.state === 'ready'))
    assert.equal(got.statuses.find(status => status.state === 'ready').account.id, USER_ID)
  } finally { handle.stop(); await api.close() }
})

test('an event id seen once is never delivered twice, also after the adapter restarts', async () => {
  const api = await fakeMatrix()
  const runtime = makeRuntime()
  const first = []
  const one = matrix.connect(fields, envFor(api.api, runtime), { onMessage: msg => first.push(msg), onStatus: () => {} })
  try {
    api.push(batch('s1', [textEvent('$dup', 'hi', { mentions: { user_ids: [USER_ID] } })], { state: crewState }))
    api.push(batch('s2', [textEvent('$dup', 'hi', { mentions: { user_ids: [USER_ID] } })], { state: crewState }))
    await until(() => runtime.data.since === 's2')
    assert.equal(first.length, 1)
    one.stop()
    api.dropWaits()

    // Same runtime file: the cursor says s2, so a server that still replays the
    // event (or a restart from the last batch) must not deliver it again.
    runtime.data.since = 's1'
    const again = []
    const two = matrix.connect(fields, envFor(api.api, runtime), { onMessage: msg => again.push(msg), onStatus: () => {} })
    // Wait for the new connection's first long poll before answering it: pushing
    // first would race the adapter's request and the batch could land on nobody.
    const callsBefore = api.syncCalls.length
    await until(() => api.syncCalls.length > callsBefore)
    api.push(batch('s3', [textEvent('$dup', 'hi', { mentions: { user_ids: [USER_ID] } })], { state: crewState }))
    await until(() => runtime.data.since === 's3')
    two.stop()
    assert.deepEqual(again, [], 'the persisted seen ids drop the redelivered event')
    assert.ok(runtime.data.seenEventIds.includes('$dup'))
  } finally { await api.close() }
})

test('a reconnect resumes from the persisted since cursor', async () => {
  const api = await fakeMatrix()
  const runtime = makeRuntime()
  const first = []
  const one = matrix.connect(fields, envFor(api.api, runtime), { onMessage: msg => first.push(msg), onStatus: () => {} })
  try {
    api.push(batch('batch-1', [textEvent('$a1', 'one', { mentions: { user_ids: [USER_ID] } })], { state: crewState }))
    await until(() => runtime.data.since === 'batch-1')
    one.stop()
    api.dropWaits()
    assert.equal(first.length, 1)
    const callsSoFar = api.syncCalls.length

    const second = []
    const two = matrix.connect(fields, envFor(api.api, runtime), { onMessage: msg => second.push(msg), onStatus: () => {} })
    await until(() => api.syncCalls.length > callsSoFar)
    assert.equal(api.syncCalls[callsSoFar].since, 'batch-1', 'the new connection asks from the saved cursor')
    api.push(batch('batch-2', [textEvent('$a2', 'two', { mentions: { user_ids: [USER_ID] } })], { state: crewState }))
    await until(() => second.length === 1)
    assert.equal(runtime.data.since, 'batch-2')
    two.stop()
  } finally { await api.close() }
})

test('@room counts from a person and is refused when an agent sends it', async () => {
  const api = await fakeMatrix()
  const got = []
  const handle = matrix.connect(fields, envFor(api.api, makeRuntime()), {
    onMessage: msg => got.push(msg),
    onStatus: () => {},
  })
  try {
    api.push(batch('s1', [
      textEvent('$human', 'all hands', { mentions: { room: true } }),
      textEvent('$agent', 'all hands', { sender: '@otherbot:example.test', mentions: { room: true } }),
      textEvent('$self', 'echo', { sender: USER_ID, mentions: { room: true } }),
      textEvent('$direct', `hey @${USER_ID.slice(1)}`, { mentions: { user_ids: [USER_ID] } }),
    ], { state: crewState }))
    await until(() => got.length === 3)
    const byId = Object.fromEntries(got.map(msg => [msg.messageId, msg]))
    assert.deepEqual(Object.keys(byId).sort(), ['$agent', '$direct', '$human'])
    assert.equal(byId['$human'].mentioned, true, 'a person may ping the room')
    assert.equal(byId['$agent'].mentioned, false, 'an agent ping is refused')
    assert.ok(byId['$direct'].mentioned)
    assert.equal(byId['$self'], undefined, 'the bot never answers itself')
  } finally { handle.stop(); await api.close() }
})

test('an encrypted room reports an error instead of staying silent', async () => {
  const api = await fakeMatrix()
  const statuses = []
  const messages = []
  const handle = matrix.connect(fields, envFor(api.api, makeRuntime()), {
    onMessage: msg => messages.push(msg),
    onStatus: status => statuses.push(status),
  })
  try {
    api.push(batch('s1', [
      { type: 'm.room.encrypted', event_id: '$enc', sender: '@ann:example.test', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
    ], {
      state: [...crewState, { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } }],
    }))
    await until(() => statuses.some(status => status.state === 'error'))
    assert.match(statuses.find(status => status.state === 'error').error, /encrypted/i)
    assert.deepEqual(messages, [])
  } finally { handle.stop(); await api.close() }
})

test('rate limiting is retried with its retry_after_ms instead of dropping the batch', async () => {
  const api = await fakeMatrix()
  const runtime = makeRuntime()
  const got = []
  const handle = matrix.connect(fields, envFor(api.api, runtime), {
    onMessage: msg => got.push(msg),
    onStatus: () => {},
  })
  try {
    api.fail(call => call.segments.at(-1) === 'sync', 429, { errcode: 'M_LIMIT_EXCEEDED', retry_after_ms: 20 })
    api.push(batch('s1', [textEvent('$limited', 'after the limit', { mentions: { user_ids: [USER_ID] } })], { state: crewState }))
    await until(() => got.length === 1, 15_000)
    assert.equal(got[0].text, 'after the limit')
    assert.equal(runtime.data.since, 's1')
  } finally { handle.stop(); await api.close() }
})

test('send, edit and typing use the documented Matrix endpoints', async () => {
  const api = await fakeMatrix()
  const handle = matrix.connect(fields, envFor(api.api, makeRuntime()), { onMessage: () => {}, onStatus: () => {} })
  try {
    const sent = await handle.send({ key: ROOM, kind: 'group', title: 'Crew' }, { text: 'hello there' })
    assert.match(sent.messageId, /^\$sent-\d+$/)
    const sendCall = api.calls.find(call => call.segments.includes('send') && call.segments.includes('m.room.message'))
    assert.ok(sendCall, 'a send went to the room')
    assert.equal(sendCall.method, 'PUT')
    assert.equal(sendCall.segments[5], 'send')
    assert.equal(sendCall.segments[7].startsWith('dsbot-'), true, 'the txn id is unique per send')
    assert.deepEqual(JSON.parse(sendCall.body), { msgtype: 'm.text', body: 'hello there' })

    await handle.edit({ key: ROOM }, sent.messageId, { text: 'hello again' })
    const editCall = api.calls.filter(call => call.segments.includes('send') && call.segments.includes('m.room.message')).at(-1)
    const editBody = JSON.parse(editCall.body)
    assert.equal(editBody['m.relates_to'].rel_type, 'm.replace')
    assert.equal(editBody['m.relates_to'].event_id, sent.messageId)
    assert.equal(editBody['m.new_content'].body, 'hello again')

    await handle.typing({ key: ROOM })
    const typingCall = api.calls.find(call => call.segments.includes('typing'))
    assert.deepEqual(typingCall.segments.slice(5), ['typing', USER_ID])

    const image = await handle.sendImage({ key: ROOM }, { data: Buffer.from('png'), mediaType: 'image/png' })
    assert.match(image.messageId, /^\$sent-\d+$/)
    const uploadCall = api.calls.find(call => call.segments.includes('upload'))
    assert.equal(uploadCall.method, 'POST')
    const imageCall = api.calls.filter(call => call.segments.includes('send')).at(-1)
    assert.equal(JSON.parse(imageCall.body).msgtype, 'm.image')
  } finally { handle.stop(); await api.close() }
})

test('an inbound image is downloaded and handed over as an attachment', async () => {
  const api = await fakeMatrix()
  const got = []
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  api.media['_matrix/media/v3/download/example.test/media1'] = png
  const handle = matrix.connect(fields, envFor(api.api, makeRuntime()), {
    onMessage: msg => got.push(msg),
    onStatus: () => {},
  })
  try {
    api.push(batch('s1', [{
      type: 'm.room.message',
      event_id: '$img',
      sender: '@ann:example.test',
      content: {
        msgtype: 'm.image',
        body: 'cat.png',
        url: 'mxc://example.test/media1',
        'm.mentions': { user_ids: [USER_ID] },
      },
    }], { state: crewState }))
    await until(() => got.length === 1)
    assert.equal(got[0].images.length, 1)
    assert.equal(got[0].images[0].mediaType, 'image/png')
    assert.equal(got[0].images[0].data, png.toString('base64'))
    assert.deepEqual(got[0].files, [])
  } finally { handle.stop(); await api.close() }
})

test('an image the homeserver refuses degrades to a note instead of wedging the cursor', async () => {
  const api = await fakeMatrix()
  const runtime = makeRuntime()
  const got = []
  const handle = matrix.connect(fields, envFor(api.api, runtime), {
    onMessage: msg => got.push(msg),
    onStatus: () => {},
  })
  try {
    api.push(batch('s1', [{
      type: 'm.room.message',
      event_id: '$missing-media',
      sender: '@ann:example.test',
      content: { msgtype: 'm.image', body: 'gone.png', url: 'mxc://example.test/missing', 'm.mentions': { user_ids: [USER_ID] } },
    }], { state: crewState }))
    await until(() => got.length === 1)
    assert.deepEqual(got[0].images, [])
    assert.match(got[0].text, /could not be downloaded/)
    await until(() => runtime.data.since === 's1')
  } finally { handle.stop(); await api.close() }
})

test('an edit of an earlier message does not start a second turn', async () => {
  const api = await fakeMatrix()
  const got = []
  const handle = matrix.connect(fields, envFor(api.api, makeRuntime()), {
    onMessage: msg => got.push(msg),
    onStatus: () => {},
  })
  try {
    api.push(batch('s1', [{
      type: 'm.room.message',
      event_id: '$edited',
      sender: '@ann:example.test',
      content: {
        msgtype: 'm.text',
        body: '* fixed a typo',
        'm.new_content': { msgtype: 'm.text', body: 'fixed a typo' },
        'm.relates_to': { rel_type: 'm.replace', event_id: '$original' },
        'm.mentions': { user_ids: [USER_ID] },
      },
    }], { state: crewState }))
    api.push(batch('s2', [textEvent('$after', `@${USER_ID.slice(1)} next`, { mentions: { user_ids: [USER_ID] } })], { state: crewState }))
    await until(() => got.length === 1)
    assert.equal(got[0].messageId, '$after')
  } finally { handle.stop(); await api.close() }
})

test('only the configured room is read; the other room is skipped', async () => {
  const api = await fakeMatrix()
  const got = []
  const runtime = makeRuntime()
  const handle = matrix.connect({ ...fields, roomId: ROOM }, envFor(api.api, runtime), {
    onMessage: msg => got.push(msg),
    onStatus: () => {},
  })
  try {
    api.push({
      next_batch: 's1',
      rooms: {
        join: {
          [ROOM]: { state: { events: crewState }, timeline: { events: [textEvent('$in', 'yes', { mentions: { user_ids: [USER_ID] } })] } },
          '!other:example.test': {
            state: { events: [{ type: 'm.room.name', state_key: '', content: { name: 'Other' } }] },
            timeline: { events: [textEvent('$out', 'no', { mentions: { user_ids: [USER_ID] } })] },
          },
        },
      },
    })
    await until(() => got.length === 1)
    assert.equal(got[0].chat.key, ROOM)
  } finally { handle.stop(); await api.close() }
})
