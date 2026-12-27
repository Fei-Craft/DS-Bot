import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { WebSocketServer } from 'ws'
import {
  HostLink,
  PROTOCOL_VERSION,
  clearRelayCapacityProbeCache,
  createControlFrame,
  deviceIdFor,
  extractHttpCapacityCode,
  extractSocketCloseDetails,
  extractSocketErrorDetails,
  formatSocketCloseMessage,
  formatSocketErrorMessage,
  generateKeyPair,
  isNormalSocketClose,
  randomToken,
  sanitizeRelayUrl,
  sanitizeSocketDiagnosticText,
  type HostLinkDiagnostic,
} from '../src/index.ts'

function identity() {
  const keys = generateKeyPair()
  return { deviceId: deviceIdFor(keys.publicKey), ...keys }
}

class MockSocket {
  readyState = 0
  binaryType = 'arraybuffer'
  sent: Array<string | Uint8Array> = []
  onopen: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  onclose: ((event: unknown) => void) | null = null
  onCloseAction?: () => void

  send(data: string | Uint8Array): void {
    this.sent.push(data)
  }

  close(): void {
    this.readyState = 3
    this.onCloseAction?.()
  }
}

function sendHelloAck(socket: MockSocket): void {
  socket.readyState = 1
  socket.onopen?.()
  socket.onmessage?.({
    data: JSON.stringify(createControlFrame('hello.ack', {
      protocol: PROTOCOL_VERSION,
      serverVersion: '1',
      connectionSessionId: 'diag-session',
      heartbeatIntervalMs: 30_000,
      maxControlFrameBytes: 65536,
      maxRelayFrameBytes: 1048576,
      capabilities: ['transport.relay'],
    })),
  })
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

test('sanitizeSocketDiagnosticText redacts URL userinfo, query tokens, headers, JWTs, API keys, PEM blocks, and control chars', () => {
  const fakeJwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJ0ZXN0In0', 'fake_sig_example_1234'].join('.')
  const fakeSk = `sk-test-${'a1b2c3d4e5f6g7h8i9j0'}`
  const fakePem = ['-----BEGIN', 'PRIVATE KEY-----', 'FAKEKEYBODYEXAMPLE', '-----END', 'PRIVATE KEY-----'].join(' ')

  const urlText = `connect failed to wss://alice:example-pass@relay.example.test/v1/link?region=us&token=fake-query-tok&access_token=mock-acc-tok&%73ecret=mock-enc#jwt=${fakeJwt}`
  const cleanedUrl = sanitizeSocketDiagnosticText(urlText)
  assert.ok(cleanedUrl.includes('wss://[hidden]@relay.example.test/v1/link?region=us&token=[hidden]&access_token=[hidden]&%73ecret=[hidden]#jwt=[hidden]'), cleanedUrl)
  assert.equal(cleanedUrl.includes('example-pass'), false)
  assert.equal(cleanedUrl.includes('fake-query-tok'), false)
  assert.equal(cleanedUrl.includes('mock-acc-tok'), false)
  assert.equal(cleanedUrl.includes('mock-enc'), false)
  assert.equal(cleanedUrl.includes('fake_sig_example_1234'), false)

  const headerText = `proxy rejected:\r\nAuthorization: Bearer fake-bearer-example\nkey=${fakeSk}\n${fakePem}\x00\x07`
  const cleanedHeader = sanitizeSocketDiagnosticText(headerText)
  assert.equal(cleanedHeader.includes('\n'), false)
  assert.equal(cleanedHeader.includes('\r'), false)
  assert.equal(cleanedHeader.includes('fake-bearer-example'), false)
  assert.equal(cleanedHeader.includes(fakeSk), false)
  assert.equal(cleanedHeader.includes('FAKEKEYBODYEXAMPLE'), false)
  assert.match(cleanedHeader, /Authorization: Bearer \[hidden\]/)

  const truncated = sanitizeSocketDiagnosticText('x'.repeat(400), 64)
  assert.equal(truncated.length, 64)
  assert.ok(truncated.endsWith('…'))

  assert.equal(
    sanitizeRelayUrl('wss://alice:example-pass@relay.example.test:8443/v1/link?token=fake-tok#frag'),
    'wss://relay.example.test:8443/v1/link',
  )
})

test('sanitizeSocketDiagnosticText redacts auth_token variants, nested Authorization/URL forms, and unencoded @ in URL passwords', () => {
  // 1. Unified normalized sensitive keys across query, fragment, percent-encoded query, and standalone key=value forms.
  const queryInput = [
    'wss://relay.example.test/v1/link?region=us',
    'auth_token=fake-live-secret',
    'authtoken=fake-flat-secret',
    'auth-token=fake-hyphen-secret',
    'api_token=fake-api-tok',
    'apitoken=fake-api-tok2',
    'id_token=fake-id-tok',
    'idtoken=fake-id-tok2',
    'session_token=fake-sess-tok',
    'sessiontoken=fake-sess-tok2',
    'client_secret=fake-client-sec',
    'clientsecret=fake-client-sec2',
    'private_key=fake-priv-key',
    'privatekey=fake-priv-key2',
    'bearer_token=fake-bearer-tok',
    'bearertoken=fake-bearer-tok2',
  ].join('&') + '#auth_token=fake-frag-secret'
  const cleanedQuery = sanitizeSocketDiagnosticText(queryInput, 1024)
  for (const leaked of [
    'fake-live-secret', 'fake-flat-secret', 'fake-hyphen-secret',
    'fake-api-tok', 'fake-api-tok2', 'fake-id-tok', 'fake-id-tok2',
    'fake-sess-tok', 'fake-sess-tok2', 'fake-client-sec', 'fake-client-sec2',
    'fake-priv-key', 'fake-priv-key2', 'fake-bearer-tok', 'fake-bearer-tok2',
    'fake-frag-secret',
  ]) {
    assert.equal(cleanedQuery.includes(leaked), false, `query leaked ${leaked}: ${cleanedQuery}`)
  }
  assert.ok(cleanedQuery.includes('?region=us&auth_token=[hidden]&authtoken=[hidden]&auth-token=[hidden]'), cleanedQuery)
  assert.ok(cleanedQuery.includes('#auth_token=[hidden]'), cleanedQuery)

  const kvInput = 'auth_token=fake-live-secret auth-token=fake-hyphen-kv authtoken=fake-flat-kv "api_token": "fake-json-tok" private_key=fake-kv-pkey client_secret=fake-kv-csec bearer_token=fake-kv-btok detail="auth_token=fake-nested-kv" code=1006'
  const cleanedKv = sanitizeSocketDiagnosticText(kvInput, 1024)
  for (const leaked of [
    'fake-live-secret', 'fake-hyphen-kv', 'fake-flat-kv', 'fake-json-tok',
    'fake-kv-pkey', 'fake-kv-csec', 'fake-kv-btok', 'fake-nested-kv',
  ]) {
    assert.equal(cleanedKv.includes(leaked), false, `kv leaked ${leaked}: ${cleanedKv}`)
  }
  assert.ok(cleanedKv.includes('auth_token=[hidden]'), cleanedKv)
  assert.ok(cleanedKv.includes('auth-token=[hidden]'), cleanedKv)
  assert.ok(cleanedKv.includes('authtoken=[hidden]'), cleanedKv)
  assert.ok(cleanedKv.includes('"api_token": "[hidden]"'), cleanedKv)
  assert.ok(cleanedKv.includes('detail="auth_token=[hidden]"'), cleanedKv)
  assert.ok(cleanedKv.includes('code=1006'), 'benign close code metadata must not be redacted')

  // 2. Nested Authorization / URL / percent-encoded query forms.
  const nestedAuthBearer = sanitizeSocketDiagnosticText(
    'Authorization: Bearer https://user:fake-p@ssword@relay.example.test/v1/link?auth_token=fake-nested-secret',
  )
  assert.equal(nestedAuthBearer, 'Authorization: Bearer [hidden]')
  const nestedAuthPlain = sanitizeSocketDiagnosticText(
    'Authorization: https://user:fake-p@ssword@relay.example.test/v1/link?auth_token=fake-nested-secret',
  )
  assert.equal(nestedAuthPlain, 'Authorization: [hidden]')
  const partialBearer = sanitizeSocketDiagnosticText('Authorization: Bearer fake-head:fake-tail-secret')
  assert.equal(partialBearer, 'Authorization: Bearer [hidden]')
  const encodedNested = sanitizeSocketDiagnosticText(
    'https://proxy.example.test/err?next=wss%3A%2F%2Frelay.example.test%2Fv1%2Flink%3Fauth_token%3Dfake-enc-secret%26v%3D1&ok=1',
  )
  assert.equal(encodedNested.includes('fake-enc-secret'), false, encodedNested)
  assert.ok(encodedNested.includes('%3Fauth_token%3D[hidden]%26v%3D1&ok=1'), encodedNested)

  // 3. Unencoded `@` in raw URL passwords must redact the full userinfo without crossing URL/JSON delimiters.
  const atInPassword = sanitizeSocketDiagnosticText('connect failed to wss://user:fake-p@ssword@relay.example.test/v1/link')
  assert.equal(atInPassword, 'connect failed to wss://[hidden]@relay.example.test/v1/link')
  assert.equal(atInPassword.includes('ssword'), false)

  const multiAt = sanitizeSocketDiagnosticText('wss://alice@example.com:fake-p@ss@word@relay.example.test/v1/link?auth_token=fake-tok')
  assert.equal(multiAt, 'wss://[hidden]@relay.example.test/v1/link?auth_token=[hidden]')

  const nonUserinfoAt = sanitizeSocketDiagnosticText(
    '{"url":"wss://relay.example.test","email":"alice@example.com"} wss://relay.example.test/users/bob@example.com?email=carol@example.com#dave@example.com',
  )
  assert.equal(
    nonUserinfoAt,
    '{"url":"wss://relay.example.test","email":"alice@example.com"} wss://relay.example.test/users/bob@example.com?email=carol@example.com#dave@example.com',
  )
})

test('extractSocketErrorDetails handles ws errors, nested causes, AggregateError, HTTP status, cycles, and empty undici TypeErrors', () => {
  // 1. Standard ws ECONNREFUSED where message already includes code.
  const connRefused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8787'), {
    code: 'ECONNREFUSED',
    errno: -61,
    syscall: 'connect',
  })
  assert.deepEqual(
    extractSocketErrorDetails({ message: connRefused.message, error: connRefused }),
    { code: 'ECONNREFUSED', detail: 'connect ECONNREFUSED 127.0.0.1:8787' },
  )

  // 2. Code not present in message (TLS error).
  const tlsErr = Object.assign(new Error('Hostname/IP does not match certificate'), {
    code: 'ERR_TLS_CERT_ALTNAME_INVALID',
  })
  assert.deepEqual(
    extractSocketErrorDetails({ error: tlsErr }),
    { code: 'ERR_TLS_CERT_ALTNAME_INVALID', detail: 'ERR_TLS_CERT_ALTNAME_INVALID: Hostname/IP does not match certificate' },
  )

  // 3. Nested cause chain (deepest cause code wins).
  const rootCause = Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' })
  const wrapped = Object.assign(new Error('WebSocket handshake failed', { cause: rootCause }), { code: 'UND_ERR_SOCKET' })
  assert.deepEqual(
    extractSocketErrorDetails({ error: wrapped }),
    { code: 'CERT_HAS_EXPIRED', detail: 'CERT_HAS_EXPIRED: WebSocket handshake failed; certificate has expired' },
  )

  // 4. AggregateError (dual-stack Happy Eyeballs with empty top-level message).
  const agg = new AggregateError([
    Object.assign(new Error('connect ECONNREFUSED ::1:8787'), { code: 'ECONNREFUSED' }),
    Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8787'), { code: 'ECONNREFUSED' }),
  ], '')
  assert.deepEqual(
    extractSocketErrorDetails({ error: agg }),
    { code: 'ECONNREFUSED', detail: 'connect ECONNREFUSED ::1:8787; connect ECONNREFUSED 127.0.0.1:8787' },
  )

  // 5. HTTP statusCode supplement.
  assert.deepEqual(
    extractSocketErrorDetails({ error: { message: 'Unexpected server response', statusCode: 502 } }),
    { detail: 'Unexpected server response (HTTP 502)' },
  )

  // 6. Cyclic cause does not loop infinitely.
  const cyclic: Record<string, unknown> = { message: 'loop error', code: 'ECONNRESET' }
  cyclic.cause = cyclic
  assert.deepEqual(
    extractSocketErrorDetails({ error: cyclic }),
    { code: 'ECONNRESET', detail: 'ECONNRESET: loop error' },
  )

  // 7. Empty Node 24 undici TypeError('') yields no fake detail.
  assert.deepEqual(extractSocketErrorDetails({ message: '', error: new TypeError('') }), {})
  assert.equal(formatSocketErrorMessage({}), 'The Server did not answer the connection.')

  // 8. Close formatting & normal-close classification.
  assert.equal(formatSocketCloseMessage({ closeCode: 1008, closeReason: 'policy violation' }), 'The Server closed the connection (code 1008: policy violation).')
  assert.equal(formatSocketCloseMessage({ closeCode: 1006 }), 'The Server closed the connection (code 1006).')
  assert.equal(isNormalSocketClose(false, { closeCode: 1000, wasClean: true }), false)
  assert.equal(isNormalSocketClose(true, { closeCode: 1000, wasClean: true }), true)
  assert.equal(isNormalSocketClose(true, { closeCode: 1006, wasClean: false }), false)
  assert.equal(isNormalSocketClose(true, { closeCode: 1011, closeReason: 'restarting', wasClean: true }), false)
  assert.deepEqual(
    extractSocketCloseDetails({ code: 1008, reason: 'bad token=fake-close-secret', wasClean: true }),
    { closeCode: 1008, closeReason: 'bad token=[hidden]', wasClean: true },
  )
})

test('HostLink captures sanitized onerror details, ignores duplicate close-induced onerror, and updates diagnostic across retries', async () => {
  const sockets: MockSocket[] = []
  const diagnostics: HostLinkDiagnostic[] = []
  const host = new HostLink({
    url: 'wss://relay.example.test/v1/link?token=fake-url-secret',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [20, 40],
    probeCapacity: false,
    onError: diag => diagnostics.push(diag),
    createSocket: () => {
      const s = new MockSocket()
      sockets.push(s)
      return s as unknown as WebSocket
    },
  })

  host.start()
  await waitFor(() => sockets.length === 1)

  // Attempt 1: onerror with cause + secret query, and close() triggers a duplicate empty onerror (Node 22 behavior).
  const first = sockets[0]!
  first.onCloseAction = () => {
    first.onerror?.({ message: '', error: new TypeError('') })
  }
  const cause = Object.assign(
    new Error('TLS error connecting to wss://user:fake-pass@relay.example.test/v1/link?access_token=fake-tok-1'),
    { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' },
  )
  first.onerror?.({ error: new Error('handshake failed', { cause }) })

  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0]!.kind, 'error')
  assert.equal(diagnostics[0]!.code, 'DEPTH_ZERO_SELF_SIGNED_CERT')
  assert.equal(diagnostics[0]!.accepted, false)
  assert.equal(diagnostics[0]!.url, 'wss://relay.example.test/v1/link')
  assert.ok(host.error?.includes('DEPTH_ZERO_SELF_SIGNED_CERT'), host.error)
  assert.equal(host.error?.includes('fake-pass'), false)
  assert.equal(host.error?.includes('fake-tok-1'), false)
  assert.equal(host.error?.includes('fake-url-secret'), false)
  assert.equal(host.diagnostic?.code, 'DEPTH_ZERO_SELF_SIGNED_CERT')

  // Attempt 2: server closes before hello.ack with code 1008 + sensitive reason.
  // Even though host.error still held attempt 1's error, attempt 2's close must replace it.
  await waitFor(() => sockets.length === 2)
  const second = sockets[1]!
  second.onclose?.({ code: 1008, reason: 'policy violation: Bearer fake-bearer-example', wasClean: true })

  assert.equal(diagnostics.length, 2)
  assert.equal(diagnostics[1]!.kind, 'close')
  assert.equal(diagnostics[1]!.code, 'WS_CLOSE_1008')
  assert.equal(diagnostics[1]!.closeCode, 1008)
  assert.equal(diagnostics[1]!.closeReason, 'policy violation: Bearer [hidden]')
  assert.equal(diagnostics[1]!.wasClean, true)
  assert.equal(diagnostics[1]!.accepted, false)
  assert.equal(host.error, 'The Server closed the connection (code 1008: policy violation: Bearer [hidden]).')
  assert.equal(host.diagnostic?.closeCode, 1008)

  // Attempt 3: handshake succeeds -> clears error and diagnostic; then abnormal post-hello close (1011) is recorded.
  await waitFor(() => sockets.length === 3)
  const third = sockets[2]!
  sendHelloAck(third)
  assert.equal(host.status, 'online')
  assert.equal(host.error, undefined)
  assert.equal(host.diagnostic, undefined)

  third.onclose?.({ code: 1011, reason: 'relay restarting', wasClean: false })
  assert.equal(diagnostics.length, 3)
  assert.equal(diagnostics[2]!.kind, 'close')
  assert.equal(diagnostics[2]!.code, 'WS_CLOSE_1011')
  assert.equal(diagnostics[2]!.closeCode, 1011)
  assert.equal(diagnostics[2]!.closeReason, 'relay restarting')
  assert.equal(diagnostics[2]!.wasClean, false)
  assert.equal(diagnostics[2]!.accepted, true)
  assert.equal(host.error, 'The Server closed the connection (code 1011: relay restarting).')

  await host.stop()
})

test('HostLink treats clean normal close (1000), stop(), and reconnectNow() as non-errors', async () => {
  const sockets: MockSocket[] = []
  const diagnostics: HostLinkDiagnostic[] = []
  const host = new HostLink({
    url: 'wss://relay.example.test/v1/link',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [20, 40],
    probeCapacity: false,
    onError: diag => diagnostics.push(diag),
    createSocket: () => {
      const s = new MockSocket()
      sockets.push(s)
      return s as unknown as WebSocket
    },
  })

  host.start()
  await waitFor(() => sockets.length === 1)
  sendHelloAck(sockets[0]!)
  assert.equal(host.status, 'online')

  // 1. Clean RFC 6455 Normal Closure (1000) after hello.ack must not record an error.
  sockets[0]!.onclose?.({ code: 1000, reason: '', wasClean: true })
  assert.equal(diagnostics.length, 0)
  assert.equal(host.error, undefined)
  assert.equal(host.diagnostic, undefined)

  // 2. reconnectNow() with a synchronous abnormal close event during teardown must not record an error.
  await waitFor(() => sockets.length === 2)
  const second = sockets[1]!
  sendHelloAck(second)
  second.onCloseAction = () => {
    second.onclose?.({ code: 1006, reason: '', wasClean: false })
  }
  host.reconnectNow()
  assert.equal(diagnostics.length, 0)
  assert.equal(host.error, undefined)

  // 3. stop() with a synchronous error/close during teardown must not record an error.
  await waitFor(() => sockets.length === 3)
  const third = sockets[2]!
  sendHelloAck(third)
  third.onCloseAction = () => {
    third.onerror?.({ error: new Error('socket aborted on stop') })
    third.onclose?.({ code: 1006, reason: '', wasClean: false })
  }
  await host.stop()
  assert.equal(diagnostics.length, 0)
  assert.equal(host.error, undefined)
  assert.equal(host.diagnostic, undefined)
})

test('HostLink captures real WebSocket server close code and sanitized reason over loopback', async (t) => {
  const httpServer = createServer()
  const wss = new WebSocketServer({ server: httpServer })
  wss.on('connection', (ws) => {
    ws.close(1008, 'rejected: token=fake-real-close-token')
  })
  await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve))
  const address = httpServer.address()
  assert.ok(address && typeof address === 'object')
  const url = `ws://127.0.0.1:${address.port}/v1/link`

  const diagnostics: HostLinkDiagnostic[] = []
  const host = new HostLink({
    url,
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [500, 1_000],
    onError: diag => diagnostics.push(diag),
  })
  t.after(async () => {
    await host.stop()
    await new Promise<void>(resolve => wss.close(() => resolve()))
    await new Promise<void>(resolve => httpServer.close(() => resolve()))
  })

  host.start()
  await waitFor(() => diagnostics.length >= 1)

  assert.equal(diagnostics[0]!.kind, 'close')
  assert.equal(diagnostics[0]!.code, 'WS_CLOSE_1008')
  assert.equal(diagnostics[0]!.closeCode, 1008)
  assert.equal(diagnostics[0]!.closeReason, 'rejected: token=[hidden]')
  assert.equal(diagnostics[0]!.wasClean, true)
  assert.equal(host.error, 'The Server closed the connection (code 1008: rejected: token=[hidden]).')
})

test('HostLink merges empty onerror with immediate onclose (e.g. Node 24 HTTP 502 upgrade rejection) and bounds sockets without onclose', async (t) => {
  // 1. Real HTTP 502 rejection using built-in WebSocket (empty onerror followed by close code 1006).
  const httpServer = createServer((_req, res) => {
    res.writeHead(502, 'Bad Gateway')
    res.end('upstream down')
  })
  await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve))
  const address = httpServer.address()
  assert.ok(address && typeof address === 'object')
  const url = `ws://127.0.0.1:${address.port}/v1/link`

  const realDiagnostics: HostLinkDiagnostic[] = []
  const realHost = new HostLink({
    url,
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [500, 1_000],
    onError: diag => realDiagnostics.push(diag),
  })
  t.after(async () => {
    await realHost.stop()
    await new Promise<void>(resolve => httpServer.close(() => resolve()))
  })

  realHost.start()
  await waitFor(() => realDiagnostics.length >= 1)
  assert.equal(realDiagnostics.length, 1)
  assert.equal(realDiagnostics[0]!.kind, 'error')
  assert.equal(realDiagnostics[0]!.code, 'WS_CLOSE_1006')
  assert.equal(realDiagnostics[0]!.closeCode, 1006)
  assert.equal(realDiagnostics[0]!.wasClean, false)
  assert.equal(realHost.error, 'The Server did not answer the connection (code 1006).')

  // 2. Socket that fires an empty onerror and never fires onclose (Node 22 behavior) still settles promptly via grace timeout.
  const sockets: MockSocket[] = []
  const fallbackDiagnostics: HostLinkDiagnostic[] = []
  const fallbackHost = new HostLink({
    url: 'wss://relay.example.test/v1/link',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [500, 1_000],
    probeCapacity: false,
    onError: diag => fallbackDiagnostics.push(diag),
    createSocket: () => {
      const s = new MockSocket()
      sockets.push(s)
      return s as unknown as WebSocket
    },
  })
  t.after(() => fallbackHost.stop())
  fallbackHost.start()
  await waitFor(() => sockets.length === 1)
  sockets[0]!.onerror?.({ message: '', error: new TypeError('') })
  await waitFor(() => fallbackDiagnostics.length === 1)
  assert.equal(fallbackDiagnostics[0]!.kind, 'error')
  assert.equal(fallbackDiagnostics[0]!.code, undefined)
  assert.equal(fallbackHost.error, 'The Server did not answer the connection.')
})

test('HostLink preserves control error frame code and never falls back to raw control characters', async (t) => {
  const sockets: MockSocket[] = []
  const diagnostics: HostLinkDiagnostic[] = []
  const host = new HostLink({
    url: 'wss://relay.example.test/v1/link',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [500, 1_000],
    probeCapacity: false,
    onError: diag => diagnostics.push(diag),
    createSocket: () => {
      const s = new MockSocket()
      sockets.push(s)
      return s as unknown as WebSocket
    },
  })
  t.after(() => host.stop())

  host.start()
  await waitFor(() => sockets.length === 1)
  const socket = sockets[0]!
  socket.readyState = 1
  socket.onopen?.()
  socket.onmessage?.({
    data: JSON.stringify(createControlFrame('error', {
      code: 'AUTH_INVALID',
      message: '\r\n\x00\x07\t',
    })),
  })

  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0]!.kind, 'protocol')
  assert.equal(diagnostics[0]!.code, 'AUTH_INVALID')
  assert.equal(diagnostics[0]!.message, 'AUTH_INVALID')
  assert.equal(host.error, 'AUTH_INVALID')
})

test('HostLink detaches handlers before closeAndEnd and sanitizes ACCOUNT_AUTH_* messages before onAuthError', async (t) => {
  const sockets: MockSocket[] = []
  const diagnostics: HostLinkDiagnostic[] = []
  const authEvents: Array<{ code: string; message: string; errorDuringCallback: string | undefined }> = []
  const host = new HostLink({
    url: 'wss://relay.example.test/v1/link',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [500, 1_000],
    probeCapacity: false,
    onError: diag => diagnostics.push(diag),
    onAuthError: (code, message) => {
      authEvents.push({ code, message, errorDuringCallback: host.error })
    },
    createSocket: () => {
      const s = new MockSocket()
      // Simulate ws/Node 22 firing a synchronous onerror inside socket.close()
      s.onCloseAction = () => {
        s.onerror?.({ error: new Error('WebSocket was closed before the connection was established') })
      }
      sockets.push(s)
      return s as unknown as WebSocket
    },
  })
  t.after(() => host.stop())

  host.start()
  await waitFor(() => sockets.length === 1)
  const socket = sockets[0]!
  socket.readyState = 1
  socket.onopen?.()
  socket.onmessage?.({
    data: JSON.stringify(createControlFrame('error', {
      code: 'ACCOUNT_AUTH_INVALID',
      message: 'rejected\r\nAuthorization: Bearer fake-auth-tok',
    })),
  })

  // 1. onAuthError and host.error received the sanitized message synchronously.
  assert.equal(authEvents.length, 1)
  assert.equal(authEvents[0]!.code, 'ACCOUNT_AUTH_INVALID')
  assert.equal(authEvents[0]!.message, 'rejected Authorization: Bearer [hidden]')
  assert.equal(authEvents[0]!.errorDuringCallback, 'rejected Authorization: Bearer [hidden]')

  // 2. Synchronous close-induced onerror did NOT overwrite host.error/diagnostic or double-report.
  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0]!.kind, 'protocol')
  assert.equal(diagnostics[0]!.code, 'ACCOUNT_AUTH_INVALID')
  assert.equal(host.error, 'rejected Authorization: Bearer [hidden]')
  assert.equal(host.diagnostic?.code, 'ACCOUNT_AUTH_INVALID')
})

test('HostLink reports capacity errors from upgrade probes, close reasons, and mid-session frames in both errorCode and diagnostic', async (t) => {
  clearRelayCapacityProbeCache()
  const sockets: MockSocket[] = []
  const diagnostics: HostLinkDiagnostic[] = []
  const host = new HostLink({
    url: 'wss://relay.example.test/v1/link',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [20, 40],
    fetch: async () => new Response(JSON.stringify({ capacityCode: 'SERVER_FULL' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
    onError: diag => diagnostics.push(diag),
    createSocket: () => {
      const s = new MockSocket()
      sockets.push(s)
      return s as unknown as WebSocket
    },
  })
  t.after(() => host.stop())

  host.start()
  await waitFor(() => sockets.length === 1)

  // 1. Pre-open empty onerror + close 1006 triggers capacity probe -> updates errorCode, friendly error, and diagnostic
  //    without emitting a premature WS_CLOSE_1006 diagnostic first.
  sockets[0]!.onerror?.({ message: '', error: new TypeError('') })
  sockets[0]!.onclose?.({ code: 1006, reason: '', wasClean: false })
  await waitFor(() => host.errorCode === 'SERVER_FULL')
  assert.equal(diagnostics.length, 1, 'capacity probe must suppress premature WS_CLOSE_1006')
  assert.equal(diagnostics[0]!.code, 'SERVER_FULL')
  assert.equal(host.diagnostic?.code, 'SERVER_FULL')
  assert.equal(host.diagnostic?.kind, 'error')
  assert.equal(host.diagnostic?.accepted, false)
  assert.ok(host.error?.includes('at capacity'), host.error)

  // 2. Mid-session RATE_LIMITED control frame updates errorCode and protocol diagnostic with accepted=true.
  host.reconnectNow()
  await waitFor(() => sockets.length === 2)
  sendHelloAck(sockets[1]!)
  sockets[1]!.onmessage?.({
    data: JSON.stringify(createControlFrame('error', { code: 'RATE_LIMITED', message: 'RATE_LIMITED' })),
  })
  assert.equal(host.errorCode, 'RATE_LIMITED')
  assert.equal(host.diagnostic?.code, 'RATE_LIMITED')
  assert.equal(host.diagnostic?.kind, 'protocol')
  assert.equal(host.diagnostic?.accepted, true)

  // 3. Post-hello close reason SLOW_CONSUMER updates errorCode and close diagnostic.
  host.reconnectNow()
  await waitFor(() => sockets.length === 3)
  sendHelloAck(sockets[2]!)
  sockets[2]!.onclose?.({ code: 4001, reason: 'SLOW_CONSUMER', wasClean: true })
  assert.equal(host.errorCode, 'SLOW_CONSUMER')
  assert.equal(host.diagnostic?.code, 'SLOW_CONSUMER')
  assert.equal(host.diagnostic?.kind, 'close')
  assert.equal(host.diagnostic?.closeCode, 4001)
  assert.equal(host.diagnostic?.accepted, true)
})

test('HostLink surfaces sanitized diagnostics when socket construction or binaryType setup throws synchronously', async (t) => {
  // 1. createSocket factory throws synchronously with credentials in message and an error code.
  const factoryDiagnostics: HostLinkDiagnostic[] = []
  let factoryCalls = 0
  const factoryHost = new HostLink({
    url: 'wss://relay.example.test/v1/link?auth_token=fake-url-secret',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [500, 1_000],
    probeCapacity: false,
    onError: diag => factoryDiagnostics.push(diag),
    createSocket: () => {
      factoryCalls += 1
      throw Object.assign(
        new Error('socket factory rejected wss://user:fake-p@ssword@relay.example.test/v1/link?auth_token=fake-live-secret'),
        { code: 'ERR_INVALID_URL' },
      )
    },
  })
  t.after(() => factoryHost.stop())

  factoryHost.start()
  await waitFor(() => factoryDiagnostics.length >= 1)
  assert.equal(factoryCalls, 1)
  assert.equal(factoryDiagnostics[0]!.kind, 'error')
  assert.equal(factoryDiagnostics[0]!.accepted, false)
  assert.equal(factoryDiagnostics[0]!.code, 'ERR_INVALID_URL')
  assert.equal(factoryDiagnostics[0]!.url, 'wss://relay.example.test/v1/link')
  assert.ok(factoryHost.error?.includes('ERR_INVALID_URL'), factoryHost.error)
  assert.equal(factoryHost.error?.includes('fake-p@ssword'), false)
  assert.equal(factoryHost.error?.includes('ssword'), false)
  assert.equal(factoryHost.error?.includes('fake-live-secret'), false)
  assert.equal(factoryHost.error?.includes('fake-url-secret'), false)
  assert.equal(factoryHost.diagnostic?.code, 'ERR_INVALID_URL')

  // 2. Real built-in WebSocket constructor throws synchronously on an invalid custom URL.
  const invalidUrlDiagnostics: HostLinkDiagnostic[] = []
  const invalidUrlHost = new HostLink({
    url: 'not-a-valid-relay-url?auth_token=fake-bad-url-secret',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [500, 1_000],
    probeCapacity: false,
    onError: diag => invalidUrlDiagnostics.push(diag),
  })
  t.after(() => invalidUrlHost.stop())

  invalidUrlHost.start()
  await waitFor(() => invalidUrlDiagnostics.length >= 1)
  assert.equal(invalidUrlDiagnostics[0]!.kind, 'error')
  assert.equal(invalidUrlDiagnostics[0]!.accepted, false)
  assert.equal(invalidUrlDiagnostics[0]!.url.includes('fake-bad-url-secret'), false)
  assert.ok(invalidUrlHost.error?.startsWith('The Server did not answer the connection ('), invalidUrlHost.error)
  assert.equal(invalidUrlHost.error?.includes('fake-bad-url-secret'), false)

  // 3. binaryType setter throws synchronously after socket creation -> closes socket and reports sanitized diagnostic.
  const binaryDiagnostics: HostLinkDiagnostic[] = []
  let closedOnBinaryThrow = false
  const binaryHost = new HostLink({
    url: 'wss://relay.example.test/v1/link',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [500, 1_000],
    probeCapacity: false,
    onError: diag => binaryDiagnostics.push(diag),
    createSocket: () => {
      const broken = new MockSocket()
      broken.onCloseAction = () => { closedOnBinaryThrow = true }
      Object.defineProperty(broken, 'binaryType', {
        set() {
          throw new TypeError('binaryType unsupported: auth_token=fake-binary-secret')
        },
        get() { return 'blob' },
      })
      return broken as unknown as WebSocket
    },
  })
  t.after(() => binaryHost.stop())

  binaryHost.start()
  await waitFor(() => binaryDiagnostics.length >= 1)
  assert.equal(closedOnBinaryThrow, true, 'partially constructed socket must be closed when binaryType init throws')
  assert.equal(binaryDiagnostics[0]!.kind, 'error')
  assert.equal(binaryDiagnostics[0]!.accepted, false)
  assert.ok(binaryHost.error?.includes('binaryType unsupported: auth_token=[hidden]'), binaryHost.error)
  assert.equal(binaryHost.error?.includes('fake-binary-secret'), false)
})

test('sanitizeSocketDiagnosticText closes nested encoded query, encoded userinfo, query whitespace, and key-value boundary bypasses', () => {
  // 1. Nested percent-encoded sensitive query parameter inside a non-sensitive encoded param value.
  const nestedEncoded = sanitizeSocketDiagnosticText(
    'https://proxy.example.test/err?u=https%3A%2F%2Fproxy.example.test%2Ferr%3Fnext%3D%3Fauth_token%3Dfake-secret',
  )
  assert.equal(nestedEncoded.includes('fake-secret'), false, nestedEncoded)
  assert.ok(nestedEncoded.includes('%3Fnext%3D%3Fauth_token%3D[hidden]'), nestedEncoded)

  const nestedEncodedAmp = sanitizeSocketDiagnosticText(
    'https://proxy.example.test/err?u=https%3A%2F%2Fx.test%2F%3Fnext%3Dfoo%26auth_token%3Dfake-secret-2%26ok%3D1',
  )
  assert.equal(nestedEncodedAmp.includes('fake-secret-2'), false, nestedEncodedAmp)
  assert.ok(nestedEncodedAmp.includes('%26auth_token%3D[hidden]%26ok%3D1'), nestedEncodedAmp)

  const encodedSpaces = sanitizeSocketDiagnosticText(
    'https://proxy.example.test/err?u=https%3A%2F%2Fx.test%2F%3Fauth_token%20%3D%0Afake-ws-enc%26ok%3D1',
  )
  assert.equal(encodedSpaces.includes('fake-ws-enc'), false, encodedSpaces)
  assert.ok(encodedSpaces.includes('%3Fauth_token%20%3D%0A[hidden]%26ok%3D1'), encodedSpaces)

  // 2. Percent-encoded URL userinfo (including multiple %40 in password) without corrupting path emails.
  const encUserinfo = sanitizeSocketDiagnosticText(
    'connect wss%3A%2F%2Fuser%3Afake-pass%40relay.example.test%2Fv1%2Flink%3Ftoken%3Dfake-query',
  )
  assert.equal(encUserinfo.includes('fake-pass'), false, encUserinfo)
  assert.equal(encUserinfo.includes('fake-query'), false, encUserinfo)
  assert.equal(encUserinfo, 'connect wss%3A%2F%2F[hidden]%40relay.example.test%2Fv1%2Flink%3Ftoken%3D[hidden]')

  const encMultiAt = sanitizeSocketDiagnosticText(
    'wss%3A%2F%2Falice%40example.com%3Ap%40ss%40relay.example.test%2Fusers%2Fbob%40example.com',
  )
  assert.equal(encMultiAt, 'wss%3A%2F%2F[hidden]%40relay.example.test%2Fusers%2Fbob%40example.com')

  const encPathEmail = sanitizeSocketDiagnosticText(
    'wss%3A%2F%2Frelay.example.test%2Fusers%2Fbob%40example.com',
  )
  assert.equal(encPathEmail, 'wss%3A%2F%2Frelay.example.test%2Fusers%2Fbob%40example.com')

  // 3. Whitespace / control characters around `=` in query params.
  const newlineAfterEq = sanitizeSocketDiagnosticText(
    'relay failed at wss://relay.example.test/v1/link?auth_token=\nfake-secret&ok=1',
  )
  assert.equal(newlineAfterEq.includes('fake-secret'), false, newlineAfterEq)
  assert.ok(newlineAfterEq.includes('?auth_token= [hidden]&ok=1'), newlineAfterEq)

  const spaceBeforeEq = sanitizeSocketDiagnosticText(
    'relay failed at wss://relay.example.test/v1/link?auth_token =fake-secret&ok=1',
  )
  assert.equal(spaceBeforeEq.includes('fake-secret'), false, spaceBeforeEq)
  assert.ok(spaceBeforeEq.includes('?auth_token =[hidden]&ok=1'), spaceBeforeEq)

  const emptyBeforeAmp = sanitizeSocketDiagnosticText(
    'wss://relay.example.test/v1/link?auth_token=  &ok=1',
  )
  assert.ok(emptyBeforeAmp.includes('&ok=1'), emptyBeforeAmp)

  // 4. Key-value redaction preserves full values across `;`, `)`, quotes, and multi-cookie headers.
  const kvCases = sanitizeSocketDiagnosticText(
    'secret=hunter2;admin999 password=abc;defgh password=ab)cd123 (password=outerParen123) token="abc123,def456" Cookie: sid=aaaaaa; sessionid=bbbbbb; tok=cccccc',
    1024,
  )
  for (const leaked of ['hunter2', 'admin999', 'abc;defgh', 'ab)cd123', 'outerParen123', 'abc123', 'def456', 'aaaaaa', 'bbbbbb', 'cccccc']) {
    assert.equal(kvCases.includes(leaked), false, `leaked ${leaked}: ${kvCases}`)
  }
  assert.equal(
    kvCases,
    'secret=[hidden] password=[hidden] password=[hidden] (password=[hidden]) token="[hidden]" Cookie: [hidden]',
  )
})

test('extractSocketErrorDetails rejects credential-shaped error codes, bounds AggregateError scans, avoids JWT ReDoS, and guards throwing getters', () => {
  // 1. Credential-shaped error.code is never leaked through `code` or `detail`.
  const skErr = extractSocketErrorDetails({ error: { code: 'sk-live-abcdef123456', message: '' } })
  assert.equal(skErr.code, undefined)
  assert.equal(skErr.detail?.includes('sk-live-abcdef123456') ?? false, false)

  const jwtCode = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxIn0', 'sig_12345678'].join('.')
  const jwtErr = extractSocketErrorDetails({ error: { code: jwtCode, message: 'connect failed' } })
  assert.equal(jwtErr.code, undefined)
  assert.equal(jwtErr.detail, 'connect failed')

  // 2. JWT ReDoS resistance on 64 KiB repeated `'eyJ-'` frames.
  const redosStart = performance.now()
  const redos1 = sanitizeSocketDiagnosticText('eyJ-'.repeat(16_000))
  const redos2 = sanitizeSocketDiagnosticText(`${'eyJ-'.repeat(8_000)}.${'eyJ-'.repeat(8_000)}`)
  const redosElapsed = performance.now() - redosStart
  assert.ok(redosElapsed < 100, `JWT sanitization must run in linear time (<100ms), took ${redosElapsed.toFixed(1)}ms`)
  assert.equal(redos1.length, 320)
  assert.equal(redos2.length, 320)

  // 3. Bounded AggregateError.errors traversal on huge duplicate/empty arrays.
  const sharedErr = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8787'), { code: 'ECONNREFUSED' })
  let emptyReads = 0
  const emptyErrors = new Proxy(new Array(200_000), {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) {
        emptyReads += 1
        return {}
      }
      return Reflect.get(target, prop, receiver)
    },
  })
  const dupErrors = new Array(200_000).fill(sharedErr)
  const aggStart = performance.now()
  const emptyAgg = extractSocketErrorDetails({ error: { errors: emptyErrors } })
  const dupAgg = extractSocketErrorDetails({ error: { errors: dupErrors } })
  const aggElapsed = performance.now() - aggStart
  assert.ok(emptyReads <= 16, `AggregateError scan must stop at bounded limit (<=16 reads), got ${emptyReads}`)
  assert.ok(aggElapsed < 50, `AggregateError traversal must be O(1)-bounded (<50ms), took ${aggElapsed.toFixed(1)}ms`)
  assert.deepEqual(emptyAgg, {})
  assert.equal(dupAgg.code, 'ECONNREFUSED')

  // 4. Hostile objects with throwing getters never crash error/close/capacity extraction.
  const hostileErrorEvent = {
    get message() { throw new Error('boom message') },
    get code() { throw new Error('boom code') },
    get status() { throw new Error('boom status') },
    get statusCode() { throw new Error('boom statusCode') },
    get response() { throw new Error('boom response') },
    get error() { throw new Error('boom error') },
    get cause() { throw new Error('boom cause') },
    get errors() { throw new Error('boom errors') },
  }
  assert.deepEqual(extractSocketErrorDetails(hostileErrorEvent), {})
  assert.equal(extractHttpCapacityCode(hostileErrorEvent), undefined)

  const throwingErrorsArray = new Proxy([null, null], {
    get(target, prop, receiver) {
      if (prop === '0') throw new Error('boom index')
      if (prop === '1') return sharedErr
      return Reflect.get(target, prop, receiver)
    },
  })
  assert.equal(extractSocketErrorDetails({ error: { errors: throwingErrorsArray } }).code, 'ECONNREFUSED')

  const hostileCloseEvent = {
    get code() { throw new Error('boom close code') },
    get reason() { throw new Error('boom close reason') },
    get wasClean() { throw new Error('boom close wasClean') },
  }
  assert.deepEqual(extractSocketCloseDetails(hostileCloseEvent), {})
})

test('HostLink clears pending empty-error timer on hello.ack, ignores clean close 1000 after empty onerror, and survives throwing event getters', async (t) => {
  const sockets: MockSocket[] = []
  const diagnostics: HostLinkDiagnostic[] = []
  const host = new HostLink({
    url: 'wss://relay.example.test/v1/link',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [20, 40],
    probeCapacity: false,
    onError: diag => diagnostics.push(diag),
    createSocket: () => {
      const s = new MockSocket()
      sockets.push(s)
      return s as unknown as WebSocket
    },
  })
  t.after(() => host.stop())

  host.start()
  await waitFor(() => sockets.length === 1)

  // 1. Empty onerror followed within 50ms by hello.ack must NOT fire the grace timer or disconnect.
  const s1 = sockets[0]!
  s1.onerror?.({ message: '', error: new TypeError('') })
  sendHelloAck(s1)
  assert.equal(host.status, 'online')
  await new Promise(resolve => setTimeout(resolve, 90))
  assert.equal(host.status, 'online', 'healthy online socket must not be closed by stale empty-error timer')
  assert.equal(diagnostics.length, 0)
  assert.equal(host.error, undefined)

  // 2. Empty onerror while online followed by clean close 1000 must NOT be recorded as an error.
  s1.onerror?.({ message: '', error: new TypeError('') })
  s1.onclose?.({ code: 1000, reason: '', wasClean: true })
  assert.equal(diagnostics.length, 0, 'clean close 1000 after empty onerror on online socket must not report an error')
  assert.equal(host.error, undefined)
  assert.equal(host.diagnostic, undefined)

  // 3. Empty onerror with throwing getters must settle cleanly without crashing or hanging the attempt.
  await waitFor(() => sockets.length === 2)
  const s2 = sockets[1]!
  const hostileEvent = {
    get error() { throw new Error('getter crash') },
    get message() { throw new Error('getter crash') },
  }
  s2.onerror?.(hostileEvent)
  s2.onclose?.({ code: 1006, reason: '', wasClean: false })
  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0]!.code, 'WS_CLOSE_1006')
})

test('HostLink isolates synchronous throws in local callbacks (onStatus, onAuthError, admits) from relay protocol error reporting', async (t) => {
  const sockets: MockSocket[] = []
  const diagnostics: HostLinkDiagnostic[] = []
  let throwOnStatus = true
  let throwOnAuthError = true
  let throwOnAdmits = true
  const host = new HostLink({
    url: 'wss://relay.example.test/v1/link',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => {
      if (throwOnAdmits) throw Object.assign(new Error('local admits crash'), { code: 'LOCAL_ADMITS_ERR' })
      return false
    },
    authorize: () => false,
    handle: async () => null,
    retryMs: [20, 40],
    probeCapacity: false,
    onStatus: (status) => {
      if (status === 'online' && throwOnStatus) {
        throw Object.assign(new Error('local status UI crash'), { code: 'LOCAL_STATUS_ERR' })
      }
    },
    onAuthError: () => {
      if (throwOnAuthError) {
        throw Object.assign(new Error('local auth UI crash'), { code: 'LOCAL_AUTH_UI_ERR' })
      }
    },
    onError: diag => diagnostics.push(diag),
    createSocket: () => {
      const s = new MockSocket()
      sockets.push(s)
      return s as unknown as WebSocket
    },
  })
  t.after(() => host.stop())

  host.start()
  await waitFor(() => sockets.length === 1)

  // 1. onStatus throwing on 'online' must NOT report a protocol error or close the socket.
  const s1 = sockets[0]!
  sendHelloAck(s1)
  assert.equal(host.status, 'online')
  assert.equal(s1.readyState, 1)
  assert.equal(diagnostics.length, 0)
  assert.equal(host.error, undefined)

  // 2. admits throwing on connect.incoming must fail closed with connect.rejected without tearing down control socket.
  const phoneKeys = generateKeyPair()
  s1.onmessage?.({
    data: JSON.stringify(createControlFrame('connect.incoming', {
      connectionId: '11111111-1111-4111-8111-111111111111',
      clientDeviceId: deviceIdFor(phoneKeys.publicKey),
      clientIdentityKey: phoneKeys.publicKey,
    })),
  })
  assert.equal(s1.readyState, 1, 'throwing admits must not tear down the control connection')
  assert.equal(diagnostics.length, 0, 'throwing admits must not be reported as a relay protocol error')
  const rejectedFrame = s1.sent
    .map(raw => typeof raw === 'string' ? JSON.parse(raw) as { type: string; payload?: { code?: string } } : null)
    .find(frame => frame?.type === 'connect.rejected')
  assert.equal(rejectedFrame?.payload?.code, 'NOT_PAIRED')

  // 3. onAuthError throwing on ACCOUNT_AUTH_INVALID must NOT overwrite authError/diagnostic with LOCAL_AUTH_UI_ERR.
  throwOnStatus = false
  throwOnAdmits = false
  host.reconnectNow()
  await waitFor(() => sockets.length === 2)
  const s2 = sockets[1]!
  s2.readyState = 1
  s2.onopen?.()
  s2.onmessage?.({
    data: JSON.stringify(createControlFrame('error', {
      code: 'ACCOUNT_AUTH_INVALID',
      message: 'Session invalid',
    })),
  })
  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0]!.code, 'ACCOUNT_AUTH_INVALID')
  assert.equal(diagnostics[0]!.message, 'Session invalid')
  assert.equal(host.authError, 'ACCOUNT_AUTH_INVALID')
  assert.equal(host.error, 'Session invalid')
  throwOnAuthError = false
})

test('HostLink watchdog tick during 50ms empty-error grace window preserves pending socket error', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] })
  const sockets: MockSocket[] = []
  const diagnostics: HostLinkDiagnostic[] = []
  const host = new HostLink({
    url: 'wss://relay.example.test/v1/link',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [500, 1_000],
    probeCapacity: false,
    onError: diag => diagnostics.push(diag),
    createSocket: () => {
      const s = new MockSocket()
      sockets.push(s)
      return s as unknown as WebSocket
    },
  })
  t.after(async () => {
    t.mock.timers.reset()
    await host.stop()
  })

  host.start()
  // Allow connectOnce() promise setup microtasks to run.
  await Promise.resolve()
  assert.equal(sockets.length, 1)
  const s1 = sockets[0]!
  sendHelloAck(s1)
  assert.equal(host.status, 'online')

  // Advance just short of the 40s watchdog tick (39_980 ms: > 35s probe silence threshold).
  t.mock.timers.tick(39_980)
  assert.equal(diagnostics.length, 0)

  // Socket drops to CLOSED and fires an empty onerror 20 ms before the 40s watchdog tick.
  s1.readyState = 3
  s1.onerror?.({ message: '', error: new TypeError('') })

  // Watchdog tick fires at 40_000 ms while pendingEmptyError is active: must NOT cancel grace timer.
  t.mock.timers.tick(20)
  assert.equal(diagnostics.length, 0, 'watchdog must wait for empty-error grace window rather than dropping it')

  // Immediate CloseEvent arrives 10 ms later (still inside 50 ms grace window): error is captured with code 1006.
  t.mock.timers.tick(10)
  s1.onclose?.({ code: 1006, reason: '', wasClean: false })
  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0]!.kind, 'error')
  assert.equal(diagnostics[0]!.code, 'WS_CLOSE_1006')
  assert.equal(diagnostics[0]!.closeCode, 1006)
})

test('HostLink applies redactDiagnosticText before 320-char truncation for onError while preserving local error text', async (t) => {
  const sockets: MockSocket[] = []
  const diagnostics: HostLinkDiagnostic[] = []
  const host = new HostLink({
    url: 'wss://relay.acme.internal:8443/v1/link',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [500, 1_000],
    probeCapacity: false,
    redactDiagnosticText: text => text.replace(/relay\.acme\.internal(?::8443)?/gi, '[custom-relay]'),
    onError: diag => diagnostics.push(diag),
    createSocket: () => {
      const s = new MockSocket()
      sockets.push(s)
      return s as unknown as WebSocket
    },
  })
  t.after(() => host.stop())

  host.start()
  await waitFor(() => sockets.length === 1)
  // Place hostname right across the 320-char truncation boundary.
  const longErr = Object.assign(
    new Error(`ECONNREFUSED ${'a'.repeat(292)} relay.acme.internal:8443 failed`),
    { code: 'ECONNREFUSED' },
  )
  sockets[0]!.onerror?.({ error: longErr })

  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0]!.message.includes('relay.acme'), false, diagnostics[0]!.message)
  assert.equal(diagnostics[0]!.message.includes('relay.ac'), false, diagnostics[0]!.message)
  assert.equal(diagnostics[0]!.detail?.includes('relay.acme') ?? false, false, diagnostics[0]!.detail)
  assert.equal(diagnostics[0]!.detail?.includes('relay.ac') ?? false, false, diagnostics[0]!.detail)
  assert.ok(host.error?.includes('relay.acme.in'), 'local host.error remains available for local UI')
})

test('sanitizeSocketDiagnosticText redacts encoded userinfo after %XX/+ delimiters, non-Bearer Authorization schemes, and bracketed credentials', () => {
  // 1. Percent-encoded URL userinfo preceded by %XX delimiters (%20, %3D, %22, %3A, %2F) or `+`.
  const encDelimInputs = [
    'https://proxy.example/err?msg=dial%20wss%3A%2F%2Falice%3Asupersecret1%40relay.example%2Fv1%2Flink',
    'https://proxy.example/err?detail=target%3Dwss%3A%2F%2Falice%3Asupersecret2%40relay.example',
    'https://proxy.example/err?q=cannot_connect+wss%3A%2F%2Falice%3Asupersecret3%40relay.example',
    'err%22https%3A%2F%2Fbob%3Asupersecret4%40relay.example%22',
    'git+https%3A%2F%2Fcarol%3Asupersecret5%40relay.example%2Frepo',
    '%20ws%3A%2F%2Fdave%3Asupersecret6%40relay.example',
  ]
  for (let i = 0; i < encDelimInputs.length; i += 1) {
    const out = sanitizeSocketDiagnosticText(encDelimInputs[i]!, 512)
    assert.equal(out.includes(`supersecret${i + 1}`), false, `leaked case ${i + 1}: ${out}`)
    assert.ok(out.includes('%3A%2F%2F[hidden]%40relay.example'), `missing [hidden] for case ${i + 1}: ${out}`)
  }

  // 2. Non-Bearer/Basic HTTP Authorization & Proxy-Authorization schemes (single token, auth-params, quoted, unknown scheme).
  const authCases: Array<[string, string[], string]> = [
    ['Authorization: Token my_secret_token_12345 (HTTP 401)', ['my_secret_token_12345'], 'Authorization: Token [hidden] (HTTP 401)'],
    ['Authorization: ApiKey my_secret_98765', ['my_secret_98765'], 'Authorization: ApiKey [hidden]'],
    ['Proxy-Authorization: Negotiate YIIFsecretblob==', ['YIIFsecretblob'], 'Proxy-Authorization: Negotiate [hidden]'],
    ['Proxy-Authorization: NTLM TlRMTVNTUAABAAAAB4IIog==', ['TlRMTVNTUAABAAAAB4IIog'], 'Proxy-Authorization: NTLM [hidden]'],
    [
      'Proxy-Authorization: Digest username="alice", realm="corp", nonce="dcd98b71", uri="/v1/link", response="deadbeef1234" (HTTP 407)',
      ['alice', 'dcd98b71', 'deadbeef1234'],
      'Proxy-Authorization: Digest [hidden] (HTTP 407)',
    ],
    [
      'Authorization: AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261225/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-date, Signature=fe5f80f77d5fa3beca038a248ff027d0',
      ['AKIAIOSFODNN7EXAMPLE', 'fe5f80f77d5fa3beca038a248ff027d0', 'aws4_request'],
      'Authorization: AWS4-HMAC-SHA256 [hidden]',
    ],
    [
      'Authorization: OAuth oauth_consumer_key="ck123", oauth_token="tok456", oauth_signature="sig789"',
      ['ck123', 'tok456', 'sig789'],
      'Authorization: OAuth [hidden]',
    ],
    [
      'Authorization: SCRAM-SHA-256 sid=01234567, data=biwsbj11c2VyLHI9cmFuZG9t',
      ['01234567', 'biwsbj11c2Vy'],
      'Authorization: SCRAM-SHA-256 [hidden]',
    ],
    [
      'Authorization: Hawk id="dh37fgj492je", ts="1353832234", nonce="j4h3g2", mac="6R4rV5iE="',
      ['dh37fgj492je', '6R4rV5iE'],
      'Authorization: Hawk [hidden]',
    ],
    [
      'Authorization: CustomRelayScheme supersecret_custom_999 (HTTP 403)',
      ['supersecret_custom_999'],
      'Authorization: [hidden] (HTTP 403)',
    ],
    [
      '{"Authorization": "Token my_quoted_secret_123", "Proxy-Authorization": "Digest username=\\"alice\\", response=\\"deadbeef\\""}',
      ['my_quoted_secret_123', 'deadbeef'],
      '{"Authorization": "Token [hidden]", "Proxy-Authorization": "Digest [hidden]"}',
    ],
  ]
  for (const [input, forbidden, expected] of authCases) {
    const out = sanitizeSocketDiagnosticText(input, 512)
    for (const secret of forbidden) {
      assert.equal(out.includes(secret), false, `leaked ${secret} in ${out}`)
    }
    assert.equal(out, expected)
    // Idempotency on second pass.
    assert.equal(sanitizeSocketDiagnosticText(out, 512), expected)
  }

  // 3. Bracketed key=value / header / JSON array credentials are redacted while atomic placeholders stay intact.
  const bracketInput = [
    'connection failed [token=supersecret123]',
    '[password=hunter2]',
    '[x-api-key: mysecret123]',
    '["token": "supersecret456"]',
    '["password=hunter3"]',
    '[api_key: secret_val_789]',
    '[secret=raw_secret_val]',
    '[secret: my_spaced_secret]',
    '[Authorization: Token bracket_tok_123]',
    'saved [secret:DEMO] [secret:name] [redacted:x] [hidden] [custom-relay]',
  ].join(' ')
  const bracketOut = sanitizeSocketDiagnosticText(bracketInput, 1024)
  for (const leaked of [
    'supersecret123', 'hunter2', 'mysecret123', 'supersecret456',
    'hunter3', 'secret_val_789', 'raw_secret_val', 'my_spaced_secret', 'bracket_tok_123',
  ]) {
    assert.equal(bracketOut.includes(leaked), false, `bracketed secret leaked ${leaked}: ${bracketOut}`)
  }
  assert.ok(bracketOut.includes('[token=[hidden]]'), bracketOut)
  assert.ok(bracketOut.includes('[password=[hidden]]'), bracketOut)
  assert.ok(bracketOut.includes('[x-api-key: [hidden]]'), bracketOut)
  assert.ok(bracketOut.includes('["token": "[hidden]"]'), bracketOut)
  assert.ok(bracketOut.includes('["password=[hidden]"]'), bracketOut)
  assert.ok(bracketOut.includes('[api_key: [hidden]]'), bracketOut)
  assert.ok(bracketOut.includes('[secret=[hidden]]'), bracketOut)
  assert.ok(bracketOut.includes('[secret: [hidden]]'), bracketOut)
  assert.ok(bracketOut.includes('[Authorization: Token [hidden]]'), bracketOut)
  assert.ok(bracketOut.includes('saved [secret:DEMO] [secret:name] [redacted:x] [hidden] [custom-relay]'), bracketOut)
  assert.equal(sanitizeSocketDiagnosticText(bracketOut, 1024), bracketOut, 'bracketed redaction must be idempotent')
})

test('HostLink upgrades pending empty onerror when a detailed or HTTP capacity second onerror arrives during grace window', async (t) => {
  const sockets: MockSocket[] = []
  const diagnostics: HostLinkDiagnostic[] = []
  const host = new HostLink({
    url: 'wss://relay.example.test/v1/link',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [20, 40],
    probeCapacity: false,
    onError: diag => diagnostics.push(diag),
    createSocket: () => {
      const s = new MockSocket()
      sockets.push(s)
      return s as unknown as WebSocket
    },
  })
  t.after(() => host.stop())

  host.start()
  await waitFor(() => sockets.length === 1)

  // 1. Empty onerror, followed by another empty onerror (no-op), followed within 50ms by a detailed ECONNREFUSED onerror.
  const s1 = sockets[0]!
  s1.onerror?.({ message: '', error: new TypeError('') })
  s1.onerror?.({ message: '', error: new TypeError('') })
  assert.equal(diagnostics.length, 0)

  const detailed = Object.assign(new Error('connect ECONNREFUSED 198.51.100.10:443'), { code: 'ECONNREFUSED' })
  s1.onerror?.({ error: detailed })
  // Late close after detailed error must be ignored.
  s1.onclose?.({ code: 1006, reason: '', wasClean: false })

  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0]!.kind, 'error')
  assert.equal(diagnostics[0]!.code, 'ECONNREFUSED')
  assert.ok(diagnostics[0]!.detail?.includes('ECONNREFUSED'), diagnostics[0]!.detail)
  assert.ok(host.error?.includes('ECONNREFUSED'), host.error)
  assert.equal(s1.readyState, 3)

  // 2. Empty onerror followed within 50ms by an HTTP 503 capacity onerror -> reports SERVER_FULL and clears grace timer.
  await waitFor(() => sockets.length === 2)
  const s2 = sockets[1]!
  s2.onerror?.({ message: '', error: new TypeError('') })
  s2.onerror?.({ error: new Error('Unexpected server response: 503') })
  s2.onclose?.({ code: 1006, reason: '', wasClean: false })

  assert.equal(diagnostics.length, 2)
  assert.equal(diagnostics[1]!.kind, 'error')
  assert.equal(diagnostics[1]!.code, 'SERVER_FULL')
  assert.equal(host.errorCode, 'SERVER_FULL')

  // Wait past EMPTY_ERROR_CLOSE_GRACE_MS to ensure no stale grace timer fires a duplicate diagnostic.
  await new Promise(resolve => setTimeout(resolve, 90))
  assert.equal(diagnostics.length, 2)
})

test('sanitizeSocketDiagnosticText redacts CLI flag credentials and backslash-escaped JSON/quoted credentials without breaking non-flag keys or placeholders', () => {
  // 1. CLI flag credentials (`--flag=` and `-flag=`) are redacted while hyphenated non-flag keys stay intact.
  const cliInput = [
    'Command failed: tool',
    '--token=mySecret123',
    '--password=hunter2',
    '--api-key=customKey999',
    '--client-secret=cliClientSec42',
    '-password=shortFlagPass',
    '--token="quoted flag secret"',
    '--password=\'single quoted pass\'',
    '--token=\\"escapedFlagSecret\\"',
    'non-secret=ok',
    '123-secret=ok',
    'my_non-token=ok',
    '--code=1006',
  ].join(' ')
  const cliOut = sanitizeSocketDiagnosticText(cliInput, 1024)
  for (const leaked of [
    'mySecret123', 'hunter2', 'customKey999', 'cliClientSec42',
    'shortFlagPass', 'quoted flag secret', 'single quoted pass', 'escapedFlagSecret',
  ]) {
    assert.equal(cliOut.includes(leaked), false, `CLI flag leaked ${leaked}: ${cliOut}`)
  }
  assert.equal(
    cliOut,
    'Command failed: tool --token=[hidden] --password=[hidden] --api-key=[hidden] --client-secret=[hidden] -password=[hidden] --token="[hidden]" --password=\'[hidden]\' --token=\\"[hidden]\\" non-secret=ok 123-secret=ok my_non-token=ok --code=1006',
  )
  assert.equal(sanitizeSocketDiagnosticText(cliOut, 1024), cliOut, 'CLI flag redaction must be idempotent')

  // 2. Backslash-escaped JSON (single-escaped, double-backslash, and true double-JSON-stringified)
  //    plus escaped-quote key=value and Authorization forms.
  const singleJson = JSON.stringify(JSON.stringify({
    token: 'mysecret123',
    password: 'a"b',
    api_key: 'end\\',
  }))
  const doubleJson = JSON.stringify(singleJson)
  const escapedInput = [
    'body: {\\"token\\":\\"mysecret123\\",\\"password\\":\\"hunter2\\",\\"api_key\\":\\"abc123456\\"}',
    'single: {\\\'token\\\':\\\'sqSecret1\\\',\\\'password\\\':\\\'sqPass2\\\'}',
    'kv: token=\\"kvEscSecret\\" password=\\\'kvEscPass\\\' token=\\"abc\\\\\\\\\\" next=1',
    'doubleBs: {\\\\"token\\\\":\\\\"dblBsTok\\\\",\\\\"password\\\\":\\\\"dblBsPass\\\\"}',
    `str1: ${singleJson}`,
    `str2: ${doubleJson}`,
    'authJson: {\\"Authorization\\":\\"Token escAuthTok99\\",\\"Proxy-Authorization\\":\\"Digest username=\\\\\\"alice\\\\\\", response=\\\\\\"deadbeef\\\\\\"\\"}',
    'authMsg: {"error": "Authorization: Digest username=\\"alice\\", realm=\\"corp\\", response=\\"deadbeef\\""}',
    'enclosing: {\\"msg\\": \\"password=innerPass99\\"}',
    'empty: {\\"token\\":\\"\\",\\"password\\":\\"afterEmpty99\\"}',
    'unclosed: {"msg": "token=\\"unclosedVal", "safe": "visible"}',
    'trailingAuth: {"msg": "Authorization: Bearer "}',
    'placeholders: [secret:DEMO] [secret:name] [redacted:x] [hidden] [custom-relay]',
  ].join(' ')
  const escapedOut = sanitizeSocketDiagnosticText(escapedInput, 4096)
  for (const leaked of [
    'mysecret123', 'hunter2', 'abc123456', 'sqSecret1', 'sqPass2',
    'kvEscSecret', 'kvEscPass', 'dblBsTok', 'dblBsPass',
    'escAuthTok99', 'alice', 'deadbeef', 'innerPass99', 'afterEmpty99', 'unclosedVal',
    'a\\"b', 'end\\\\',
  ]) {
    assert.equal(escapedOut.includes(leaked), false, `escaped credential leaked ${leaked}: ${escapedOut}`)
  }
  assert.ok(escapedOut.includes('body: {\\"token\\":\\"[hidden]\\",\\"password\\":\\"[hidden]\\",\\"api_key\\":\\"[hidden]\\"}'), escapedOut)
  assert.ok(escapedOut.includes('single: {\\\'token\\\':\\\'[hidden]\\\',\\\'password\\\':\\\'[hidden]\\\'}'), escapedOut)
  assert.ok(escapedOut.includes('kv: token=\\"[hidden]\\" password=\\\'[hidden]\\\' token=\\"[hidden]\\" next=1'), escapedOut)
  assert.ok(escapedOut.includes('doubleBs: {\\\\"token\\\\":\\\\"[hidden]\\\\",\\\\"password\\\\":\\\\"[hidden]\\\\"}'), escapedOut)
  assert.ok(escapedOut.includes('str1: "{\\"token\\":\\"[hidden]\\",\\"password\\":\\"[hidden]\\",\\"api_key\\":\\"[hidden]\\"}"'), escapedOut)
  assert.ok(escapedOut.includes('str2: "\\"{\\\\\\"token\\\\\\":\\\\\\"[hidden]\\\\\\",\\\\\\"password\\\\\\":\\\\\\"[hidden]\\\\\\",\\\\\\"api_key\\\\\\":\\\\\\"[hidden]\\\\\\"}\\""'), escapedOut)
  assert.ok(escapedOut.includes('authJson: {\\"Authorization\\":\\"Token [hidden]\\",\\"Proxy-Authorization\\":\\"Digest [hidden]\\"}'), escapedOut)
  assert.ok(escapedOut.includes('authMsg: {"error": "Authorization: Digest [hidden]"}'), escapedOut)
  assert.ok(escapedOut.includes('enclosing: {\\"msg\\": \\"password=[hidden]\\"}'), escapedOut)
  assert.ok(escapedOut.includes('empty: {\\"token\\":\\"\\",\\"password\\":\\"[hidden]\\"}'), escapedOut)
  assert.ok(escapedOut.includes('unclosed: {"msg": "token=\\"[hidden]", "safe": "visible"}'), escapedOut)
  assert.ok(escapedOut.includes('trailingAuth: {"msg": "Authorization: [hidden] "}'), escapedOut)
  assert.ok(escapedOut.includes('placeholders: [secret:DEMO] [secret:name] [redacted:x] [hidden] [custom-relay]'), escapedOut)
  assert.equal(sanitizeSocketDiagnosticText(escapedOut, 4096), escapedOut, 'escaped credential redaction must be idempotent')

  // 3. Linear-time ReDoS check for pathological backslash/escaped-quote sequences.
  const redosStart = performance.now()
  sanitizeSocketDiagnosticText(`token=\\"${'a\\\\\\"'.repeat(8_000)}`, 1024)
  sanitizeSocketDiagnosticText(`${'\\\\\\'.repeat(8_000)}token=ok`, 1024)
  const redosElapsed = performance.now() - redosStart
  assert.ok(redosElapsed < 100, `escaped-quote sanitization must run in linear time (<100ms), took ${redosElapsed.toFixed(1)}ms`)
})

test('sanitizeSocketDiagnosticText closes keySpans punctuation/entity bypasses and percent-encoded key=value boundaries', () => {
  // 1. HTML entities (&amp; / %26amp%3B), punctuation delimiters (;, :, ,, /), and # prose
  //    must never poison keySpans or bypass redaction.
  const p1Cases: Array<[string, string[], string]> = [
    [
      'https://relay.example.com/v1/link?a=1&amp;token=supersecret123',
      ['supersecret123'],
      'https://relay.example.com/v1/link?a=1&amp;token=[hidden]',
    ],
    [
      'https://relay.example.com/v1/link?a=1&amp;api_key=my_secret_key',
      ['my_secret_key'],
      'https://relay.example.com/v1/link?a=1&amp;api_key=[hidden]',
    ],
    [
      'https://relay.example.com/v1/link?a=1&amp;key=supersecret123',
      ['supersecret123'],
      'https://relay.example.com/v1/link?a=1&amp;key=[hidden]',
    ],
    [
      'https://relay.example.com/v1/link?a=1&amp;auth=supersecret123',
      ['supersecret123'],
      'https://relay.example.com/v1/link?a=1&amp;auth=[hidden]',
    ],
    [
      'https://relay.example.com/v1/link?a=1&AMP;token=upperAmpTok&AMP;key=upperAmpKey&AMP;ok=1',
      ['upperAmpTok', 'upperAmpKey'],
      'https://relay.example.com/v1/link?a=1&AMP;token=[hidden]&AMP;key=[hidden]&AMP;ok=1',
    ],
    [
      'https://relay.example.com/v1/link?a=1;access_token=supersecret123',
      ['supersecret123'],
      'https://relay.example.com/v1/link?a=1;access_token=[hidden]',
    ],
    [
      'https://relay.example.com/v1/link?a=1&foo;access_token=semiPoison123',
      ['semiPoison123'],
      'https://relay.example.com/v1/link?a=1&foo;access_token=[hidden]',
    ],
    [
      'https://relay.example.com/v1/link#v1/token=supersecret123',
      ['supersecret123'],
      'https://relay.example.com/v1/link#v1/token=[hidden]',
    ],
    [
      'upstream error #502:password=hunter2',
      ['hunter2'],
      'upstream error #502:password=[hidden]',
    ],
    [
      'retry #3,token=supersecret123',
      ['supersecret123'],
      'retry #3,token=[hidden]',
    ],
    [
      'JSON {"a":"#1","token":"supersecret123"}',
      ['supersecret123'],
      'JSON {"a":"#1","token":"[hidden]"}',
    ],
    [
      'upstream error #502.password=dotPass123 and ?a=1&foo!token=bangTok123 and ?foo%20token=pctKeyTok123',
      ['dotPass123', 'bangTok123', 'pctKeyTok123'],
      'upstream error #502.password=[hidden] and ?a=1&foo!token=[hidden] and ?foo%20token=[hidden]',
    ],
    [
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fa%3D1%26amp%3Btoken%3DencAmpTok%26AMP%3Bkey%3DencAmpKey%26amp;auth%3DmixAmpAuth%26amp%3Bnext%3D1',
      ['encAmpTok', 'encAmpKey', 'mixAmpAuth'],
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fa%3D1%26amp%3Btoken%3D[hidden]%26AMP%3Bkey%3D[hidden]%26amp;auth%3D[hidden]%26amp%3Bnext%3D1',
    ],
    [
      'https://relay.example.com/v1/link?a=1&amp;token= &amp;ok=1',
      [],
      'https://relay.example.com/v1/link?a=1&amp;token= &amp;ok=1',
    ],
    [
      'https://relay.example.com/v1/link?foo=1&bar=2&public_key=ok&show_password=false&my.password=false&amp;my.password=false&amp;public_key=ok',
      [],
      'https://relay.example.com/v1/link?foo=1&bar=2&public_key=ok&show_password=false&my.password=false&amp;my.password=false&amp;public_key=ok',
    ],
  ]
  for (const [input, forbidden, expected] of p1Cases) {
    const out = sanitizeSocketDiagnosticText(input, 1024)
    for (const secret of forbidden) {
      assert.equal(out.includes(secret), false, `P1 leaked ${secret}: ${out}`)
    }
    assert.equal(out, expected)
    assert.equal(sanitizeSocketDiagnosticText(out, 1024), expected, 'P1 redaction must be idempotent')
  }

  // 2. Percent-encoded whitespace and delimiter escapes act as valid left boundaries for KEY_VALUE_CANDIDATE_RE.
  const pctDelims = ['%20', '%09', '%0A', '%0a', '%0D', '%0d', '%3F', '%3f', '%26', '%23', '%3B', '%3b', '%2C', '%2c', '%22', '%27', '%3A', '%3a']
  for (const delim of pctDelims) {
    const sample = `err${delim}token=pctSecret_${delim.slice(1)}`
    const out = sanitizeSocketDiagnosticText(sample, 512)
    assert.equal(out.includes('pctSecret_'), false, `leaked after ${delim}: ${out}`)
    assert.equal(out, `err${delim}token=[hidden]`)
    assert.equal(sanitizeSocketDiagnosticText(out, 512), out, `idempotency failed for ${delim}`)
  }

  const p2Cases: Array<[string, string[], string]> = [
    [
      'https://relay.example.com/err?msg=failed%20token=supersecret123',
      ['supersecret123'],
      'https://relay.example.com/err?msg=failed%20token=[hidden]',
    ],
    [
      'next=wss%3A%2F%2Frelay.example.com%3Ftoken=supersecret123',
      ['supersecret123'],
      'next=wss%3A%2F%2Frelay.example.com%3Ftoken=[hidden]',
    ],
    [
      'cmd%20-password=hunter2 err%20code=1006 err%20non-secret=ok err%20public_key=ok err%20show_token=false',
      ['hunter2'],
      'cmd%20-password=[hidden] err%20code=1006 err%20non-secret=ok err%20public_key=ok err%20show_token=false',
    ],
  ]
  for (const [input, forbidden, expected] of p2Cases) {
    const out = sanitizeSocketDiagnosticText(input, 1024)
    for (const secret of forbidden) {
      assert.equal(out.includes(secret), false, `P2-1 leaked ${secret}: ${out}`)
    }
    assert.equal(out, expected)
    assert.equal(sanitizeSocketDiagnosticText(out, 1024), expected, 'P2-1 redaction must be idempotent')
  }

  // 3. Multiline and NBSP whitespace around `:`/`=` plus NBSP Authorization scheme separators.
  const wsCases: Array<[string, string[], string]> = [
    ['token:\n secret123', ['secret123'], 'token: [hidden]'],
    ['password:\r\n  hunter2', ['hunter2'], 'password: [hidden]'],
    ['api_key\n=\nmlSecret456', ['mlSecret456'], 'api_key = [hidden]'],
    ['token:\u00A0nbspSecret789', ['nbspSecret789'], 'token: [hidden]'],
    ['{"token":\n  "jsonMlSecret"}', ['jsonMlSecret'], '{"token": "[hidden]"}'],
    ['Authorization:\n  Bearer mlBearerTok', ['mlBearerTok'], 'Authorization: Bearer [hidden]'],
    ['Authorization:\n  Token mlTokenScheme', ['mlTokenScheme'], 'Authorization: Token [hidden]'],
    ['Authorization: Bearer\u00A0nbspBearerTok', ['nbspBearerTok'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Token\u00A0nbspTokenScheme', ['nbspTokenScheme'], 'Authorization: Token [hidden]'],
    ['[secret:a[secret:b] token=afterNestedSecret', ['afterNestedSecret'], '[secret:[hidden] token=[hidden]'],
    ['prefix [foo[secret:DEMO] [redacted:x] token=afterNestedSecret', ['afterNestedSecret'], 'prefix [foo[secret:DEMO] [redacted:x] token=[hidden]'],
  ]
  for (const [input, forbidden, expected] of wsCases) {
    const out = sanitizeSocketDiagnosticText(input, 512)
    for (const secret of forbidden) {
      assert.equal(out.includes(secret), false, `whitespace case leaked ${secret}: ${out}`)
    }
    assert.equal(out, expected)
    assert.equal(sanitizeSocketDiagnosticText(out, 512), expected)
  }

  // 4. Linear-time ReDoS check for percent escapes, HTML entities, whitespace, and nested unclosed placeholder brackets.
  const redosStart = performance.now()
  sanitizeSocketDiagnosticText(`${'%20'.repeat(16_000)}token=ok`, 1024)
  sanitizeSocketDiagnosticText(`${'%20-'.repeat(16_000)}token=ok`, 1024)
  sanitizeSocketDiagnosticText(`${'&amp;'.repeat(8_000)}token=ok`, 1024)
  sanitizeSocketDiagnosticText(`${'a'.repeat(40)}${'\n'.repeat(16_000)}`, 1024)
  sanitizeSocketDiagnosticText(`token${'\u00A0'.repeat(16_000)}!`, 1024)
  const nestedSecretOut = sanitizeSocketDiagnosticText(`${'[secret:'.repeat(10_000)} token=unclosedBracketSecret`, 1024)
  const nestedRedactedOut = sanitizeSocketDiagnosticText(`${'[redacted:'.repeat(10_000)} password=unclosedRedactedPass`, 1024)
  const redosElapsed = performance.now() - redosStart
  assert.ok(redosElapsed < 150, `percent/entity/placeholder sanitization must run in linear time (<150ms), took ${redosElapsed.toFixed(1)}ms`)
  assert.equal(nestedSecretOut.includes('unclosedBracketSecret'), false)
  assert.equal(nestedRedactedOut.includes('unclosedRedactedPass'), false)
})

test('HostLink defers pre-open WS_CLOSE_1006 until capacity probe finishes so HTTP 429/503 never emit duplicate diagnostics', async (t) => {
  // 1. Real loopback HTTP 429 and 503 upgrade rejections using built-in WebSocket emit ONLY RATE_LIMITED / SERVER_FULL.
  for (const [status, expectedCode] of [[429, 'RATE_LIMITED'], [503, 'SERVER_FULL']] as const) {
    clearRelayCapacityProbeCache()
    const httpServer = createServer((_req, res) => {
      res.writeHead(status)
      res.end(expectedCode)
    })
    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve))
    const address = httpServer.address()
    assert.ok(address && typeof address === 'object')
    const url = `ws://127.0.0.1:${address.port}/v1/link`

    const diagnostics: HostLinkDiagnostic[] = []
    const observedErrors: Array<string | undefined> = []
    const host = new HostLink({
      url,
      identity: identity(),
      accessToken: randomToken(),
      admits: () => false,
      authorize: () => false,
      handle: async () => null,
      retryMs: [500, 1_000],
      onError: diag => {
        diagnostics.push(diag)
        observedErrors.push(host.error)
      },
    })
    try {
      host.start()
      await waitFor(() => diagnostics.length >= 1)
      await new Promise(resolve => setTimeout(resolve, 60))
      assert.equal(diagnostics.length, 1, `HTTP ${status} must emit only ${expectedCode}, got ${diagnostics.map(d => d.code).join(',')}`)
      assert.equal(diagnostics[0]!.code, expectedCode)
      assert.equal(host.errorCode, expectedCode)
      assert.equal(observedErrors.some(msg => msg?.includes('code 1006')), false)
    } finally {
      await host.stop()
      await new Promise<void>(resolve => httpServer.close(() => resolve()))
    }
  }

  // 2. When capacity probe throws/cannot classify, the deferred WS_CLOSE_1006 fallback IS emitted once.
  clearRelayCapacityProbeCache()
  const fallbackSockets: MockSocket[] = []
  const fallbackDiagnostics: HostLinkDiagnostic[] = []
  const fallbackHost = new HostLink({
    url: 'wss://relay-probe-fail.example.test/v1/link',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [500, 1_000],
    fetch: async () => { throw new Error('network down') },
    onError: diag => fallbackDiagnostics.push(diag),
    createSocket: () => {
      const s = new MockSocket()
      fallbackSockets.push(s)
      return s as unknown as WebSocket
    },
  })
  t.after(() => fallbackHost.stop())
  fallbackHost.start()
  await waitFor(() => fallbackSockets.length === 1)
  fallbackSockets[0]!.onerror?.({ message: '', error: new TypeError('') })
  fallbackSockets[0]!.onclose?.({ code: 1006, reason: '', wasClean: false })
  await waitFor(() => fallbackDiagnostics.length === 1)
  assert.equal(fallbackDiagnostics[0]!.code, 'WS_CLOSE_1006')
  assert.equal(fallbackHost.errorCode, undefined)
  assert.equal(fallbackHost.error, 'The Server did not answer the connection (code 1006).')

  // 3. Aborting an in-flight capacity probe via stop() drops the deferred diagnostic cleanly.
  clearRelayCapacityProbeCache()
  const abortSockets: MockSocket[] = []
  const abortDiagnostics: HostLinkDiagnostic[] = []
  let probeStarted = false
  const abortHost = new HostLink({
    url: 'wss://relay-probe-abort.example.test/v1/link',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [500, 1_000],
    fetch: (_input, init) => new Promise((_resolve, reject) => {
      probeStarted = true
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    }),
    onError: diag => abortDiagnostics.push(diag),
    createSocket: () => {
      const s = new MockSocket()
      abortSockets.push(s)
      return s as unknown as WebSocket
    },
  })
  abortHost.start()
  await waitFor(() => abortSockets.length === 1)
  abortSockets[0]!.onerror?.({ message: '', error: new TypeError('') })
  abortSockets[0]!.onclose?.({ code: 1006, reason: '', wasClean: false })
  await waitFor(() => probeStarted)
  await abortHost.stop()
  assert.equal(abortDiagnostics.length, 0, 'stopping during capacity probe must not emit deferred WS_CLOSE_1006')
})

test('sanitizeSocketDiagnosticText redacts multi-param auth schemes and quoted Bearer/Basic values in raw and percent-encoded query/fragment params', () => {
  const cases: Array<[string, string[], string]> = [
    [
      'https://relay.example.com/v1/link?authorization=Digest username="alice", realm="corp", nonce="dcd98b71", uri="/v1/link", response="deadbeef123456"&ok=1',
      ['alice', 'dcd98b71', 'deadbeef123456'],
      'https://relay.example.com/v1/link?authorization=[hidden]&ok=1',
    ],
    [
      'https://relay.example.com/v1/link?authorization=Digest username=alice, response=deadbeef123456&ok=1',
      ['alice', 'deadbeef123456'],
      'https://relay.example.com/v1/link?authorization=[hidden]&ok=1',
    ],
    [
      'https://relay.example.com/v1/link?authorization=OAuth oauth_consumer_key="ck123", oauth_token="tok456", oauth_signature="sig789"&ok=1',
      ['ck123', 'tok456', 'sig789'],
      'https://relay.example.com/v1/link?authorization=[hidden]&ok=1',
    ],
    [
      'https://relay.example.com/v1/link?authorization=Hawk id="dh37fgj492je", ts="1353832234", nonce="j4h3g2", mac="6R4rV5iE="&ok=1',
      ['dh37fgj492je', 'j4h3g2', '6R4rV5iE'],
      'https://relay.example.com/v1/link?authorization=[hidden]&ok=1',
    ],
    [
      'https://relay.example.com/v1/link?authorization=AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261225/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-date, Signature=fe5f80f77d5fa3beca038a248ff027d0&ok=1',
      ['AKIAIOSFODNN7EXAMPLE', 'aws4_request', 'fe5f80f77d5fa3beca038a248ff027d0'],
      'https://relay.example.com/v1/link?authorization=[hidden]&ok=1',
    ],
    [
      'https://relay.example.com/v1/link?authorization=Bearer "MY_SECRET_TOKEN"&ok=1',
      ['MY_SECRET_TOKEN'],
      'https://relay.example.com/v1/link?authorization=[hidden]&ok=1',
    ],
    [
      'https://relay.example.com/v1/link?token=Bearer "MY_SECRET_TOKEN"&auth=Basic \'YTox\'&ok=1',
      ['MY_SECRET_TOKEN', 'YTox'],
      'https://relay.example.com/v1/link?token=[hidden]&auth=[hidden]&ok=1',
    ],
    [
      'https://relay.example.com/v1/link?authorization=Bearer+"PLUS_QUOTED_TOK"&proxy_authorization=Token "TOK_SCHEME_VAL"&amp;ok=1',
      ['PLUS_QUOTED_TOK', 'TOK_SCHEME_VAL'],
      'https://relay.example.com/v1/link?authorization=[hidden]&proxy_authorization=[hidden]&amp;ok=1',
    ],
    [
      'https://relay.example.com/v1/link?authorization=Bearer "unclosed_secret&ok=1',
      ['unclosed_secret'],
      'https://relay.example.com/v1/link?authorization=[hidden]&ok=1',
    ],
    [
      'https://relay.example.com/v1/link#authorization=Digest username="alice", response="fragbeef99"',
      ['alice', 'fragbeef99'],
      'https://relay.example.com/v1/link#authorization=[hidden]',
    ],
    [
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3DDigest%20username%3Dalice%2C%20response%3Ddeadbeef123456%26ok%3D1',
      ['alice', 'deadbeef123456'],
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3D[hidden]%26ok%3D1',
    ],
    [
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3DDigest%20username%3D%22alice%22%2C%20response%3D%22deadbeef123456%22%26ok%3D1',
      ['alice', 'deadbeef123456'],
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3D[hidden]%26ok%3D1',
    ],
    [
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3DOAuth%20oauth_consumer_key%3D%22ck123%22%2C%20oauth_token%3D%22tok456%22%2C%20oauth_signature%3D%22sig789%22%26ok%3D1',
      ['ck123', 'tok456', 'sig789'],
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3D[hidden]%26ok%3D1',
    ],
    [
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3DHawk%20id%3D%22dh37fgj492je%22%2C%20mac%3D%226R4rV5iE%3D%22%26ok%3D1',
      ['dh37fgj492je', '6R4rV5iE'],
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3D[hidden]%26ok%3D1',
    ],
    [
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3DAWS4-HMAC-SHA256%20Credential%3DAKIAIOSFODNN7EXAMPLE%2F20261225%2Fus-east-1%2Fs3%2Faws4_request%2C%20SignedHeaders%3Dhost%3Bx-amz-date%2C%20Signature%3Dfe5f80f77d5fa3beca038a248ff027d0%26ok%3D1',
      ['AKIAIOSFODNN7EXAMPLE', 'aws4_request', 'fe5f80f77d5fa3beca038a248ff027d0'],
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3D[hidden]%26ok%3D1',
    ],
    [
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3DBearer%20%22ENC_BEARER_TOK%22%26token%3DBasic%20%27ENC_BASIC_TOK%27%26amp%3Bok%3D1',
      ['ENC_BEARER_TOK', 'ENC_BASIC_TOK'],
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3D[hidden]%26token%3D[hidden]%26amp%3Bok%3D1',
    ],
    // Trailing empty Bearer inside JSON must not consume the enclosing JSON closing quote.
    [
      '{"url": "https://relay.example.com/v1/link?authorization=Bearer ", "safe": "visible"}',
      [],
      '{"url": "https://relay.example.com/v1/link?authorization=[hidden] ", "safe": "visible"}',
    ],
  ]

  for (const [input, forbidden, expected] of cases) {
    const out = sanitizeSocketDiagnosticText(input, 1024)
    for (const secret of forbidden) {
      assert.equal(out.includes(secret), false, `query auth leaked ${secret}: ${out}`)
    }
    assert.equal(out, expected)
    assert.equal(sanitizeSocketDiagnosticText(out, 1024), expected, 'query auth redaction must be idempotent')
  }

  // Linear-time ReDoS check for repeated unclosed quoted query auth params.
  const redosStart = performance.now()
  sanitizeSocketDiagnosticText(`${'?authorization=Bearer "a&'.repeat(5_000)}ok=1`, 1024)
  sanitizeSocketDiagnosticText(`${'%3Fauthorization%3DDigest%20u%3D%22a%26'.repeat(5_000)}ok%3D1`, 1024)
  const redosElapsed = performance.now() - redosStart
  assert.ok(redosElapsed < 150, `query auth scanning must run in linear time (<150ms), took ${redosElapsed.toFixed(1)}ms`)
})

test('sanitizeSocketDiagnosticText redacts quoted cookies, prevents empty-header bleed, and redacts quoted query/fragment values', () => {
  const cases: Array<[string, string[], string]> = [
    // 1. P1-1: RFC 6265 quoted Cookie / Set-Cookie values and trailing cookie pairs.
    [
      'Cookie: sid="super_secret_session_id"; csrf=tok456',
      ['super_secret_session_id', 'tok456'],
      'Cookie: [hidden]',
    ],
    [
      'Set-Cookie: session="super_secret_session_id"; HttpOnly; Path=/',
      ['super_secret_session_id'],
      'Set-Cookie: [hidden]; HttpOnly; Path=/',
    ],
    [
      'Cookie: a=1; sid="secret1"; csrf="secret2"',
      ['secret1', 'secret2'],
      'Cookie: [hidden]',
    ],
    [
      '{"msg": "Cookie: sid=\\"escSecret\\"; csrf=tok789"}',
      ['escSecret', 'tok789'],
      '{"msg": "Cookie: [hidden]"}',
    ],
    [
      'Cookie: sid="unclosedSecret; csrf=tok999',
      ['unclosedSecret', 'tok999'],
      'Cookie: [hidden]',
    ],
    [
      'Cookie: sid=""; csrf=tok000',
      ['tok000'],
      'Cookie: [hidden]',
    ],
    [
      '{"msg": "Cookie: sid="}',
      [],
      '{"msg": "Cookie: [hidden]"}',
    ],
    // 2. P1-2: Empty sensitive header followed by newline or space and another sensitive header.
    [
      'Authorization:\r\nX-Api-Key: supersecret123',
      ['supersecret123'],
      'Authorization: X-Api-Key: [hidden]',
    ],
    [
      'Authorization: X-Api-Key: supersecret123',
      ['supersecret123'],
      'Authorization: X-Api-Key: [hidden]',
    ],
    [
      'token:\nX-Auth-Token: supersecret123',
      ['supersecret123'],
      'token: X-Auth-Token: [hidden]',
    ],
    [
      'Authorization: Token: supersecret123',
      ['supersecret123'],
      'Authorization: Token: [hidden]',
    ],
    [
      'Authorization: Host: example.com',
      [],
      'Authorization: Host: example.com',
    ],
    // Non-header words containing `: ` or trailing `:` must NOT trigger the next-header skip guard.
    [
      'password: foo: bar',
      ['foo', 'bar'],
      'password: [hidden]',
    ],
    [
      'token: env: abcdef123456',
      ['env', 'abcdef123456'],
      'token: [hidden]',
    ],
    [
      'x-api-key: prod: secret98765',
      ['prod', 'secret98765'],
      'x-api-key: [hidden]',
    ],
    [
      'secret: myval:',
      ['myval'],
      'secret: [hidden]',
    ],
    [
      'secret: myval: (HTTP 401)',
      ['myval'],
      'secret: [hidden] (HTTP 401)',
    ],
    // 3. P2-1: Quoted URL query/fragment credential values without swallowing outer JSON quotes.
    [
      'https://example.com/ws?token="supersecret123"',
      ['supersecret123'],
      'https://example.com/ws?token=[hidden]',
    ],
    [
      'GET /ws?password=\'my_secret\'&ok=1',
      ['my_secret'],
      'GET /ws?password=[hidden]&ok=1',
    ],
    [
      'GET /ws#token="fragSecret"',
      ['fragSecret'],
      'GET /ws#token=[hidden]',
    ],
    [
      '{"url": "https://example.com/ws?token=\\"escQuerySec\\"&ok=1"}',
      ['escQuerySec'],
      '{"url": "https://example.com/ws?token=[hidden]&ok=1"}',
    ],
    [
      '{"url": "https://example.com/ws?token=", "safe": "visible"}',
      [],
      '{"url": "https://example.com/ws?token=", "safe": "visible"}',
    ],
    [
      '{"url": "https://example.com/ws?a=1&amp;token=", "safe": "visible"}',
      [],
      '{"url": "https://example.com/ws?a=1&amp;token=", "safe": "visible"}',
    ],
    [
      'next=https%3A%2F%2Fexample.com%2Fws%3Ftoken%3D%22encQuotedSec%22%26ok%3D1',
      ['encQuotedSec'],
      'next=https%3A%2F%2Fexample.com%2Fws%3Ftoken%3D[hidden]%26ok%3D1',
    ],
  ]

  for (const [input, forbidden, expected] of cases) {
    const out = sanitizeSocketDiagnosticText(input, 1024)
    for (const secret of forbidden) {
      assert.equal(out.includes(secret), false, `cookie/header/query case leaked ${secret}: ${out}`)
    }
    assert.equal(out, expected)
    assert.equal(sanitizeSocketDiagnosticText(out, 1024), expected)
  }

  // Linear-time ReDoS check for repeated quoted cookies.
  const redosStart = performance.now()
  sanitizeSocketDiagnosticText(`${'Cookie: a="x; b=1 '.repeat(5_000)}`, 1024)
  const redosElapsed = performance.now() - redosStart
  assert.ok(redosElapsed < 150, `quoted cookie scanning must run in linear time (<150ms), took ${redosElapsed.toFixed(1)}ms`)
})

test('HostLink defers pre-open generic onerror without code until capacity probe finishes, and emits explicit finishEmptyError closeReason immediately', async (t) => {
  // 1. Pre-open generic onerror (non-empty detail, no info.code, no literal 429/503) + capacity probe hit
  //    emits ONLY SERVER_FULL without a duplicate generic error.
  clearRelayCapacityProbeCache()
  const capSockets: MockSocket[] = []
  const capDiagnostics: HostLinkDiagnostic[] = []
  const capHost = new HostLink({
    url: 'wss://relay-generic-cap.example.test/v1/link',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [500, 1_000],
    fetch: async () => new Response(JSON.stringify({ capacityCode: 'SERVER_FULL' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
    onError: diag => capDiagnostics.push(diag),
    createSocket: () => {
      const s = new MockSocket()
      capSockets.push(s)
      return s as unknown as WebSocket
    },
  })
  t.after(() => capHost.stop())
  capHost.start()
  await waitFor(() => capSockets.length === 1)
  capSockets[0]!.onerror?.({ error: new Error('WebSocket handshake failed') })
  await waitFor(() => capDiagnostics.length >= 1)
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(capDiagnostics.length, 1, 'generic pre-open onerror must not emit a duplicate diagnostic before SERVER_FULL')
  assert.equal(capDiagnostics[0]!.code, 'SERVER_FULL')
  assert.equal(capHost.errorCode, 'SERVER_FULL')

  // 2. Same pre-open generic onerror when capacity probe returns 404 emits the deferred generic diagnostic once.
  clearRelayCapacityProbeCache()
  const missSockets: MockSocket[] = []
  const missDiagnostics: HostLinkDiagnostic[] = []
  const missHost = new HostLink({
    url: 'wss://relay-generic-miss.example.test/v1/link',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [500, 1_000],
    fetch: async () => new Response('', { status: 404 }),
    onError: diag => missDiagnostics.push(diag),
    createSocket: () => {
      const s = new MockSocket()
      missSockets.push(s)
      return s as unknown as WebSocket
    },
  })
  t.after(() => missHost.stop())
  missHost.start()
  await waitFor(() => missSockets.length === 1)
  missSockets[0]!.onerror?.({ error: new Error('WebSocket handshake failed') })
  await waitFor(() => missDiagnostics.length === 1)
  assert.equal(missDiagnostics[0]!.code, undefined)
  assert.equal(missDiagnostics[0]!.detail, 'WebSocket handshake failed')
  assert.equal(missHost.error, 'The Server did not answer the connection (WebSocket handshake failed).')

  // 3. Empty onerror followed by onclose carrying an explicit closeReason (or wasClean: true)
  //    records immediately and is never delayed or overwritten by a capacity probe hit.
  clearRelayCapacityProbeCache()
  let probeCalls = 0
  const explicitSockets: MockSocket[] = []
  const explicitDiagnostics: HostLinkDiagnostic[] = []
  const explicitHost = new HostLink({
    url: 'wss://relay-explicit-close.example.test/v1/link',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [500, 1_000],
    fetch: async () => {
      probeCalls += 1
      return new Response(JSON.stringify({ capacityCode: 'SERVER_FULL' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
    onError: diag => explicitDiagnostics.push(diag),
    createSocket: () => {
      const s = new MockSocket()
      explicitSockets.push(s)
      return s as unknown as WebSocket
    },
  })
  t.after(() => explicitHost.stop())
  explicitHost.start()
  await waitFor(() => explicitSockets.length === 1)
  explicitSockets[0]!.onerror?.({ message: '', error: new TypeError('') })
  explicitSockets[0]!.onclose?.({ code: 1008, reason: 'custom policy rejection', wasClean: true })

  // Emitted synchronously without waiting for capacity probe.
  assert.equal(explicitDiagnostics.length, 1)
  assert.equal(explicitDiagnostics[0]!.code, 'WS_CLOSE_1008')
  assert.equal(explicitDiagnostics[0]!.closeReason, 'custom policy rejection')
  assert.equal(explicitDiagnostics[0]!.wasClean, true)
  assert.equal(explicitHost.error, 'The Server did not answer the connection (code 1008: custom policy rejection).')
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(probeCalls, 0, 'explicit closeReason / wasClean=true must not trigger or be overwritten by capacity probe')
  assert.equal(explicitDiagnostics.length, 1)
  assert.equal(explicitHost.errorCode, undefined)

  // 4. Aborting a 50ms pendingEmptyError grace window via reconnectNow() clears the provisional lastError.
  const reconSockets: MockSocket[] = []
  const reconDiagnostics: HostLinkDiagnostic[] = []
  const reconHost = new HostLink({
    url: 'wss://relay-empty-recon.example.test/v1/link',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [500, 1_000],
    probeCapacity: false,
    onError: diag => reconDiagnostics.push(diag),
    createSocket: () => {
      const s = new MockSocket()
      reconSockets.push(s)
      return s as unknown as WebSocket
    },
  })
  t.after(() => reconHost.stop())
  reconHost.start()
  await waitFor(() => reconSockets.length === 1)
  sendHelloAck(reconSockets[0]!)
  assert.equal(reconHost.status, 'online')
  reconSockets[0]!.onerror?.({ message: '', error: new TypeError('') })
  reconHost.reconnectNow()
  assert.equal(reconHost.error, undefined, 'reconnectNow during pendingEmptyError must clear provisional lastError')
  assert.equal(reconHost.diagnostic, undefined)
  await new Promise(resolve => setTimeout(resolve, 70))
  assert.equal(reconDiagnostics.length, 0)
})

test('sanitizeSocketDiagnosticText redacts nested quoted credential assignments without corrupting padded Base64 or outer quotes', () => {
  const cases: ReadonlyArray<readonly [string, readonly string[], string]> = [
    // Nested quoted assignments across raw, single-quoted, escaped JSON, and double-escaped JSON.
    ['password: token="my secret" status=500', ['my secret'], 'password: [hidden] status=500'],
    ["password: token='my secret' status=500", ['my secret'], 'password: [hidden] status=500'],
    ['{"msg": "password: token=\\"my secret\\" status=500"}', ['my secret'], '{"msg": "password: [hidden] status=500"}'],
    ['{"msg": "{\\"inner\\": \\"password: token=\\\\\\"my secret\\\\\\"\\"}"}', ['my secret'], '{"msg": "{\\"inner\\": \\"password: [hidden]\\"}"}'],
    ['password: token=" SECRET"', ['SECRET'], 'password: [hidden]'],
    ['{"msg": "password: token=\\" SECRET\\""}', ['SECRET'], '{"msg": "password: [hidden]"}'],
    ['password: env: token="my secret" status=500', ['my secret'], 'password: [hidden] status=500'],
    ['password: token="" api_key="API_SECRET"', ['API_SECRET'], 'password: [hidden] api_key="[hidden]"'],
    ['password: token=" MY_UNCLOSED_SEC', ['MY_UNCLOSED_SEC'], 'password: [hidden]'],
    ['{"msg": "password: token=\\" MY_UNCLOSED_SEC"}', ['MY_UNCLOSED_SEC'], '{"msg": "password: [hidden]"}'],
    ['password: token=" 987654 "x', ['987654'], 'password: [hidden]'],
    ['password: token="password=" status=500', ['password='], 'password: [hidden] status=500'],
    ['password: token=" SECRET_VALUE, msg="foo"', ['SECRET_VALUE'], 'password: [hidden], msg="foo"'],
    ['password: token=" SECRET_VALUE, api_key="API_SECRET"', ['SECRET_VALUE', 'API_SECRET'], 'password: [hidden], api_key="[hidden]"'],
    // Bearer/Basic nested quoted assignments, multi-param lists, metadata preservation, folded headers, and encoded forms.
    ['Authorization: Bearer token:"SECRET"', ['SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: CustomScheme key:"SECRET"', ['SECRET'], 'Authorization: [hidden]'],
    ['Authorization: Digest token:"SECRET"', ['SECRET'], 'Authorization: Digest [hidden]'],
    ['Authorization: Bearer \n SECRET', ['SECRET'], 'Authorization: Bearer [hidden]'],
    ['Bearer foo="bar"', ['bar'], 'Bearer [hidden]'],
    ['Bearer+token="SECRET"', ['SECRET'], 'Bearer+[hidden]'],
    ['Authorization: Bearer id="k1", sig="MY_SECRET"', ['k1', 'MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer id="", sig="SIG_SECRET"', ['SIG_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Proxy-Authorization: Basic u="alice", response="deadbeef"', ['alice', 'deadbeef'], 'Proxy-Authorization: Basic [hidden]'],
    ['https://example.com/ws?authorization=Bearer+id="k1",+sig="MY_SECRET"', ['k1', 'MY_SECRET'], 'https://example.com/ws?authorization=[hidden]'],
    ['https://example.test/?Authorization=Bearer%20id="123",key="secret_key"', ['123', 'secret_key'], 'https://example.test/?Authorization=[hidden]'],
    ['detail="Bearer id=\\"k1\\", sig=MY_SECRET"', ['k1', 'MY_SECRET'], 'detail="Bearer [hidden]"'],
    ['https://example.com/?x=Bearer+id="k1",+sig=MY_SECRET&ok=1', ['k1', 'MY_SECRET'], 'https://example.com/?x=Bearer+[hidden]&ok=1'],
    ['Bearer id="k1", code=401, sig="MY_SECRET"', ['k1', 'MY_SECRET'], 'Bearer [hidden]'],
    ['Bearer id="k1", error=invalid, sig="MY_SECRET"', ['k1', 'MY_SECRET'], 'Bearer [hidden]'],
    ['detail="Bearer id=\\"k1\\", code=401, sig=\\"MY_SECRET\\""', ['k1', 'MY_SECRET'], 'detail="Bearer [hidden]"'],
    ['https://example.com/?x=Bearer+id="k1",+code=401,+sig="MY_SECRET"&ok=1', ['k1', 'MY_SECRET'], 'https://example.com/?x=Bearer+[hidden]&ok=1'],
    ['Bearer id="k1", code=401, code=401, code=401, code=401, code=401, sig="SECRET"', ['k1', 'SECRET'], 'Bearer [hidden]'],
    ['Bearer a="1", detail="Bad Gateway"', ['"1"'], 'Bearer [hidden], detail="Bad Gateway"'],
    ['Bearer a="1", detail="Bearer token=\\"SECRET\\""', ['"1"', 'SECRET'], 'Bearer [hidden], detail="Bearer [hidden]"'],
    ['Authorization: Bearer id="k1", code=401, status=500', ['k1'], 'Authorization: Bearer [hidden], code=401, status=500'],
    ['next=https%3A%2F%2Fx%2F%3Ftoken%3DBearer%20id%3D%22k1%22%2C%20sig%3D%22MY_SECRET%22', ['k1', 'MY_SECRET'], 'next=https%3A%2F%2Fx%2F%3Ftoken%3D[hidden]'],
    ['detail="Bearer%20id=%22k1%22%2C%20sig=%22MY_SECRET%22"', ['k1', 'MY_SECRET'], 'detail="Bearer%20[hidden]"'],
    // Cookie leading-space quoted pairs continue scanning semicolon-separated lists idempotently.
    ['Cookie: a=" SECRET"; b=OTHER_SECRET', ['SECRET', 'OTHER_SECRET'], 'Cookie: [hidden]'],
    ['Cookie: a=" SECRET" ; b=OTHER_SECRET', ['SECRET', 'OTHER_SECRET'], 'Cookie: [hidden]'],
    ['Cookie: a=" SECRET"; b=" OTHER_SECRET"; c=THIRD_SECRET', ['SECRET', 'OTHER_SECRET', 'THIRD_SECRET'], 'Cookie: [hidden]'],
    ['Cookie: a=1; b=" SECRET"; c=OTHER_SECRET', ['SECRET', 'OTHER_SECRET'], 'Cookie: [hidden]'],
    ['Cookie: a=" SECRET"; not a cookie', ['SECRET'], 'Cookie: [hidden]; not a cookie'],
    ['Set-Cookie: session=" SECRET"; HttpOnly; Path=/', ['SECRET'], 'Set-Cookie: [hidden]; HttpOnly; Path=/'],
    ['{"msg": "Cookie: a=\\" SECRET\\"; b=OTHER_SECRET"}', ['SECRET', 'OTHER_SECRET'], '{"msg": "Cookie: [hidden]"}'],
    ['{"msg": "Cookie: a="}, {"api_key": "SUPER_SECRET"}', ['SUPER_SECRET'], '{"msg": "Cookie: [hidden]"}, {"api_key": "[hidden]"}'],
    // Padded Base64 Basic/Bearer credentials and closing outer quotes must never be corrupted.
    ['["Basic Ym9iOnNlY3JldDE=", 502, "Bad Gateway"]', ['Ym9iOnNlY3JldDE='], '["Basic [hidden]", 502, "Bad Gateway"]'],
    ['["Basic Ym9iOnNlY3JldDE=",502,"Bad Gateway"]', ['Ym9iOnNlY3JldDE='], '["Basic [hidden]",502,"Bad Gateway"]'],
    ['["Basic Ym9iOnNlY3JldDE==","Bad Gateway"]', ['Ym9iOnNlY3JldDE=='], '["Basic [hidden]","Bad Gateway"]'],
    ['{"msg": "[\\"Basic Ym9iOnNlY3JldDE=\\", 502, \\"Bad Gateway\\"]"}', ['Ym9iOnNlY3JldDE='], '{"msg": "[\\"Basic [hidden]\\", 502, \\"Bad Gateway\\"]"}'],
    ["[rb'Basic Ym9iOnNlY3JldDE=', 502, rb'Bad Gateway']", ['Ym9iOnNlY3JldDE='], "[rb'Basic [hidden]', 502, rb'Bad Gateway']"],
    ["[fr'Basic Ym9iOnNlY3JldDE=', 502, fr'Bad Gateway']", ['Ym9iOnNlY3JldDE='], "[fr'Basic [hidden]', 502, fr'Bad Gateway']"],
    ['Upstream returned "Basic Ym9iOnNlY3JldDE=". Details: {"api_key": "SUPER_SECRET"}', ['Ym9iOnNlY3JldDE=', 'SUPER_SECRET'], 'Upstream returned "Basic [hidden]". Details: {"api_key": "[hidden]"}'],
    ['Failed on "password: token=". Payload: {"api_key": "SUPER_SECRET"}', ['SUPER_SECRET'], 'Failed on "password: [hidden]". Payload: {"api_key": "[hidden]"}'],
    ['{"msg": "Failed on \\"password: token=\\". Payload: {\\"api_key\\": \\"SUPER_SECRET\\"}"}', ['SUPER_SECRET'], '{"msg": "Failed on \\"password: [hidden]\\". Payload: {\\"api_key\\": \\"[hidden]\\"}"}'],
    ['{"msg": "line1\nBasic Ym9iOnNlY3JldDE="} failed {"api_key": "SUPER_SECRET"}', ['Ym9iOnNlY3JldDE=', 'SUPER_SECRET'], '{"msg": "line1 Basic [hidden]"} failed {"api_key": "[hidden]"}'],
    ['{"msg": "line1\nBasic Ym9iOnNlY3JldDE="} failed with "Bad Gateway"', ['Ym9iOnNlY3JldDE='], '{"msg": "line1 Basic [hidden]"} failed with "Bad Gateway"'],
    ['error="line1\npassword: token=" failed with {"api_key": "SUPER_SECRET"}', ['SUPER_SECRET'], 'error="line1 password: [hidden]" failed with {"api_key": "[hidden]"}'],
    ['...Basic Ym9iOnNlY3JldDE=" failed with {"api_key": "SUPER_SECRET"}', ['Ym9iOnNlY3JldDE=', 'SUPER_SECRET'], '...Basic [hidden]" failed with {"api_key": "[hidden]"}'],
    ['...Basic Ym9iOnNlY3JldDE=". Details: "Bad Gateway"', ['Ym9iOnNlY3JldDE='], '...Basic [hidden]". Details: "Bad Gateway"'],
    ['"Basic Ym9iOnNlY3JldDE=" "Bad Gateway"', ['Ym9iOnNlY3JldDE='], '"Basic [hidden]" "Bad Gateway"'],
    ['Authorization: Basic ZGVtbzpwd2Q= rejected by proxy', ['ZGVtbzpwd2Q='], 'Authorization: Basic [hidden] rejected by proxy'],
    ['Authorization: Basic Ym9iOnNlY3JldDE= api_key="SUPER_SECRET"', ['Ym9iOnNlY3JldDE=', 'SUPER_SECRET'], 'Authorization: Basic [hidden] api_key="[hidden]"'],
    ['Authorization: Basic Ym9iOnNlY3JldDE= X-Api-Key: MY_API_KEY_999', ['Ym9iOnNlY3JldDE=', 'MY_API_KEY_999'], 'Authorization: Basic [hidden] X-Api-Key: [hidden]'],
    ['Authorization: Basic Ym9iOnNlY3JldDE= Cookie: session="MY_COOKIE"', ['Ym9iOnNlY3JldDE=', 'MY_COOKIE'], 'Authorization: Basic [hidden] Cookie: [hidden]'],
    ['Basic Ym9iOnNlY3JldDE= "password": "SUPER_SECRET"', ['Ym9iOnNlY3JldDE=', 'SUPER_SECRET'], 'Basic [hidden] "password": "[hidden]"'],
    ['Bearer+%20MY_SUPER_SECRET', ['MY_SUPER_SECRET'], 'Bearer+%20[hidden]'],
    ['{"detail":"Basic+YWJj+ZGVm+MTIz","ok":1}', ['YWJj', 'ZGVm', 'MTIz'], '{"detail":"Basic+[hidden]","ok":1}'],
    ['{"detail":"Bearer+abc+SUPER_SECRET_12"}', ['SUPER_SECRET_12'], '{"detail":"Bearer+[hidden]"}'],
    // Apostrophes, contractions, and stray unmatched quotes must not poison redaction.
    ["can't use b's key: password: token=' SECRET'", ['SECRET'], "can't use b's key: password: [hidden]"],
    ["u're error: password: token=' SECRET'", ['SECRET'], "u're error: password: [hidden]"],
    ["O'Brien's password: token=' SECRET'", ['SECRET'], "O'Brien's password: [hidden]"],
    ['Unexpected " in input\npassword: token=" SECRET" status=500', ['SECRET'], 'Unexpected " in input password: [hidden] status=500'],
    ['Unexpected " in input\nAuthorization: Bearer id="k1", sig=" SECRET"', ['k1', 'SECRET'], 'Unexpected " in input Authorization: Bearer [hidden]'],
    ['Unexpected " in input; Authorization: Bearer id="k1", sig=" SECRET" status=500', ['k1', 'SECRET'], 'Unexpected " in input; Authorization: Bearer [hidden] status=500'],
    ['Unexpected " in input; password: token="Ym9iOnNlY3I=" status=500', ['Ym9iOnNlY3I='], 'Unexpected " in input; password: [hidden] status=500'],
    ['Error: expected " in input; password=" user:MY_SECRET " rejected.', ['MY_SECRET'], 'Error: expected " in input; password="[hidden]" rejected.'],
    ['{"msg": "Error: unclosed \\" in payload; password: token=\\" SECRET\\""}', ['SECRET'], '{"msg": "Error: unclosed \\" in payload; password: [hidden]"}'],
    ['{"msg": "Error: unclosed \\" in payload; password: token=\\":SECRET\\""}', ['SECRET'], '{"msg": "Error: unclosed \\" in payload; password: [hidden]"}'],
    ['{"msg": "Error: unclosed \\" in payload; Authorization: Bearer id=\\"k1\\", sig=\\" SECRET\\""}', ['k1', 'SECRET'], '{"msg": "Error: unclosed \\" in payload; Authorization: Bearer [hidden]"}'],
    // Enclosing-quote breakout, encoded Bearer meta boundaries, attached : values, encoded + params, RFC 6265 cookies, and multiline/folded headers.
    ['Failed "Basic Ym9iOnNlY3JldDE=" on "X-Api-Key: MY_SECRET_KEY"', ['Ym9iOnNlY3JldDE=', 'MY_SECRET_KEY'], 'Failed "Basic [hidden]" on "X-Api-Key: [hidden]"'],
    ['Failed "Basic Ym9iOnNlY3JldDE=" rejected with ("password: hunter2_secret")', ['Ym9iOnNlY3JldDE=', 'hunter2_secret'], 'Failed "Basic [hidden]" rejected with ("password: [hidden]")'],
    ['Failed "password: token=" for "Authorization: Token SUPER_SECRET"', ['SUPER_SECRET'], 'Failed "password: [hidden]" for "Authorization: Token [hidden]"'],
    ['{"msg": "Failed \\"Basic Ym9iOnNlY3JldDE=\\" on \\"X-Api-Key: MY_SECRET_KEY\\""}', ['Ym9iOnNlY3JldDE=', 'MY_SECRET_KEY'], '{"msg": "Failed \\"Basic [hidden]\\" on \\"X-Api-Key: [hidden]\\""}'],
    ['Rejected "Basic Ym9iOnNlY3JldDE=" for "https://example.com"', ['Ym9iOnNlY3JldDE='], 'Rejected "Basic [hidden]" for "https://example.com"'],
    ['Bearer id="k1", detail="msg%20Bearer%20tok=\'MY_SECRET\'"', ['k1', 'MY_SECRET'], 'Bearer [hidden], detail="msg%20Bearer%20[hidden]"'],
    ['Bearer id="k1", detail="x%3DBearer%20tok=\'MY_SECRET\'"', ['k1', 'MY_SECRET'], 'Bearer [hidden], detail="x%3DBearer%20[hidden]"'],
    ['password: token="MY_SECRET_TOKEN": 401', ['MY_SECRET_TOKEN'], 'password: [hidden]: 401'],
    ['Bearer token="MY_SECRET_TOKEN": 401', ['MY_SECRET_TOKEN'], 'Bearer [hidden]: 401'],
    ['Authorization: Bearer token="MY_SECRET": "failed"', ['MY_SECRET'], 'Authorization: Bearer [hidden]: "failed"'],
    ['Authorization: Bearer token: "MY_SECRET": 401', ['MY_SECRET'], 'Authorization: Bearer [hidden]: 401'],
    ['password: token= "MY_SECRET": 401', ['MY_SECRET'], 'password: [hidden]: 401'],
    ['Bearer token: "MY_SECRET": 401', ['MY_SECRET'], 'Bearer [hidden]: 401'],
    ['detail="password: token="MY_SECRET_TOKEN": 401"', ['MY_SECRET_TOKEN'], 'detail="password: [hidden]: 401"'],
    ['Unexpected " in input; password: token="MY_SECRET_TOKEN": 401', ['MY_SECRET_TOKEN'], 'Unexpected " in input; password: [hidden]: 401'],
    ['detail="Bearer token="MY_SECRET_TOKEN": 401"', ['MY_SECRET_TOKEN'], 'detail="Bearer [hidden]: 401"'],
    ['Authorization: Bearer "api_key": "SUPER_SECRET"', ['SUPER_SECRET'], 'Authorization: [hidden] "api_key": "[hidden]"'],
    // Bearer meta-key lookahead, whitespace values, spaced =, and encoded delimiter prefixes.
    ['Authorization: Bearer id="k1", detail="Bearer expired", sig="MY_SECRET"', ['k1', 'MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer id="k1", detail="foo Bearer bar", sig="MY_SECRET"', ['k1', 'MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Bearer id="k1", error="Basic auth failed", sig="MY_SECRET"', ['k1', 'MY_SECRET'], 'Bearer [hidden]'],
    ['detail="Bearer id=\\" \\", sig=\\"MY_SECRET\\""', ['MY_SECRET'], 'detail="Bearer [hidden]"'],
    ['Authorization: Bearer id="k1", realm=" ", sig="MY_SECRET"', ['k1', 'MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer id="k1", sig = MY_SECRET', ['k1', 'MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['next=https%3A%2F%2Fx%2F%3Fauthorization%3DBearer%20id%3D%22k1%22%2C%20sig%3D%20MY_SECRET', ['k1', 'MY_SECRET'], 'next=https%3A%2F%2Fx%2F%3Fauthorization%3D[hidden]'],
    ['Bearer id="k1", detail="x%28Bearer%20tok=%22MY_SECRET%22"', ['k1', 'MY_SECRET'], 'Bearer [hidden], detail="x%28Bearer%20[hidden]"'],
    ['Bearer id="k1", detail="x%2FBearer%20tok=%22MY_SECRET%22"', ['k1', 'MY_SECRET'], 'Bearer [hidden], detail="x%2FBearer%20[hidden]"'],
    ['Bearer a="1", detail="Bearer token=\\"SECRET\\"", status="500"', ['"1"', 'SECRET'], 'Bearer [hidden], detail="Bearer [hidden]", status="500"'],
    // Enclosing-quote fail-closed, inner unescaped quotes, and glued delimiter boundaries.
    ['Unexpected " in input; password: token="UNCLOSED_SEC', ['UNCLOSED_SEC'], 'Unexpected " in input; password: [hidden]'],
    ['{"msg": "Unexpected \\" in input; password: token=\\"UNCLOSED_SEC"}', ['UNCLOSED_SEC'], '{"msg": "Unexpected \\" in input; password: [hidden]"}'],
    ['Unexpected " in input; password: token="!MY_SECRET" status=500', ['MY_SECRET'], 'Unexpected " in input; password: [hidden] status=500'],
    ['detail="password: token="!MY_SECRET""', ['MY_SECRET'], 'detail="password: [hidden]"'],
    ['detail="password: token=",MY_SECRET""', ['MY_SECRET'], 'detail="password: [hidden]"'],
    ['detail="password: token=".MY_SECRET""', ['MY_SECRET'], 'detail="password: [hidden]"'],
    ['detail="password: token="SECRET"bar"', ['SECRET', 'bar'], 'detail="password: [hidden]"'],
    ['error="Bearer id="k1", sig="SECRET"bar"', ['k1', 'SECRET', 'bar'], 'error="Bearer [hidden]"'],
    ['detail="Bearer a=" SECRET_1 "b"', ['SECRET_1'], 'detail="Bearer [hidden]"'],
    ['password: token="detail="SECRET""', ['SECRET'], 'password: [hidden]'],
    ['password: token="foo, status="SECRET""', ['SECRET'], 'password: [hidden]'],
    ['password: token="MY_SECRET_1, x="MY_SECRET_2""', ['MY_SECRET_1', 'MY_SECRET_2'], 'password: [hidden]'],
    ['password: token="a, b="SECRET""x', ['SECRET'], 'password: [hidden]'],
    ['detail="password: token="foo, x="SECRET""', ['SECRET'], 'detail="password: [hidden]"'],
    ['password: token="MY_SECRET":api_key="SECRET2"', ['MY_SECRET', 'SECRET2'], 'password: [hidden]:api_key="[hidden]"'],
    ['Bearer token="MY_SECRET"|password="SECRET2"', ['MY_SECRET', 'SECRET2'], 'Bearer [hidden]|password="[hidden]"'],
    ['Authorization: Bearer token="MY_SECRET":token="SECRET2"', ['MY_SECRET', 'SECRET2'], 'Authorization: Bearer [hidden]:token="[hidden]"'],
    ['https://example.test/?x=Bearer+id=%22k1%22,+sig=%22MY_SECRET%22&ok=1', ['k1', 'MY_SECRET'], 'https://example.test/?x=Bearer+[hidden]&ok=1'],
    ['https://example.test/?x=Bearer+id=%22MY%20SECRET%22&ok=1', ['MY%20SECRET'], 'https://example.test/?x=Bearer+[hidden]&ok=1'],
    ['https://example.com/?x=Bearer+id%3D%22my%20SECRET%22&ok=1', ['SECRET'], 'https://example.com/?x=Bearer+[hidden]&ok=1'],
    ['Bearer+id%3D%22k1%22,+sig%3D%22MY_SECRET%22', ['k1', 'MY_SECRET'], 'Bearer+[hidden]'],
    ['Bearer+id=%22k1%22,+detail=%22Bad%20Gateway%22', ['k1'], 'Bearer+[hidden],+detail=%22Bad%20Gateway%22'],
    ['Cookie: __Host-sid=" SECRET"; __Secure-tok=" SECRET2"', ['SECRET', 'SECRET2'], 'Cookie: [hidden]'],
    ['Cookie: session=abc; _tok=" MY_SECRET"; path=/', ['MY_SECRET'], 'Cookie: [hidden]'],
    ['{"msg": "Cookie: __Host-sid="}, {"api_key": "SUPER_SECRET"}', ['SUPER_SECRET'], '{"msg": "Cookie: [hidden]"}, {"api_key": "[hidden]"}'],
    // Single-pass multiline headers, cookies, queries, folded headers, and line-break quote resets.
    ['Authorization: Digest username="alice",\nresponse="deadbeef"', ['alice', 'deadbeef'], 'Authorization: Digest [hidden]'],
    ['Authorization: OAuth oauth_consumer_key="ck123",\noauth_token="tok456",\noauth_signature="sig789"', ['ck123', 'tok456', 'sig789'], 'Authorization: OAuth [hidden]'],
    ['Authorization: AWS4-HMAC-SHA256 Credential=demo/20260101,\nSignedHeaders=host;x-amz-date,\nSignature=fe5f80f77d5fa3beca038a248ff027d0', ['fe5f80f77d5fa3beca038a248ff027d0'], 'Authorization: AWS4-HMAC-SHA256 [hidden]'],
    ['Authorization: Bearer "tok1\ntok2"', ['tok1', 'tok2'], 'Authorization: Bearer [hidden]'],
    ['Cookie: a="val1\nval2"; b=other_secret', ['val1', 'val2', 'other_secret'], 'Cookie: [hidden]'],
    ['https://example.com/?token="secret1\nsecret2"&ok=1', ['secret1', 'secret2'], 'https://example.com/?token=[hidden]&ok=1'],
    ['password: token="my\nsecret"', ['secret'], 'password: [hidden]'],
    ['Bearer id="k1",\nsig="MY_SECRET"', ['k1', 'MY_SECRET'], 'Bearer [hidden]'],
    ['"Basic Ym9iOnNlY3JldDE="\t"Bad Gateway"', ['Ym9iOnNlY3JldDE='], '"Basic [hidden]" "Bad Gateway"'],
    ['Unexpected " in input\npassword: token="MY_UNCLOSED_SEC', ['MY_UNCLOSED_SEC'], 'Unexpected " in input password: [hidden]'],
    ['Unexpected " in input\npassword: token="!MY_SECRET" status=500', ['MY_SECRET'], 'Unexpected " in input password: [hidden] status=500'],
    ['Unexpected " in input\nAuthorization: Bearer token="MY_SECRET', ['MY_SECRET'], 'Unexpected " in input Authorization: Bearer [hidden]'],
    ['Unexpected " in input\npassword: token=",SECRET"', ['SECRET'], 'Unexpected " in input password: [hidden]'],
    ['sk-12345678901234 " stray\npassword: token="!MY_SECRET"', ['12345678901234', 'MY_SECRET'], '[hidden] " stray password: [hidden]'],
    ['Authorization: Bearer\nSECRET', ['SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization:\nBearer SECRET', ['SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer\nX-Api-Key: SECRET', ['SECRET'], 'Authorization: [hidden] X-Api-Key: [hidden]'],
    ['Proxy-Authorization: Bearer\r\nX-Auth-Token: SECRET', ['SECRET'], 'Proxy-Authorization: [hidden] X-Auth-Token: [hidden]'],
    ['Authorization: Bearer\nCookie: sid=SECRET', ['SECRET'], 'Authorization: [hidden] Cookie: [hidden]'],
    ['Authorization: Bearer\ntoken: SECRET', ['SECRET'], 'Authorization: [hidden] token: [hidden]'],
    ['Authorization: Bearer\nHost: example.com', [], 'Authorization: [hidden] Host: example.com'],
    // Adjacent closing quote "", non-outer structural/numeric secrets, glued key separators, and multiline inter-field gaps.
    ['detail="password: token=" my secret""', ['my secret'], 'detail="password: [hidden]"'],
    ['detail="password: token=" my secret ""', ['my secret'], 'detail="password: [hidden]"'],
    ['detail="Bearer token=" my secret""', ['my secret'], 'detail="Bearer [hidden]"'],
    ['detail="Bearer id="k1", sig=" my secret""', ['k1', 'my secret'], 'detail="Bearer [hidden]"'],
    ['detail="Cookie: sid=" my secret""', ['my secret'], 'detail="Cookie: [hidden]"'],
    ['{"msg": "Error: unclosed \\" in payload; password: token=\\" my secret \\"x"}', ['my secret'], '{"msg": "Error: unclosed \\" in payload; password: [hidden]"}'],
    ['password: token=",123456"', ['123456'], 'password: [hidden]'],
    ['password: token="123456,"', ['123456'], 'password: [hidden]'],
    ['password: token=";123456"', ['123456'], 'password: [hidden]'],
    ['password: token="123,456"', ['123,456'], 'password: [hidden]'],
    ['password: token="123, 456"', ['123, 456'], 'password: [hidden]'],
    ['password: token="true,false"', ['true,false'], 'password: [hidden]'],
    ['Authorization: Bearer token=",123456"', ['123456'], 'Authorization: Bearer [hidden]'],
    ['password: token=":"SECRET"', ['SECRET'], 'password: [hidden]"'],
    ['Cookie: a=",123"; b=OTHER_SECRET', ['123', 'OTHER_SECRET'], 'Cookie: [hidden]'],
    ["password: token=', 123 rb' 'MY_SECRET'", ['123 rb'], "password: [hidden] 'MY_SECRET'"],
    ['password: token="MY_SECRET"/api_key="SECRET2"', ['MY_SECRET', 'SECRET2'], 'password: [hidden]/api_key="[hidden]"'],
    ['Bearer token="MY_SECRET"/api_key="SECRET2"', ['MY_SECRET', 'SECRET2'], 'Bearer [hidden]/api_key="[hidden]"'],
    ['password: token="MY_SECRET".password="SECRET2"', ['MY_SECRET', 'SECRET2'], 'password: [hidden].password="[hidden]"'],
    ['password: token="MY_SECRET"+secret="SECRET2"', ['MY_SECRET', 'SECRET2'], 'password: [hidden]+secret="[hidden]"'],
    ['Authorization: Bearer token="MY_SECRET";api_key="SECRET2"', ['MY_SECRET', 'SECRET2'], 'Authorization: Bearer [hidden];api_key="[hidden]"'],
    ['Authorization: Basic u="MY_SECRET";token="SECRET2"', ['MY_SECRET', 'SECRET2'], 'Authorization: Basic [hidden];token="[hidden]"'],
    ['Authorization: Bearer token="MY_SECRET"!api_key="SECRET2"', ['MY_SECRET', 'SECRET2'], 'Authorization: Bearer [hidden]!api_key="[hidden]"'],
    ['Authorization: Bearer token="MY_SECRET"@token="SECRET2"', ['MY_SECRET', 'SECRET2'], 'Authorization: Bearer [hidden]@token="[hidden]"'],
    ['error="line1\nBasic Ym9iOnNlY3JldDE=" next="hello"', ['Ym9iOnNlY3JldDE='], 'error="line1 Basic [hidden]" next="hello"'],
    ['...Basic Ym9iOnNlY3JldDE=" next="hello"', ['Ym9iOnNlY3JldDE='], '...Basic [hidden]" next="hello"'],
    // Multi-field JSON / double-escaped JSON / JSONL memoization boundaries, Cookie afterMasked + unclosed quotes, numeric/glued prose gaps, and quoted JSON keys.
    [JSON.stringify({ a: 'Bearer id="k1"', b: 'Bearer id="my id", sig="SUPER_SECRET_KEY"' }), ['k1', 'my id', 'SUPER_SECRET_KEY'], JSON.stringify({ a: 'Bearer [hidden]', b: 'Bearer [hidden]' })],
    [JSON.stringify({ a: 'password: token="ok" status=500', b: 'password: token="SUPER SECRET TOKEN"' }), ['SUPER SECRET TOKEN'], JSON.stringify({ a: 'password: [hidden] status=500', b: 'password: [hidden]' })],
    [JSON.stringify({ a: 'Bearer id="1", detail="unclosed', b: 'Bearer id="2", sig="SUPER_SECRET_TOKEN"' }), ['SUPER_SECRET_TOKEN'], JSON.stringify({ a: 'Bearer [hidden], detail="unclosed', b: 'Bearer [hidden]' })],
    [JSON.stringify({ a: 'password: msg="unclosed', b: 'password: token="my secret" status=500' }), ['my secret'], JSON.stringify({ a: 'password: [hidden]', b: 'password: [hidden] status=500' })],
    [JSON.stringify({ a: 'Bearer x="foo\\', b: 'Bearer id="2", sig="SUPER_SECRET_TOKEN"' }), ['SUPER_SECRET_TOKEN'], JSON.stringify({ a: 'Bearer [hidden]', b: 'Bearer [hidden]' })],
    [JSON.stringify({ body: JSON.stringify({ first: 'Bearer id="k1"', second: 'Bearer id="my id", sig="INNER_SIGNING_SECRET"' }) }), ['k1', 'my id', 'INNER_SIGNING_SECRET'], JSON.stringify({ body: JSON.stringify({ first: 'Bearer [hidden]', second: 'Bearer [hidden]' }) })],
    [`${JSON.stringify({ msg: 'Bearer id="k1"' })}\n${JSON.stringify({ msg: 'Bearer id="my id", sig="LINE2_SECRET_KEY"' })}`, ['k1', 'my id', 'LINE2_SECRET_KEY'], `${JSON.stringify({ msg: 'Bearer [hidden]' })} ${JSON.stringify({ msg: 'Bearer [hidden]' })}`],
    ['Cookie: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c; token=abc; JSESSIONID=TOP_SECRET_SESSION', ['TOP_SECRET_SESSION', 'SflKxw'], 'Cookie: [hidden]'],
    ["Cookie: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c; password=token=\" my secret \"x; a=\"unclosed; b=' 2'", ['my secret', 'SflKxw'], 'Cookie: [hidden]'],
    ['Authorization: Bearer token="MY_SECRET";foo=1;api_key="SECRET2"', ['MY_SECRET', 'SECRET2'], 'Authorization: Bearer [hidden];api_key="[hidden]"'],
    ['Authorization: Bearer token="MY_SECRET";status=500;api_key="SECRET2"', ['MY_SECRET', 'SECRET2'], 'Authorization: Bearer [hidden];status=500;api_key="[hidden]"'],
    ['detail="Bearer id="123, 456", sig="MY_SECRET""', ['123, 456', 'MY_SECRET'], 'detail="Bearer [hidden]"'],
    ['{"msg": "Error: unclosed \\" in payload; Bearer id=\\"123, 456\\", sig=\\"MY_SECRET\\""}', ['123, 456', 'MY_SECRET'], '{"msg": "Error: unclosed \\" in payload; Bearer [hidden]"}'],
    ['detail="password: token="123, 456""', ['123, 456'], 'detail="password: [hidden]"'],
    ['detail="Bearer id=" my secret "x, sig="TOP_SECRET""', ['my secret', 'TOP_SECRET'], 'detail="Bearer [hidden]"'],
    ['detail="password: token=" my secret "x"', ['my secret'], 'detail="password: [hidden]"'],
    ['token: Bearer "api_key": "SUPER_SECRET"', ['SUPER_SECRET'], 'token: [hidden] "api_key": "[hidden]"'],
    ['password: env: "api_key": "SUPER_SECRET"', ['SUPER_SECRET'], 'password: [hidden] "api_key": "[hidden]"'],
    ['Cookie: a=" SECRET1; b=" SECRET2', ['SECRET1', 'SECRET2'], 'Cookie: [hidden]'],
    ['Cookie: a=" SECRET1; b=" SECRET2; c=SECRET3', ['SECRET1', 'SECRET2', 'SECRET3'], 'Cookie: [hidden]'],
    ['{"msg": "Cookie: a=\\" SECRET1; b=\\" SECRET2"}', ['SECRET1', 'SECRET2'], '{"msg": "Cookie: [hidden]"}'],
    ['Authorization: Bearer\nHost: "example.com"', [], 'Authorization: [hidden] Host: "example.com"'],
    ['error: Bearer\ndetail="connection timed out"', [], 'error: Bearer detail="connection timed out"'],
    // Unclosed nested quotes before JSON keys, whitespace/punct trailing assignments, closing-punct secrets, glued `_`, enclosing unclosed whitespace, multiline/tab boundaries, quoted JSON keys, and header continuations.
    ['{"msg":"upstream failed: password: token=\\"UNCLOSED_SECRET {\\"api_key\\":\\"TOP_SECRET_2\\"}"}', ['UNCLOSED_SECRET', 'TOP_SECRET_2'], '{"msg":"upstream failed: password: [hidden] {\\"api_key\\":\\"[hidden]\\"}"}'],
    ['password: token="UNCLOSED_SECRET {"api_key": "TOP_SECRET_2"}"', ['UNCLOSED_SECRET', 'TOP_SECRET_2'], 'password: [hidden] {"api_key": "[hidden]"}"'],
    ['password: token="{"api_key": "TOP_SECRET_2"}"', ['TOP_SECRET_2'], 'password: [hidden]"{"api_key": "[hidden]"}"'],
    ['password: token="UNCLOSED_SECRET\n"api_key": "TOP_SECRET_2"', ['UNCLOSED_SECRET', 'TOP_SECRET_2'], 'password: [hidden] "api_key": "[hidden]"'],
    ['password: token="UNCLOSED_SECRET {"x-api-key": "TOP_SECRET_2"}"', ['UNCLOSED_SECRET', 'TOP_SECRET_2'], 'password: [hidden] {"x-api-key": "[hidden]"}"'],
    ['password: token=" SECRET_VALUE {"api_key": "TOP_SECRET_2"}"', ['SECRET_VALUE', 'TOP_SECRET_2'], 'password: [hidden] {"api_key": "[hidden]"}"'],
    ['password: token=" SECRET_VALUE, api_key=" API_SECRET"', ['SECRET_VALUE', 'API_SECRET'], 'password: [hidden], api_key="[hidden]"'],
    ['password: token=" SECRET_VALUE, api_key=",API_SECRET"', ['SECRET_VALUE', 'API_SECRET'], 'password: [hidden], api_key="[hidden]"'],
    ['{"msg": "password: token=\\" SECRET_VALUE, api_key=\\" API_SECRET\\""}', ['SECRET_VALUE', 'API_SECRET'], '{"msg": "password: [hidden], api_key=\\"[hidden]\\""}'],
    ['Bearer id="k1", sig=" UNCLOSED, api_key=" API_SECRET"', ['k1', 'UNCLOSED', 'API_SECRET'], 'Bearer [hidden]'],
    ['Cookie: a=" SECRET1; b=" SECRET2 PART2"', ['SECRET1', 'SECRET2', 'PART2'], 'Cookie: [hidden]'],
    ['Cookie: a=" SECRET1; b=" SECRET2 PART2"; c=SECRET3', ['SECRET1', 'SECRET2', 'PART2', 'SECRET3'], 'Cookie: [hidden]'],
    ['password: token="password=" status=500', ['password='], 'password: [hidden] status=500'],
    ['password: token="password=" msg="ok"', ['password='], 'password: [hidden] msg="ok"'],
    ['detail="password: token=", MY_SECRET""', ['MY_SECRET'], 'detail="password: [hidden]"'],
    ['detail="Bearer id="k1", sig=", MY_SECRET""', ['k1', 'MY_SECRET'], 'detail="Bearer [hidden]"'],
    ['{"msg": "Error: unclosed \\" in payload; password: token=\\", MY_SECRET\\""}', ['MY_SECRET'], '{"msg": "Error: unclosed \\" in payload; password: [hidden]"}'],
    ['detail="password: token=". MY_SECRET""', ['MY_SECRET'], 'detail="password: [hidden]"'],
    ['detail="password: token="! MY_SECRET""', ['MY_SECRET'], 'detail="password: [hidden]"'],
    ['password: token="MY_SECRET"_api_key="SEC2"', ['MY_SECRET', 'SEC2'], 'password: [hidden]'],
    ['Bearer token="MY_SECRET"_token="SEC2"', ['MY_SECRET', 'SEC2'], 'Bearer [hidden]'],
    ['Authorization: Bearer token="MY_SECRET"_api_key="SEC2"', ['MY_SECRET', 'SEC2'], 'Authorization: Bearer [hidden]'],
    ['password: token="MY_SECRET"_api_key="SEC2"_token="SEC3"', ['MY_SECRET', 'SEC2', 'SEC3'], 'password: [hidden]'],
    ['password: token="foo".MY_SECRET:', ['foo', 'MY_SECRET'], 'password: [hidden]:'],
    ['detail="Bearer id=" MY_SECRET', ['MY_SECRET'], 'detail="Bearer [hidden]'],
    ['Unexpected " in input; Bearer id=" MY_SECRET', ['MY_SECRET'], 'Unexpected " in input; Bearer [hidden]'],
    ['detail="password: token=" MY_SECRET', ['MY_SECRET'], 'detail="password: [hidden]'],
    ['detail="Bearer token=" MY_SECRET', ['MY_SECRET'], 'detail="Bearer [hidden]'],
    ['{"msg": "detail=\\"password: token=\\" MY_SECRET"}', ['MY_SECRET'], '{"msg": "detail=\\"password: [hidden]"}'],
    ['Failed "password: token=" status=500', [], 'Failed "password: [hidden]" status=500'],
    ['Failed "Basic Ym9iOnNlY3JldDE=" rejected with 401', ['Ym9iOnNlY3JldDE='], 'Failed "Basic [hidden]" rejected with 401'],
    ['Authorization: Bearer\nRetry-After: 5', [], 'Authorization: [hidden] Retry-After: 5'],
    ['Authorization: Bearer\ndetail="connection timed out"', [], 'Authorization: [hidden] detail="connection timed out"'],
    ['Authorization: Bearer \n SECRET', ['SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization:\nBearer "MY_SECRET"', ['MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer\nid="k1", sig="MY_SECRET"', ['k1', 'MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Bearer id="k1", detail="bad\nmsg", sig="SECRET"', ['k1', 'SECRET'], 'Bearer [hidden]'],
    ['Authorization: myRawSecret\nstatus=503, detail="upstream down"', ['myRawSecret'], 'Authorization: [hidden] status=503, detail="upstream down"'],
    ['password="unclosed\napi_key="SECRET"', ['SECRET'], 'password=[hidden] api_key="[hidden]"'],
    ['password="unclosed\n"api_key": "SECRET"', ['SECRET'], 'password=[hidden] "api_key": "[hidden]"'],
    ['foo password="UNCLOSED\nbar api_key="SECRET"', ['UNCLOSED', 'bar', 'SECRET'], 'foo password=[hidden] api_key="[hidden]"'],
    ['foo password="UNCLOSED\nbar "api_key": "SECRET"', ['UNCLOSED', 'bar', 'SECRET'], 'foo password=[hidden] "api_key": "[hidden]"'],
    ['Authorization: Bearer "UNCLOSED\nbar api_key="SECRET"', ['UNCLOSED', 'bar', 'SECRET'], 'Authorization: Bearer [hidden] api_key="[hidden]"'],
    ['https://example.com/?token="UNCLOSED\nbar api_key="SECRET"', ['UNCLOSED', 'bar', 'SECRET'], 'https://example.com/?token=[hidden] api_key="[hidden]"'],
    ['Authorization: Bearer "unclosed\napi_key="SECRET"', ['SECRET'], 'Authorization: Bearer [hidden] api_key="[hidden]"'],
    ['https://example.com/?token="unclosed\napi_key="SECRET"', ['SECRET'], 'https://example.com/?token=[hidden] api_key="[hidden]"'],
    ['password: "secret": "MYSEC"', ['MYSEC'], 'password: "secret": "[hidden]"'],
    ['password: "api_key": "MYSEC"', ['MYSEC'], 'password: "api_key": "[hidden]"'],
    ['Authorization: "secret": "MYSEC"', ['MYSEC'], 'Authorization: "secret": "[hidden]"'],
    ['{"msg": "password: \\"secret\\": \\"MYSEC\\""}', ['MYSEC'], '{"msg": "password: \\"secret\\": \\"[hidden]\\""}'],
    ['password: "my_pass": 401', ['my_pass'], 'password: "[hidden]": 401'],
    ['Bearer id="k1", detail="x", "sig"="MYSEC"', ['k1', 'MYSEC'], 'Bearer [hidden]'],
    ['Bearer "id"="k1", "sig"="MY_SECRET"', ['k1', 'MY_SECRET'], 'Bearer [hidden]'],
    ['Cookie: a="x"y"; b=SECRET', ['SECRET'], 'Cookie: [hidden]'],
    ['Cookie: a="x"y"; b="z"w"; c=SECRET3', ['SECRET3'], 'Cookie: [hidden]'],
    ['Authorization: Bearer [hidden], sig="MY_SECRET"', ['MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer [hidden], "sig"="MY_SECRET"', ['MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer [hidden], detail="Bad Gateway"', [], 'Authorization: Bearer [hidden], detail="Bad Gateway"'],
    ['Authorization: Bearer\tX-Api-Key: MYSEC', ['MYSEC'], 'Authorization: [hidden] X-Api-Key: [hidden]'],
    ['Authorization: Bearer\nBearer SECRET_TOKEN', ['SECRET_TOKEN'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer Bearer SECRET_TOKEN', ['SECRET_TOKEN'], 'Authorization: Bearer [hidden]'],
    ['Bearer error="invalid", sig="MY_SECRET"', ['invalid', 'MY_SECRET'], 'Bearer [hidden]'],
    ['Bearer detail="Bearer token=\\"SECRET\\""', ['SECRET'], 'Bearer detail="Bearer [hidden]"'],
    // P0/P1/P2 hardening: Base64-padded nested quotes, pre-redacted quoted tails, duplicate/meta Bearer/Basic tokens, trailing empty "", glued quoted keys, multiline partial continuations, and folded/triple-escaped/Cookie forms.
    [`Authorization: Bearer token="${'Ym9iOnNlY3JldDE='}" {"api_key": "${'SUPER_SECRET_KEY'}"}`, ['Ym9iOnNlY3JldDE=', 'SUPER_SECRET_KEY'], 'Authorization: Bearer [hidden] {"api_key": "[hidden]"}'],
    ['Authorization: Bearer id="Ym9iOnNlY3JldDE=", "api_key": "TOP_SECRET"', ['Ym9iOnNlY3JldDE=', 'TOP_SECRET'], 'Authorization: Bearer [hidden], "api_key": "[hidden]"'],
    [`password: token="${'Ym9iOnNlY3JldDE='}" failed with "api_key": "${'SUPER_SECRET_KEY'}"`, ['Ym9iOnNlY3JldDE=', 'SUPER_SECRET_KEY'], 'password: [hidden] failed with "api_key": "[hidden]"'],
    [JSON.stringify({ msg: `Authorization: Bearer token="${'Ym9iOnNlY3JldDE='}" failed with {"api_key": "${'SUPER_SECRET_KEY'}"}` }), ['Ym9iOnNlY3JldDE=', 'SUPER_SECRET_KEY'], JSON.stringify({ msg: 'Authorization: Bearer [hidden] failed with {"api_key": "[hidden]"}' })],
    [`password: token=" ${'Ym9iOnNlY3JldDE='}" failed with "Bad Gateway"`, ['Ym9iOnNlY3JldDE='], 'password: [hidden] failed with "Bad Gateway"'],
    [`password: token="${'Ym9iOnNlY3JldDE='}" failed with "Bad Gateway"`, ['Ym9iOnNlY3JldDE='], 'password: [hidden] failed with "Bad Gateway"'],
    [`password="${'AKIA'}IOSFODNN7EXAMPLE detail=MY_SECRET_TAIL"`, ['IOSFODNN7', 'MY_SECRET_TAIL'], 'password="[hidden]"'],
    ['cookie="eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature123456 status=TOP_SECRET_COOKIE"', ['signature123456', 'TOP_SECRET_COOKIE'], 'cookie="[hidden]"'],
    [`password="${'ghp_'}1234567890abcdef1234567890abcdef123456 region: MY_SECRET_TAIL"`, ['1234567890abcdef', 'MY_SECRET_TAIL'], 'password="[hidden]"'],
    [`password="${'AKIA'}IOSFODNN7EXAMPLE https://internal.corp/secret-path"`, ['IOSFODNN7', 'internal.corp', 'secret-path'], 'password="[hidden]"'],
    ['failed with Bearer Bearer MY_SUPER_SECRET_TOKEN', ['MY_SUPER_SECRET_TOKEN'], 'failed with Bearer Bearer [hidden]'],
    ['token: Bearer Bearer MY_SUPER_SECRET_TOKEN', ['MY_SUPER_SECRET_TOKEN'], 'token: Bearer [hidden] [hidden]'],
    ['detail="Bearer Bearer MY_SUPER_SECRET_TOKEN"', ['MY_SUPER_SECRET_TOKEN'], 'detail="Bearer Bearer [hidden]"'],
    ['failed with Bearer Basic dXNlcjpwYXNzMTIz', ['dXNlcjpwYXNzMTIz'], 'failed with Bearer Basic [hidden]'],
    ['Basic error:MY_SUPER_SECRET_PASS', ['MY_SUPER_SECRET_PASS'], 'Basic [hidden]'],
    ['Bearer error:MY_SUPER_SECRET_TOKEN', ['MY_SUPER_SECRET_TOKEN'], 'Bearer [hidden]'],
    ['Bearer status=MY_SUPER_SECRET_TOKEN', ['MY_SUPER_SECRET_TOKEN'], 'Bearer [hidden]'],
    ['Basic ok==', ['ok=='], 'Basic [hidden]'],
    ['error: Bearer\nBearer MY_SUPER_SECRET_TOKEN', ['MY_SUPER_SECRET_TOKEN'], 'error: Bearer Bearer [hidden]'],
    ['Basic Ym9iOnNlY3JldDE=:api_key="SECRET2"', ['Ym9iOnNlY3JldDE=', 'SECRET2'], 'Basic [hidden]:api_key="[hidden]"'],
    ['Basic Ym9iOnNlY3JldDE=: 401', ['Ym9iOnNlY3JldDE='], 'Basic [hidden]: 401'],
    ['password: token="SECRET1" status=500 host=api.example.com retry=3 msg=""', ['SECRET1'], 'password: [hidden] status=500 host=api.example.com retry=3 msg=""'],
    ['Bearer id="k1", detail=""', ['k1'], 'Bearer [hidden], detail=""'],
    ['Bearer id="k1" status=500 retry=3 error=""', ['k1'], 'Bearer [hidden] status=500 retry=3 error=""'],
    [JSON.stringify({ msg: 'password: token="SECRET1" status=500 detail=""' }), ['SECRET1'], JSON.stringify({ msg: 'password: [hidden] status=500 detail=""' })],
    ['password: token="SECRET1"x status=500 detail=""', ['SECRET1'], 'password: [hidden] status=500 detail=""'],
    ['password: token="MY_SECRET"_"api_key":"SEC2"', ['MY_SECRET', 'SEC2'], 'password: [hidden]'],
    ['password: token="MY_SECRET"_"api_key"="SEC2"', ['MY_SECRET', 'SEC2'], 'password: [hidden]'],
    ['password: token="MY_SECRET"_api_key="SEC2"_"token":"SEC3"', ['MY_SECRET', 'SEC2', 'SEC3'], 'password: [hidden]'],
    ['password: token="MY_SECRET"a"api_key":"SEC2"', ['MY_SECRET', 'SEC2'], 'password: [hidden]'],
    ['password: token="MY_SECRET"1"api_key":"SEC2"', ['MY_SECRET', 'SEC2'], 'password: [hidden]'],
    ['Authorization: Bearer "SECRET"_"api_key":"SEC2"', ['SECRET', 'SEC2'], 'Authorization: Bearer [hidden]'],
    ['password: token="MY_SECRET"/"api_key":"SEC2"', ['MY_SECRET', 'SEC2'], 'password: [hidden]/"api_key":"[hidden]"'],
    ['Authorization: Bearer "tok1\ntok2\nRetry-After: 5"', ['tok1', 'tok2'], 'Authorization: Bearer [hidden] Retry-After: 5"'],
    ['password="part1\npart2\nRetry-After: 5"', ['part1', 'part2'], 'password=[hidden] Retry-After: 5"'],
    ['password="part1\npart2\napi_key=SECRET"', ['part1', 'part2', 'SECRET'], 'password=[hidden] api_key=[hidden]"'],
    ['password="part1\npart2', ['part1', 'part2'], 'password=[hidden]'],
    ['password: token="part1\npart2\nRetry-After: 5"', ['part1', 'part2'], 'password: [hidden] Retry-After: 5"'],
    ['password: token="part1\npart2', ['part1', 'part2'], 'password: [hidden]'],
    ['https://example.com/?token="sec1\nsec2\nX-Test: 1"&ok=1', ['sec1', 'sec2'], 'https://example.com/?token=[hidden] X-Test: 1"&ok=1'],
    ['Cookie: a="val1\nval2\nRetry-After: 5"; b=SECRET', ['val1', 'val2', 'SECRET'], 'Cookie: [hidden]'],
    ['detail="Bearer id=k1, sig=\\"MY_SECRET_SIG\\""', ['k1', 'MY_SECRET_SIG'], 'detail="Bearer [hidden]"'],
    ['https://example.com/?x=Bearer+id=k1,+sig="MY_SECRET_SIG"&ok=1', ['k1', 'MY_SECRET_SIG'], 'https://example.com/?x=Bearer+[hidden]&ok=1'],
    ['Authorization: Bearer a=1, "sig"="MY_SECRET"', ['a=1', 'MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: myRawSecret\nfailed to connect to upstream', ['myRawSecret'], 'Authorization: [hidden] failed to connect to upstream'],
    ['password: env:\nupstream returned 503', ['env:'], 'password: [hidden] upstream returned 503'],
    ['{"msg": "Authorization: Bearer ", "next": "world"}', [], '{"msg": "Authorization: [hidden] ", "next": "world"}'],
    ['{"msg": "password: Bearer ", "next": "world"}', [], '{"msg": "password: [hidden] ", "next": "world"}'],
    ['{"msg": "token: Bearer ", "next": "world"}', [], '{"msg": "token: [hidden] ", "next": "world"}'],
    ['password: "api_key"="MY_SECRET"', ['MY_SECRET'], 'password: "api_key"="[hidden]"'],
    ['Authorization: "api_key"="MY_SECRET"', ['MY_SECRET'], 'Authorization: "api_key"="[hidden]"'],
    ['Bearer+%22id%22=%22k1%22,+%22sig%22=%22SECRET%22', ['k1', 'SECRET'], 'Bearer+[hidden]'],
    ['{"msg": "{\\"a\\": \\"{\\\\\\"b\\\\\\": \\\\\\"password: token=\\\\\\\\\\\\\\"my secret\\\\\\\\\\\\\\"\\\\\\"}\\"}"}', ['my secret'], '{"msg": "{\\"a\\": \\"{\\\\\\"b\\\\\\": \\\\\\"password: [hidden]\\\\\\"}\\"}"}'],
    ['Cookie: a=1; "b"="SECRET"; c=SECRET2', ['SECRET', 'SECRET2'], 'Cookie: [hidden]'],
    ['Cookie: "a"="SECRET1"; "b"="SECRET2"', ['SECRET1', 'SECRET2'], 'Cookie: [hidden]'],
    ['Set-Cookie: a="x"; Path=/; HttpOnly; b="SECRET"', ['SECRET'], 'Set-Cookie: [hidden]'],
    ['Authorization: Bearer [hidden]\nsig="MY_SECRET"', ['MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['token:\n  Bearer "SECRET"', ['SECRET'], 'token: Bearer [hidden]'],
    ['error: Bearer\nRetry-After: 5', [], 'error: Bearer Retry-After: 5'],
    ['Authorization: Bearer token = MY_SECRET_TOKEN', ['MY_SECRET_TOKEN'], 'Authorization: Bearer [hidden]'],
    ['Bearer password = MY_SECRET', ['MY_SECRET'], 'Bearer password = [hidden]'],
    ['Authorization: Bearer username = alice, response = "deadbeef"', ['alice', 'deadbeef'], 'Authorization: Bearer [hidden]'],
    ['detail="Bearer username = alice, response = \\"deadbeef\\""', ['alice', 'deadbeef'], 'detail="Bearer [hidden]"'],
    ['Authorization: Bearer username = alice', ['alice'], 'Authorization: Bearer [hidden]'],
    ['Bearer username = MY_SECRET', ['MY_SECRET'], 'Bearer [hidden]'],
    ['Bearer status = 500', [], 'Bearer status = 500'],
    ['Authorization: Bearer status = 500', [], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer mytok1234, token="SECRET1", sig="SECRET2"', ['mytok1234', 'SECRET1', 'SECRET2'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer [hidden], token="SEC1", sig="SEC2"', ['SEC1', 'SEC2'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer [hidden], api_key="x"', ['"x"'], 'Authorization: Bearer [hidden], api_key="[hidden]"'],
    ['Authorization: Bearer tok12345;MY_SECRET_PART2;api_key="SECRET3"', ['tok12345', 'MY_SECRET_PART2', 'SECRET3'], 'Authorization: Bearer [hidden];api_key="[hidden]"'],
    [`password: ${'ghp'}_1234567890abcdef|MY_SECRET_PART2|api_key="SECRET3"`, ['1234567890abcdef', 'MY_SECRET_PART2', 'SECRET3'], 'password: [hidden]|api_key="[hidden]"'],
    ['Authorization: Bearer tok12345;password=SECRET2;api_key="SECRET3"', ['tok12345', 'SECRET2', 'SECRET3'], 'Authorization: Bearer [hidden];password=[hidden];api_key="[hidden]"'],
    ['Authorization:\n  "MY_SECRET_TOKEN"', ['MY_SECRET_TOKEN'], 'Authorization: "[hidden]"'],
    ['Proxy-Authorization:\r\n  "Token MY_SECRET_TOKEN"', ['MY_SECRET_TOKEN'], 'Proxy-Authorization: "Token [hidden]"'],
    ["Authorization:\n  'MY_SECRET'", ['MY_SECRET'], "Authorization: '[hidden]'"],
    ['Authorization:\n  token="SEC1", sig="SEC2"', ['SEC1', 'SEC2'], 'Authorization: [hidden]'],
    ['Authorization: Bearer\n  token="SEC1", sig="SEC2"', ['SEC1', 'SEC2'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer\n  detail="ok", sig="SEC2"', ['SEC2'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Digest\n  detail="ok", response="deadbeef"', ['deadbeef'], 'Authorization: Digest [hidden]'],
    [JSON.stringify(JSON.stringify({ msg: 'token=\\"MY_SECRET\\"' })), ['MY_SECRET'], JSON.stringify(JSON.stringify({ msg: 'token=\\"[hidden]\\"' }))],
    [JSON.stringify(JSON.stringify({ msg: '\\"token\\":\\"MY_SECRET\\"' })), ['MY_SECRET'], JSON.stringify(JSON.stringify({ msg: '\\"token\\":\\"[hidden]\\"' }))],
    [JSON.stringify(JSON.stringify(JSON.stringify(JSON.stringify({ token: 'MY_SECRET' })))), ['MY_SECRET'], JSON.stringify(JSON.stringify(JSON.stringify(JSON.stringify({ token: '[hidden]' }))))],
    ['Authorization: Bearer id="k1",\n  token="SEC1", sig="SEC2"', ['k1', 'SEC1', 'SEC2'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer [hidden]\n  token="SEC1", sig="SEC2"', ['SEC1', 'SEC2'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer [hidden]\n  detail="ok", sig="SEC2"', ['SEC2'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer [hidden]\n  detail="ok"', [], 'Authorization: Bearer [hidden] detail="ok"'],
    ['Authorization: Bearer [hidden]\ntoken="SEC1"', ['SEC1'], 'Authorization: Bearer [hidden] token="[hidden]"'],
    ['Authorization: Digest username="alice",\nstatus=500, detail="Bad Gateway"', ['alice'], 'Authorization: Digest [hidden], status=500, detail="Bad Gateway"'],
    ['Authorization: Bearer id="k1",\nstatus=500, host="api.example.com"', ['k1'], 'Authorization: Bearer [hidden], status=500, host="api.example.com"'],
    ['Set-Cookie: sid=SECRET1; Expires=Wed, 21 Oct 2015 07:28:00 GMT; sid2=SECRET2', ['SECRET1', 'SECRET2'], 'Set-Cookie: [hidden]'],
    ['Set-Cookie: sid=SECRET1; Expires=Wed, 21 Oct 2015 07:28:00 GMT; HttpOnly; Path=/', ['SECRET1'], 'Set-Cookie: [hidden]; Expires=Wed, 21 Oct 2015 07:28:00 GMT; HttpOnly; Path=/'],
    ['Set-Cookie: sid=" SECRET1"; Expires=Wed, 21 Oct 2015 07:28:00 GMT; sid2=" SECRET2"', ['SECRET1', 'SECRET2'], 'Set-Cookie: [hidden]'],
    ['Set-Cookie: sid=SECRET1; Expires=Wed, 21 Oct 2015 07:28:00 GMT; Path=/; HttpOnly; Secure; SameSite=Strict; Priority=High; Domain=example.com; Max-Age=3600; sid2=SECRET2', ['SECRET1', 'SECRET2'], 'Set-Cookie: [hidden]'],
    ['SyntaxError: bad token="abc\n    at parseConfig (/app/config.js:10:5)\n    at main (/app/index.js:20:3)', ['abc'], 'SyntaxError: bad token=[hidden] at parseConfig (/app/config.js:10:5) at main (/app/index.js:20:3)'],
    ['GET /ws?token="unclosed failed\nretrying later', ['unclosed'], 'GET /ws?token=[hidden] failed retrying later'],
    ['Authorization: Bearer cred= k1, sig= MY_SECRET', ['k1', 'MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer username= alice', ['alice'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Basic realm= prod, response= MY_SECRET', ['prod', 'MY_SECRET'], 'Authorization: Basic [hidden]'],
    ['detail="Bearer cred= k1, sig= MY_SECRET"', ['k1', 'MY_SECRET'], 'detail="Bearer [hidden]"'],
    ['Bearer status= 500', [], 'Bearer status= 500'],
    ['Authorization: Bearer status= 500', [], 'Authorization: Bearer [hidden]'],
    [`password: ${'sk'}-1234567890abcdef123456;MY_SECRET2;api_key="SEC3"`, ['1234567890abcdef123456', 'MY_SECRET2', 'SEC3'], 'password: [hidden];api_key="[hidden]"'],
    ['password: RAWPASS;api_key="SEC3"', ['RAWPASS', 'SEC3'], 'password: [hidden];api_key="[hidden]"'],
    ['password: RAWPASS|api_key="SEC3"', ['RAWPASS', 'SEC3'], 'password: [hidden]|api_key="[hidden]"'],
    ['password: RAWPASS:api_key="SEC3"', ['RAWPASS', 'SEC3'], 'password: [hidden]:api_key="[hidden]"'],
    ['Authorization: Bearer tok1234:MY_SECRET2:api_key="SEC3"', ['tok1234', 'MY_SECRET2', 'SEC3'], 'Authorization: Bearer [hidden]:api_key="[hidden]"'],
    ['password: RAWPASS:"api_key":"SEC3"', ['RAWPASS', 'SEC3'], 'password: [hidden]:"api_key":"[hidden]"'],
    [`Authorization: Bearer ${'sk'}-1234567890abcdef123456, sig="MY_SECRET"`, ['1234567890abcdef123456', 'MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer "tok1234", sig="MY_SECRET"', ['tok1234', 'MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer [secret:foo], sig="MY_SECRET"', ['MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer [redacted:api_key], sig="MY_SECRET"', ['MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer myrawtoken, sig="MY_SECRET"', ['myrawtoken', 'MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer id="k1", detail="unclosed\nsig="MY_SECRET"', ['k1', 'MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Bearer id="k1", detail="unclosed\nsig="MY_SECRET"', ['k1', 'MY_SECRET'], 'Bearer [hidden]'],
    ['https://x/?authorization=Bearer\nX-Api-Key: MY_SECRET', ['MY_SECRET'], 'https://x/?authorization=[hidden] X-Api-Key: [hidden]'],
    ['https://x/?authorization=Bearer%20\nX-Api-Key: MY_SECRET', ['MY_SECRET'], 'https://x/?authorization=[hidden] X-Api-Key: [hidden]'],
    ['https://x/?authorization=Bearer+\nX-Api-Key: MY_SECRET', ['MY_SECRET'], 'https://x/?authorization=[hidden] X-Api-Key: [hidden]'],
    ['https://x/?token=\nX-Api-Key: MY_SECRET', ['MY_SECRET'], 'https://x/?token= X-Api-Key: [hidden]'],
    ['Cookie: "sid"=" SECRET1"; "csrf"=" SECRET2"', ['SECRET1', 'SECRET2'], 'Cookie: [hidden]'],
    ['Cookie: "sid"=",SECRET1"; b=SECRET2', ['SECRET1', 'SECRET2'], 'Cookie: [hidden]'],
    ['Set-Cookie: "__Host-sid"=" SECRET1"; Path=/; HttpOnly; "b"="SECRET2"', ['SECRET1', 'SECRET2'], 'Set-Cookie: [hidden]'],
    ['{"msg": "Cookie: \\"sid\\"=\\" SECRET1\\"; csrf=SECRET2"}', ['SECRET1', 'SECRET2'], '{"msg": "Cookie: [hidden]"}'],
    ["Cookie: 'sid'='SECRET1'; 'csrf'='SECRET2'", ['SECRET1', 'SECRET2'], 'Cookie: [hidden]'],
    ['{"msg": "Cookie: a=", "next": "world"}', [], '{"msg": "Cookie: [hidden]", "next": "world"}'],
    ['Set-Cookie: a=1;\nExpires=Wed, 21 Oct 2015 07:28:00 GMT; b=REAL_SECRET', ['REAL_SECRET'], 'Set-Cookie: [hidden]'],
    ['Cookie: a=1;\nb=REAL_SECRET', ['REAL_SECRET'], 'Cookie: [hidden]'],
    ['Cookie: a=1;\nHost: example.com', [], 'Cookie: [hidden]; Host: example.com'],
    ['Set-Cookie: a=1; Expires=Wed, 21 Oct 2015 07:28:00 GMT\nX-Api-Key: MY_SECRET; b=1', ['MY_SECRET'], 'Set-Cookie: [hidden]; Expires=Wed, 21 Oct 2015 07:28:00 GMT X-Api-Key: [hidden]; b=1'],
    ['a=1\ftoken=MY_SECRET', ['MY_SECRET'], 'a=1 token=[hidden]'],
    ['a=1\vtoken=MY_SECRET', ['MY_SECRET'], 'a=1 token=[hidden]'],
    [`Set-Cookie: a=1; ${'HttpOnly; '.repeat(25)}b=REAL_SECRET`, ['REAL_SECRET'], 'Set-Cookie: [hidden]'],
    [JSON.stringify(JSON.stringify(JSON.stringify(JSON.stringify({ msg: 'password: token="MY SECRET" status=500' })))), ['MY SECRET'], JSON.stringify(JSON.stringify(JSON.stringify(JSON.stringify({ msg: 'password: [hidden] status=500' }))))],
    [JSON.stringify(JSON.stringify(JSON.stringify(JSON.stringify(JSON.stringify({ token: 'MY_SECRET' }))))), ['MY_SECRET'], JSON.stringify(JSON.stringify(JSON.stringify(JSON.stringify(JSON.stringify({ token: '[hidden]' })))))],
    ['Authorization:\n"REAL_SECRET"', ['REAL_SECRET'], 'Authorization: "[hidden]"'],
    ['token:\n  REAL_SECRET', ['REAL_SECRET'], 'token: [hidden]'],
    ['password:\n  "REAL_SECRET"', ['REAL_SECRET'], 'password: "[hidden]"'],
    ['Authorization: MyScheme\n  REAL_SECRET', ['REAL_SECRET'], 'Authorization: [hidden]'],
    ['non-credential detail="foo" and status=500', [], 'non-credential detail="foo" and status=500'],
    // Round-7 P1/P2 hardening: iterative glued chains, Digest/Bearer newline continuations, token=[hidden]; O(N), quoted/multiline Set-Cookie & Cookie, line-2 collision cut, and %0A/%09 Bearer query breaks.
    ['password: a=" "_k=a=" "_k=SUPER_SECRET_3', ['SUPER_SECRET_3'], 'password: [hidden]'],
    ['Bearer a=" "_k=a=" "_k=SUPER_SECRET_3', ['SUPER_SECRET_3'], 'Bearer [hidden]'],
    [`${'token=[hidden];'.repeat(5)}token=SEC`, ['SEC'], `${'token=[hidden];'.repeat(5)}token=[hidden]`],
    [`Authorization: Digest username="a"\n response="${'MY_SUPER_SECRET_9999'}"`, ['MY_SUPER_SECRET_9999'], 'Authorization: Digest [hidden]'],
    [`Authorization: Digest username="a"\r\n\tresponse="${'MY_SUPER_SECRET_9999'}"`, ['MY_SUPER_SECRET_9999'], 'Authorization: Digest [hidden]'],
    ['Authorization: Digest username="a"\nstatus=500\ndetail="Bad Gateway"', [], 'Authorization: Digest [hidden] status=500 detail="Bad Gateway"'],
    ['Authorization: Bearer\n  detail="x"\n  sig="SEC2"', ['SEC2'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer\n  detail="x"\n  status=500\n  sig="SEC2"', ['SEC2'], 'Authorization: Bearer [hidden]'],
    ['Authorization:\n  detail="x"\n  sig="SEC2"', ['SEC2'], 'Authorization: [hidden]'],
    ['Authorization: Bearer\nstatus=500\ndetail="Bad Gateway"', [], 'Authorization: [hidden] status=500 detail="Bad Gateway"'],
    ['Authorization: Bearer\n  detail="Bad Gateway"', [], 'Authorization: [hidden] detail="Bad Gateway"'],
    ['Authorization: Bearer\n  detail="x"\nX-Api-Key: SEC3', ['SEC3'], 'Authorization: [hidden] detail="x" X-Api-Key: [hidden]'],
    ['Set-Cookie: a=SEC1; Expires="Wed, 21 Oct 2015 07:28:00 GMT"; b=SEC2', ['SEC1', 'SEC2'], 'Set-Cookie: [hidden]'],
    ['{"msg":"Set-Cookie: sid=SEC1; Expires=\\"Wed, 21 Oct 2015 07:28:00 GMT\\"; sid2=SEC2"}', ['SEC1', 'SEC2'], '{"msg":"Set-Cookie: [hidden]"}'],
    ['Set-Cookie: a=SEC1; Expires=Wed, 21 Oct 2015\n07:28:00 GMT; b=SEC2', ['SEC1', 'SEC2'], 'Set-Cookie: [hidden]'],
    ['Set-Cookie: a=SEC1; Expires="Wed, 21 Oct 2015 07:28:00 GMT"; HttpOnly; Path=/', ['SEC1'], 'Set-Cookie: [hidden]; Expires="Wed, 21 Oct 2015 07:28:00 GMT"; HttpOnly; Path=/'],
    ['Set-Cookie: a=SEC1; Path=/\n; b=SEC2', ['SEC1', 'SEC2'], 'Set-Cookie: [hidden]'],
    ['Set-Cookie: a=SEC1; Path=/; HttpOnly\n; b=SEC2', ['SEC1', 'SEC2'], 'Set-Cookie: [hidden]'],
    ['Cookie: a="line1\nline2\nstatus=500\nline3"; b=SEC2', ['line1', 'SEC2'], 'Cookie: [hidden]'],
    ['Cookie: a="line1\nline2\nRetry-After: 5\n"; b=SEC2', ['line1', 'SEC2'], 'Cookie: [hidden]'],
    ['Cookie: a="x"\n; b=SEC2', ['SEC2'], 'Cookie: [hidden]'],
    ['Set-Cookie: a=SEC1; Expires=Wed, 21 Oct 2015\nX-Api-Key: MY_SECRET; b=1', ['SEC1', 'MY_SECRET'], 'Set-Cookie: [hidden]; Expires=Wed, 21 Oct 2015 X-Api-Key: [hidden]; b=1'],
    ['token="SEC1\nSEC2 password="SEC3"', ['SEC1', 'SEC2', 'SEC3'], 'token=[hidden] password="[hidden]"'],
    ['token="SEC1\nline2 password="SEC3"', ['SEC1', 'line2', 'SEC3'], 'token=[hidden] password="[hidden]"'],
    ['token="SEC1\nSEC2, password="SEC3"', ['SEC1', 'SEC2', 'SEC3'], 'token=[hidden], password="[hidden]"'],
    ['token="SEC1\nSEC2 "api_key": "SEC3"', ['SEC1', 'SEC2', 'SEC3'], 'token=[hidden] "api_key": "[hidden]"'],
    ['token="SEC1\nline2\nSEC3 password="SEC4"', ['SEC1', 'line2', 'SEC3', 'SEC4'], 'token=[hidden] password="[hidden]"'],
    ['https://example.com/?x=Bearer%20id%3D%22k1%22%0Asig%3D%22MY_SECRET%22&ok=1', ['k1', 'MY_SECRET'], 'https://example.com/?x=Bearer%20[hidden]&ok=1'],
    ['https://example.com/?x=Bearer%20id%3D%22k1%22%09sig%3D%22MY_SECRET%22&ok=1', ['k1', 'MY_SECRET'], 'https://example.com/?x=Bearer%20[hidden]&ok=1'],
    ['https://example.com/?x=Bearer%20id%3D%22k1%22%0D%0Asig%3D%22MY_SECRET%22&ok=1', ['k1', 'MY_SECRET'], 'https://example.com/?x=Bearer%20[hidden]&ok=1'],
    ['https://example.com/?x=Bearer%20id%3D%22k1%22%0Adetail%3D%22ok%22%0Asig%3D%22MY_SECRET%22&ok=1', ['k1', 'MY_SECRET'], 'https://example.com/?x=Bearer%20[hidden]&ok=1'],
    ['https://example.com/?x=Bearer%20id%3D%22k1%22%0Astatus%3D500&ok=1', ['k1'], 'https://example.com/?x=Bearer%20[hidden]%0Astatus%3D500&ok=1'],
    ['https://example.com/?x=Bearer+id=%22k1%22%0Asig=%22MY_SECRET%22&ok=1', ['k1', 'MY_SECRET'], 'https://example.com/?x=Bearer+[hidden]&ok=1'],
    // Round-8 P1/P2 hardening: semicolon-free Cookie Expires O(N) + quoted-attr leak guard, encoded query / query auth next-header boundaries, glued `_`/digit/`[hidden]` assignments (tight & spaced) + Bearer/Basic parity, and folded multiline JSON/prose boundaries.
    ['Cookie: Path=/ a="b; Cookie=Secure; sid=MY_SECRET"', ['MY_SECRET'], 'Cookie: [hidden] a="b; Cookie=[hidden]"'],
    ['Cookie: Secure; Expires=Wed\nfoo a="b; Cookie=Secure; sid=MY_SECRET"', ['MY_SECRET'], 'Cookie: [hidden]; Expires=Wed foo a="b; Cookie=[hidden]"'],
    ['Cookie: Expires=Wed a="b; Cookie=Expires=Thu; sid=MY_SECRET"', ['MY_SECRET'], 'Cookie: [hidden] a="b; Cookie=[hidden]"'],
    ['Cookie: Path="/a;b"; sid=MY_SECRET', ['MY_SECRET'], 'Cookie: [hidden]'],
    ['next=https%3A%2F%2Fx%2F%3Ftoken%3D\nX-Api-Key: MY_SECRET', ['MY_SECRET'], 'next=https%3A%2F%2Fx%2F%3Ftoken%3D X-Api-Key: [hidden]'],
    ['next=https%3A%2F%2Fx%2F%3Ftoken%3D%0AX-Api-Key: MY_SECRET', ['MY_SECRET'], 'next=https%3A%2F%2Fx%2F%3Ftoken%3D%0AX-Api-Key: [hidden]'],
    ['next=https%3A%2F%2Fx%2F%3Ftoken%3D%20X-Api-Key: MY_SECRET', ['MY_SECRET'], 'next=https%3A%2F%2Fx%2F%3Ftoken%3D%20X-Api-Key: [hidden]'],
    ['next=https%3A%2F%2Fx%2F%3Ftoken%3D+X-Api-Key: MY_SECRET', ['MY_SECRET'], 'next=https%3A%2F%2Fx%2F%3Ftoken%3D+X-Api-Key: [hidden]'],
    ['next=https%3A%2F%2Fx%2F%3Ftoken%3Dabc+X-Api-Key: MY_SECRET', ['abc', 'MY_SECRET'], 'next=https%3A%2F%2Fx%2F%3Ftoken%3D[hidden]+X-Api-Key: [hidden]'],
    ['https://x/?authorization=Bearer X-Api-Key: MY_SECRET', ['MY_SECRET'], 'https://x/?authorization=[hidden] X-Api-Key: [hidden]'],
    ['https://x/?authorization=Bearer%20X-Api-Key: MY_SECRET', ['MY_SECRET'], 'https://x/?authorization=[hidden]%20X-Api-Key: [hidden]'],
    ['https://x/?authorization=Bearer+Cookie: sid=MY_SECRET', ['MY_SECRET'], 'https://x/?authorization=[hidden]+Cookie: [hidden]'],
    ['https://x/?authorization=Bearer\tX-Api-Key: MY_SECRET', ['MY_SECRET'], 'https://x/?authorization=[hidden] X-Api-Key: [hidden]'],
    [`password: ${'ghp'}_${'12345678901234567890'}_api_key="SEC3"`, ['SEC3'], 'password: [hidden]'],
    [`password: ${'xoxb'}-1234-abcdefgh_api_key="SEC3"`, ['SEC3'], 'password: [hidden]'],
    ['password: [hidden]_api_key="SEC3"', ['SEC3'], 'password: [hidden]'],
    ['password: 123456_api_key="SEC3"', ['SEC3'], 'password: [hidden]'],
    ['Authorization: Bearer 123456_api_key="SEC3"', ['SEC3'], 'Authorization: Bearer [hidden]'],
    [`Authorization: Bearer ${'ghp'}_${'12345678901234567890'}_api_key="SEC3"`, ['SEC3'], 'Authorization: Bearer [hidden]'],
    ['password: [hidden]_api_key = "SEC3"', ['SEC3'], 'password: [hidden]'],
    ['password: 123456_api_key = "SEC3"', ['SEC3'], 'password: [hidden]'],
    ['password: [hidden]_api_key: "SEC3"', ['SEC3'], 'password: [hidden]'],
    ['password: [hidden]_api_key = SEC3', ['SEC3'], 'password: [hidden]'],
    ['password: [hidden]_api_key: SEC3', ['SEC3'], 'password: [hidden]'],
    ['Authorization: Bearer 123456_api_key = "SEC3"', ['SEC3'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer 123456_api_key: "SEC3"', ['SEC3'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer 123456_api_key = SEC3', ['SEC3'], 'Authorization: Bearer [hidden]'],
    [`Authorization: Bearer ${'ghp'}_${'12345678901234567890'}_api_key = "SEC3"`, ['SEC3'], 'Authorization: Bearer [hidden]'],
    ['password: foo|status="ok"', ['foo'], 'password: [hidden]|status="ok"'],
    ['password: foo|status = "ok"', ['foo'], 'password: [hidden]|status = "ok"'],
    ['missing token:\n"detail": "connection refused"', [], 'missing token: "detail": "connection refused"'],
    ['missing token:\n"api_key": "SEC3"', ['SEC3'], 'missing token: "api_key": "[hidden]"'],
    // Round-9 P1/P2 hardening: partial multiline quoted Cookie attr failRange isolation, strict OUTER_META_KEYS in isBenignAfterMaskedGap, and folded comma-led auth-param continuations.
    ['Cookie: a=1; HttpOnly; Path="x\nerr Cookie: b=2; HttpOnly; session=SUPERSECRET', ['SUPERSECRET'], 'Cookie: [hidden]; HttpOnly; Path="x err Cookie: [hidden]'],
    ['Set-Cookie: a=1; Secure; Path="x\nerr Set-Cookie: b=2; HttpOnly; sid=SUPERSECRET', ['SUPERSECRET'], 'Set-Cookie: [hidden]; Secure; Path="x err Set-Cookie: [hidden]'],
    ['Cookie: a=1; Expires="x\nerr Cookie: b=2; Expires=Thu; sid=SUPERSECRET', ['SUPERSECRET'], 'Cookie: [hidden]; Expires="x err Cookie: [hidden]'],
    ['Authorization: Bearer tok12345;sig=SUPERSECRET;api_key=SEC3', ['tok12345', 'SUPERSECRET', 'SEC3'], 'Authorization: Bearer [hidden];api_key=[hidden]'],
    [`password: ${'ghp'}_${'1234567890abcdef1234567890abcdef123456'};signature=SUPERSECRET;api_key=SEC3`, ['SUPERSECRET', 'SEC3'], 'password: [hidden];api_key=[hidden]'],
    ['Authorization: Digest username="alice"\n, response="MY_SECRET_HASH"', ['alice', 'MY_SECRET_HASH'], 'Authorization: Digest [hidden]'],
    ['Authorization: Bearer id="k1"\r\n  , sig="MY_SECRET"', ['k1', 'MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Bearer id="k1"\n, sig="MY_SECRET"', ['k1', 'MY_SECRET'], 'Bearer [hidden]'],
    ['Authorization: Bearer\n, sig="MY_SECRET"', ['MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer \n, id="k1", sig="MY_SECRET"', ['k1', 'MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer\n, detail="Bad Gateway"', [], 'Authorization: [hidden] , detail="Bad Gateway"'],
    ['https://example.com/?x=Bearer+id=%22k1%22%0A,+sig=%22MY_SECRET%22&ok=1', ['k1', 'MY_SECRET'], 'https://example.com/?x=Bearer+[hidden]&ok=1'],
    ['https://example.com/?authorization=Bearer%20id%3D%22k1%22%0A%2C%20sig%3D%22MY_SECRET%22&ok=1', ['k1', 'MY_SECRET'], 'https://example.com/?authorization=[hidden]&ok=1'],
    // Round-10 P1/P2 hardening: unclosed leading-space direct/JSON/Bearer/Digest/query quotes, unindented multiline non-Authorization parity, 4/5/6/9/11-backslash quote delimiters, and URL query leading-space quoted credentials.
    ['password: " SUPER_SECRET_123', ['SUPER_SECRET_123'], 'password: "[hidden]'],
    ['password=" MY_UNCLOSED_SEC', ['MY_UNCLOSED_SEC'], 'password="[hidden]'],
    ['{"msg": "password: \\" MY_UNCLOSED_SEC", "ok": 1}', ['MY_UNCLOSED_SEC'], '{"msg": "password: \\"[hidden]", "ok": 1}'],
    ['{"msg": "password: ", "safe": "ok"}', [], '{"msg": "password: ", "safe": "ok"}'],
    ['{"msg": "password: ", "api_key": "SECRET"}', ['SECRET'], '{"msg": "password: ", "api_key": "[hidden]"}'],
    ['{"msg": "password:\n", "ok": 1}', [], '{"msg": "password: ", "ok": 1}'],
    ['password: " api_key="SECRET1"', ['SECRET1'], 'password: " api_key="[hidden]"'],
    ['password: " MYSEC1 api_key="SECRET2"', ['MYSEC1', 'SECRET2'], 'password: [hidden] api_key="[hidden]"'],
    ['password: " "api_key": "SEC"', ['SEC'], 'password: " "api_key": "[hidden]"'],
    ['password: " \nSUPER_SECRET_123', ['SUPER_SECRET_123'], 'password: [hidden]'],
    ['Authorization: Bearer " MY_UNCLOSED_SEC', ['MY_UNCLOSED_SEC'], 'Authorization: Bearer [hidden]'],
    ['{"msg": "Authorization: Bearer \\" MY_UNCLOSED_SEC", "ok": 1}', ['MY_UNCLOSED_SEC'], '{"msg": "Authorization: Bearer [hidden]", "ok": 1}'],
    ['Unexpected " in input; Authorization: Bearer " MY_UNCLOSED_SEC', ['MY_UNCLOSED_SEC'], 'Unexpected " in input; Authorization: Bearer [hidden]'],
    ['Unexpected " in input; Authorization: Bearer " MY_SECRET"', ['MY_SECRET'], 'Unexpected " in input; Authorization: Bearer [hidden]'],
    ['Authorization: Digest username="alice", response=" MY_UNCLOSED_SEC', ['alice', 'MY_UNCLOSED_SEC'], 'Authorization: Digest [hidden]'],
    ['token: Bearer " MY_UNCLOSED_SEC', ['MY_UNCLOSED_SEC'], 'token: Bearer [hidden]'],
    ['password: env: " MY_UNCLOSED_SEC', ['MY_UNCLOSED_SEC'], 'password: [hidden]'],
    ['detail="password: " status=500', [], 'detail="password: " status=500'],
    ['Failed "password: " with error', [], 'Failed "password: " with error'],
    ['Failed "password: " Connection refused', [], 'Failed "password: " Connection refused'],
    ['Failed "Authorization: Bearer " with error', [], 'Failed "Authorization: [hidden] " with error'],
    ['Failed "Authorization: Bearer " with "error"', [], 'Failed "Authorization: [hidden] " with "error"'],
    ['detail="Authorization: Bearer " status=500', [], 'detail="Authorization: [hidden] " status=500'],
    ['password:\n"SUPER_SECRET_123"', ['SUPER_SECRET_123'], 'password: "[hidden]"'],
    ['password:\nSUPER_SECRET_123', ['SUPER_SECRET_123'], 'password: [hidden]'],
    ['token=\nSUPER_SECRET_123', ['SUPER_SECRET_123'], 'token= [hidden]'],
    ['token=\n"SUPER_SECRET_123"', ['SUPER_SECRET_123'], 'token= "[hidden]"'],
    ['password:\n" SUPER_SECRET_123', ['SUPER_SECRET_123'], 'password: "[hidden]'],
    ['Authorization:\nSUPER_SECRET_123', ['SUPER_SECRET_123'], 'Authorization: [hidden]'],
    ['token:\nBearer mysecret', ['mysecret'], 'token: Bearer [hidden]'],
    ['token=\\\\\\\\"SUPER_SECRET_123\\\\\\\\"', ['SUPER_SECRET_123'], 'token=\\\\\\\\"[hidden]\\\\\\\\"'],
    ['token=\\\\\\\\\\"SUPER_SECRET_123\\\\\\\\\\"', ['SUPER_SECRET_123'], 'token=\\\\\\\\\\"[hidden]\\\\\\\\\\"'],
    ['token=\\\\\\\\\\\\"SUPER_SECRET_123\\\\\\\\\\\\"', ['SUPER_SECRET_123'], 'token=\\\\\\\\\\\\"[hidden]\\\\\\\\\\\\"'],
    ['token=\\\\\\\\"SUPER_SECRET_123', ['SUPER_SECRET_123'], 'token=\\\\\\\\"[hidden]'],
    ['token=\\\\\\\\" SUPER_SECRET_123', ['SUPER_SECRET_123'], 'token=\\\\\\\\"[hidden]'],
    [JSON.stringify('token=\\\\"SUPER_SECRET_123\\\\"'), ['SUPER_SECRET_123'], JSON.stringify('token=\\\\"[hidden]\\\\"')],
    [JSON.stringify(JSON.stringify('token=\\\\"SUPER_SECRET_123\\\\"')), ['SUPER_SECRET_123'], JSON.stringify(JSON.stringify('token=\\\\"[hidden]\\\\"'))],
    [JSON.stringify('token=\\\\\\\\"SUPER_SECRET_123\\\\\\\\"'), ['SUPER_SECRET_123'], JSON.stringify('token=\\\\\\\\"[hidden]\\\\\\\\"')],
    ['{"msg": "token=\\\\\\\\", "ok": 1}', [], '{"msg": "token=[hidden]", "ok": 1}'],
    ['{"msg":"token=\\\\","a":"\\\\"}', [], '{"msg":"token=\\\\","a":"\\\\"}'],
    [JSON.stringify('{"msg":"token=\\\\","a":"\\\\"}'), [], JSON.stringify('{"msg":"token=\\\\","a":"\\\\"}')],
    ['password: token=\\\\\\\\"SUPER_SECRET_123\\\\\\\\"', ['SUPER_SECRET_123'], 'password: [hidden]'],
    ['Cookie: sid=\\\\\\\\"SUPER_SECRET_123\\\\\\\\"; b=SEC2', ['SUPER_SECRET_123', 'SEC2'], 'Cookie: [hidden]'],
    ['Authorization: Bearer \\\\\\\\"SUPER_SECRET_123\\\\\\\\"', ['SUPER_SECRET_123'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer id=\\\\\\\\"SUPER_SECRET_123\\\\\\\\"', ['SUPER_SECRET_123'], 'Authorization: Bearer [hidden]'],
    ['https://example.com/?token=" SECRET"&ok=1', ['SECRET'], 'https://example.com/?token=[hidden]&ok=1'],
    ['https://example.com/?token=" MY_UNCLOSED_SEC&ok=1', ['MY_UNCLOSED_SEC'], 'https://example.com/?token=[hidden]&ok=1'],
    ['https://example.com/?token=" MY_UNCLOSED_SEC', ['MY_UNCLOSED_SEC'], 'https://example.com/?token=[hidden]'],
    ['https://example.com/?authorization=Bearer " MY_UNCLOSED_SEC&ok=1', ['MY_UNCLOSED_SEC'], 'https://example.com/?authorization=[hidden]&ok=1'],
    ['https://example.com/?authorization=Digest username="alice", response=" MY_UNCLOSED_SEC&ok=1', ['alice', 'MY_UNCLOSED_SEC'], 'https://example.com/?authorization=[hidden]&ok=1'],
    ['https://example.com/?token=\\\\\\\\"SUPER_SECRET_123\\\\\\\\"&ok=1', ['SUPER_SECRET_123'], 'https://example.com/?token=[hidden]&ok=1'],
    ['https://example.com/?authorization=Bearer id=\\\\\\\\"SUPER_SECRET_123\\\\\\\\"&ok=1', ['SUPER_SECRET_123'], 'https://example.com/?authorization=[hidden]&ok=1'],
    ['next=https%3A%2F%2Fexample.com%3Ftoken%3D%22 SECRET%22%26ok%3D1', ['SECRET'], 'next=https%3A%2F%2Fexample.com%3Ftoken%3D[hidden]%26ok%3D1'],
    ['next=https%3A%2F%2Fexample.com%3Ftoken%3D%22%20SECRET%22%26ok%3D1', ['SECRET'], 'next=https%3A%2F%2Fexample.com%3Ftoken%3D[hidden]%26ok%3D1'],
    ['next=https%3A%2F%2Fexample.com%3Ftoken%3D%22 MY_UNCLOSED_SEC%26ok%3D1', ['MY_UNCLOSED_SEC'], 'next=https%3A%2F%2Fexample.com%3Ftoken%3D[hidden]%26ok%3D1'],
    ['next=https%3A%2F%2Fexample.com%3Ftoken%3D%22%20MY_UNCLOSED_SEC%26ok%3D1', ['MY_UNCLOSED_SEC'], 'next=https%3A%2F%2Fexample.com%3Ftoken%3D[hidden]%26ok%3D1'],
    ['{"url": "https://example.com/?token=", "ok": 1}', [], '{"url": "https://example.com/?token=", "ok": 1}'],
    ['{"url": "https://example.com/?token=\\" SECRET\\"", "ok": 1}', ['SECRET'], '{"url": "https://example.com/?token=[hidden]", "ok": 1}'],
    ['{"url": "https://example.com/?token=\\" MY_UNCLOSED_SEC", "ok": 1}', ['MY_UNCLOSED_SEC'], '{"url": "https://example.com/?token=[hidden]", "ok": 1}'],
    ['{"url": "https://example.com/?token=\\" MY_UNCLOSED_SEC&ok=1"}', ['MY_UNCLOSED_SEC'], '{"url": "https://example.com/?token=[hidden]&ok=1"}'],
    ['GET "https://example.com/?token=" 200 OK', [], 'GET "https://example.com/?token=" 200 OK'],
    ['Failed "https://example.com/?token=" with "error"', [], 'Failed "https://example.com/?token=" with "error"'],
    ['{"url": "https://example.com/?token=" , "ok": 1}', [], '{"url": "https://example.com/?token=" , "ok": 1}'],
    ['Unexpected " in log; https://example.com/?token=" SECRET"&ok=1', ['SECRET'], 'Unexpected " in log; https://example.com/?token=[hidden]&ok=1'],
    ['Unexpected " in log; https://example.com/?token=" MY_UNCLOSED_SEC&ok=1', ['MY_UNCLOSED_SEC'], 'Unexpected " in log; https://example.com/?token=[hidden]&ok=1'],
    // Round-11 P1/P2 hardening: hyphen-glued & non-keyValue params, query/nested multiline & %0A folding, arbitrary-backslash quoted keys/isQuotedJsonKey, empty-quote Cookie, hyphenated meta suffix, and Cookie partial O(N).
    ['password: token="SEC1"x-api_key="SEC2"', ['SEC1', 'SEC2'], 'password: [hidden]'],
    ['Authorization: Bearer token="SEC1"a-secret="SEC2"', ['SEC1', 'SEC2'], 'Authorization: Bearer [hidden]'],
    ['password: token="SEC1"-sig="SEC2"', ['SEC1', 'SEC2'], 'password: [hidden]'],
    ['password: token="SEC1"-status="ok"', ['SEC1'], 'password: [hidden]-status="ok"'],
    ['password: mypass-error="foo"', ['mypass', 'foo'], 'password: [hidden]'],
    ['next=https%3A%2F%2Fexample.com%3Ftoken%3D%22SEC1%0ASEC2%22%26ok%3D1', ['SEC1', 'SEC2'], 'next=https%3A%2F%2Fexample.com%3Ftoken%3D[hidden]%26ok%3D1'],
    ['next=https%3A%2F%2Fexample.com%3Ftoken%3D%22unclosed%0AX-Api-Key:%20SEC', ['unclosed', 'SEC'], 'next=https%3A%2F%2Fexample.com%3Ftoken%3D[hidden]%0AX-Api-Key:[hidden]'],
    ['next=https%3A%2F%2Fexample.com%3Ftoken%3D%22unclosed%0AX-Api-Key: SEC', ['unclosed', 'SEC'], 'next=https%3A%2F%2Fexample.com%3Ftoken%3D[hidden]%0AX-Api-Key: [hidden]'],
    ['https://example.com/?authorization=Bearer\nMY_SECRET_Q&ok=1', ['MY_SECRET_Q'], 'https://example.com/?authorization=[hidden]&ok=1'],
    ['next=https%3A%2F%2Fexample.com%3Fauthorization%3DBearer%0AMY_SECRET_Q%26ok%3D1', ['MY_SECRET_Q'], 'next=https%3A%2F%2Fexample.com%3Fauthorization%3D[hidden]%26ok%3D1'],
    ['https://x.test/?authorization=Bearer+id="k1",\n+sig="SECRET"&ok=1', ['k1', 'SECRET'], 'https://x.test/?authorization=[hidden]&ok=1'],
    ['https://x.test/?authorization=Bearer%20id="k1",\n%20sig="SECRET"&ok=1', ['k1', 'SECRET'], 'https://x.test/?authorization=[hidden]&ok=1'],
    ['password: token=\n"MY_SECRET_NL"', ['MY_SECRET_NL'], 'password: [hidden]'],
    ['password: token=\n"detail": "connection refused"', [], 'password: [hidden] "detail": "connection refused"'],
    ['password: \\\\\\\\"api_key\\\\\\\\": \\\\\\\\"MY_SECRET\\\\\\\\"', ['MY_SECRET'], 'password: \\\\\\\\"api_key\\\\\\\\": \\\\\\\\"[hidden]\\\\\\\\"'],
    ['Authorization: Bearer \\\\\\\\"id\\\\\\\\"=\\\\\\\\"k1\\\\\\\\", \\\\\\\\"sig\\\\\\\\"=\\\\\\\\"MY_SECRET\\\\\\\\"', ['k1', 'MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['\\\\\\\\"token\\\\\\\\": \\\\\\\\"MY_SECRET_4\\\\\\\\"', ['MY_SECRET_4'], '\\\\\\\\"token\\\\\\\\": \\\\\\\\"[hidden]\\\\\\\\"'],
    ['\\\\\\\\\\\\"token\\\\\\\\\\\\": \\\\\\\\\\\\"MY_SECRET_6\\\\\\\\\\\\"', ['MY_SECRET_6'], '\\\\\\\\\\\\"token\\\\\\\\\\\\": \\\\\\\\\\\\"[hidden]\\\\\\\\\\\\"'],
    ['{"Cookie": ""a"=SECRET_A; "b"=SECRET_B"}', ['SECRET_A', 'SECRET_B'], '{"Cookie": "[hidden]"}'],
    // Round-12 P1/P2 hardening: Cookie fail-range cache isolation, two-branch KEY_VALUE_CANDIDATE_RE + openQuote rewind, blank-line prose closed/unclosed quotes, encoded query `+` header & `%20Bearer%20`, top-level glued quoted assignments, unquoted values on quoted sensitive keys, mixed raw/`%3D` query credentials, and backslash-prefixed Cookie stray quotes.
    ['Set-Cookie: a=1; Expires="Wed; Set-Cookie: b=2; Expires=Thu; sid=MY_SECRET"; Path=/', ['MY_SECRET'], 'Set-Cookie: [hidden]; Expires="Wed; Set-Cookie: [hidden]"; Path=/'],
    ['Set-Cookie: a=1; HttpOnly; Path="x; Set-Cookie: b=2; HttpOnly; sid=MY_SECRET"; Secure', ['MY_SECRET'], 'Set-Cookie: [hidden]; HttpOnly; Path="x; Set-Cookie: [hidden]"; Secure'],
    ['Set-Cookie: a=1; Expires="Wed; Set-Cookie: b=2; Expires=Thu; sid=MY_SECRET"', ['MY_SECRET'], 'Set-Cookie: [hidden]; Expires="Wed; Set-Cookie: [hidden]"'],
    ['Set-Cookie: a=1; Expires=Wed; Path="a; Set-Cookie: b=2; Expires=Thu; sid=MY_SECRET"', ['MY_SECRET'], 'Set-Cookie: [hidden]; Expires=Wed; Path="a; Set-Cookie: [hidden]"'],
    ['{"msg": "Set-Cookie: a=1; Path=\\"x; Set-Cookie: b=2; HttpOnly; sid=MY_SECRET\\"; Secure"}', ['MY_SECRET'], '{"msg": "Set-Cookie: [hidden]; Secure"}'],
    ['foo\\\\"token":"MY_SECRET_123"', ['MY_SECRET_123'], 'foo\\\\"token":"[hidden]"'],
    ['foo\\\\\\"token\\":\\"MY_SECRET_123\\"', ['MY_SECRET_123'], 'foo\\\\\\"token\\":\\"[hidden]\\"'],
    ['{"error":"auth failed: \\"token\\":\\"TOPSECRET123\\"","ok":true}', ['TOPSECRET123'], '{"error":"auth failed: \\"token\\":\\"[hidden]\\"","ok":true}'],
    ['{"error":"auth failed: \\"token\\"=\\"TOPSECRET123\\""}', ['TOPSECRET123'], '{"error":"auth failed: \\"token\\"=\\"[hidden]\\""}'],
    ['{"error":"auth failed: \\\\\\"token\\\\\\":\\\\\\"TOPSECRET123\\\\\\""}', ['TOPSECRET123'], '{"error":"auth failed: \\\\\\"token\\\\\\":\\\\\\"[hidden]\\\\\\""}'],
    ['{"error":"auth failed: \\\\\\\\\\\\\\"token\\\\\\\\\\\\\\":\\\\\\\\\\\\\\"TOPSECRET123\\\\\\\\\\\\\\""}', ['TOPSECRET123'], '{"error":"auth failed: \\\\\\\\\\\\\\"token\\\\\\\\\\\\\\":\\\\\\\\\\\\\\"[hidden]\\\\\\\\\\\\\\""}'],
    ['{"error":"\\"token\\":\\"TOPSECRET123\\""}', ['TOPSECRET123'], '{"error":"\\"token\\":\\"[hidden]\\""}'],
    ['{"error":"auth failed: \\"token\\"=TOPSECRET123"}', ['TOPSECRET123'], '{"error":"auth failed: \\"token\\"=[hidden]"}'],
    ['foo\\"token":"MY_SECRET"', [], 'foo\\"token":"MY_SECRET"'],
    ['foo\\\\\\"token":"MY_SECRET"', [], 'foo\\\\\\"token":"MY_SECRET"'],
    [`${'\\\\'.repeat(500)}"token":"MY_SECRET"`, ['MY_SECRET'], `${'\\\\'.repeat(500)}"token":"[hidden]"`],
    ['token="\nthis is MY_SECRET_PART2"', ['MY_SECRET_PART2'], 'token="[hidden]"'],
    ['token="\nThis is MY_SECRET_PART2"', ['MY_SECRET_PART2'], 'token="[hidden]"'],
    ['token="   \nthis is MY_SECRET_PART2"', ['MY_SECRET_PART2'], 'token="[hidden]"'],
    ['password: token="\nthis is MY_SECRET_PART2"', ['MY_SECRET_PART2'], 'password: [hidden]'],
    ['{"msg":"token=\\"\nthis is MY_SECRET_PART2\\""}', ['MY_SECRET_PART2'], '{"msg":"token=\\"[hidden]\\""}'],
    ['https://x/%3Ftoken%3DTOPSECRET123+Authorization:%20Bearer%20REAL2', ['TOPSECRET123', 'REAL2'], 'https://x/%3Ftoken%3D[hidden]+Authorization:%20Bearer%20[hidden]'],
    ['https://x/%3Ftoken%3DTOPSECRET123+Authorization%3A%20Bearer%20REAL2', ['TOPSECRET123', 'REAL2'], 'https://x/%3Ftoken%3D[hidden]+Authorization%3A%20Bearer%20[hidden]'],
    ['https://x/%3Ftoken%3DTOPSECRET123+X-Api-Key:%20MY_SECRET', ['TOPSECRET123', 'MY_SECRET'], 'https://x/%3Ftoken%3D[hidden]+X-Api-Key:[hidden]'],
    ['https://x/%3Ftoken%3DTOPSECRET123+Authorization:%20Basic%20dXNlcjpwYXNz', ['TOPSECRET123', 'dXNlcjpwYXNz'], 'https://x/%3Ftoken%3D[hidden]+Authorization:%20Basic%20[hidden]'],
    ['https://x/%3Ftoken%3DTOPSECRET123+Cookie:%20sid=MY_SECRET', ['TOPSECRET123', 'MY_SECRET'], 'https://x/%3Ftoken%3D[hidden]+Cookie:[hidden]'],
    ['https://x/?token=TOPSECRET123%20Authorization:%20Bearer%20REAL2', ['TOPSECRET123', 'REAL2'], 'https://x/?token=[hidden]%20Authorization:%20Bearer%20[hidden]'],
    ['token="a"_password="TOPSECRET123"', ['TOPSECRET123'], 'token="[hidden]"_password="[hidden]"'],
    ['token="a"_api_key="SEC2"', ['SEC2'], 'token="[hidden]"_api_key="[hidden]"'],
    ['token="a"-api_key="SEC2"', ['SEC2'], 'token="[hidden]"-api_key="[hidden]"'],
    ['token="a"_"password"="TOPSECRET123"', ['TOPSECRET123'], 'token="[hidden]"_"password"="[hidden]"'],
    ['token="a"_status=500', [], 'token="[hidden]"_status=500'],
    ['token="a"_non-secret="ok"', [], 'token="[hidden]"_non-secret="ok"'],
    ['{"msg":"token=\\"a\\"_password=\\"TOPSECRET123\\""}', ['TOPSECRET123'], '{"msg":"token=\\"[hidden]\\"_password=\\"[hidden]\\""}'],
    ["token='a'_password='TOPSECRET123'", ['TOPSECRET123'], "token='[hidden]'_password='[hidden]'"],
    ['password: "api_key"=MY_SECRET', ['MY_SECRET'], 'password: "api_key"=[hidden]'],
    ['password: "secret": MY_SECRET', ['MY_SECRET'], 'password: "secret": [hidden]'],
    ['token="SEC1\nline2 "password"=MY_SECRET', ['SEC1', 'MY_SECRET'], 'token=[hidden] "password"=[hidden]'],
    ['token="SEC1\nline2 "api_key": MY_SECRET', ['SEC1', 'MY_SECRET'], 'token=[hidden] "api_key": [hidden]'],
    ['Authorization: Bearer "api_key"=MY_SECRET', ['MY_SECRET'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Bearer "api_key": MY_SECRET', ['MY_SECRET'], 'Authorization: [hidden] "api_key": [hidden]'],
    ['password: \\\\\\\\"api_key\\\\\\\\": MY_SECRET', ['MY_SECRET'], 'password: \\\\\\\\"api_key\\\\\\\\": [hidden]'],
    ['{"msg": "password: \\"api_key\\"=MY_SECRET"}', ['MY_SECRET'], '{"msg": "password: \\"api_key\\"=[hidden]"}'],
    ['https://x/?token%3DTOPSECRET123', ['TOPSECRET123'], 'https://x/?token%3D[hidden]'],
    ['https://x/?authorization%3DBearer%20TOPSECRET123', ['TOPSECRET123'], 'https://x/?authorization%3D[hidden]'],
    ['https://x/?token%3D%22TOPSECRET123%0APART2%22&ok=1', ['TOPSECRET123', 'PART2'], 'https://x/?token%3D[hidden]&ok=1'],
    ['https://x/?ok=1&token%3DTOPSECRET123&next=2', ['TOPSECRET123'], 'https://x/?ok=1&token%3D[hidden]&next=2'],
    ['https://x/?ok=1&amp;token%3DTOPSECRET123&amp;next=2', ['TOPSECRET123'], 'https://x/?ok=1&amp;token%3D[hidden]&amp;next=2'],
    ['https://x/?ok=1&amp%3Btoken%3DTOPSECRET123&next=2', ['TOPSECRET123'], 'https://x/?ok=1&amp%3Btoken%3D[hidden]&next=2'],
    ['https://x/#token%3DTOPSECRET123', ['TOPSECRET123'], 'https://x/#token%3D[hidden]'],
    ['https://x/?token=RAW_SECRET&api_key%3DENC_SECRET&next=2', ['RAW_SECRET', 'ENC_SECRET'], 'https://x/?token=[hidden]&api_key%3D[hidden]&next=2'],
    ['Cookie: a=\\x"TOPSECRET123"; b=SECRET2', ['TOPSECRET123', 'SECRET2'], 'Cookie: [hidden]'],
    ['Cookie: a=\\x"TOPSECRET123" ; b=SECRET2', ['TOPSECRET123', 'SECRET2'], 'Cookie: [hidden]'],
    ['Cookie: a=1", status=500', [], 'Cookie: [hidden]", status=500'],
    ['{"Cookie": "a=1; b=2"}', ['a=1', 'b=2'], '{"Cookie": "[hidden]"}'],
    ['{"msg": "Cookie: a=\\\\x\\"TOPSECRET123\\"; b=SECRET2"}', ['TOPSECRET123', 'SECRET2'], '{"msg": "Cookie: [hidden]"}'],
    ['Cookie: a=\\x"TOP1"y"TOP2"; b=SECRET2', ['TOP1', 'TOP2', 'SECRET2'], 'Cookie: [hidden]'],
    ['Cookie: a="x"', ['x'], 'Cookie: [hidden]'],
    ['{"msg": "Cookie: a=1\\"; \\"next\\": \\"ok\\""}', [], '{"msg": "Cookie: [hidden]\\"; \\"next\\": \\"ok\\""}'],
  ]

  for (const [input, forbidden, expected] of cases) {
    const out = sanitizeSocketDiagnosticText(input, 2048)
    for (const secret of forbidden) {
      assert.equal(out.includes(secret), false, `sanitizeSocketDiagnosticText nested case leaked ${secret}: ${out}`)
    }
    assert.equal(out, expected)
    assert.equal(sanitizeSocketDiagnosticText(out, 2048), expected)
  }
  assert.equal(sanitizeSocketDiagnosticText('missing password:\nconnection refused', 1024), 'missing password: connection refused')
  assert.equal(sanitizeSocketDiagnosticText('missing token:\n"my_field": "connection refused"', 1024), 'missing token: "my_field": "connection refused"')
  assert.equal(sanitizeSocketDiagnosticText('Error: missing password:\nConnection refused by upstream', 1024), 'Error: missing password: Connection refused by upstream')
  assert.equal(sanitizeSocketDiagnosticText('Error: expected Bearer\nConnection refused by upstream', 1024), 'Error: expected Bearer Connection refused by upstream')
  assert.equal(sanitizeSocketDiagnosticText('Authorization:\nconnection refused', 1024), 'Authorization: connection refused')
  assert.equal(sanitizeSocketDiagnosticText('Authorization:\nConnection refused by upstream', 1024), 'Authorization: Connection refused by upstream')
  assert.equal(sanitizeSocketDiagnosticText('password: " \nconnection refused', 1024), 'password: " connection refused')
  assert.equal(sanitizeSocketDiagnosticText('token="\nthis is normal log text', 1024), 'token=" this is normal log text')
  assert.equal(sanitizeSocketDiagnosticText('token="\nthis is normal log\nfoo="bar"', 1024), 'token=" this is normal log foo="bar"')
  assert.equal(sanitizeSocketDiagnosticText('token="\nThis is normal error text', 1024), 'token=" This is normal error text')
  assert.equal(sanitizeSocketDiagnosticText('token="\nthis is normal log\napi_key="MY_SECRET"', 1024), 'token=" this is normal log api_key="[hidden]"')
  assert.equal(sanitizeSocketDiagnosticText('password: token="\nthis is normal log text', 1024), 'password: [hidden]" this is normal log text')

  for (const tripleJson of [
    JSON.stringify(JSON.stringify({ msg: 'token=\\"MY_SECRET\\"' })),
    JSON.stringify(JSON.stringify({ msg: '\\"token\\":\\"MY_SECRET\\"' })),
  ]) {
    const cleaned = sanitizeSocketDiagnosticText(tripleJson, 1024)
    const parsed = JSON.parse(JSON.parse(cleaned)) as { msg: string }
    assert.equal(typeof parsed.msg, 'string')
    assert.equal(parsed.msg.includes('MY_SECRET'), false)
    assert.equal(parsed.msg.includes('[hidden]'), true)
  }

  const quadJson = JSON.stringify(JSON.stringify(JSON.stringify(JSON.stringify({ msg: 'password: token="MY SECRET" status=500' }))))
  assert.deepEqual(JSON.parse(JSON.parse(JSON.parse(JSON.parse(sanitizeSocketDiagnosticText(quadJson, 1024))))), { msg: 'password: [hidden] status=500' })
  const quintJson = JSON.stringify(JSON.stringify(JSON.stringify(JSON.stringify(JSON.stringify({ token: 'MY_SECRET' })))))
  assert.deepEqual(JSON.parse(JSON.parse(JSON.parse(JSON.parse(JSON.parse(sanitizeSocketDiagnosticText(quintJson, 1024)))))), { token: '[hidden]' })

  // Linear-time O(N) performance and ReDoS verification for quote tracker, JSON literal/prose/structural gaps, and Bearer metadata scanning.
  const started = performance.now()
  assert.equal(sanitizeSocketDiagnosticText(`password: token=",${'1'.repeat(60)}!"`, 1024), 'password: [hidden]')
  assert.equal(sanitizeSocketDiagnosticText(`Bearer a=",${'1'.repeat(60)}!"`, 1024), 'Bearer [hidden]')
  sanitizeSocketDiagnosticText(`"Bearer a=" ${','.repeat(40)}X" "y"`, 1024)
  sanitizeSocketDiagnosticText(`"Bearer a=" ${' '.repeat(50_000)}X" "y"`, 1024)
  sanitizeSocketDiagnosticText(`"Bearer a=" ${'a '.repeat(25_000)}X" "y"`, 1024)
  sanitizeSocketDiagnosticText(`password: a="${','.repeat(20_000)}X"`, 1024)
  sanitizeSocketDiagnosticText(`Bearer id="1", ${"detail=\"Bearer id='2', ".repeat(2_000)}`, 1024)
  sanitizeSocketDiagnosticText(`Bearer a="1", ${'detail="Bearer id=\\"2\\", '.repeat(2_000)}`, 1024)
  sanitizeSocketDiagnosticText(`{"a":"${'password: a=\\"1 '.repeat(2_000)}"}`, 1024)
  sanitizeSocketDiagnosticText(`Failed "Basic Ym9iOnNlY3JldDE=" ${'a '.repeat(40)}! "x"`, 1024)
  sanitizeSocketDiagnosticText(`Bearer id="k1", ${'detail="Bearer x", '.repeat(2_000)}`, 1024)
  sanitizeSocketDiagnosticText(`Bearer detail="Bearer detail=" `.repeat(2_000), 1024)
  sanitizeSocketDiagnosticText(`password: token="a"${'_api_key="b"'.repeat(5_000)}`, 1024)
  sanitizeSocketDiagnosticText(`Authorization: ${'Bearer '.repeat(5_000)}SECRET`, 1024)
  sanitizeSocketDiagnosticText(`${'a'.repeat(40_000)}${'Authorization: Bearer [hidden], api_key="x" '.repeat(2_000)}`, 1024)
  sanitizeSocketDiagnosticText(`failed with ${'Bearer '.repeat(5_000)}SECRET`, 1024)
  sanitizeSocketDiagnosticText(`Bearer id=k1, ${'detail="x", '.repeat(2_000)}`, 1024)
  sanitizeSocketDiagnosticText(`Bearer id="k1", ${'code=401, '.repeat(5_000)}`, 1024)
  sanitizeSocketDiagnosticText(`Set-Cookie: sid=SECRET1${'; Expires=Wed, 21 Oct 2015 07:28:00 GMT'.repeat(500)}; sid2=SECRET2`, 1024)
  assert.equal(sanitizeSocketDiagnosticText(`Set-Cookie: a=1; ${'HttpOnly; '.repeat(2_000)}b=REAL_SECRET`, 1024), 'Set-Cookie: [hidden]')
  sanitizeSocketDiagnosticText(`Set-Cookie: a=1; ${'HttpOnly; '.repeat(2_000)}`, 1024)
  sanitizeSocketDiagnosticText(`${'\\'.repeat(50_000)}"`, 1024)
  sanitizeSocketDiagnosticText(`${'\\'.repeat(50_000)}"token":"x"`, 1024)
  sanitizeSocketDiagnosticText(`token=${'\\'.repeat(50_000)}a`, 1024)
  sanitizeSocketDiagnosticText(`Bearer ${'a '.repeat(2_000)}= x`, 1024)
  sanitizeSocketDiagnosticText(`"Basic Ym9iOnNlY3JldDE=", `.repeat(5_000), 1024)
  sanitizeSocketDiagnosticText(`password: a="b" `.repeat(5_000), 1024)
  // O(1)-stack iterative glued Cookie / non-Cookie chains (must never throw RangeError)
  assert.equal(sanitizeSocketDiagnosticText(`Cookie: ${'a=" "_k='.repeat(2_000)}secret`, 1024), 'Cookie: [hidden]')
  assert.equal(sanitizeSocketDiagnosticText(`Cookie: ${'a=" "x"k"='.repeat(3_000)}secret`, 1024), 'Cookie: [hidden]')
  assert.equal(sanitizeSocketDiagnosticText(`password: ${'a=" "_k='.repeat(3_000)}secret`, 1024), 'password: [hidden]')
  // Linear O(N) scaling for repeated pre-redacted token=[hidden]; and multiline Cookie/Auth forms
  const tSemi1Start = performance.now()
  sanitizeSocketDiagnosticText(`${'token=[hidden];'.repeat(1_000)}token=SEC`, 1024)
  const tSemi1 = performance.now() - tSemi1Start
  const tSemi2Start = performance.now()
  const semiOut = sanitizeSocketDiagnosticText(`${'token=[hidden];'.repeat(2_000)}token=SEC`, 1024)
  const tSemi2 = performance.now() - tSemi2Start
  assert.equal(semiOut.includes('SEC'), false)
  assert.ok(tSemi2 < Math.max(80, tSemi1 * 5), `token=[hidden]; scaling must stay linear (n=1000: ${tSemi1.toFixed(1)}ms, n=2000: ${tSemi2.toFixed(1)}ms)`)
  sanitizeSocketDiagnosticText('token=[hidden]:'.repeat(2_000), 1024)
  sanitizeSocketDiagnosticText('Authorization: Bearer [hidden], '.repeat(2_000), 1024)
  sanitizeSocketDiagnosticText('token="token":'.repeat(2_000), 1024)
  sanitizeSocketDiagnosticText(`Cookie: ${'Expires=Wed, 21 Oct 2015; '.repeat(2_000)}`, 1024)
  sanitizeSocketDiagnosticText(`Cookie: a="x\n${'b="y\n'.repeat(2_000)}`, 1024)
  sanitizeSocketDiagnosticText(`Cookie: a="x\nstatus=500\n`.repeat(2_000), 1024)
  sanitizeSocketDiagnosticText(`Authorization: Bearer\n${'  detail="x"\n'.repeat(2_000)}`, 1024)
  sanitizeSocketDiagnosticText(`Set-Cookie: a=1; Path=/\n`.repeat(2_000), 1024)
  sanitizeSocketDiagnosticText('token=[hidden], token="a" '.repeat(2_000), 1024)
  // Linear O(N) scaling for semicolon-free Cookie Expires / quoted-attr / glued assignments
  const tCookieExp1Start = performance.now()
  sanitizeSocketDiagnosticText('Cookie=Expires=a '.repeat(2_000), 1024)
  const tCookieExp1 = performance.now() - tCookieExp1Start
  const tCookieExp2Start = performance.now()
  sanitizeSocketDiagnosticText('Cookie=Expires=a '.repeat(4_000), 1024)
  const tCookieExp2 = performance.now() - tCookieExp2Start
  assert.ok(tCookieExp2 < Math.max(80, tCookieExp1 * 5), `Cookie=Expires=a scaling must stay linear (n=2000: ${tCookieExp1.toFixed(1)}ms, n=4000: ${tCookieExp2.toFixed(1)}ms)`)
  sanitizeSocketDiagnosticText('x|Cookie: Expires=Wed\nfoo\n'.repeat(4_000), 1024)
  sanitizeSocketDiagnosticText('Cookie=Path=";" '.repeat(4_000), 1024)
  sanitizeSocketDiagnosticText('x|Cookie=Secure; Expires=a\nfoo\n'.repeat(4_000), 1024)
  sanitizeSocketDiagnosticText('Cookie=Expires=a Cookie=Path=/ '.repeat(4_000), 1024)
  sanitizeSocketDiagnosticText('password: 123456_api_key = "SEC3" '.repeat(2_000), 1024)
  sanitizeSocketDiagnosticText(`Cookie: a=1; ${'Expires="/a;b" '.repeat(2_000)}}`, 1024)
  sanitizeSocketDiagnosticText('token=\\\\\\\\"a '.repeat(2_000), 1024)
  sanitizeSocketDiagnosticText('token=\\\\\\\\\\"a '.repeat(2_000), 1024)
  sanitizeSocketDiagnosticText('token=\\\\\\\\\\\\"a '.repeat(2_000), 1024)
  assert.equal(sanitizeSocketDiagnosticText(`token=${'\\'.repeat(50_000)}"SUPER_SECRET`, 1024).includes('SUPER_SECRET'), false)
  sanitizeSocketDiagnosticText('https://x/?token=" a&'.repeat(2_000), 1024)
  sanitizeSocketDiagnosticText('next=https%3A%2F%2Fx%3Ftoken%3D%22 a%26'.repeat(2_000), 1024)
  sanitizeSocketDiagnosticText('password: " a '.repeat(2_000), 1024)
  sanitizeSocketDiagnosticText('{"msg": "password: \\" a", "b": 1} '.repeat(2_000), 1024)
  const tCookieJsonl1Start = performance.now()
  sanitizeSocketDiagnosticText('{"msg": "Cookie: a=\\"x\nRetry-After: 5"}\n'.repeat(500), 1024)
  const tCookieJsonl1 = performance.now() - tCookieJsonl1Start
  const tCookieJsonl2Start = performance.now()
  sanitizeSocketDiagnosticText('{"msg": "Cookie: a=\\"x\nRetry-After: 5"}\n'.repeat(1_000), 1024)
  const tCookieJsonl2 = performance.now() - tCookieJsonl2Start
  assert.ok(tCookieJsonl2 < Math.max(80, tCookieJsonl1 * 5), `JSONL partial Cookie scaling must stay linear (n=500: ${tCookieJsonl1.toFixed(1)}ms, n=1000: ${tCookieJsonl2.toFixed(1)}ms)`)
  sanitizeSocketDiagnosticText("err ' Cookie: a='x\nRetry-After: 5\n".repeat(2_000), 1024)
  // Round-12 O(N) scaling: quoted Cookie attr + trailing Path=/; chain, backslash runs, escaped JSON keys, blank-line prose, mixed query, glued top-level, stray Cookie quotes.
  const tTrail1Start = performance.now()
  sanitizeSocketDiagnosticText(`Set-Cookie: a=1; Expires="Wed; Set-Cookie: b=2; sid=SEC"; ${'Path=/; '.repeat(2_000)}Secure`, 40_000)
  const tTrail1 = performance.now() - tTrail1Start
  const tTrail2Start = performance.now()
  const trailOut = sanitizeSocketDiagnosticText(`Set-Cookie: a=1; Expires="Wed; Set-Cookie: b=2; sid=SEC"; ${'Path=/; '.repeat(4_000)}Secure`, 80_000)
  const tTrail2 = performance.now() - tTrail2Start
  assert.equal(trailOut.includes('SEC'), false)
  assert.ok(tTrail2 < Math.max(80, tTrail1 * 5), `Set-Cookie trailing Path=/; scaling must stay linear (n=2000: ${tTrail1.toFixed(1)}ms, n=4000: ${tTrail2.toFixed(1)}ms)`)
  sanitizeSocketDiagnosticText(`${'\\\\'.repeat(10_000)}x`, 1024)
  sanitizeSocketDiagnosticText('Cookie: a=1" ; '.repeat(4_000), 1024)
  sanitizeSocketDiagnosticText('{"error":"auth failed: \\"token\\":\\"SEC\\""} '.repeat(2_000), 1024)
  sanitizeSocketDiagnosticText('foo token="\nthis is normal log '.repeat(2_000), 1024)
  sanitizeSocketDiagnosticText('https://x/?ok=1&token%3DSEC&'.repeat(2_000), 1024)
  sanitizeSocketDiagnosticText(`token="a"${'_password="SEC"'.repeat(2_000)}`, 1024)
  const elapsed = performance.now() - started
  assert.ok(elapsed < 2500, `nested quoted assignment sanitizeSocketDiagnosticText must finish in linear time (<2500ms), took ${elapsed.toFixed(1)}ms`)
})
