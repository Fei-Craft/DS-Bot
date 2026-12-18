import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import matrix from '../src/host/im/platforms/matrix.js'

const USER_ID = '@chief:example.test'
const TOKEN = 'TOKEN'
const ROOM = '!crew:example.test'
const TEXT_BYTE_LIMIT = 40 * 1024
const EDIT_BYTE_LIMIT = TEXT_BYTE_LIMIT / 2

// A fake Matrix homeserver: sync answers come from a queue the test pushes to,
// and every other endpoint is answered inline.
function fakeMatrix({ userId = USER_ID } = {}) {
  const session = {
    calls: [],
    syncCalls: [],
    stateEvents: {},
    media: {},
    direct: null,
    redirectTo: undefined,
    redirects: {},
    noClientMedia: false,
    emptySend: false,
    emptyEdit: false,
    emptyMediaSend: false,
    truncateCheck: false,
    truncateWriteAfter: undefined,
    batches: [],
    waiting: [],
    failures: [],
    sentCount: 0,
  }
  const respond = (res, status, payload, headers = {}) => {
    const at = session.waiting.indexOf(res)
    if (at !== -1) session.waiting.splice(at, 1)
    res.writeHead(status, { 'content-type': 'application/json', ...headers })
    res.end(JSON.stringify(payload))
  }
  // Answer headers, then let the body die mid-stream: the head reached the
  // client, so a read failure is a body-stage failure.
  const truncate = (res, status, head) => {
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': '64' })
    res.write(head)
    res.flushHeaders?.()
    setTimeout(() => res.destroy(), 30)
  }
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => { chunks.push(chunk) })
    req.on('end', () => {
      const url = new URL(req.url, 'http://x')
      const raw = Buffer.concat(chunks)
      const segments = url.pathname.split('/').filter(Boolean).map(segment => decodeURIComponent(segment))
      const call = { method: req.method, path: url.pathname, segments, query: url.searchParams, body: raw.length === 0 ? undefined : String(raw), authorization: req.headers.authorization }
      session.calls.push(call)
      if (req.headers.authorization !== `Bearer ${TOKEN}` && !url.pathname.startsWith('/_matrix/media/v3/download')) {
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
        if (session.truncateCheck === true) {
          truncate(res, 401, '{"errcode":"M_UNK')
          return
        }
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
      if (segments[5] === 'account_data' && segments[6] === 'm.direct') {
        // The real structure is keyed by the other user's id, not by our own.
        if (session.direct === null) respond(res, 404, { errcode: 'M_NOT_FOUND', error: 'No direct rooms' })
        else respond(res, 200, { '@ann:example.test': session.direct })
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
        if (session.truncateWriteAfter !== undefined && session.sentCount > session.truncateWriteAfter) {
          truncate(res, 200, '{"event_id":"$cut-')
          return
        }
        let body = {}
        try { body = JSON.parse(String(call.body ?? '{}')) } catch { body = {} }
        const isEdit = body?.['m.relates_to']?.rel_type === 'm.replace'
        const isMedia = body?.msgtype === 'm.image' || body?.msgtype === 'm.file'
        if (session.emptySend === true) {
          // A gateway that answers 200 with no body at all.
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end('')
          return
        }
        if ((isEdit && session.emptyEdit === true) || (isMedia && session.emptyMediaSend === true)) {
          // A gateway that answers 200 with JSON but no event id.
          respond(res, 200, {})
          return
        }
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
      const isClientMedia = path.startsWith('/_matrix/client/v1/media/download/')
      const isLegacyMedia = path.startsWith('/_matrix/media/v3/download/')
      if (isClientMedia || isLegacyMedia) {
        const serverName = segments[isClientMedia ? 5 : 4]
        const mediaId = segments[isClientMedia ? 6 : 5]
        // The authenticated path can be missing entirely on older homeservers;
        // that is the only case that may fall back to v3.
        if (isClientMedia && session.noClientMedia === true) {
          respond(res, 404, { errcode: 'M_UNRECOGNIZED', error: 'Unknown media path' })
          return
        }
        const bytes = session.media[`${serverName}/${mediaId}`]
        if (bytes === undefined) {
          respond(res, 404, { errcode: 'M_NOT_FOUND', error: 'Unknown media' })
          return
        }
        if (bytes === 'REDIRECT') {
          respond(res, 302, {}, { location: session.redirects?.[`${serverName}/${mediaId}`] ?? session.redirectTo })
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
      for (const res of session.waiting.splice(0)) res.destroy()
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

const envFor = (api, runtime, config = {}, fetchImpl = globalThis.fetch) => ({
  fetch: fetchImpl,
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

const textEvent = (id, body, { sender = '@ann:example.test', mentions, content } = {}) => ({
  type: 'm.room.message',
  event_id: id,
  sender,
  origin_server_ts: 1,
  content: { msgtype: 'm.text', body, ...(mentions === undefined ? {} : { 'm.mentions': mentions }), ...content },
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

test('an API call refuses a redirect instead of following it', async () => {
  const api = await fakeMatrix()
  const calls = []
  const redirecting = async (url, init) => {
    calls.push({ url, redirect: init.redirect })
    if (String(url).endsWith('/account/whoami')) {
      const response = new Response('', { status: 302, headers: { location: 'https://elsewhere.test/whoami' } })
      // Node's fetch rejects a redirect when `redirect: 'error'` is set.
      if (init.redirect === 'error') throw new TypeError('fetch failed: unexpected redirect')
      return response
    }
    return globalThis.fetch(url, init)
  }
  try {
    await assert.rejects(
      matrix.check({ ...fields, homeserver: api.api }, envFor(api.api, makeRuntime(), {}, redirecting)),
      /fetch failed|redirect/i,
    )
    assert.equal(calls[0].redirect, 'error')
    assert.equal(calls.length, 1, 'the redirect target was never requested')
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
    api.stateEvents[ROOM] = crewState
    api.push(batch('s1', [textEvent('$old', 'a message from long ago', { mentions: { user_ids: [USER_ID] } })], { state: crewState }))
    await until(() => runtime.data.since === 's1')
    assert.deepEqual(got, [], 'the backlog is never answered as a fresh message')
    assert.ok(api.calls.some(call => call.segments[5] === 'state'), 'the first sync reads the room state')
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

test('an encrypted room reports an error that the ready status does not overwrite', async () => {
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
    // The sync completes and would report ready: the error must survive.
    await new Promise(done => setTimeout(done, 150))
    assert.equal(statuses.at(-1).state, 'error')
    assert.match(statuses.at(-1).error, /encrypted/i)
    assert.deepEqual(messages, [])
  } finally { handle.stop(); await api.close() }
})

test('rate limiting is retried with its retry_after_ms instead of dropping the batch', async () => {
  const api = await fakeMatrix()
  const runtime = makeRuntime()
  const got = []
  const started = Date.now()
  const handle = matrix.connect(fields, envFor(api.api, runtime), {
    onMessage: msg => got.push(msg),
    onStatus: () => {},
  })
  try {
    api.fail(call => call.segments.at(-1) === 'sync', 429, { errcode: 'M_LIMIT_EXCEEDED', retry_after_ms: 300 })
    api.push(batch('s1', [textEvent('$limited', 'after the limit', { mentions: { user_ids: [USER_ID] } })], { state: crewState }))
    await until(() => got.length === 1, 15_000)
    assert.equal(got[0].text, 'after the limit')
    assert.equal(runtime.data.since, 's1')
    assert.ok(Date.now() - started >= 250, 'the retry waited for the server’s retry_after_ms')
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

test('long text is split on a UTF-8 byte budget, and an edit budget is halved', async () => {
  const api = await fakeMatrix()
  const handle = matrix.connect(fields, envFor(api.api, makeRuntime()), { onMessage: () => {}, onStatus: () => {} })
  try {
    const text = '中'.repeat(40000) // 120000 bytes in 40000 characters
    const sent = await handle.send({ key: ROOM }, { text })
    const sends = api.calls.filter(call => call.segments.includes('send') && call.segments.includes('m.room.message'))
    assert.ok(sends.length >= 3, `expected the text to be split, got ${sends.length} event(s)`)
    const chunks = sends.map(call => JSON.parse(call.body).body)
    for (const chunk of chunks) assert.ok(Buffer.byteLength(chunk, 'utf8') <= TEXT_BYTE_LIMIT, `chunk is ${Buffer.byteLength(chunk, 'utf8')} bytes`)
    assert.equal(chunks.join(''), text, 'no character is lost between events')
    assert.equal(sent.parts.length, chunks.length)

    await handle.edit({ key: ROOM }, sent.messageId, { text })
    const edit = JSON.parse(api.calls.filter(call => call.segments.includes('send')).at(-1).body)
    assert.ok(Buffer.byteLength(edit.body, 'utf8') <= EDIT_BYTE_LIMIT * 2, 'fallback body stays within the doubled budget')
    assert.ok(Buffer.byteLength(edit['m.new_content'].body, 'utf8') <= EDIT_BYTE_LIMIT, 'each copy of the edit fits the halved budget')
  } finally { handle.stop(); await api.close() }
})

test('an inbound image is downloaded through the authenticated media endpoint', async () => {
  const api = await fakeMatrix()
  const got = []
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  api.media['example.test/media1'] = png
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
    const mediaCall = api.calls.find(call => call.segments.includes('download'))
    assert.equal(mediaCall.path.startsWith('/_matrix/client/v1/media/download/'), true)
    assert.equal(mediaCall.segments.at(-1), 'cat.png', 'the file name travels with the authenticated path')
  } finally { handle.stop(); await api.close() }
})

test('a homeserver without the authenticated media endpoint falls back to v3', async () => {
  const api = await fakeMatrix()
  const got = []
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  api.media['example.test/media1'] = png
  const handle = matrix.connect(fields, envFor(api.api, makeRuntime()), {
    onMessage: msg => got.push(msg),
    onStatus: () => {},
  })
  try {
    // The fake answers M_UNRECOGNIZED for the client media path in this test, so
    // the first attempt 404s and the adapter must try the legacy path.
    api.noClientMedia = true
    api.push(batch('s1', [{
      type: 'm.room.message',
      event_id: '$img1',
      sender: '@ann:example.test',
      content: { msgtype: 'm.image', body: 'fallback.png', url: 'mxc://example.test/media1', 'm.mentions': { user_ids: [USER_ID] } },
    }], { state: crewState }))
    await until(() => got.length === 1)
    assert.equal(got[0].images.length, 1)
    const downloads = api.calls.filter(call => call.segments.includes('download'))
    assert.equal(downloads.length, 2, 'the authenticated path was tried first, then the legacy one')
    assert.equal(downloads[0].path.startsWith('/_matrix/client/v1/media/download/'), true)
    assert.equal(downloads[1].path.startsWith('/_matrix/media/v3/download/'), true)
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
      event_id: '$gone',
      sender: '@ann:example.test',
      content: { msgtype: 'm.image', body: 'gone.png', url: 'mxc://example.test/gone', 'm.mentions': { user_ids: [USER_ID] } },
    }], { state: crewState }))
    await until(() => got.length === 1)
    assert.deepEqual(got[0].images, [])
    assert.deepEqual(got[0].files, [])
    assert.match(got[0].text, /could not be downloaded/)
    assert.match(got[0].text, /Unknown media/, 'the 404 body is read once and becomes the note')
    // M_NOT_FOUND means the media is gone, not that the endpoint is missing.
    assert.equal(api.calls.filter(call => call.segments.includes('download')).length, 1)
    // The important part: the cursor moves on, so later messages still arrive.
    await until(() => runtime.data.since === 's1')
    api.push(batch('s2', [textEvent('$after', 'still here', { mentions: { user_ids: [USER_ID] } })], { state: crewState }))
    await until(() => got.length === 2)
    assert.equal(got[1].text, 'still here')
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

test('a media redirect to a private address is refused in its dotted and IPv6 forms', async () => {
  const api = await fakeMatrix()
  const got = []
  const targets = [
    'http://127.0.0.1:1/steal',
    'http://localhost.:1/steal',
    'http://[::1]:1/steal',
    'http://[::]:1/steal',
    'http://[::ffff:127.0.0.1]:1/steal',
    'http://[::ffff:7f00:1]:1/steal',
  ]
  const handle = matrix.connect(fields, envFor(api.api, makeRuntime()), {
    onMessage: msg => got.push(msg),
    onStatus: () => {},
  })
  try {
    for (const [index, target] of targets.entries()) {
      const key = `example.test/m${index}`
      api.media[key] = 'REDIRECT'
      api.redirects[key] = target
      api.push(batch(`s${index + 1}`, [{
        type: 'm.room.message',
        event_id: `$img-${index}`,
        sender: '@ann:example.test',
        content: { msgtype: 'm.image', body: `moved-${index}.png`, url: `mxc://${key}`, 'm.mentions': { user_ids: [USER_ID] } },
      }], { state: crewState }))
      await until(() => got.length === index + 1)
      assert.match(got[index].text, /private address/, target)
    }
    assert.equal(api.calls.filter(call => call.path.includes('/steal')).length, 0, 'no redirect target was requested')
  } finally { handle.stop(); await api.close() }
})

test('an mxc address with a traversal segment is refused before any request', async () => {
  const api = await fakeMatrix()
  const got = []
  const handle = matrix.connect(fields, envFor(api.api, makeRuntime()), {
    onMessage: msg => got.push(msg),
    onStatus: () => {},
  })
  try {
    api.push(batch('s1', [{
      type: 'm.room.message',
      event_id: '$img3',
      sender: '@ann:example.test',
      content: { msgtype: 'm.image', body: 'evil.png', url: 'mxc://example.test/..', 'm.mentions': { user_ids: [USER_ID] } },
    }], { state: crewState }))
    await until(() => got.length === 1)
    assert.match(got[0].text, /media id is invalid/)
    assert.equal(api.calls.filter(call => call.path.includes('..')).length, 0)
  } finally { handle.stop(); await api.close() }
})

test('a homeserver that keeps stalling the media body is aborted by stop()', async () => {
  const api = await fakeMatrix()
  let aborted = false
  let started = false
  const stalling = (url, init) => {
    if (String(url).includes('/download/')) {
      const stream = new ReadableStream({
        start(controller) {
          started = true
          init.signal.addEventListener('abort', () => {
            aborted = true
            controller.error(new Error('aborted'))
          })
        },
      })
      return Promise.resolve(new Response(stream, { status: 200, headers: { 'content-type': 'image/png' } }))
    }
    return globalThis.fetch(url, init)
  }
  const handle = matrix.connect(fields, envFor(api.api, makeRuntime(), {}, stalling), { onMessage: () => {}, onStatus: () => {} })
  try {
    api.push(batch('s1', [{
      type: 'm.room.message',
      event_id: '$stall',
      sender: '@ann:example.test',
      content: { msgtype: 'm.image', body: 'slow.png', url: 'mxc://example.test/slow', 'm.mentions': { user_ids: [USER_ID] } },
    }], { state: crewState }))
    await until(() => started)
    handle.stop()
    await until(() => aborted, 2000)
  } finally { await api.close() }
})

test('m.direct decides a direct chat; a two-person room without it stays a group', async () => {
  const api = await fakeMatrix()
  const DIRECT = '!dm:example.test'
  const got = []
  api.direct = [DIRECT]
  api.stateEvents[DIRECT] = [{ type: 'm.room.member', state_key: '@ann:example.test', content: { membership: 'join' } }]
  api.stateEvents[ROOM] = [{ type: 'm.room.member', state_key: '@ann:example.test', content: { membership: 'join' } }]
  const handle = matrix.connect(fields, envFor(api.api, makeRuntime()), {
    onMessage: msg => got.push(msg),
    onStatus: () => {},
  })
  try {
    api.push({
      next_batch: 's1',
      rooms: {
        join: {
          [DIRECT]: { timeline: { events: [textEvent('$dm', 'hello', { mentions: { user_ids: [USER_ID] } })] } },
          [ROOM]: { timeline: { events: [textEvent('$grp', 'hello', { mentions: { user_ids: [USER_ID] } })] } },
        },
      },
    })
    await until(() => got.length === 2)
    const byId = Object.fromEntries(got.map(msg => [msg.messageId, msg]))
    assert.equal(byId['$dm'].chat.kind, 'direct')
    assert.equal(byId['$grp'].chat.kind, 'group')
    // The room state was read once per room, not guessed from the member count.
    const states = api.calls.filter(call => call.segments[5] === 'state')
    assert.equal(states.length, 2)
  } finally { handle.stop(); await api.close() }
})

test('a delta sync updates the member set instead of replacing it', async () => {
  const api = await fakeMatrix()
  const runtime = makeRuntime()
  const handle = matrix.connect(fields, envFor(api.api, runtime), { onMessage: () => {}, onStatus: () => {} })
  try {
    api.stateEvents[ROOM] = [
      { type: 'm.room.member', state_key: '@ann:example.test', content: { membership: 'join' } },
      { type: 'm.room.member', state_key: '@bob:example.test', content: { membership: 'join' } },
    ]
    api.push(batch('s1', [textEvent('$one', 'hi', { mentions: { user_ids: [USER_ID] } })], { state: crewState }))
    await until(() => runtime.data.since === 's1')
    api.push(batch('s2', [textEvent('$two', 'hi', { mentions: { user_ids: [USER_ID] } })], {
      state: [{ type: 'm.room.member', state_key: '@bob:example.test', content: { membership: 'leave' } }],
    }))
    await until(() => runtime.data.since === 's2')
    // The room is still usable after a member leaves, and the state was read once.
    assert.equal(api.calls.filter(call => call.segments[5] === 'state').length, 1)
  } finally { handle.stop(); await api.close() }
})

test('a reply quotes the message it answers and drops the old fallback prefix', async () => {
  const api = await fakeMatrix()
  const got = []
  const handle = matrix.connect(fields, envFor(api.api, makeRuntime()), {
    onMessage: msg => got.push(msg),
    onStatus: () => {},
  })
  try {
    api.push(batch('s1', [
      {
        type: 'm.room.message',
        event_id: '$reply',
        sender: '@ann:example.test',
        content: {
          msgtype: 'm.text',
          body: `> <@ann:example.test> the old text\n\n@${USER_ID.slice(1)} answer this`,
          'm.relates_to': { 'm.in_reply_to': { event_id: '$original' } },
        },
      },
      {
        type: 'm.room.message',
        event_id: '$thread',
        sender: '@ann:example.test',
        content: {
          msgtype: 'm.text',
          body: `@${USER_ID.slice(1)} in a thread`,
          'm.relates_to': { rel_type: 'm.thread', event_id: '$root', 'm.in_reply_to': { event_id: '$root' } },
        },
      },
    ], { state: crewState }))
    await until(() => got.length === 2)
    const byId = Object.fromEntries(got.map(msg => [msg.messageId, msg]))
    assert.deepEqual(byId['$reply'].quote, { ids: ['$original'] })
    assert.equal(byId['$reply'].text, 'answer this', 'the fallback quote is not part of the message')
    assert.deepEqual(byId['$thread'].quote, { ids: ['$root'] })
  } finally { handle.stop(); await api.close() }
})

test('send refuses a 200 answer with no body as an unknown write, not a delivery', async () => {
  const api = await fakeMatrix()
  api.emptySend = true
  const handle = matrix.connect(fields, envFor(api.api, makeRuntime()), { onMessage: () => {}, onStatus: () => {} })
  try {
    await assert.rejects(
      handle.send({ key: ROOM }, { text: 'hello' }),
      error => error?.unknown === true,
      'a body-less 200 is a write that may have landed, so it must not be replayed',
    )
    const sendCall = api.calls.find(call => call.segments.includes('send'))
    assert.ok(sendCall, 'the send was attempted')
  } finally { handle.stop(); await api.close() }
})

test('a media send without an event id fails instead of reporting an empty message id', async () => {
  const api = await fakeMatrix()
  api.emptyMediaSend = true
  const handle = matrix.connect(fields, envFor(api.api, makeRuntime()), { onMessage: () => {}, onStatus: () => {} })
  try {
    await assert.rejects(
      handle.sendImage({ key: ROOM }, { data: Buffer.from('png'), mediaType: 'image/png' }),
      error => error?.unknown === true && /event id was lost/.test(error.message),
      'a 2xx media send without an event id may have landed: replay would duplicate it',
    )
  } finally { handle.stop(); await api.close() }
})

test('an edit without an event id fails instead of looking applied', async () => {
  const api = await fakeMatrix()
  api.emptyEdit = true
  const handle = matrix.connect(fields, envFor(api.api, makeRuntime()), { onMessage: () => {}, onStatus: () => {} })
  try {
    await assert.rejects(
      handle.edit({ key: ROOM }, '$sent-1', { text: 'the answer' }),
      error => error?.unknown === true && /event id was lost/.test(error.message),
      'a 2xx edit without an event id may have landed',
    )
  } finally { handle.stop(); await api.close() }
})

test('an external direct message keeps its direct kind', async () => {
  const api = await fakeMatrix()
  const DIRECT = '!external-dm:example.test'
  const got = []
  // The account data keys each direct chat by the OTHER user, never by our id.
  api.direct = [DIRECT]
  api.stateEvents[DIRECT] = [{ type: 'm.room.member', state_key: '@ann:example.test', content: { membership: 'join' } }]
  const handle = matrix.connect(fields, envFor(api.api, makeRuntime()), {
    onMessage: msg => got.push(msg),
    onStatus: () => {},
  })
  try {
    api.push({
      next_batch: 's1',
      rooms: {
        join: {
          [DIRECT]: {
            timeline: { events: [textEvent('$dm', 'hello without a mention')] },
          },
        },
      },
    })
    await until(() => got.length === 1)
    assert.equal(got[0].chat.key, DIRECT)
    assert.equal(got[0].chat.kind, 'direct', 'an m.direct room is a direct chat even though it has two members')
  } finally { handle.stop(); await api.close() }
})

test('a send whose 2xx body is cut short is unknown and keeps the parts already sent', async () => {
  const api = await fakeMatrix()
  api.truncateWriteAfter = 2
  const handle = matrix.connect(fields, envFor(api.api, makeRuntime()), { onMessage: () => {}, onStatus: () => {} })
  try {
    // Three chunks: the first two land, the third gets 200 headers then a dead body.
    const text = '中'.repeat(40000)
    await assert.rejects(handle.send({ key: ROOM }, { text }), error => {
      assert.equal(error?.unknown, true, 'a write that may have landed must not be replayed')
      assert.equal(error?.parts?.length, 2, 'the parts that landed are reported')
      assert.ok(error.parts.every(part => part.ids.length === 1 && part.text.length > 0))
      return true
    })
  } finally { handle.stop(); await api.close() }
})

test('a 401 whose error body resets stays permanent and keeps its status', async () => {
  const api = await fakeMatrix()
  api.truncateCheck = true
  try {
    await assert.rejects(
      matrix.check({ ...fields, homeserver: api.api }, envFor(api.api, makeRuntime())),
      error => error?.permanent === true && error?.status === 401,
      'a dead error body must not erase the status the host acts on',
    )
  } finally { await api.close() }
})

test('an upload timeout stays retryable instead of being dropped as unknown', async () => {
  const api = await fakeMatrix()
  const timingOut = (url, init) => {
    if (String(url).includes('/media/v3/upload')) {
      const error = new Error('The operation was aborted due to timeout')
      error.name = 'TimeoutError'
      throw error
    }
    return globalThis.fetch(url, init)
  }
  const handle = matrix.connect(fields, envFor(api.api, makeRuntime(), {}, timingOut), { onMessage: () => {}, onStatus: () => {} })
  try {
    await assert.rejects(
      handle.sendImage({ key: ROOM }, { data: Buffer.from('png'), mediaType: 'image/png' }),
      error => error?.unknown !== true,
      'a timed-out upload is safe to retry',
    )
  } finally { handle.stop(); await api.close() }
})

test('a cold first sync reads state only for the configured room', async () => {
  const api = await fakeMatrix()
  const runtime = makeRuntime({})
  const got = []
  const handle = matrix.connect({ ...fields, roomId: ROOM }, envFor(api.api, runtime), {
    onMessage: msg => got.push(msg),
    onStatus: () => {},
  })
  try {
    api.push({
      next_batch: 'cold-1',
      rooms: {
        join: {
          [ROOM]: {
            state: { events: crewState },
            timeline: { events: [textEvent('$in', 'yes', { mentions: { user_ids: [USER_ID] } })] },
          },
          '!other:example.test': {
            state: { events: [{ type: 'm.room.name', state_key: '', content: { name: 'Other' } }] },
            timeline: { events: [textEvent('$out', 'no', { mentions: { user_ids: [USER_ID] } })] },
          },
        },
      },
    })
    await until(() => runtime.data.since === 'cold-1')
    const stateCalls = api.calls.filter(call => call.segments[5] === 'state')
    assert.equal(stateCalls.length, 1, 'the cold sync reads state for the configured room only')
    assert.equal(stateCalls[0].segments[4], ROOM)
    assert.deepEqual(Object.keys(runtime.data.rooms ?? {}), [ROOM])
    assert.deepEqual(got, [], 'the priming sync still answers no backlog')
  } finally { handle.stop(); await api.close() }
})

test('a dot-only upload name is dropped instead of used as a path segment', async () => {
  const api = await fakeMatrix()
  const got = []
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  api.media['example.test/dotname'] = png
  const handle = matrix.connect(fields, envFor(api.api, makeRuntime()), {
    onMessage: msg => got.push(msg),
    onStatus: () => {},
  })
  try {
    api.push(batch('s1', [
      {
        type: 'm.room.message',
        event_id: '$dots-body',
        sender: '@ann:example.test',
        content: { msgtype: 'm.image', body: '..', url: 'mxc://example.test/dotname', 'm.mentions': { user_ids: [USER_ID] } },
      },
      {
        type: 'm.room.message',
        event_id: '$dots-filename',
        sender: '@ann:example.test',
        content: { msgtype: 'm.image', body: 'real.png', filename: '..', url: 'mxc://example.test/dotname', 'm.mentions': { user_ids: [USER_ID] } },
      },
    ], { state: crewState }))
    await until(() => got.length === 2)
    assert.equal(got[0].images.length, 1, 'the media still downloads without the unsafe name')
    assert.equal(got[1].images.length, 1)
    const downloads = api.calls.filter(call => call.segments.includes('download'))
    assert.equal(downloads.length, 2)
    for (const call of downloads) assert.equal(call.path.includes('..'), false, `no traversal in ${call.path}`)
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
    // The configured room is the only one whose state is read or cached: an
    // unrelated room must not push it out of the bounded runtime.rooms map.
    const stateCalls = api.calls.filter(call => call.segments[5] === 'state')
    assert.equal(stateCalls.length, 1, 'no state request for the skipped room')
    assert.equal(stateCalls[0].segments[4], ROOM)
    assert.deepEqual(Object.keys(runtime.data.rooms ?? {}), [ROOM])
  } finally { handle.stop(); await api.close() }
})
