import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import qq from '../src/host/im/platforms/qq.js'
import { fakeWsServer } from './fake-ws.js'
import { clearProxyEnv } from './proxy-fixture.js'

clearProxyEnv()

const FIELDS = { appId: '1020', appSecret: 'sekret' }

const nextTick = () => new Promise(resolve => setImmediate(resolve))

const flush = async (turns = 10) => {
  for (let i = 0; i < turns; i += 1) await nextTick()
}

const waitFor = async (fn, turns = 200) => {
  for (let i = 0; i < turns; i += 1) {
    const value = await fn()
    if (value !== undefined && value !== false) return value
    await nextTick()
  }
  return undefined
}

const until = async (fn, tries = 80) => {
  for (let at = 0; at < tries; at += 1) {
    const value = await fn()
    if (value !== undefined && value !== false) return value
    await new Promise(done => setTimeout(done, 25))
  }
  return undefined
}

function createScriptedQqFixture(t, { onFetch } = {}) {
  const sockets = []
  const statuses = []
  const messages = []
  const warnings = []
  const fetchCalls = []

  class ScriptedSocket {
    constructor(url) {
      this.url = url
      this.readyState = 1
      this.sent = []
      this.closed = false
      this.listeners = new Map()
      sockets.push(this)
    }

    addEventListener(type, fn, opts) {
      const list = this.listeners.get(type) ?? []
      list.push({ fn, once: opts?.once === true })
      this.listeners.set(type, list)
    }

    removeEventListener(type, fn) {
      const list = this.listeners.get(type)
      if (!list) return
      this.listeners.set(type, list.filter(entry => entry.fn !== fn))
    }

    emit(type, event) {
      const list = [...(this.listeners.get(type) ?? [])]
      for (const entry of list) {
        if (entry.once) this.removeEventListener(type, entry.fn)
        entry.fn(event)
      }
    }

    emitRaw(data) {
      this.emit('message', { data })
    }

    emitJson(packet) {
      this.emitRaw(JSON.stringify(packet))
    }

    send(data) {
      this.sent.push(JSON.parse(String(data)))
    }

    close(code = 1000, reason = '') {
      if (this.closed) return
      this.closed = true
      this.readyState = 3
      this.emit('close', { code, reason })
    }

    terminate() {
      this.close(1006, 'terminated')
    }
  }

  const stubFetch = async (url, init = {}) => {
    const href = String(url)
    const body = typeof init.body === 'string' && init.body !== '' ? JSON.parse(init.body) : undefined
    const call = {
      url: href,
      method: init.method ?? 'GET',
      auth: init.headers?.authorization ?? init.headers?.Authorization,
      body,
      signal: init.signal,
    }
    fetchCalls.push(call)
    if (onFetch) {
      const custom = await onFetch(call)
      if (custom !== undefined) return custom
    }
    if (href.endsWith('/app/getAppAccessToken')) {
      return new Response(JSON.stringify({ access_token: 'qqtok-default', expires_in: 7200 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (href.endsWith('/gateway')) {
      return new Response(JSON.stringify({ url: 'ws://127.0.0.1:9999/qq' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ id: '900' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }

  const handle = qq.connect(
    FIELDS,
    {
      fetch: stubFetch,
      WebSocket: ScriptedSocket,
      config: { api: 'http://127.0.0.1:1', token: 'http://127.0.0.1:1', cdn: 'http://127.0.0.1:1' },
      runtime: { get: () => ({}), set: () => {} },
      log: { warn: (...args) => warnings.push(args.join(' ')) },
    },
    {
      onStatus: next => statuses.push(next),
      onMessage: async msg => { messages.push(msg) },
    },
  )
  t.after(() => handle.stop())

  return { handle, sockets, statuses, messages, warnings, fetchCalls }
}

test('proactive refresh timer racing op 10 HELLO never sends QQBot undefined or triggers false permanent 4004 stop', async (t) => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 })
  t.after(() => mock.timers.reset())

  let tokenSeq = 0
  let releaseThirdToken
  const thirdTokenGate = new Promise(resolve => { releaseThirdToken = resolve })
  let thirdTokenStarted = false

  const fx = createScriptedQqFixture(t, {
    async onFetch(call) {
      if (!call.url.endsWith('/app/getAppAccessToken')) return undefined
      tokenSeq += 1
      if (tokenSeq === 1) {
        return new Response(JSON.stringify({ access_token: 'qqtok-1', expires_in: 7200 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (tokenSeq === 2) {
        // Short TTL puts the next proactive refresh at the 5s floor right after
        // reconnect() opens socket #2 with { refreshed: true }.
        return new Response(JSON.stringify({ access_token: 'qqtok-2', expires_in: 32 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      thirdTokenStarted = true
      await thirdTokenGate
      return new Response(JSON.stringify({ access_token: 'qqtok-3', expires_in: 7200 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
  })

  const ws1 = await waitFor(() => fx.sockets[0])
  assert.ok(ws1, 'initial socket opened')
  ws1.emitJson({ op: 10, d: { heartbeat_interval: 30_000 } })
  assert.equal(ws1.sent.at(-1)?.d?.token, 'QQBot qqtok-1')
  ws1.emitJson({ op: 0, t: 'READY', s: 1, d: { session_id: 's1', user: { username: 'bot' } } })
  await waitFor(() => fx.statuses.some(s => s.state === 'ready'))

  // Gateway expires qqtok-1 with 4004 -> reconnect() rotates to short-TTL
  // qqtok-2 and opens ws2 with tokenRefreshed = true, authenticated = false.
  ws1.close(4004, 'token expired')
  mock.timers.tick(250)
  const ws2 = await waitFor(() => fx.sockets[1])
  assert.ok(ws2, 'recovery socket opened after 4004 rotation')
  assert.equal(tokenSeq, 2)

  // Before ws2 receives op 10 HELLO, the 5s proactive refresh timer fires and
  // enters getToken() #3 (in flight).
  mock.timers.tick(5_000)
  assert.equal(await waitFor(() => thirdTokenStarted), true, 'proactive refresh is now in flight')

  // op 10 HELLO lands while proactive refresh #3 is still in flight.
  ws2.emitJson({ op: 10, d: { heartbeat_interval: 30_000 } })
  await flush(10)

  // Must NOT send "QQBot undefined" (which would cause 4004 + stopPermanently).
  const sentDuringFlight = ws2.sent.filter(p => p.op === 2 || p.op === 6)
  for (const frame of sentDuringFlight) {
    assert.notEqual(frame.d?.token, 'QQBot undefined', 'must never emit QQBot undefined')
  }
  assert.equal(sentDuringFlight.length, 0, 'op 10 awaits in-flight token refresh before identifying')

  // Complete token refresh #3 -> ws2 identifies with qqtok-3 and reaches ready.
  releaseThirdToken()
  const identify = await waitFor(() => ws2.sent.find(p => p.op === 2))
  assert.ok(identify, 'op 2 IDENTIFY sent once in-flight refresh resolved')
  assert.equal(identify.d.token, 'QQBot qqtok-3')

  ws2.emitJson({ op: 0, t: 'READY', s: 1, d: { session_id: 's2', user: { username: 'bot' } } })
  await waitFor(() => fx.statuses.filter(s => s.state === 'ready').length >= 2)
  assert.equal(fx.statuses.some(s => s.state === 'error'), false, 'healthy bot was not permanently stopped')
  assert.equal(fx.statuses.at(-1)?.state, 'ready')
})

test('401 failedToken clearing token in flight coalesces with op 10 HELLO, preserves resume, and keeps valid token on transient refresh 500', async (t) => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 })
  t.after(() => mock.timers.reset())

  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))

  let tokenSeq = 0
  let releaseSecondToken
  const secondTokenGate = new Promise(resolve => { releaseSecondToken = resolve })
  let secondTokenStarted = false
  let releaseThirdToken
  const thirdTokenGate = new Promise(resolve => { releaseThirdToken = resolve })
  let thirdTokenStarted = false

  const fx = createScriptedQqFixture(t, {
    async onFetch(call) {
      if (call.url.endsWith('/app/getAppAccessToken')) {
        tokenSeq += 1
        if (tokenSeq === 1) {
          return new Response(JSON.stringify({ access_token: 'qqtok-1', expires_in: 7200 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (tokenSeq === 2) {
          secondTokenStarted = true
          await secondTokenGate
          return new Response(JSON.stringify({ access_token: 'qqtok-2', expires_in: 45 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        thirdTokenStarted = true
        await thirdTokenGate
        return new Response(JSON.stringify({ message: 'upstream unavailable' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (call.url.endsWith('/v2/users/u1/messages')) {
        if (call.auth === 'QQBot qqtok-1') {
          return new Response(JSON.stringify({ code: 11244, message: 'token expired' }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response(JSON.stringify({ id: 'sent-ok' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return undefined
    },
  })

  const ws1 = await waitFor(() => fx.sockets[0])
  assert.ok(ws1)
  ws1.emitJson({ op: 10, d: { heartbeat_interval: 30_000 } })
  ws1.emitJson({ op: 0, t: 'READY', s: 1, d: { session_id: 's1', user: { username: 'bot' } } })
  await waitFor(() => fx.statuses.some(s => s.state === 'ready'))

  // Normal drop schedules reconnect with resume: true.
  ws1.close(1006, 'network blip')
  mock.timers.tick(250)
  const ws2 = await waitFor(() => fx.sockets[1])
  assert.ok(ws2)

  // Concurrently, outbound send gets 401 on qqtok-1 -> ensureToken({ force: true, failedToken: 'qqtok-1' })
  // clears token = undefined while tokenFlight #2 is in flight.
  const sending = fx.handle.send({ key: 'u1', kind: 'direct' }, { text: 'hello' })
  assert.equal(await waitFor(() => secondTokenStarted), true, '401 force-refresh is in flight with failedToken')

  // op 10 HELLO arrives on ws2 while token === undefined and tokenFlight is in flight.
  ws2.emitJson({ op: 10, d: { heartbeat_interval: 30_000 } })
  await flush(10)
  assert.equal(ws2.sent.length, 0, 'ws2 waits for tokenFlight instead of sending QQBot undefined')

  releaseSecondToken()
  assert.deepEqual(await sending, { messageId: 'sent-ok' })
  const resumeFrame = await waitFor(() => ws2.sent.find(p => p.op === 6))
  assert.ok(resumeFrame, 'ws2 resumes session s1 with freshly rotated token')
  assert.equal(resumeFrame.d.token, 'QQBot qqtok-2')
  assert.equal(resumeFrame.d.session_id, 's1')
  ws2.emitJson({ op: 0, t: 'RESUMED', s: 2, d: {} })
  await waitFor(() => fx.statuses.filter(s => s.state === 'ready').length >= 2)

  // Now test proactive refresh transient failure (500): valid token qqtok-2
  // (expires_in: 45s -> refresh armed at 15s) must NOT be wiped to undefined,
  // and an op 10 racing that failed refresh falls back to still-valid qqtok-2
  // without unhandledRejection.
  ws2.close(1006, 'another blip')
  mock.timers.tick(250)
  const ws3 = await waitFor(() => fx.sockets[2])
  assert.ok(ws3)
  // Advance past the 15s proactive refresh timer for qqtok-2 (token #3 returns 500).
  mock.timers.tick(15_000)
  assert.equal(await waitFor(() => thirdTokenStarted), true, 'proactive refresh #3 started')

  ws3.emitJson({ op: 10, d: { heartbeat_interval: 30_000 } })
  await flush(10)
  releaseThirdToken()
  const fallbackFrame = await waitFor(() => ws3.sent.find(p => p.op === 6 || p.op === 2))
  assert.ok(fallbackFrame, 'op 10 recovers using still-unexpired qqtok-2 after transient refresh 500')
  assert.equal(fallbackFrame.d.token, 'QQBot qqtok-2')
  assert.deepEqual(unhandled, [], 'zero unhandled rejections across token refresh races')
})

test('op 10 post-await guard never writes to a closing or stale socket when token refresh finishes', async (t) => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 })
  t.after(() => mock.timers.reset())

  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))

  let tokenSeq = 0
  let releaseRefresh
  const refreshGate = new Promise(resolve => { releaseRefresh = resolve })
  let refreshStarted = false

  const fx = createScriptedQqFixture(t, {
    async onFetch(call) {
      if (call.url.endsWith('/app/getAppAccessToken')) {
        tokenSeq += 1
        if (tokenSeq === 1) {
          return new Response(JSON.stringify({ access_token: 'qqtok-1', expires_in: 7200 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        refreshStarted = true
        await refreshGate
        return new Response(JSON.stringify({ access_token: 'qqtok-2', expires_in: 7200 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (call.url.endsWith('/v2/users/u1/messages')) {
        if (call.auth === 'QQBot qqtok-1') {
          return new Response(JSON.stringify({ code: 11244, message: 'token expired' }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response(JSON.stringify({ id: 'sent-ok' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return undefined
    },
  })

  const ws1 = await waitFor(() => fx.sockets[0])
  assert.ok(ws1)
  ws1.emitJson({ op: 10, d: { heartbeat_interval: 30_000 } })
  ws1.emitJson({ op: 0, t: 'READY', s: 1, d: { session_id: 's1', user: { username: 'bot' } } })
  await waitFor(() => fx.statuses.some(s => s.state === 'ready'))

  // Drop ws1 so ws2 opens without refreshing (7200s TTL).
  ws1.close(1006, 'drop')
  mock.timers.tick(250)
  const ws2 = await waitFor(() => fx.sockets[1])
  assert.ok(ws2)

  // Start a 401 failedToken refresh while ws2 is open and awaiting op 10.
  const sending = fx.handle.send({ key: 'u1', kind: 'direct' }, { text: 'trigger-refresh' })
  assert.equal(await waitFor(() => refreshStarted), true)

  // op 10 arrives while tokenFlight is in flight; socket transitions to CLOSING
  // before the token refresh resolves.
  ws2.emitJson({ op: 10, d: { heartbeat_interval: 30_000 } })
  await flush(10)
  ws2.readyState = 2
  releaseRefresh()
  assert.deepEqual(await sending, { messageId: 'sent-ok' })
  await flush(10)

  assert.equal(ws2.sent.length, 0, 'post-await readyState guard prevents sending on a CLOSING socket')
  assert.deepEqual(unhandled, [], 'zero unhandled rejections')
})

test('WS message handler ignores null, primitive, and array JSON frames without throwing and keeps receiving messages', async (t) => {
  // 1. Direct synchronous listener guard check (reproduces ws synchronous emit crash on "null").
  const fx = createScriptedQqFixture(t)
  const ws = await waitFor(() => fx.sockets[0])
  assert.ok(ws)
  ws.emitJson({ op: 10, d: { heartbeat_interval: 30_000 } })
  ws.emitJson({ op: 0, t: 'READY', s: 5, d: { session_id: 's1', user: { username: 'bot' } } })
  await waitFor(() => fx.statuses.some(s => s.state === 'ready'))

  for (const malformed of ['null', '123', '"hello"', 'true', 'false', '[]', '[1,2,3]', '{bad json']) {
    assert.doesNotThrow(() => ws.emitRaw(malformed), `malformed WS frame ${malformed} must not throw synchronously`)
  }

  ws.emitJson({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    s: 6,
    d: { id: 'm-after-null', content: 'still alive', author: { user_openid: 'u1' } },
  })
  assert.equal(await waitFor(() => fx.messages.length === 1), true)
  assert.equal(fx.messages[0].text, 'still alive')

  // 2. End-to-end real WS frame path (fakeWsServer + production ws):
  // sending raw "null" frame must not trigger uncaughtException or break delivery.
  const uncaught = []
  const onUncaught = (error) => uncaught.push(error)
  process.on('uncaughtException', onUncaught)
  t.after(() => process.off('uncaughtException', onUncaught))

  const wss = await fakeWsServer({
    onSocket(serverWs) {
      serverWs.on('message', (raw) => {
        const packet = JSON.parse(raw)
        if (packet.op === 2) {
          serverWs.send(JSON.stringify({ op: 0, t: 'READY', s: 1, d: { session_id: 's-real', user: { username: 'realbot' } } }))
        }
        if (packet.op === 1) serverWs.send(JSON.stringify({ op: 11, d: null }))
      })
      serverWs.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }))
    },
  })
  t.after(() => wss.close())

  const realMessages = []
  const realStatuses = []
  const realHandle = qq.connect(
    FIELDS,
    {
      fetch: async (url) => {
        if (String(url).endsWith('/app/getAppAccessToken')) {
          return new Response(JSON.stringify({ access_token: 'real-tok', expires_in: 7200 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response(JSON.stringify({ url: wss.url }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
      config: { api: 'http://127.0.0.1:1', token: 'http://127.0.0.1:1' },
      runtime: { get: () => ({}), set: () => {} },
      log: { warn: () => {} },
    },
    {
      onStatus: next => realStatuses.push(next),
      onMessage: async msg => { realMessages.push(msg) },
    },
  )
  t.after(() => realHandle.stop())

  assert.equal(await until(() => realStatuses.some(s => s.state === 'ready')), true)
  const serverWs = wss.sockets[0]
  serverWs.send('null')
  serverWs.send('42')
  serverWs.send('[]')
  serverWs.send(JSON.stringify({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    s: 2,
    d: { id: 'm-real', content: 'after raw null', author: { user_openid: 'u2' } },
  }))
  assert.equal(await until(() => realMessages.length === 1), true)
  assert.equal(realMessages[0].text, 'after raw null')
  assert.deepEqual(uncaught, [], 'no uncaughtException on real ws transport')
})

test('inbound and outbound QQ attachment filenames are sanitized against traversal and control bytes', async (t) => {
  const pdfBytes = Buffer.from('%PDF-1.4\nbody')
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
  const uploads = []

  const fx = createScriptedQqFixture(t, {
    async onFetch(call) {
      if (call.url.startsWith('http://127.0.0.1:1/dl/')) {
        return new Response(pdfBytes, {
          status: 200,
          headers: { 'content-type': 'application/pdf' },
        })
      }
      if (call.url.endsWith('/files')) {
        uploads.push({ url: call.url, body: call.body })
        return new Response(JSON.stringify({ file_info: `fi-${uploads.length}` }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (call.url.endsWith('/messages')) {
        return new Response(JSON.stringify({ id: `msg-${uploads.length}` }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return undefined
    },
  })

  const ws = await waitFor(() => fx.sockets[0])
  assert.ok(ws)
  ws.emitJson({ op: 10, d: { heartbeat_interval: 30_000 } })
  ws.emitJson({ op: 0, t: 'READY', s: 1, d: { session_id: 's1', user: { username: 'bot' } } })
  await waitFor(() => fx.statuses.some(s => s.state === 'ready'))

  // Inbound attachments with Unix/Windows traversal, CR/LF/NUL control bytes, and dot-segments.
  ws.emitJson({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    s: 2,
    d: {
      id: 'm-files',
      content: 'attachments',
      author: { user_openid: 'u1' },
      attachments: [
        { content_type: 'application/pdf', filename: '../../etc/passwd', url: 'http://127.0.0.1:1/dl/1' },
        { content_type: 'application/pdf', filename: '..\\..\\Windows\\win.ini', url: 'http://127.0.0.1:1/dl/2' },
        { content_type: 'application/pdf', filename: 'report\r\nX-Inject: 1\0.pdf', url: 'http://127.0.0.1:1/dl/3' },
        { content_type: 'application/pdf', filename: '..', url: 'http://127.0.0.1:1/dl/4' },
        { content_type: 'application/pdf', filename: '../', url: 'http://127.0.0.1:1/dl/5' },
      ],
    },
  })
  assert.equal(await waitFor(() => fx.messages.length === 1), true)
  assert.deepEqual(
    fx.messages[0].files.map(f => f.name),
    ['passwd', 'win.ini', 'reportX-Inject: 1.pdf', 'file', 'file'],
  )
  for (const file of fx.messages[0].files) {
    assert.doesNotMatch(file.name, /[/\\\r\n]/, `inbound filename must be sanitized: ${JSON.stringify(file.name)}`)
    assert.equal(file.name.includes('\0'), false, `inbound filename must strip NUL: ${JSON.stringify(file.name)}`)
  }

  // Outbound sendImage / sendFile with traversal, control bytes, and dot-only names.
  await fx.handle.sendImage({ key: 'u1', kind: 'direct' }, { name: '../../../evil\r\n\0.png', data: pngBytes })
  await fx.handle.sendImage({ key: 'u1', kind: 'direct' }, { name: '..', data: pngBytes })
  await fx.handle.sendFile({ key: 'g1', kind: 'group' }, { name: '..\\..\\secret\r\nname\0.txt', data: pdfBytes })
  await fx.handle.sendFile({ key: 'g1', kind: 'group' }, { name: '../', data: pdfBytes })

  assert.deepEqual(
    uploads.map(u => u.body.file_name),
    ['evil.png', 'image.png', 'secretname.txt', 'file'],
  )
  for (const upload of uploads) {
    assert.doesNotMatch(upload.body.file_name, /[/\\\r\n]/, `outbound file_name must be sanitized: ${JSON.stringify(upload.body.file_name)}`)
    assert.equal(upload.body.file_name.includes('\0'), false, `outbound file_name must strip NUL: ${JSON.stringify(upload.body.file_name)}`)
  }
})
