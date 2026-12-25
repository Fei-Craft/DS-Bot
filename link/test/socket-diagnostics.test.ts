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

  // 1. Pre-open empty onerror + close 1006 triggers capacity probe -> updates errorCode, friendly error, and diagnostic.
  sockets[0]!.onerror?.({ message: '', error: new TypeError('') })
  sockets[0]!.onclose?.({ code: 1006, reason: '', wasClean: false })
  await waitFor(() => host.errorCode === 'SERVER_FULL')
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
