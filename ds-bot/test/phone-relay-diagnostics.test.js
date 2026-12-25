import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { PROTOCOL_VERSION, clearRelayCapacityProbeCache, createControlFrame } from '../link.js'
import { install as installDiagnostics } from '../src/host/diagnostics.js'
import { install as installPhone, remoteState } from '../src/host/phone.js'

function fakeContext() {
  const cleanups = []
  return {
    logger: { warn() {} },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    async dispose() {
      for (const cleanup of cleanups.reverse()) await cleanup()
    },
  }
}

class MockSocket {
  constructor() {
    this.readyState = 0
    this.binaryType = 'arraybuffer'
    this.sent = []
    this.onopen = null
    this.onmessage = null
    this.onerror = null
    this.onclose = null
  }
  send(data) { this.sent.push(data) }
  close() { this.readyState = 3 }
}

function acceptHello(socket) {
  socket.readyState = 1
  socket.onopen?.()
  socket.onmessage?.({
    data: JSON.stringify(createControlFrame('hello.ack', {
      protocol: PROTOCOL_VERSION,
      serverVersion: '1',
      connectionSessionId: 'phone-diag',
      heartbeatIntervalMs: 30_000,
      maxControlFrameBytes: 65536,
      maxRelayFrameBytes: 1048576,
      capabilities: ['transport.relay'],
    })),
  })
}

async function waitFor(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

function makeHarness(t, phoneOpts = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-phone-diag-'))
  const ctx = fakeContext()
  const sockets = []
  let liveNotifications = 0
  const rt = {
    home,
    ctx,
    config: { diagnosticsFile: false },
    state: { bots: {}, rooms: {}, mainBotIds: [], revision: 1 },
    redactSecrets: text => text,
    load: async () => {},
    readOnly: () => undefined,
    feedTap: () => () => {},
    notifyLive: () => { liveNotifications += 1 },
  }
  installDiagnostics(rt)
  installPhone(rt, {
    fetchFn: async () => new Response('', { status: 404 }),
    relayRetryMs: [20, 40],
    relayDiagCooldownMs: 60_000,
    createSocketFn: () => {
      const s = new MockSocket()
      sockets.push(s)
      return s
    },
    ...phoneOpts,
  })
  rt.phoneServe(async () => ({ ok: true, value: null }))
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  return { rt, sockets, liveCount: () => liveNotifications }
}

test('phone relay socket onerror writes sanitized diagnostics to host report and phoneView, and strips diagnostic from remoteState', async (t) => {
  const { rt, sockets } = makeHarness(t)
  await rt.phoneEndpoint('phone-set', { mode: 'official', on: true })
  await waitFor(() => sockets.length === 1)

  const err = Object.assign(
    new Error('connect ECONNREFUSED 198.51.100.10:443 via https://proxyuser:fake-proxy-pass@proxy.example.test/?token=fake-secret-token'),
    { code: 'ECONNREFUSED', syscall: 'connect' },
  )
  sockets[0].onerror?.({ error: err })

  const view = rt.phoneView()
  assert.ok(view.error?.includes('ECONNREFUSED'), view.error)
  assert.equal(view.error?.includes('fake-proxy-pass'), false)
  assert.equal(view.error?.includes('fake-secret-token'), false)
  assert.equal(view.diagnostic?.kind, 'error')
  assert.equal(view.diagnostic?.code, 'ECONNREFUSED')
  assert.equal(view.diagnostic?.accepted, false)

  // Remote clients must never receive local transport diagnostic metadata.
  const remoteView = remoteState({ phone: view })
  assert.equal(Object.hasOwn(remoteView.phone, 'diagnostic'), false)

  const report = await rt.diagnostics.report()
  assert.equal(report.markdown.includes('No host errors recorded.'), false, report.markdown)
  assert.ok(report.markdown.includes('phone-relay'), report.markdown)
  assert.ok(report.markdown.includes('[ECONNREFUSED]'), report.markdown)
  assert.ok(report.markdown.includes('wss://relay.dsbot.app/v1/link'), report.markdown)
  assert.equal(report.markdown.includes('fake-proxy-pass'), false)
  assert.equal(report.markdown.includes('fake-secret-token'), false)
})

test('custom relay hostname is redacted in public host diagnostics while preserved in local phoneView', async (t) => {
  const { rt, sockets } = makeHarness(t)
  await rt.phoneEndpoint('phone-set', { server: 'wss://my-private-relay.corp.example/v1/link', on: true })
  await waitFor(() => sockets.length === 1)

  const err = Object.assign(
    new Error('getaddrinfo ENOTFOUND my-private-relay.corp.example'),
    { code: 'ENOTFOUND' },
  )
  sockets[0].onerror?.({ error: err })

  const view = rt.phoneView()
  assert.ok(view.error?.includes('my-private-relay.corp.example'), view.error)

  const report = await rt.diagnostics.report()
  assert.ok(report.markdown.includes('[ENOTFOUND]'), report.markdown)
  assert.ok(report.markdown.includes('custom relay (wss)'), report.markdown)
  assert.ok(report.markdown.includes('[custom-relay]'), report.markdown)
  assert.equal(report.markdown.includes('my-private-relay.corp.example'), false, 'private custom relay host must not leak into public diagnostics')
})

test('custom IPv6 literal relay address (unbracketed in OS errors) is redacted in public host diagnostics', async (t) => {
  const { rt, sockets } = makeHarness(t)
  await rt.phoneEndpoint('phone-set', { server: 'wss://[fd00:1234::5]:8443/v1/link', on: true })
  await waitFor(() => sockets.length === 1)

  const err = Object.assign(
    new Error('connect ECONNREFUSED fd00:1234::5:8443'),
    { code: 'ECONNREFUSED', syscall: 'connect' },
  )
  sockets[0].onerror?.({ error: err })

  const view = rt.phoneView()
  assert.ok(view.error?.includes('fd00:1234::5:8443'), view.error)

  const report = await rt.diagnostics.report()
  assert.ok(report.markdown.includes('[ECONNREFUSED]'), report.markdown)
  assert.ok(report.markdown.includes('custom relay (wss)'), report.markdown)
  assert.ok(report.markdown.includes('[custom-relay]'), report.markdown)
  assert.equal(report.markdown.includes('fd00:1234::5'), false, 'private IPv6 custom relay address must not leak into public diagnostics')
})

test('phone relay deduplicates identical failures during cooldown, logs changed errors, resets on online, and ignores clean close', async (t) => {
  const { rt, sockets } = makeHarness(t, { relayDiagCooldownMs: 60_000 })
  await rt.phoneEndpoint('phone-set', { mode: 'official', on: true })

  // Attempt 1 & 2: identical ECONNREFUSED within cooldown -> logged once.
  await waitFor(() => sockets.length === 1)
  sockets[0].onerror?.({ error: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), { code: 'ECONNREFUSED' }) })
  await waitFor(() => sockets.length === 2)
  sockets[1].onerror?.({ error: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), { code: 'ECONNREFUSED' }) })

  let entries = await rt.diagnostics.entries()
  assert.equal(entries.length, 1, 'identical repeated relay failure within cooldown must be deduplicated')
  assert.equal(entries[0].code, 'ECONNREFUSED')

  // Attempt 3: different close error (1008) -> logged immediately.
  await waitFor(() => sockets.length === 3)
  sockets[2].onclose?.({ code: 1008, reason: 'policy violation: Authorization: Bearer fake-bearer-tok', wasClean: true })

  entries = await rt.diagnostics.entries()
  assert.equal(entries.length, 2)
  assert.equal(entries[1].code, 'WS_CLOSE_1008')
  assert.equal(entries[1].closeCode, 1008)
  assert.equal(entries[1].closeReason, 'policy violation: Authorization: Bearer [hidden]')
  assert.equal(entries[1].text.includes('fake-bearer-tok'), false)

  // Attempt 4: comes online (clears error + resets dedup), then clean normal close (1000) -> no new error logged.
  await waitFor(() => sockets.length === 4)
  acceptHello(sockets[3])
  assert.equal(rt.phoneView().status, 'online')
  assert.equal(rt.phoneView().error, undefined)
  assert.equal(rt.phoneView().diagnostic, undefined)

  sockets[3].onclose?.({ code: 1000, reason: '', wasClean: true })
  entries = await rt.diagnostics.entries()
  assert.equal(entries.length, 2, 'clean close 1000 must not record a host error')
  assert.equal(rt.phoneView().error, undefined)

  // Attempt 5: same 1008 error after recovery -> dedup was reset, so it logs again immediately.
  await waitFor(() => sockets.length === 5)
  sockets[4].onclose?.({ code: 1008, reason: 'policy violation: Authorization: Bearer fake-bearer-tok', wasClean: true })
  entries = await rt.diagnostics.entries()
  assert.equal(entries.length, 3, 'returning online must reset relay diagnostic deduplication')
})

test('phone relay deduplicates alternating socket close and capacity probe diagnostics across retries', async (t) => {
  clearRelayCapacityProbeCache()
  const { rt, sockets } = makeHarness(t, {
    relayDiagCooldownMs: 60_000,
    fetchFn: async () => new Response(JSON.stringify({ capacityCode: 'SERVER_FULL' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  })
  await rt.phoneEndpoint('phone-set', { mode: 'official', on: true })

  // Retry 1: empty onerror + close 1006, then capacity probe discovers SERVER_FULL.
  await waitFor(() => sockets.length === 1)
  sockets[0].onerror?.({ message: '', error: new TypeError('') })
  sockets[0].onclose?.({ code: 1006, reason: '', wasClean: false })
  await waitFor(() => rt.phoneView().errorCode === 'SERVER_FULL')

  const entriesAfterFirst = await rt.diagnostics.entries()
  assert.equal(entriesAfterFirst.length, 2)
  assert.equal(entriesAfterFirst[0].code, 'WS_CLOSE_1006')
  assert.equal(entriesAfterFirst[1].code, 'SERVER_FULL')

  // Retry 2 within cooldown: alternating WS_CLOSE_1006 + SERVER_FULL must both stay suppressed.
  await waitFor(() => sockets.length === 2)
  sockets[1].onerror?.({ message: '', error: new TypeError('') })
  sockets[1].onclose?.({ code: 1006, reason: '', wasClean: false })
  await waitFor(() => rt.phoneView().status === 'offline' && rt.phoneView().errorCode === 'SERVER_FULL')

  const entriesAfterSecond = await rt.diagnostics.entries()
  assert.equal(entriesAfterSecond.length, 2, 'alternating WS_CLOSE_1006 and SERVER_FULL must remain deduplicated during cooldown')
})

test('short custom relay hostname does not corrupt prose while redacting custom host, full URL, and non-default path prefix', async (t) => {
  const { rt, sockets } = makeHarness(t, { relayDiagCooldownMs: 60_000 })
  await rt.phoneEndpoint('phone-set', { server: 'wss://server:8787/private-org/v1/link', on: true })

  // 1. Error echoing full custom URL + host:port + custom path prefix + ENOTFOUND single-label host.
  await waitFor(() => sockets.length === 1)
  const err = Object.assign(
    new Error(
      'Unexpected server response from wss://server:8787/private-org/v1/link '
      + '(connect ECONNREFUSED server:8787; GET /private-org/v1/auth-info; getaddrinfo ENOTFOUND server)',
    ),
    { code: 'ECONNREFUSED' },
  )
  sockets[0].onerror?.({ error: err })

  // Local phoneView preserves the full custom host and private path for local debugging.
  const view = rt.phoneView()
  assert.ok(view.error?.includes('The Server did not answer the connection'), view.error)
  assert.ok(view.error?.includes('wss://server:8787/private-org/v1/link'), view.error)

  // Public diagnostics report must preserve "The Server did not answer" and "Unexpected server response"
  // while redacting the custom URL, host:port, ENOTFOUND host, and non-default path prefix.
  const report = await rt.diagnostics.report()
  assert.ok(report.markdown.includes('The Server did not answer the connection'), report.markdown)
  assert.ok(report.markdown.includes('Unexpected server response from [custom-relay]'), report.markdown)
  assert.ok(report.markdown.includes('connect ECONNREFUSED [custom-relay]'), report.markdown)
  assert.ok(report.markdown.includes('GET [custom-relay]/v1/auth-info'), report.markdown)
  assert.ok(report.markdown.includes('getaddrinfo ENOTFOUND [custom-relay]'), report.markdown)
  assert.equal(report.markdown.includes('The [custom-relay] did not answer'), false, report.markdown)
  assert.equal(report.markdown.includes('server:8787'), false, report.markdown)
  assert.equal(report.markdown.includes('private-org'), false, report.markdown)

  // 2. Custom relay hostname echoed in a server error frame code is also redacted in public diagnostics.
  await rt.phoneEndpoint('phone-set', { server: 'wss://my-private-relay.corp.example/private-org/v1/link', on: true })
  await waitFor(() => sockets.length === 2)
  sockets[1].readyState = 1
  sockets[1].onopen?.()
  sockets[1].onmessage?.({
    data: JSON.stringify(createControlFrame('error', {
      code: 'my-private-relay.corp.example',
      message: 'rejected at /private-org/v1/link',
    })),
  })
  const report2 = await rt.diagnostics.report()
  assert.equal(report2.markdown.includes('my-private-relay.corp.example'), false, report2.markdown)
  assert.equal(report2.markdown.includes('private-org'), false, report2.markdown)
})

test('synchronous throw from createSocketFn surfaces sanitized diagnostics in phoneView and host report', async (t) => {
  let attempts = 0
  const { rt } = makeHarness(t, {
    relayRetryMs: [500, 1_000],
    createSocketFn: () => {
      attempts += 1
      throw Object.assign(
        new Error('Invalid proxy URL wss://user:fake-p@ssword@server:8787/private-org/v1/link?auth_token=fake-live-secret'),
        { code: 'ERR_INVALID_URL' },
      )
    },
  })

  await rt.phoneEndpoint('phone-set', { server: 'wss://server:8787/private-org/v1/link', on: true })
  await waitFor(() => attempts >= 1 && rt.phoneView().diagnostic !== undefined)

  const view = rt.phoneView()
  assert.equal(view.diagnostic?.kind, 'error')
  assert.equal(view.diagnostic?.code, 'ERR_INVALID_URL')
  assert.equal(view.diagnostic?.accepted, false)
  assert.ok(view.error?.includes('The Server did not answer the connection'), view.error)
  assert.ok(view.error?.includes('ERR_INVALID_URL'), view.error)
  assert.equal(view.error?.includes('fake-p@ssword'), false)
  assert.equal(view.error?.includes('ssword'), false)
  assert.equal(view.error?.includes('fake-live-secret'), false)

  const report = await rt.diagnostics.report()
  assert.ok(report.markdown.includes('[ERR_INVALID_URL]'), report.markdown)
  assert.ok(report.markdown.includes('The Server did not answer the connection'), report.markdown)
  assert.ok(report.markdown.includes('[custom-relay]'), report.markdown)
  assert.equal(report.markdown.includes('server:8787'), false, report.markdown)
  assert.equal(report.markdown.includes('private-org'), false, report.markdown)
  assert.equal(report.markdown.includes('fake-p@ssword'), false, report.markdown)
  assert.equal(report.markdown.includes('fake-live-secret'), false, report.markdown)
})
