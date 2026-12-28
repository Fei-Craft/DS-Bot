import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { test } from 'node:test'
import {
  ClientChannelRegistry,
  isWsLinkDial,
  resolveOrderedChannels,
  type ChannelEndpointDescriptor,
  type ClientChannelDriver,
  type ClientPlatformHooks,
  type ClientTransportContext,
  type NetworkSnapshot,
} from '../src/channels.ts'
import {
  AggregateDialError,
  classifyDialError,
  dialWithFallback,
  prefilterChannel,
  resolveDialBudget,
  type DialAttemptEvent,
} from '../src/fallback-dialer.ts'
import { DirectHostLink } from '../src/direct-host.ts'
import { DeviceRegistry, pairingUri } from '../src/pairing.ts'
import { RelayTransport, probeRelayEndpoint } from '../src/relay-transport.ts'
import { deviceIdFor, generateKeyPair, randomToken } from '../src/keys.ts'
import { NoiseIkSession, createNoisePrologue } from '../src/noise.ts'
import type { SecureHandshakeTransport } from '../src/transport.ts'
import type { TransportStats } from '../src/frames.ts'
import { startRelayServer } from '../server/server.ts'

function makeIdentity() {
  const keys = generateKeyPair()
  return { deviceId: deviceIdFor(keys.publicKey), ...keys, accessToken: randomToken() }
}

function makeChannel(overrides: Partial<ChannelEndpointDescriptor> = {}): ChannelEndpointDescriptor {
  return {
    id: 'ch-1',
    type: 'builtin:official-relay',
    label: 'Official relay',
    priority: 10,
    enabled: true,
    driver: 'ws-link',
    scope: 'wan',
    dial: { driver: 'ws-link', url: 'wss://relay.dsbot.app/v1/link' },
    ...overrides,
  }
}

const WIFI_ONLINE: NetworkSnapshot = { known: true, online: true, hasWifi: true, hasEthernet: false, hasCellular: false, hasVpn: false }
const CELLULAR_ONLY: NetworkSnapshot = { known: true, online: true, hasWifi: false, hasEthernet: false, hasCellular: true, hasVpn: false }
const OFFLINE_NET: NetworkSnapshot = { known: true, online: false, hasWifi: false, hasEthernet: false, hasCellular: false, hasVpn: false }
const VPN_ONLINE: NetworkSnapshot = { known: true, online: true, hasWifi: false, hasEthernet: false, hasCellular: true, hasVpn: true }
const UNKNOWN_NET: NetworkSnapshot = { known: false, online: true, hasWifi: false, hasEthernet: false, hasCellular: false, hasVpn: false }

const ANDROID_PLATFORM: ClientPlatformHooks = { os: 'android' }

function makeWorkingLoopbackTransport(
  host: ReturnType<typeof makeIdentity>,
  clientIdentity: ReturnType<typeof makeIdentity>,
  options: {
    responderKeys?: ReturnType<typeof generateKeyPair>
    closeTracker?: () => void
    delayConnectMs?: number
    failConnectWith?: Error
  } = {},
): SecureHandshakeTransport {
  const connId = 'conn-loopback-1'
  const responderKeys = options.responderKeys ?? { publicKey: host.publicKey, privateKey: host.privateKey }
  const responderNoise = new NoiseIkSession({
    role: 'responder',
    localPrivateKey: responderKeys.privateKey,
    localPublicKey: responderKeys.publicKey,
    remotePublicKey: clientIdentity.publicKey,
    prologue: createNoisePrologue(connId, host.deviceId, clientIdentity.deviceId),
  })
  const msgHandlers = new Set<(data: Uint8Array) => void>()
  const hsHandlers = new Set<(step: number, data: Uint8Array) => void>()
  const closeHandlers = new Set<() => void>()
  let closed = false

  return {
    async connect(signal?: AbortSignal) {
      if (signal?.aborted) throw Object.assign(new Error('aborted'), { code: 'LINK_ABORTED' })
      if (options.delayConnectMs) {
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => {
            clearTimeout(timer)
            reject(Object.assign(new Error('aborted'), { code: 'LINK_ABORTED' }))
          }
          const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort)
            resolve()
          }, options.delayConnectMs)
          signal?.addEventListener('abort', onAbort, { once: true })
        })
      }
      if (options.failConnectWith !== undefined) throw options.failConnectWith
    },
    async send() {},
    onMessage(cb) { msgHandlers.add(cb); return () => msgHandlers.delete(cb) },
    onClose(cb) { closeHandlers.add(cb); return () => closeHandlers.delete(cb) },
    onHandshake(cb) { hsHandlers.add(cb); return () => hsHandlers.delete(cb) },
    connectionInfo: () => ({ connectionId: connId, localDeviceId: clientIdentity.deviceId, remoteDeviceId: host.deviceId }),
    async sendHandshake(step, data) {
      assert.equal(step, 1)
      let reply: Uint8Array
      if (options.responderKeys !== undefined) {
        // MITM responder cannot decrypt initiator's Noise_IK step 1 (encrypted with real host's static key),
        // so simulate an attacker sending a forged 64-byte step-2 reply (32B ephemeral + 16B tag + payload).
        const forged = new Uint8Array(64)
        forged.fill(0x42)
        reply = forged
      } else {
        responderNoise.readHandshake(data)
        reply = responderNoise.writeHandshake()
      }
      queueMicrotask(() => {
        if (closed) return
        for (const cb of hsHandlers) cb(2, reply)
      })
    },
    async close() {
      if (closed) return
      closed = true
      options.closeTracker?.()
      responderNoise.destroy()
      for (const cb of closeHandlers) cb()
    },
    getStats(): TransportStats {
      return { mode: closed ? 'Disconnected' : 'Direct', connected: !closed, bytesSent: 0, bytesReceived: 0 }
    },
  }
}

test('resolveDialBudget matches all 5 profiles from the design spec', () => {
  assert.equal(resolveDialBudget('pair').totalMs, 25_000)
  assert.equal(resolveDialBudget('foreground').totalMs, 22_000)
  assert.equal(resolveDialBudget('resume').totalMs, 6_000)
  assert.equal(resolveDialBudget('keepalive').totalMs, 24_000)
  assert.equal(resolveDialBudget('periodic-sync').totalMs, 14_000)
  assert.equal(resolveDialBudget('periodic-sync').perScopeMs.wan, 5_000)
  assert.equal(resolveDialBudget('resume').perScopeMs.lan, 1_500)
})

test('classifyDialError enforces all 5 error classes accurately', () => {
  for (const code of ['PEER_IDENTITY_MISMATCH', 'NOT_PAIRED', 'DEVICE_REVOKED', 'PAIRING_REJECTED']) {
    assert.deepEqual(classifyDialError(Object.assign(new Error(code), { code })), { action: 'TerminalAll', code })
  }
  assert.deepEqual(classifyDialError(Object.assign(new Error('x'), { code: 'LINK_ABORTED' })), { action: 'Aborted', code: 'LINK_ABORTED' })
  assert.deepEqual(classifyDialError(new Error('anything'), true), { action: 'Aborted', code: 'LINK_ABORTED' })
  for (const code of ['ACCOUNT_AUTH_REQUIRED', 'ACCOUNT_AUTH_EXPIRED', 'ACCOUNT_AUTH_INVALID']) {
    assert.deepEqual(classifyDialError(Object.assign(new Error(code), { code })), { action: 'AuthRequiredChannel', code })
  }
  for (const code of ['RATE_LIMITED', 'SERVER_FULL', 'HOST_BUSY', 'SLOW_CONSUMER']) {
    assert.deepEqual(classifyDialError(Object.assign(new Error(code), { code })), { action: 'RateLimitedChannel', code })
  }
  for (const code of [
    'HANDSHAKE_FAILED',
    'ANDROID_RELAY_TLS_REQUIRED',
    'UNSUPPORTED_PROTOCOL',
    'UNSUPPORTED_VERSION',
    'AUTH_INVALID',
    'HOST_OFFLINE',
    'SERVER_UNREACHABLE',
    'CONNECT_TIMEOUT',
    'HANDSHAKE_TIMEOUT',
  ]) {
    assert.deepEqual(classifyDialError(Object.assign(new Error(code), { code })), { action: 'SkipChannel', code })
  }
})

test('prefilterChannel enforces loopback never-skipped, cellular LAN skip, VPN short-probe, unknown fail-open, and Web rules', () => {
  const driver: ClientChannelDriver = {
    driverId: 'ws-link',
    supportedPlatforms: ['android', 'ios', 'web', 'node'],
    validateDescriptor: () => null,
    createTransport: () => { throw new Error('unused') },
  }
  const loopback = makeChannel({ id: 'adb', scope: 'loopback', dial: { driver: 'ws-link', url: 'ws://127.0.0.1:8789/v1/link' } })
  const lan = makeChannel({ id: 'lan', scope: 'lan', dial: { driver: 'ws-link', url: 'ws://192.168.1.42:8789/v1/link' } })
  const vpnSoft = makeChannel({ id: 'ts', scope: 'vpn', dial: { driver: 'ws-link', url: 'ws://100.64.1.2:8789/v1/link' } })
  const vpnStrict = makeChannel({ id: 'wg', scope: 'vpn', dial: { driver: 'ws-link', url: 'ws://100.64.1.2:8789/v1/link', requiresVpnInterface: true } })
  const wan = makeChannel({ id: 'relay', scope: 'wan', dial: { driver: 'ws-link', url: 'wss://relay.dsbot.app/v1/link' }, capabilities: { webRemote: true } })
  const wanNoWeb = makeChannel({ id: 'relay-noweb', scope: 'wan', dial: { driver: 'ws-link', url: 'wss://custom.example/v1/link' } })
  const wanCleartext = makeChannel({ id: 'relay-ws', scope: 'wan', dial: { driver: 'ws-link', url: 'ws://relay.example/v1/link' }, capabilities: { webRemote: true } })

  // Loopback is never skipped when offline or on pure cellular.
  assert.deepEqual(prefilterChannel(loopback, driver, OFFLINE_NET, ANDROID_PLATFORM), { eligible: true })
  assert.deepEqual(prefilterChannel(loopback, driver, CELLULAR_ONLY, ANDROID_PLATFORM), { eligible: true })

  // LAN skipped on pure cellular and offline, allowed on Wi-Fi and unknown network.
  assert.deepEqual(prefilterChannel(lan, driver, CELLULAR_ONLY, ANDROID_PLATFORM), { eligible: false, reasonCode: 'SKIP_NETWORK_SCOPE' })
  assert.deepEqual(prefilterChannel(lan, driver, OFFLINE_NET, ANDROID_PLATFORM), { eligible: false, reasonCode: 'NETWORK_OFFLINE' })
  assert.deepEqual(prefilterChannel(lan, driver, WIFI_ONLINE, ANDROID_PLATFORM), { eligible: true })
  assert.deepEqual(prefilterChannel(lan, driver, UNKNOWN_NET, ANDROID_PLATFORM), { eligible: true })

  // VPN: full budget when VPN is up; 1.5s short probe when VPN is down unless requiresVpnInterface on cellular.
  assert.deepEqual(prefilterChannel(vpnSoft, driver, VPN_ONLINE, ANDROID_PLATFORM), { eligible: true })
  assert.deepEqual(prefilterChannel(vpnSoft, driver, CELLULAR_ONLY, ANDROID_PLATFORM), { eligible: true, budgetCapMs: 1_500 })
  assert.deepEqual(prefilterChannel(vpnStrict, driver, CELLULAR_ONLY, ANDROID_PLATFORM), { eligible: false, reasonCode: 'SKIP_NETWORK_SCOPE' })
  assert.deepEqual(prefilterChannel(vpnStrict, driver, WIFI_ONLINE, ANDROID_PLATFORM), { eligible: true, budgetCapMs: 1_500 })

  // Web platform enforces webRemote capability and mixed-content protection (including whitespace-prefixed ws://).
  const webHttps: ClientPlatformHooks = { os: 'web', pageProtocol: 'https:', pageHostname: 'relay.dsbot.app' }
  const webHttpLocal: ClientPlatformHooks = { os: 'web', pageProtocol: 'http:', pageHostname: 'localhost' }
  const webHttpsLocal: ClientPlatformHooks = { os: 'web', pageProtocol: 'https:', pageHostname: 'localhost' }
  const webHttpLan: ClientPlatformHooks = { os: 'web', pageProtocol: 'http:', pageHostname: '192.168.1.10' }
  assert.deepEqual(prefilterChannel(wan, driver, WIFI_ONLINE, webHttps), { eligible: true })
  assert.deepEqual(prefilterChannel(wanNoWeb, driver, WIFI_ONLINE, webHttps), { eligible: false, reasonCode: 'WEB_REMOTE_UNSUPPORTED' })
  assert.deepEqual(prefilterChannel(wanCleartext, driver, WIFI_ONLINE, webHttps), { eligible: false, reasonCode: 'WEB_REMOTE_UNSUPPORTED' })
  assert.deepEqual(
    prefilterChannel(makeChannel({ scope: 'lan', capabilities: { webRemote: true }, dial: { driver: 'ws-link', url: ' ws://192.168.1.10:8080/v1/link' } }), driver, WIFI_ONLINE, webHttps),
    { eligible: false, reasonCode: 'WEB_REMOTE_UNSUPPORTED' },
  )
  assert.deepEqual(prefilterChannel(loopback, driver, WIFI_ONLINE, webHttps), { eligible: false, reasonCode: 'WEB_REMOTE_UNSUPPORTED' })
  assert.deepEqual(prefilterChannel(loopback, driver, WIFI_ONLINE, webHttpLocal), { eligible: false, reasonCode: 'WEB_REMOTE_UNSUPPORTED' })

  const loopbackWeb = makeChannel({
    id: 'adb-web',
    scope: 'loopback',
    capabilities: { webRemote: true },
    dial: { driver: 'ws-link', url: 'ws://127.0.0.1:8789/v1/link' },
  })
  const loopbackWssWeb = makeChannel({
    id: 'local-https-web',
    scope: 'loopback',
    capabilities: { webRemote: true },
    dial: { driver: 'ws-link', url: 'wss://localhost:8443/v1/link' },
  })
  assert.deepEqual(prefilterChannel(loopbackWeb, driver, WIFI_ONLINE, webHttpLocal), { eligible: true })
  assert.deepEqual(prefilterChannel(loopbackWeb, driver, WIFI_ONLINE, webHttpsLocal), { eligible: false, reasonCode: 'WEB_REMOTE_UNSUPPORTED' })
  assert.deepEqual(prefilterChannel(loopbackWeb, driver, WIFI_ONLINE, webHttps), { eligible: false, reasonCode: 'WEB_REMOTE_UNSUPPORTED' })
  assert.deepEqual(prefilterChannel(loopbackWeb, driver, WIFI_ONLINE, webHttpLan), { eligible: false, reasonCode: 'WEB_REMOTE_UNSUPPORTED' })
  assert.deepEqual(prefilterChannel(loopbackWssWeb, driver, WIFI_ONLINE, webHttpsLocal), { eligible: true })
  assert.deepEqual(prefilterChannel(loopbackWssWeb, driver, WIFI_ONLINE, webHttps), { eligible: false, reasonCode: 'WEB_REMOTE_UNSUPPORTED' })
  assert.deepEqual(prefilterChannel(loopbackWssWeb, driver, WIFI_ONLINE, webHttpLan), { eligible: false, reasonCode: 'WEB_REMOTE_UNSUPPORTED' })

  // Unspecified / localhost-variant WS targets cannot bypass the Web loopback gate under scope 'lan'/'wan'.
  for (const sneakyUrl of ['ws://0.0.0.0:8080/v1/link', 'ws://foo.localhost:8080/v1/link', 'ws://[::ffff:127.0.0.1]:8080/v1/link']) {
    const sneaky = makeChannel({ scope: 'lan', capabilities: { webRemote: true }, dial: { driver: 'ws-link', url: sneakyUrl } })
    assert.deepEqual(prefilterChannel(sneaky, driver, WIFI_ONLINE, webHttpLan), { eligible: false, reasonCode: 'WEB_REMOTE_UNSUPPORTED' })
    assert.deepEqual(prefilterChannel(sneaky, driver, WIFI_ONLINE, webHttpLocal), { eligible: false, reasonCode: 'WEB_REMOTE_UNSUPPORTED' })
  }

  // Synthesized legacy single-server entries remain dialable on Web Remote (with loopback & mixed-content enforced).
  const legacyWss = resolveOrderedChannels({ server: 'wss://relay.dsbot.app/v1/link' })[0]!
  const legacyLanWs = resolveOrderedChannels({ server: 'ws://192.168.1.10:8787/v1/link' })[0]!
  const legacyLoopbackWs = resolveOrderedChannels({ server: 'ws://127.0.0.1:8787/v1/link' })[0]!
  assert.deepEqual(prefilterChannel(legacyWss, driver, WIFI_ONLINE, webHttps), { eligible: true })
  assert.deepEqual(prefilterChannel(legacyLanWs, driver, WIFI_ONLINE, webHttpLan), { eligible: true })
  assert.deepEqual(prefilterChannel(legacyLanWs, driver, WIFI_ONLINE, webHttps), { eligible: false, reasonCode: 'WEB_REMOTE_UNSUPPORTED' })
  assert.deepEqual(prefilterChannel(legacyLoopbackWs, driver, WIFI_ONLINE, webHttpLocal), { eligible: true })
  assert.deepEqual(prefilterChannel(legacyLoopbackWs, driver, WIFI_ONLINE, webHttpLan), { eligible: false, reasonCode: 'WEB_REMOTE_UNSUPPORTED' })
  assert.deepEqual(prefilterChannel(legacyLoopbackWs, driver, WIFI_ONLINE, webHttps), { eligible: false, reasonCode: 'WEB_REMOTE_UNSUPPORTED' })
})

test('dialWithFallback skips LAN on cellular, skips HANDSHAKE_FAILED and ANDROID_RELAY_TLS_REQUIRED, and falls back sequentially', async () => {
  const host = makeIdentity()
  const phone = makeIdentity()
  const dialed: string[] = []
  const closedTransports: string[] = []
  const events: DialAttemptEvent[] = []
  const registry = new ClientChannelRegistry()

  registry.register({
    driverId: 'ws-link',
    supportedPlatforms: ['android'],
    validateDescriptor: () => null,
    createTransport: (ch) => {
      dialed.push(ch.id)
      if (ch.id === 'bad-tls') {
        throw Object.assign(new Error('TLS required'), { code: 'ANDROID_RELAY_TLS_REQUIRED' })
      }
      if (ch.id === 'bad-relay') {
        return makeWorkingLoopbackTransport(host, phone, {
          closeTracker: () => closedTransports.push(ch.id),
          failConnectWith: Object.assign(new Error('spoofed'), { code: 'HANDSHAKE_FAILED' }),
        })
      }
      return makeWorkingLoopbackTransport(host, phone, {
        closeTracker: () => closedTransports.push(ch.id),
      })
    },
  })

  const channels = [
    makeChannel({ id: 'lan', scope: 'lan', priority: 10, dial: { driver: 'ws-link', url: 'ws://192.168.1.10:8789/v1/link' } }),
    makeChannel({ id: 'bad-tls', scope: 'wan', priority: 20, dial: { driver: 'ws-link', url: 'ws://public.example/v1/link' } }),
    makeChannel({ id: 'bad-relay', scope: 'wan', priority: 30, dial: { driver: 'ws-link', url: 'wss://bad-relay.example/v1/link' } }),
    makeChannel({ id: 'good-relay', scope: 'wan', priority: 40, dial: { driver: 'ws-link', url: 'wss://relay.dsbot.app/v1/link' } }),
  ]

  const result = await dialWithFallback(channels, registry, {
    hostDeviceId: host.deviceId,
    hostKey: host.publicKey,
    identity: phone,
    profile: 'foreground',
    network: CELLULAR_ONLY,
    platform: ANDROID_PLATFORM,
    onAttempt: e => events.push(e),
  })
  try {
    assert.equal(result.channel.id, 'good-relay')
    assert.deepEqual(dialed, ['bad-tls', 'bad-relay', 'good-relay'])
    assert.deepEqual(closedTransports, ['bad-relay'], 'failed inner transport must be closed before advancing')
    assert.equal(result.attempts[0]!.outcome, 'skipped')
    assert.equal(result.attempts[0]!.code, 'SKIP_NETWORK_SCOPE')
    assert.equal(result.attempts[1]!.code, 'ANDROID_RELAY_TLS_REQUIRED')
    assert.equal(result.attempts[2]!.code, 'HANDSHAKE_FAILED')
    assert.equal(result.attempts[3]!.outcome, 'connected')
    assert.ok(events.some(e => e.phase === 'connected' && e.channel.id === 'good-relay'))
  } finally {
    await result.client.close()
  }
})

test('dialWithFallback isolates single-channel MITM and pre-Noise NOT_PAIRED to fall back to healthy pinned channels, escalating to allTerminal when all channels fail', async () => {
  const realHost = makeIdentity()
  const mitmHost = makeIdentity()
  const phone = makeIdentity()

  // 1. Colliding/MITM channel 0 (PEER_IDENTITY_MISMATCH) falls back to healthy channel 1 pinned to realHost.
  const dialedMitm: string[] = []
  const mitmFallbackRegistry = new ClientChannelRegistry()
  mitmFallbackRegistry.register({
    driverId: 'ws-link',
    supportedPlatforms: ['android'],
    validateDescriptor: () => null,
    createTransport: (ch) => {
      dialedMitm.push(ch.id)
      if (ch.id === 'mitm-ch') {
        return makeWorkingLoopbackTransport(realHost, phone, {
          responderKeys: { publicKey: mitmHost.publicKey, privateKey: mitmHost.privateKey },
        })
      }
      return makeWorkingLoopbackTransport(realHost, phone)
    },
  })
  const fallbackResult = await dialWithFallback(
    [
      makeChannel({ id: 'mitm-ch', priority: 10 }),
      makeChannel({ id: 'fallback-ch', priority: 20 }),
    ],
    mitmFallbackRegistry,
    {
      hostDeviceId: realHost.deviceId,
      hostKey: realHost.publicKey,
      identity: phone,
      profile: 'foreground',
      network: WIFI_ONLINE,
      platform: ANDROID_PLATFORM,
    },
  )
  try {
    assert.deepEqual(dialedMitm, ['mitm-ch', 'fallback-ch'])
    assert.equal(fallbackResult.channel.id, 'fallback-ch')
    assert.equal(fallbackResult.attempts[0]?.code, 'PEER_IDENTITY_MISMATCH')
    assert.equal(fallbackResult.attempts[1]?.outcome, 'connected')
  } finally {
    await fallbackResult.client.close()
  }

  // 2. Unauthenticated pre-Noise NOT_PAIRED / DEVICE_REVOKED on channel 0 falls back to healthy channel 1.
  const dialedPreNoise: string[] = []
  const preNoiseRegistry = new ClientChannelRegistry()
  preNoiseRegistry.register({
    driverId: 'ws-link',
    supportedPlatforms: ['android'],
    validateDescriptor: () => null,
    createTransport: (ch) => {
      dialedPreNoise.push(ch.id)
      if (ch.id === 'colliding-lan') {
        return makeWorkingLoopbackTransport(realHost, phone, {
          failConnectWith: Object.assign(new Error('not paired on colliding host'), { code: 'NOT_PAIRED' }),
        })
      }
      return makeWorkingLoopbackTransport(realHost, phone)
    },
  })
  const preNoiseResult = await dialWithFallback(
    [
      makeChannel({ id: 'colliding-lan', priority: 10, scope: 'lan', dial: { driver: 'ws-link', url: 'ws://192.168.1.50:8789/v1/link' } }),
      makeChannel({ id: 'official-relay', priority: 20, scope: 'wan', dial: { driver: 'ws-link', url: 'wss://relay.dsbot.app/v1/link' } }),
    ],
    preNoiseRegistry,
    {
      hostDeviceId: realHost.deviceId,
      hostKey: realHost.publicKey,
      identity: phone,
      profile: 'foreground',
      network: WIFI_ONLINE,
      platform: ANDROID_PLATFORM,
    },
  )
  try {
    assert.deepEqual(dialedPreNoise, ['colliding-lan', 'official-relay'])
    assert.equal(preNoiseResult.channel.id, 'official-relay')
    assert.equal(preNoiseResult.attempts[0]?.code, 'NOT_PAIRED')
  } finally {
    await preNoiseResult.client.close()
  }

  // 3. When all enabled channels fail with PEER_IDENTITY_MISMATCH / NOT_PAIRED, escalates with allTerminal: true.
  await assert.rejects(
    dialWithFallback(
      [makeChannel({ id: 'mitm-ch', priority: 10 })],
      mitmFallbackRegistry,
      {
        hostDeviceId: realHost.deviceId,
        hostKey: realHost.publicKey,
        identity: phone,
        profile: 'foreground',
        network: WIFI_ONLINE,
        platform: ANDROID_PLATFORM,
      },
    ),
    (err: unknown) => err instanceof AggregateDialError
      && err.code === 'PEER_IDENTITY_MISMATCH'
      && err.allTerminal === true,
  )
})

test('dialWithFallback performs 1-shot ACCOUNT_AUTH_EXPIRED refresh retry and falls back if still unauthorized', async () => {
  const host = makeIdentity()
  const phone = makeIdentity()
  const refreshFlags: boolean[] = []
  const invalidated: string[] = []
  const registry = new ClientChannelRegistry()

  registry.register({
    driverId: 'ws-link',
    supportedPlatforms: ['android'],
    validateDescriptor: () => null,
    createTransport: (ch, ctx) => {
      refreshFlags.push(ctx.forceRefreshAuth === true)
      if (ch.id === 'cloud-ch' && !ctx.forceRefreshAuth) {
        return makeWorkingLoopbackTransport(host, phone, {
          failConnectWith: Object.assign(new Error('expired'), { code: 'ACCOUNT_AUTH_EXPIRED' }),
        })
      }
      return makeWorkingLoopbackTransport(host, phone)
    },
  })

  // Case 1: retry with forceRefreshAuth: true succeeds on the same channel.
  const res = await dialWithFallback(
    [makeChannel({ id: 'cloud-ch', priority: 10 })],
    registry,
    {
      hostDeviceId: host.deviceId,
      hostKey: host.publicKey,
      identity: phone,
      profile: 'foreground',
      network: WIFI_ONLINE,
      platform: {
        os: 'android',
        invalidateRelayAuthInfo: ch => invalidated.push(ch.id),
      },
    },
  )
  await res.client.close()
  assert.deepEqual(refreshFlags, [false, true])
  assert.deepEqual(invalidated, ['cloud-ch'])

  // Case 2: if cloud channel stays unauthorized and all other channels fail, AggregateDialError surfaces authFailure.
  const registry2 = new ClientChannelRegistry()
  registry2.register({
    driverId: 'ws-link',
    supportedPlatforms: ['android'],
    validateDescriptor: () => null,
    createTransport: (ch) => {
      if (ch.id === 'cloud-ch') {
        return makeWorkingLoopbackTransport(host, phone, {
          failConnectWith: Object.assign(new Error('sign in'), { code: 'ACCOUNT_AUTH_REQUIRED' }),
        })
      }
      return makeWorkingLoopbackTransport(host, phone, {
        failConnectWith: Object.assign(new Error('offline'), { code: 'HOST_OFFLINE' }),
      })
    },
  })
  await assert.rejects(
    dialWithFallback(
      [
        makeChannel({ id: 'cloud-ch', priority: 10, dial: { driver: 'ws-link', url: 'wss://relay.dsbot.app/v1/link' } }),
        makeChannel({ id: 'backup-ch', priority: 20, dial: { driver: 'ws-link', url: 'wss://backup.example/v1/link' } }),
      ],
      registry2,
      {
        hostDeviceId: host.deviceId,
        hostKey: host.publicKey,
        identity: phone,
        profile: 'foreground',
        network: WIFI_ONLINE,
        platform: ANDROID_PLATFORM,
      },
    ),
    (err: unknown) => err instanceof AggregateDialError
      && err.code === 'ACCOUNT_AUTH_REQUIRED'
      && err.authFailure?.channelId === 'cloud-ch'
      && err.authFailure?.url === 'wss://relay.dsbot.app/v1/link',
  )
})

test('dialWithFallback binds attemptController.signal to createTransport and closes leaked inner transport on timeout', async () => {
  const host = makeIdentity()
  const phone = makeIdentity()
  let innerClosed = false
  let sawAbortedSignalInCreate = false
  const registry = new ClientChannelRegistry()

  registry.register({
    driverId: 'ws-link',
    supportedPlatforms: ['android'],
    validateDescriptor: () => null,
    createTransport: async (ch, ctx: ClientTransportContext) => {
      if (ch.id === 'slow-setup') {
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 400)
          ctx.signal.addEventListener('abort', () => {
            sawAbortedSignalInCreate = true
            clearTimeout(timer)
            resolve()
          }, { once: true })
        })
        // Even if driver returns a transport right as attemptController aborted, dialer must close it.
        return makeWorkingLoopbackTransport(host, phone, { closeTracker: () => { innerClosed = true } })
      }
      return makeWorkingLoopbackTransport(host, phone)
    },
  })

  const result = await dialWithFallback(
    [
      makeChannel({ id: 'slow-setup', priority: 10, timeoutMs: 120 }),
      makeChannel({ id: 'fast-backup', priority: 20 }),
    ],
    registry,
    {
      hostDeviceId: host.deviceId,
      hostKey: host.publicKey,
      identity: phone,
      profile: 'foreground',
      network: WIFI_ONLINE,
      platform: ANDROID_PLATFORM,
    },
  )
  await result.client.close()
  assert.equal(sawAbortedSignalInCreate, true)
  assert.equal(innerClosed, true, 'partially created inner transport must be closed on timeout')
  assert.equal(result.channel.id, 'fast-backup')
  assert.equal(result.attempts[0]!.code, 'CONNECT_TIMEOUT')
})

test('dialWithFallback honors periodic-sync fast-path hint, cooldowns, and allConfigBlocked / allRateLimited aggregation', async () => {
  const host = makeIdentity()
  const phone = makeIdentity()
  const dialed: string[] = []
  const registry = new ClientChannelRegistry()
  registry.register({
    driverId: 'ws-link',
    supportedPlatforms: ['android'],
    validateDescriptor: () => null,
    createTransport: (ch) => {
      dialed.push(ch.id)
      return makeWorkingLoopbackTransport(host, phone)
    },
  })

  const channels = [
    makeChannel({ id: 'ch-1', priority: 10 }),
    makeChannel({ id: 'ch-2', priority: 20 }),
  ]

  // periodic-sync moves healthy hint to front without mutating original array.
  const fastResult = await dialWithFallback(channels, registry, {
    hostDeviceId: host.deviceId,
    hostKey: host.publicKey,
    identity: phone,
    profile: 'periodic-sync',
    fastPathHintChannelId: 'ch-2',
    network: WIFI_ONLINE,
    platform: ANDROID_PLATFORM,
  })
  await fastResult.client.close()
  assert.deepEqual(dialed, ['ch-2'])
  assert.equal(channels[0]!.id, 'ch-1')

  // Cooldown skips ch-1 while ch-2 remains, and allRateLimited aggregates properly.
  const rateRegistry = new ClientChannelRegistry()
  const rateDialed: string[] = []
  rateRegistry.register({
    driverId: 'ws-link',
    supportedPlatforms: ['android'],
    validateDescriptor: () => null,
    createTransport: (ch) => {
      rateDialed.push(ch.id)
      return makeWorkingLoopbackTransport(host, phone, {
        failConnectWith: Object.assign(new Error('busy'), { code: 'RATE_LIMITED' }),
      })
    },
  })
  await assert.rejects(
    dialWithFallback(channels, rateRegistry, {
      hostDeviceId: host.deviceId,
      hostKey: host.publicKey,
      identity: phone,
      profile: 'foreground',
      network: WIFI_ONLINE,
      platform: ANDROID_PLATFORM,
      cooldowns: new Map([['ch-1', Date.now() + 60_000]]),
    }),
    (err: unknown) => err instanceof AggregateDialError
      && err.code === 'RATE_LIMITED'
      && err.allRateLimited === true
      && err.attempts[0]!.code === 'CHANNEL_COOLDOWN',
  )
  assert.deepEqual(rateDialed, ['ch-2'])

  // allConfigBlocked is true only when every enabled channel is config-blocked.
  const blockedRegistry = new ClientChannelRegistry()
  blockedRegistry.register({
    driverId: 'ws-link',
    supportedPlatforms: ['android'],
    validateDescriptor: () => null,
    createTransport: () => {
      throw Object.assign(new Error('TLS required'), { code: 'ANDROID_RELAY_TLS_REQUIRED' })
    },
  })
  await assert.rejects(
    dialWithFallback([makeChannel({ id: 'cleartext', priority: 10 })], blockedRegistry, {
      hostDeviceId: host.deviceId,
      hostKey: host.publicKey,
      identity: phone,
      profile: 'foreground',
      network: WIFI_ONLINE,
      platform: ANDROID_PLATFORM,
    }),
    (err: unknown) => err instanceof AggregateDialError
      && err.code === 'ANDROID_RELAY_TLS_REQUIRED'
      && err.allConfigBlocked === true,
  )
})

test('RelayTransport.connect(signal) aborts cleanly and probeRelayEndpoint distinguishes direct-host vs relay-server without disturbing active tunnels', async (t) => {
  const host = makeIdentity()
  const phone = makeIdentity()
  const registry = new DeviceRegistry()
  const direct = new DirectHostLink({
    host: '127.0.0.1',
    port: 0,
    identity: host,
    name: 'Studio Mac',
    admits: (id, key) => registry.admits(id, key),
    authorize: (id, key, hello) => registry.authorize(id, key, hello),
    handle: async method => ({ ok: method }),
  })
  t.after(() => direct.stop())
  direct.start()
  await direct.waitOnline()

  const relayServer = await startRelayServer()
  t.after(() => relayServer.close())

  // 1. Pair and keep an active phone connected to DirectHostLink.
  const { code } = registry.openPairing()
  const driverRegistry = new ClientChannelRegistry()
  driverRegistry.register({
    driverId: 'ws-link',
    supportedPlatforms: ['node'],
    validateDescriptor: () => null,
    createTransport: (ch, ctx) => new RelayTransport(isWsLinkDial(ch.dial) ? ch.dial.url : '', {
      deviceId: ctx.identity.deviceId,
      identityKey: ctx.identity.publicKey,
      accessToken: ctx.identity.accessToken,
      targetDeviceId: ctx.hostDeviceId,
      handshakeTimeoutMs: ctx.handshakeTimeoutMs,
      probeCapacity: ctx.probeCapacity,
    }),
  })
  const live = await dialWithFallback(
    [makeChannel({ id: 'direct', scope: 'loopback', dial: { driver: 'ws-link', url: direct.url! } })],
    driverRegistry,
    {
      hostDeviceId: host.deviceId,
      hostKey: host.publicKey,
      identity: phone,
      pairingCode: code,
      profile: 'pair',
      network: WIFI_ONLINE,
      platform: { os: 'node' },
    },
  )
  t.after(() => live.client.close())
  assert.deepEqual(await live.client.rpc('ping', null), { ok: 'ping' })

  // 2. Non-invasive probeRelayEndpoint detects direct-host vs relay-server and never kicks the live phone.
  const probeDirect = await probeRelayEndpoint(direct.url!, {
    deviceId: phone.deviceId,
    identityKey: phone.publicKey,
    accessToken: phone.accessToken,
  })
  assert.equal(probeDirect.reachable, true)
  assert.equal(probeDirect.kind, 'direct-host')
  assert.equal(probeDirect.authRequired, false)
  assert.ok(probeDirect.serverVersion?.startsWith('ds-bot-direct/'))

  const probeRelay = await probeRelayEndpoint(relayServer.url, {
    deviceId: phone.deviceId,
    identityKey: phone.publicKey,
    accessToken: phone.accessToken,
  })
  assert.equal(probeRelay.reachable, true)
  assert.equal(probeRelay.kind, 'relay-server')
  assert.equal(probeRelay.authRequired, false)

  // Live phone is still undisturbed after both probes!
  assert.deepEqual(await live.client.rpc('still-alive', null), { ok: 'still-alive' })

  // 3. probeRelayEndpoint reports authRequired=true (still reachable) on auth-required relays.
  const edKey = generateKeyPairSync('ed25519')
  const pubJwk = { ...edKey.publicKey.export({ format: 'jwk' }), kid: 'probe-k1', use: 'sig', alg: 'EdDSA' }
  const authRelayServer = await startRelayServer({
    accountAuth: {
      mode: 'required',
      issuer: 'https://auth.example',
      audience: 'dsbot-cloud',
      publicKey: JSON.stringify(pubJwk),
    },
  })
  t.after(() => authRelayServer.close())
  const probeAuthReq = await probeRelayEndpoint(authRelayServer.url, {
    deviceId: phone.deviceId,
    identityKey: phone.publicKey,
    accessToken: phone.accessToken,
  })
  assert.equal(probeAuthReq.reachable, true)
  assert.equal(probeAuthReq.kind, 'relay-server')
  assert.equal(probeAuthReq.authRequired, true)
  assert.equal(probeAuthReq.code, 'ACCOUNT_AUTH_REQUIRED')

  // 4. RelayTransport.connect(signal) aborts cleanly during getAccountToken() and sets LINK_ABORTED.
  const abortCtrl = new AbortController()
  const abortingTransport = new RelayTransport(relayServer.url, {
    deviceId: phone.deviceId,
    identityKey: phone.publicKey,
    accessToken: phone.accessToken,
    targetDeviceId: host.deviceId,
    getAccountToken: () => new Promise(resolve => {
      const timer = setTimeout(() => resolve('late-token'), 5_000)
      ;(timer as { unref?: () => void }).unref?.()
    }),
  })
  const pendingConnect = abortingTransport.connect(abortCtrl.signal)
  setTimeout(() => abortCtrl.abort(), 30)
  await assert.rejects(pendingConnect, (err: unknown) => (err as { code?: unknown })?.code === 'LINK_ABORTED')

  // Verify pairingUri import wasn't unused (sanity check).
  assert.ok(pairingUri({ server: direct.url!, hostDeviceId: host.deviceId, hostKey: host.publicKey, code: 'c', name: 'M' }).startsWith('dsbot://'))
})

test('SecureTransport.connect rejects connectionInfo mismatch with PEER_IDENTITY_MISMATCH and honors AbortSignal', async () => {
  const { SecureTransport } = await import('../src/secure-transport.ts')
  const host = makeIdentity()
  const phone = makeIdentity()
  let closed = false
  const mismatchInner: SecureHandshakeTransport = {
    async connect() {},
    async send() {},
    onMessage: () => () => {},
    onHandshake: () => () => {},
    connectionInfo: () => ({ connectionId: 'c1', localDeviceId: phone.deviceId, remoteDeviceId: 'd-wrong-host' }),
    async sendHandshake() {},
    async close() { closed = true },
    getStats: () => ({ mode: 'Relay', connected: !closed, bytesSent: 0, bytesReceived: 0 }),
  }
  const stMismatch = new SecureTransport(mismatchInner, phone, { deviceId: host.deviceId, identityKey: host.publicKey })
  await assert.rejects(stMismatch.connect(), (err: unknown) => (err as { code?: unknown })?.code === 'PEER_IDENTITY_MISMATCH')
  assert.equal(closed, true)

  // Aborting during Noise responder wait closes inner transport and rejects with LINK_ABORTED.
  let waitClosed = false
  const silentInner: SecureHandshakeTransport = {
    async connect() {},
    async send() {},
    onMessage: () => () => {},
    onHandshake: () => () => {},
    connectionInfo: () => ({ connectionId: 'c2', localDeviceId: phone.deviceId, remoteDeviceId: host.deviceId }),
    async sendHandshake() {},
    async close() { waitClosed = true },
    getStats: () => ({ mode: 'Relay', connected: !waitClosed, bytesSent: 0, bytesReceived: 0 }),
  }
  const stAbort = new SecureTransport(silentInner, phone, { deviceId: host.deviceId, identityKey: host.publicKey }, { handshakeTimeoutMs: 5_000 })
  const ctrl = new AbortController()
  const p = stAbort.connect(ctrl.signal)
  setTimeout(() => ctrl.abort(), 25)
  await assert.rejects(p, (err: unknown) => (err as { code?: unknown })?.code === 'LINK_ABORTED')
  assert.equal(waitClosed, true)
})

test('dialWithFallback preserves PEER_IDENTITY_MISMATCH when channel timer fires during close() teardown and probeRelayEndpoint rejects colliding DirectHostLink hostDeviceId', async (t) => {
  const realHost = makeIdentity()
  const mitmHost = makeIdentity()
  const phone = makeIdentity()
  const dialed: string[] = []
  const registry = new ClientChannelRegistry()

  registry.register({
    driverId: 'ws-link',
    supportedPlatforms: ['android'],
    validateDescriptor: () => null,
    createTransport: (ch) => {
      dialed.push(ch.id)
      const base = makeWorkingLoopbackTransport(realHost, phone, {
        responderKeys: { publicKey: mitmHost.publicKey, privateKey: mitmHost.privateKey },
      })
      return {
        ...base,
        async close() {
          // Delay teardown past the 120ms channel timeout so timedOut becomes true during cleanup.
          await new Promise(resolve => setTimeout(resolve, 180))
          await base.close()
        },
      }
    },
  })

  await assert.rejects(
    dialWithFallback(
      [makeChannel({ id: 'mitm-slow-close', priority: 10, timeoutMs: 120 })],
      registry,
      {
        hostDeviceId: realHost.deviceId,
        hostKey: realHost.publicKey,
        identity: phone,
        profile: 'foreground',
        network: WIFI_ONLINE,
        platform: ANDROID_PLATFORM,
      },
    ),
    (err: unknown) => err instanceof AggregateDialError
      && err.code === 'PEER_IDENTITY_MISMATCH'
      && err.allTerminal === true
      && err.attempts[0]?.code === 'PEER_IDENTITY_MISMATCH',
  )
  assert.deepEqual(dialed, ['mitm-slow-close'])

  // DirectHostLink emits hostDeviceId in hello.ack; probeRelayEndpoint rejects colliding hosts.
  const direct = new DirectHostLink({
    host: '127.0.0.1',
    port: 0,
    identity: realHost,
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
  })
  t.after(() => direct.stop())
  direct.start()
  await direct.waitOnline()

  const okProbe = await probeRelayEndpoint(direct.url!, {
    deviceId: phone.deviceId,
    identityKey: phone.publicKey,
    accessToken: phone.accessToken,
    expectedHostDeviceId: realHost.deviceId,
  })
  assert.equal(okProbe.reachable, true)
  assert.equal(okProbe.kind, 'direct-host')
  assert.equal(okProbe.hostDeviceId, realHost.deviceId)

  const collidingProbe = await probeRelayEndpoint(direct.url!, {
    deviceId: phone.deviceId,
    identityKey: phone.publicKey,
    accessToken: phone.accessToken,
    expectedHostDeviceId: mitmHost.deviceId,
  })
  assert.equal(collidingProbe.reachable, false)
  assert.equal(collidingProbe.code, 'PEER_IDENTITY_MISMATCH')
  assert.equal(collidingProbe.hostDeviceId, realHost.deviceId)
})

test('dialWithFallback does not set allConfigBlocked when valid LAN channel was skipped by network scope, and dials last eligible cooled-down channel', async () => {
  const host = makeIdentity()
  const phone = makeIdentity()

  // 1. [valid-lan, bad-tls] on cellular -> allConfigBlocked must be false (valid-lan works on Wi-Fi).
  const blockedRegistry = new ClientChannelRegistry()
  blockedRegistry.register({
    driverId: 'ws-link',
    supportedPlatforms: ['android'],
    validateDescriptor: () => null,
    createTransport: (ch) => {
      if (ch.id === 'bad-tls') {
        throw Object.assign(new Error('TLS required'), { code: 'ANDROID_RELAY_TLS_REQUIRED' })
      }
      return makeWorkingLoopbackTransport(host, phone)
    },
  })
  await assert.rejects(
    dialWithFallback(
      [
        makeChannel({ id: 'valid-lan', scope: 'lan', priority: 10, dial: { driver: 'ws-link', url: 'ws://192.168.1.42:8789/v1/link' } }),
        makeChannel({ id: 'bad-tls', scope: 'wan', priority: 20, dial: { driver: 'ws-link', url: 'ws://public.example/v1/link' } }),
      ],
      blockedRegistry,
      {
        hostDeviceId: host.deviceId,
        hostKey: host.publicKey,
        identity: phone,
        profile: 'foreground',
        network: CELLULAR_ONLY,
        platform: ANDROID_PLATFORM,
      },
    ),
    (err: unknown) => err instanceof AggregateDialError
      && err.code === 'ALL_CHANNELS_FAILED'
      && err.allConfigBlocked === false,
  )

  // 2. [cooled-relay (wan), valid-lan (lan)] on cellular -> valid-lan is ineligible, so cooled-relay is attempted as last eligible candidate.
  const dialed: string[] = []
  const cooldownRegistry = new ClientChannelRegistry()
  cooldownRegistry.register({
    driverId: 'ws-link',
    supportedPlatforms: ['android'],
    validateDescriptor: () => null,
    createTransport: (ch) => {
      dialed.push(ch.id)
      return makeWorkingLoopbackTransport(host, phone)
    },
  })
  const res = await dialWithFallback(
    [
      makeChannel({ id: 'cooled-relay', scope: 'wan', priority: 10 }),
      makeChannel({ id: 'valid-lan', scope: 'lan', priority: 20, dial: { driver: 'ws-link', url: 'ws://192.168.1.42:8789/v1/link' } }),
    ],
    cooldownRegistry,
    {
      hostDeviceId: host.deviceId,
      hostKey: host.publicKey,
      identity: phone,
      profile: 'foreground',
      network: CELLULAR_ONLY,
      platform: ANDROID_PLATFORM,
      cooldowns: new Map([['cooled-relay', Date.now() + 60_000]]),
    },
  )
  await res.client.close()
  assert.deepEqual(dialed, ['cooled-relay'])

  // 3. HOST_BUSY / SERVER_FULL preserve their specific capacity error code & message in AggregateDialError.
  for (const capacityCode of ['HOST_BUSY', 'SERVER_FULL'] as const) {
    const capRegistry = new ClientChannelRegistry()
    capRegistry.register({
      driverId: 'ws-link',
      supportedPlatforms: ['android'],
      validateDescriptor: () => null,
      createTransport: () => makeWorkingLoopbackTransport(host, phone, {
        failConnectWith: Object.assign(new Error(capacityCode), { code: capacityCode }),
      }),
    })
    await assert.rejects(
      dialWithFallback([makeChannel({ id: 'cap-ch', priority: 10 })], capRegistry, {
        hostDeviceId: host.deviceId,
        hostKey: host.publicKey,
        identity: phone,
        profile: 'foreground',
        network: WIFI_ONLINE,
        platform: ANDROID_PLATFORM,
      }),
      (err: unknown) => err instanceof AggregateDialError
        && err.code === capacityCode
        && err.allRateLimited === true
        && (capacityCode !== 'HOST_BUSY' || /computer has too many/i.test(err.message)),
    )
  }
})

test('dialWithFallback wraps WebIDL DOMException aborts safely, skips internal per-channel AbortError, and isolates throwing onAttempt observers', async () => {
  const host = makeIdentity()
  const phone = makeIdentity()

  // 1. Parent abort causing a real WebIDL DOMException (getter-only `.code`) must reject cleanly with LINK_ABORTED + attempts.
  const domAbortCtrl = new AbortController()
  const domRegistry = new ClientChannelRegistry()
  domRegistry.register({
    driverId: 'ws-link',
    supportedPlatforms: ['android'],
    validateDescriptor: () => null,
    createTransport: async (_ch, ctx) => {
      await new Promise<void>((_, reject) => {
        ctx.signal.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'))
        }, { once: true })
      })
      return makeWorkingLoopbackTransport(host, phone)
    },
  })
  const pendingDomAbort = dialWithFallback([makeChannel({ id: 'ch-dom', priority: 10 })], domRegistry, {
    hostDeviceId: host.deviceId,
    hostKey: host.publicKey,
    identity: phone,
    profile: 'foreground',
    network: WIFI_ONLINE,
    platform: ANDROID_PLATFORM,
    signal: domAbortCtrl.signal,
  })
  setTimeout(() => domAbortCtrl.abort(), 15)
  await assert.rejects(
    pendingDomAbort,
    (err: unknown) => err instanceof Error
      && !(err instanceof TypeError)
      && (err as { code?: unknown }).code === 'LINK_ABORTED'
      && Array.isArray((err as { attempts?: unknown }).attempts)
      && (err as { cause?: unknown }).cause instanceof DOMException,
  )

  // 2. Internal per-channel AbortError (without parent abort or timeout) must fall back to the next channel instead of aborting the whole dial.
  const dialed: string[] = []
  const internalAbortRegistry = new ClientChannelRegistry()
  internalAbortRegistry.register({
    driverId: 'ws-link',
    supportedPlatforms: ['android'],
    validateDescriptor: () => null,
    createTransport: (ch) => {
      dialed.push(ch.id)
      if (ch.id === 'ch-internal-abort') {
        return Promise.reject(new DOMException('Preflight fetch aborted internally', 'AbortError'))
      }
      return makeWorkingLoopbackTransport(host, phone)
    },
  })
  const fallbackRes = await dialWithFallback(
    [
      makeChannel({ id: 'ch-internal-abort', priority: 10 }),
      makeChannel({ id: 'ch-healthy', priority: 20 }),
    ],
    internalAbortRegistry,
    {
      hostDeviceId: host.deviceId,
      hostKey: host.publicKey,
      identity: phone,
      profile: 'foreground',
      network: WIFI_ONLINE,
      platform: ANDROID_PLATFORM,
    },
  )
  await fallbackRes.client.close()
  assert.deepEqual(dialed, ['ch-internal-abort', 'ch-healthy'])
  assert.equal(fallbackRes.channel.id, 'ch-healthy')
  assert.equal(fallbackRes.attempts[0]!.outcome, 'failed')
  assert.equal(fallbackRes.attempts[0]!.code, 'SERVER_UNREACHABLE')

  // 3. Throwing onAttempt callbacks across dialing/failed/connected never leak timers or live RpcClients.
  const observedPhases: string[] = []
  let closedLive = false
  const observerRegistry = new ClientChannelRegistry()
  observerRegistry.register({
    driverId: 'ws-link',
    supportedPlatforms: ['android'],
    validateDescriptor: () => null,
    createTransport: (ch) => {
      if (ch.id === 'ch-fail') {
        return makeWorkingLoopbackTransport(host, phone, {
          failConnectWith: Object.assign(new Error('offline'), { code: 'HOST_OFFLINE' }),
        })
      }
      return makeWorkingLoopbackTransport(host, phone, {
        closeTracker: () => { closedLive = true },
      })
    },
  })
  const observerRes = await dialWithFallback(
    [
      makeChannel({ id: 'ch-fail', priority: 10 }),
      makeChannel({ id: 'ch-ok', priority: 20 }),
    ],
    observerRegistry,
    {
      hostDeviceId: host.deviceId,
      hostKey: host.publicKey,
      identity: phone,
      profile: 'foreground',
      network: WIFI_ONLINE,
      platform: ANDROID_PLATFORM,
      onAttempt: (event) => {
        observedPhases.push(`${event.channel.id}:${event.phase}`)
        throw new Error(`observer boom on ${event.phase}`)
      },
    },
  )
  assert.equal(observerRes.channel.id, 'ch-ok')
  assert.equal(closedLive, false, 'throwing connected observer must not drop or lose the connected RpcClient')
  assert.deepEqual(observedPhases, ['ch-fail:dialing', 'ch-fail:failed', 'ch-ok:dialing', 'ch-ok:connected'])
  await observerRes.client.close()
  assert.equal(closedLive, true)

  // 4. Unauthenticated relay control-plane rejections (UNSUPPORTED_VERSION, UNSUPPORTED_PROTOCOL, AUTH_INVALID)
  // must stay per-channel SkipChannel so one outdated or hostile relay never locks out healthy fallback channels.
  const controlDialed: string[] = []
  const controlRegistry = new ClientChannelRegistry()
  controlRegistry.register({
    driverId: 'ws-link',
    supportedPlatforms: ['android'],
    validateDescriptor: () => null,
    createTransport: (ch) => {
      controlDialed.push(ch.id)
      if (ch.id === 'old-ver') {
        return makeWorkingLoopbackTransport(host, phone, {
          failConnectWith: Object.assign(new Error('old'), { code: 'UNSUPPORTED_VERSION' }),
        })
      }
      if (ch.id === 'old-proto') {
        return makeWorkingLoopbackTransport(host, phone, {
          failConnectWith: Object.assign(new Error('old proto'), { code: 'UNSUPPORTED_PROTOCOL' }),
        })
      }
      if (ch.id === 'bad-auth') {
        return makeWorkingLoopbackTransport(host, phone, {
          failConnectWith: Object.assign(new Error('bad auth'), { code: 'AUTH_INVALID' }),
        })
      }
      return makeWorkingLoopbackTransport(host, phone)
    },
  })
  const controlRes = await dialWithFallback(
    [
      makeChannel({ id: 'old-ver', priority: 10 }),
      makeChannel({ id: 'old-proto', priority: 20 }),
      makeChannel({ id: 'bad-auth', priority: 30 }),
      makeChannel({ id: 'healthy', priority: 40 }),
    ],
    controlRegistry,
    {
      hostDeviceId: host.deviceId,
      hostKey: host.publicKey,
      identity: phone,
      profile: 'foreground',
      network: WIFI_ONLINE,
      platform: ANDROID_PLATFORM,
    },
  )
  await controlRes.client.close()
  assert.deepEqual(controlDialed, ['old-ver', 'old-proto', 'bad-auth', 'healthy'])
  assert.equal(controlRes.channel.id, 'healthy')
  assert.deepEqual(controlRes.attempts.slice(0, 3).map(a => a.code), ['UNSUPPORTED_VERSION', 'UNSUPPORTED_PROTOCOL', 'AUTH_INVALID'])
})

test('RelayTransport.connect and probeRelayEndpoint preserve close reason codes after empty onerror, and dialWithFallback preserves authFailure on retry timeout and scopes allRateLimited strictly', async () => {
  const host = makeIdentity()
  const phone = makeIdentity()

  // 1. Node 24 undici empty ErrorEvent immediately preceding CloseEvent preserves close reason in RelayTransport.connect() and probeRelayEndpoint().
  const makeUndiciCloseSocket = (reason: string) => () => {
    const fake = {
      readyState: 0,
      binaryType: 'arraybuffer',
      onopen: null as null | (() => void),
      onmessage: null as null | ((event: { data: unknown }) => void),
      onerror: null as null | ((event: unknown) => void),
      onclose: null as null | ((event: { code: number; reason: string }) => void),
      send() {},
      close() { fake.readyState = 3 },
    }
    setTimeout(() => {
      fake.onerror?.({})
      setTimeout(() => {
        fake.readyState = 3
        fake.onclose?.({ code: 4002, reason })
      }, 5)
    }, 5)
    return fake as unknown as WebSocket
  }

  const rtAuth = new RelayTransport('wss://relay.example/v1/link', {
    deviceId: phone.deviceId,
    identityKey: phone.publicKey,
    accessToken: phone.accessToken,
    targetDeviceId: host.deviceId,
    probeCapacity: false,
    createSocket: makeUndiciCloseSocket('ACCOUNT_AUTH_EXPIRED'),
  })
  await assert.rejects(rtAuth.connect(), (err: unknown) => (err as { code?: unknown })?.code === 'ACCOUNT_AUTH_EXPIRED')

  const rtBusy = new RelayTransport('wss://relay.example/v1/link', {
    deviceId: phone.deviceId,
    identityKey: phone.publicKey,
    accessToken: phone.accessToken,
    targetDeviceId: host.deviceId,
    probeCapacity: false,
    createSocket: makeUndiciCloseSocket('HOST_BUSY'),
  })
  await assert.rejects(rtBusy.connect(), (err: unknown) => (err as { code?: unknown })?.code === 'HOST_BUSY')

  const probeAuth = await probeRelayEndpoint('wss://relay.example/v1/link', {
    deviceId: phone.deviceId,
    identityKey: phone.publicKey,
    accessToken: phone.accessToken,
    createSocket: makeUndiciCloseSocket('ACCOUNT_AUTH_REQUIRED'),
  })
  assert.equal(probeAuth.reachable, true)
  assert.equal(probeAuth.authRequired, true)
  assert.equal(probeAuth.code, 'ACCOUNT_AUTH_REQUIRED')

  // 2. If ACCOUNT_AUTH_EXPIRED retry with forceRefreshAuth=true times out, AggregateDialError still surfaces ACCOUNT_AUTH_EXPIRED.
  const retryTimeoutRegistry = new ClientChannelRegistry()
  retryTimeoutRegistry.register({
    driverId: 'ws-link',
    supportedPlatforms: ['android'],
    validateDescriptor: () => null,
    createTransport: (_ch, ctx) => {
      if (!ctx.forceRefreshAuth) {
        return makeWorkingLoopbackTransport(host, phone, {
          failConnectWith: Object.assign(new Error('expired'), { code: 'ACCOUNT_AUTH_EXPIRED' }),
        })
      }
      return makeWorkingLoopbackTransport(host, phone, { delayConnectMs: 400 })
    },
  })
  await assert.rejects(
    dialWithFallback(
      [makeChannel({ id: 'cloud-ch', priority: 10, timeoutMs: 80, dial: { driver: 'ws-link', url: 'wss://relay.dsbot.app/v1/link' } })],
      retryTimeoutRegistry,
      {
        hostDeviceId: host.deviceId,
        hostKey: host.publicKey,
        identity: phone,
        profile: 'foreground',
        network: WIFI_ONLINE,
        platform: ANDROID_PLATFORM,
      },
    ),
    (err: unknown) => err instanceof AggregateDialError
      && err.code === 'ACCOUNT_AUTH_EXPIRED'
      && err.authFailure?.channelId === 'cloud-ch'
      && err.authFailure?.code === 'ACCOUNT_AUTH_EXPIRED',
  )

  // 3. allRateLimited must stay false when a later channel was skipped due to NETWORK_OFFLINE (not rate-limited).
  const partialRateRegistry = new ClientChannelRegistry()
  partialRateRegistry.register({
    driverId: 'ws-link',
    supportedPlatforms: ['android'],
    validateDescriptor: () => null,
    createTransport: () => makeWorkingLoopbackTransport(host, phone, {
      failConnectWith: Object.assign(new Error('busy'), { code: 'RATE_LIMITED' }),
    }),
  })
  await assert.rejects(
    dialWithFallback(
      [
        makeChannel({ id: 'loopback', scope: 'loopback', priority: 10, dial: { driver: 'ws-link', url: 'ws://127.0.0.1:8789/v1/link' } }),
        makeChannel({ id: 'wan-offline', scope: 'wan', priority: 20, dial: { driver: 'ws-link', url: 'wss://relay.dsbot.app/v1/link' } }),
      ],
      partialRateRegistry,
      {
        hostDeviceId: host.deviceId,
        hostKey: host.publicKey,
        identity: phone,
        profile: 'foreground',
        network: OFFLINE_NET,
        platform: ANDROID_PLATFORM,
      },
    ),
    (err: unknown) => err instanceof AggregateDialError
      && err.code === 'ALL_CHANNELS_FAILED'
      && err.allRateLimited === false,
  )
})

test('dialWithFallback preserves allRateLimited when LAN or platform-ineligible channels are pre-filtered, and fails open on opaque split-tunnel VPNs', async () => {
  const host = makeIdentity()
  const phone = makeIdentity()

  // 1. Cellular network skips LAN (SKIP_NETWORK_SCOPE) and WAN relay returns RATE_LIMITED -> allRateLimited: true.
  const rateRegistry = new ClientChannelRegistry()
  rateRegistry.register({
    driverId: 'ws-link',
    supportedPlatforms: ['android'],
    validateDescriptor: () => null,
    createTransport: () => makeWorkingLoopbackTransport(host, phone, {
      failConnectWith: Object.assign(new Error('Too many requests'), { code: 'RATE_LIMITED' }),
    }),
  })
  await assert.rejects(
    dialWithFallback(
      [
        makeChannel({ id: 'direct-lan', scope: 'lan', priority: 10, dial: { driver: 'ws-link', url: 'ws://192.168.1.5:8789/v1/link' } }),
        makeChannel({ id: 'official-relay', scope: 'wan', priority: 50, dial: { driver: 'ws-link', url: 'wss://relay.dsbot.app/v1/link' } }),
      ],
      rateRegistry,
      {
        hostDeviceId: host.deviceId,
        hostKey: host.publicKey,
        identity: phone,
        profile: 'foreground',
        network: CELLULAR_ONLY,
        platform: ANDROID_PLATFORM,
      },
    ),
    (err: unknown) => err instanceof AggregateDialError
      && err.code === 'RATE_LIMITED'
      && err.allRateLimited === true
      && err.attempts[0]?.code === 'SKIP_NETWORK_SCOPE'
      && err.attempts[1]?.code === 'RATE_LIMITED',
  )

  // 2. Platform-ineligible driver skipped (DRIVER_UNAVAILABLE) + WAN SERVER_FULL -> allRateLimited: true.
  const serverFullRegistry = new ClientChannelRegistry()
  serverFullRegistry.register({
    driverId: 'ws-link',
    supportedPlatforms: ['android'],
    validateDescriptor: () => null,
    createTransport: () => makeWorkingLoopbackTransport(host, phone, {
      failConnectWith: Object.assign(new Error('Server full'), { code: 'SERVER_FULL' }),
    }),
  })
  await assert.rejects(
    dialWithFallback(
      [
        makeChannel({ id: 'ble-only', driver: 'ble-gatt', scope: 'local-radio', priority: 5, dial: { driver: 'ble-gatt', params: {} } }),
        makeChannel({ id: 'official-relay', scope: 'wan', priority: 50, dial: { driver: 'ws-link', url: 'wss://relay.dsbot.app/v1/link' } }),
      ],
      serverFullRegistry,
      {
        hostDeviceId: host.deviceId,
        hostKey: host.publicKey,
        identity: phone,
        profile: 'foreground',
        network: WIFI_ONLINE,
        platform: ANDROID_PLATFORM,
      },
    ),
    (err: unknown) => err instanceof AggregateDialError
      && err.code === 'SERVER_FULL'
      && err.allRateLimited === true,
  )

  // 3. Mixed recoverable failure (CONNECT_TIMEOUT) + RATE_LIMITED keeps allRateLimited: false.
  const mixedRegistry = new ClientChannelRegistry()
  mixedRegistry.register({
    driverId: 'ws-link',
    supportedPlatforms: ['android'],
    validateDescriptor: () => null,
    createTransport: (desc) => makeWorkingLoopbackTransport(host, phone, {
      failConnectWith: Object.assign(
        new Error(desc.id === 'direct-lan' ? 'timed out' : 'busy'),
        { code: desc.id === 'direct-lan' ? 'CONNECT_TIMEOUT' : 'RATE_LIMITED' },
      ),
    }),
  })
  await assert.rejects(
    dialWithFallback(
      [
        makeChannel({ id: 'direct-lan', scope: 'lan', priority: 10, dial: { driver: 'ws-link', url: 'ws://192.168.1.5:8789/v1/link' } }),
        makeChannel({ id: 'official-relay', scope: 'wan', priority: 50, dial: { driver: 'ws-link', url: 'wss://relay.dsbot.app/v1/link' } }),
      ],
      mixedRegistry,
      {
        hostDeviceId: host.deviceId,
        hostKey: host.publicKey,
        identity: phone,
        profile: 'foreground',
        network: WIFI_ONLINE,
        platform: ANDROID_PLATFORM,
      },
    ),
    (err: unknown) => err instanceof AggregateDialError
      && err.code === 'ALL_CHANNELS_FAILED'
      && err.allRateLimited === false,
  )

  // 4. Opaque split-tunnel VPN (hasVpn=true without Wi-Fi/Ethernet/Cellular) fails open for LAN with 1.5s cap,
  //    while VPN over Cellular still skips LAN with SKIP_NETWORK_SCOPE.
  const wsDriver = rateRegistry.get('ws-link')!
  const lanCh = makeChannel({ id: 'direct-lan', scope: 'lan', priority: 10, dial: { driver: 'ws-link', url: 'ws://192.168.1.5:8789/v1/link' } })
  const opaqueVpnNet: NetworkSnapshot = {
    known: true,
    online: true,
    hasWifi: false,
    hasEthernet: false,
    hasCellular: false,
    hasVpn: true,
    generation: 1,
  }
  const cellularVpnNet: NetworkSnapshot = {
    ...opaqueVpnNet,
    hasCellular: true,
  }
  assert.deepEqual(
    prefilterChannel(lanCh, wsDriver, opaqueVpnNet, ANDROID_PLATFORM),
    { eligible: true, budgetCapMs: 1_500 },
  )
  assert.deepEqual(
    prefilterChannel(lanCh, wsDriver, cellularVpnNet, ANDROID_PLATFORM),
    { eligible: false, reasonCode: 'SKIP_NETWORK_SCOPE' },
  )
})
