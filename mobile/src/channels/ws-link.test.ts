import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { after, before, test } from 'node:test'
import {
  ClientChannelRegistry,
  createControlFrame,
  deviceIdFor,
  generateKeyPair,
  isLocalRelayHost,
  pairingUri,
  parsePairingUri,
  PROTOCOL_VERSION,
  type ChannelEndpointDescriptor,
  type ClientTransportContext,
} from '../../../link/src/index.ts'
import { createCloudAuthClient, DEFAULT_CLOUD_AUTH_ISSUER } from '../team/cloud-auth-core.ts'
import { findCloudAuthRelayUrl, pairingOfferToChannels, resolveDialChannels } from './helpers.ts'

class FakeSocket {
  onopen: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: ((event?: unknown) => void) | null = null
  onclose: ((event?: unknown) => void) | null = null
  binaryType = 'blob'
  readyState = 0
  readonly url: string
  readonly options?: unknown
  readonly sent: string[] = []
  private readonly onFrame: (frame: { type: string; payload?: any }, socket: FakeSocket) => void

  constructor(url: string, _protocols?: unknown, options?: unknown, onFrame?: (frame: { type: string; payload?: any }, socket: FakeSocket) => void) {
    this.url = url
    this.options = options
    this.onFrame = onFrame ?? (() => {})
    setTimeout(() => {
      if (this.readyState !== 0) return
      this.readyState = 1
      this.onopen?.()
    }, 0)
  }

  send(frame: string): void {
    this.sent.push(frame)
    const parsed = JSON.parse(frame) as { type: string; payload?: any }
    this.onFrame(parsed, this)
  }

  reply(type: string, payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(createControlFrame(type as never, payload)) })
  }

  close(): void {
    if (this.readyState === 3) return
    this.readyState = 3
    this.onclose?.({})
  }
}

let hooks: ReturnType<typeof registerHooks> | undefined
let wsLinkMod: typeof import('./ws-link.ts')
let registryMod: typeof import('./registry.ts')
const realWebSocket = globalThis.WebSocket

const phoneKeys = generateKeyPair()
const hostKeys = generateKeyPair()
const identity = {
  deviceId: deviceIdFor(phoneKeys.publicKey),
  publicKey: phoneKeys.publicKey,
  privateKey: phoneKeys.privateKey,
  accessToken: 'tok-phone',
}
const hostDeviceId = deviceIdFor(hostKeys.publicKey)

function makeDescriptor(url: string, overrides: Partial<ChannelEndpointDescriptor> = {}): ChannelEndpointDescriptor {
  return {
    id: 'ch-1',
    type: 'builtin:official-relay',
    label: 'Relay',
    priority: 10,
    enabled: true,
    driver: 'ws-link',
    scope: 'wan',
    dial: { driver: 'ws-link', url },
    ...overrides,
  }
}

before(async () => {
  const mem = new Map<string, string>()
  hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '../storage') return { url: 'mock:wslink:storage', shortCircuit: true }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === 'mock:wslink:storage') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            const store = new Map()
            export const WHEN_UNLOCKED_THIS_DEVICE_ONLY = 1
            export const getItemAsync = async k => store.get(k) ?? null
            export const setItemAsync = async (k, v) => { store.set(k, v) }
            export const deleteItemAsync = async k => { store.delete(k) }
          `,
        }
      }
      return nextLoad(url, context)
    },
  })
  void mem
  wsLinkMod = await import('./ws-link.ts')
  registryMod = await import('./registry.ts')
})

after(() => {
  hooks?.deregister()
  globalThis.WebSocket = realWebSocket
})

test('default clientChannelRegistry registers ws-link and supports Tier 3A driver registration', () => {
  assert.ok(registryMod.clientChannelRegistry instanceof ClientChannelRegistry)
  assert.equal(registryMod.clientChannelRegistry.get('ws-link')?.driverId, 'ws-link')
  const unregister = registryMod.registerClientChannelDriver({
    driverId: 'ble-gatt',
    supportedPlatforms: ['android'],
    validateDescriptor: () => null,
    createTransport: () => { throw new Error('unused') },
  })
  try {
    assert.equal(registryMod.clientChannelRegistry.get('ble-gatt')?.driverId, 'ble-gatt')
  } finally {
    unregister()
  }
  assert.equal(registryMod.clientChannelRegistry.get('ble-gatt'), undefined)
})

test('ws-link driver enforces Android cleartext policy and strips Origin via openAndroidRelaySocket', async () => {
  const created: FakeSocket[] = []
  ;(globalThis as { WebSocket?: unknown }).WebSocket = class extends FakeSocket {
    constructor(url: string, protocols?: unknown, options?: unknown) {
      super(url, protocols, options, (frame, sock) => {
        if (frame.type === 'hello') {
          sock.reply('hello.ack', {
            protocol: PROTOCOL_VERSION,
            serverVersion: 'ds-bot-direct/1',
            capabilities: ['transport.relay'],
          })
        } else if (frame.type === 'connect.request') {
          sock.reply('connect.accepted', { connectionId: 'conn-local' })
        }
      })
      created.push(this)
    }
  } as unknown as typeof WebSocket

  const driver = wsLinkMod.createWsLinkDriver({
    loadCloudSession: async () => null,
  })
  const baseCtx = (): ClientTransportContext => ({
    hostDeviceId,
    hostKey: hostKeys.publicKey,
    identity,
    handshakeTimeoutMs: 1_000,
    probeCapacity: false,
    platform: { os: 'android' },
    signal: new AbortController().signal,
  })

  // Non-local cleartext ws:// is refused with ANDROID_RELAY_TLS_REQUIRED without opening a socket.
  for (const badUrl of [
    'ws://relay.example.com/v1/link',
    'ws://8.8.8.8:8789/v1/link',
    'ws://172.32.0.1:8789/v1/link',
    'ws://100.128.0.1:8789/v1/link',
    'ws://[2001:db8::1]:8789/v1/link',
    'ws://[fe80::1]:8789/v1/link',
  ]) {
    const beforeCount = created.length
    await assert.rejects(
      async () => await driver.createTransport(makeDescriptor(badUrl, { scope: 'wan' }), baseCtx()),
      { code: 'ANDROID_RELAY_TLS_REQUIRED' },
    )
    assert.equal(created.length, beforeCount, `must not open socket for ${badUrl}`)
  }

  // Embedded credentials are refused at both validateDescriptor and createTransport.
  assert.notEqual(driver.validateDescriptor(makeDescriptor('ws://user:pass@10.0.0.5:8789/v1/link', { scope: 'lan' })), null)
  await assert.rejects(
    async () => await driver.createTransport(makeDescriptor('ws://user@10.0.0.5:8789/v1/link', { scope: 'lan' }), baseCtx()),
    { code: 'INVALID_CHANNEL_CONFIG' },
  )

  // Local cleartext ws:// succeeds on Android and passes { headers: { Origin: '' } }.
  const transport = await driver.createTransport(makeDescriptor('ws://192.168.1.42:8789/v1/link', { scope: 'lan' }), baseCtx())
  await transport.connect()
  await transport.close()
  assert.equal(created.length, 1)
  assert.deepEqual(created[0]!.options, { headers: { Origin: '' } })
})

test('ws-link driver enforces per-channel Cloud JWT trust (canSendCloudTokenToRelay + isRelayTrustedForIssuer + forceRefreshAuth)', async () => {
  const kv = new Map<string, string>()
  kv.set('dsbot.cloudAuth', JSON.stringify({
    issuer: DEFAULT_CLOUD_AUTH_ISSUER,
    refreshToken: 'rt-1',
    user: { id: 'u1' },
    updatedAt: Date.now(),
  }))

  let tokenRefreshCalls = 0
  let authInfoCalls = 0
  const fetchMock: typeof fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.endsWith('/v1/auth-info')) {
      authInfoCalls += 1
      return new Response(JSON.stringify({ authMode: 'required', authIssuer: DEFAULT_CLOUD_AUTH_ISSUER }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url === `${DEFAULT_CLOUD_AUTH_ISSUER}/v1/providers`) {
      // Evil relay is NOT listed in trustedRelays; eu-relay IS listed.
      return new Response(JSON.stringify({
        providers: [],
        trustedRelays: ['https://relay.dsbot.app', 'https://eu-relay.dsbot.app'],
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url === `${DEFAULT_CLOUD_AUTH_ISSUER}/v1/token`) {
      tokenRefreshCalls += 1
      return new Response(JSON.stringify({
        access_token: `jwt-${tokenRefreshCalls}`,
        refresh_token: `rt-${tokenRefreshCalls + 1}`,
        expires_in: 900,
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response('{}', { status: 404 })
  }) as typeof fetch

  const cloudAuth = createCloudAuthClient({
    store: {
      getItemAsync: async k => kv.get(k) ?? null,
      setItemAsync: async (k, v) => { kv.set(k, v) },
      deleteItemAsync: async k => { kv.delete(k) },
    },
    fetchFn: fetchMock,
  })

  const driver = wsLinkMod.createWsLinkDriver({
    loadCloudSession: cloudAuth.loadCloudSession,
    resolveRelayTokenIssuer: cloudAuth.resolveRelayTokenIssuer,
    getCloudAccessToken: cloudAuth.getCloudAccessToken,
  })

  const receivedHellos: { url: string; accountToken?: string }[] = []
  const createSocket = (url: string) => new FakeSocket(url, undefined, undefined, (frame, sock) => {
    if (frame.type === 'hello') {
      receivedHellos.push({ url, accountToken: frame.payload?.accountToken })
      sock.reply('hello.ack', {
        protocol: PROTOCOL_VERSION,
        serverVersion: 'relay/1',
        capabilities: ['transport.relay'],
      })
    } else if (frame.type === 'connect.request') {
      sock.reply('connect.accepted', { connectionId: 'conn-1' })
    }
  }) as unknown as WebSocket

  // 1. Official trusted relay receives Cloud JWT.
  const officialDesc = makeDescriptor('wss://relay.dsbot.app/v1/link', { id: 'official' })
  const t1 = await driver.createTransport(officialDesc, {
    hostDeviceId,
    hostKey: hostKeys.publicKey,
    identity,
    handshakeTimeoutMs: 1_000,
    probeCapacity: false,
    platform: { os: 'android', createSocket, fetch: fetchMock },
    signal: new AbortController().signal,
  })
  await t1.connect()
  await t1.close()
  assert.equal(receivedHellos.at(-1)?.accountToken, 'jwt-1')

  // 2. forceRefreshAuth bypasses caches and forces a fresh Cloud JWT.
  const authInfoBeforeRefresh = authInfoCalls
  const t2 = await driver.createTransport(officialDesc, {
    hostDeviceId,
    hostKey: hostKeys.publicKey,
    identity,
    handshakeTimeoutMs: 1_000,
    probeCapacity: false,
    platform: { os: 'android', createSocket, fetch: fetchMock },
    signal: new AbortController().signal,
    forceRefreshAuth: true,
  })
  await t2.connect()
  await t2.close()
  assert.equal(authInfoCalls, authInfoBeforeRefresh + 1, 'forceRefreshAuth must bypass auth-info cache')
  assert.equal(receivedHellos.at(-1)?.accountToken, 'jwt-2', 'forceRefreshAuth must refresh Cloud JWT')

  // 3. Untrusted third-party relay claiming authIssuer=auth.dsbot.app must NEVER receive Cloud JWT.
  const evilDesc = makeDescriptor('wss://evil-relay.example/v1/link', { id: 'evil' })
  const t3 = await driver.createTransport(evilDesc, {
    hostDeviceId,
    hostKey: hostKeys.publicKey,
    identity,
    handshakeTimeoutMs: 1_000,
    probeCapacity: false,
    platform: { os: 'android', createSocket, fetch: fetchMock },
    signal: new AbortController().signal,
  })
  await t3.connect()
  await t3.close()
  assert.equal(receivedHellos.at(-1)?.accountToken, undefined, 'untrusted relay must not receive Cloud JWT')

  // 3b. Issuer-trusted regional relay listed in /v1/providers trustedRelays DOES receive Cloud JWT.
  const trustedRegionalDesc = makeDescriptor('wss://eu-relay.dsbot.app/v1/link', { id: 'eu-relay' })
  const t3b = await driver.createTransport(trustedRegionalDesc, {
    hostDeviceId,
    hostKey: hostKeys.publicKey,
    identity,
    handshakeTimeoutMs: 1_000,
    probeCapacity: false,
    platform: { os: 'android', createSocket, fetch: fetchMock },
    signal: new AbortController().signal,
  })
  await t3b.connect()
  await t3b.close()
  assert.equal(receivedHellos.at(-1)?.accountToken, 'jwt-2', 'issuer-trusted relay should receive Cloud JWT')

  // 4. Cleartext LAN channel must NEVER receive Cloud JWT or probe /v1/auth-info.
  const authInfoBeforeLan = authInfoCalls
  const lanDesc = makeDescriptor('ws://192.168.1.42:8789/v1/link', { id: 'lan', scope: 'lan' })
  const t4 = await driver.createTransport(lanDesc, {
    hostDeviceId,
    hostKey: hostKeys.publicKey,
    identity,
    handshakeTimeoutMs: 1_000,
    probeCapacity: false,
    platform: { os: 'android', createSocket, fetch: fetchMock },
    signal: new AbortController().signal,
  })
  await t4.connect()
  await t4.close()
  assert.equal(authInfoCalls, authInfoBeforeLan, 'cleartext LAN channel must skip /v1/auth-info')
  assert.equal(receivedHellos.at(-1)?.accountToken, undefined)

  // 5. Aborting ctx.signal during resolveRelayTokenIssuer aborts cleanly with LINK_ABORTED.
  const abortController = new AbortController()
  const hangingDriver = wsLinkMod.createWsLinkDriver({
    loadCloudSession: cloudAuth.loadCloudSession,
    resolveRelayTokenIssuer: async (_url, opts) => await new Promise((_resolve, reject) => {
      opts?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })
    }),
  })
  const pending = Promise.resolve(hangingDriver.createTransport(officialDesc, {
    hostDeviceId,
    hostKey: hostKeys.publicKey,
    identity,
    handshakeTimeoutMs: 1_000,
    probeCapacity: false,
    platform: { os: 'android', createSocket },
    signal: abortController.signal,
  }))
  setTimeout(() => abortController.abort(), 10)
  await assert.rejects(
    pending,
    (err: unknown) => (err as { name?: string; code?: string })?.name === 'AbortError' || (err as { code?: string })?.code === 'LINK_ABORTED',
  )
})

test('ws-link probeReachable distinguishes direct-host from relay-server and authRequired without connect.request', async () => {
  const driver = wsLinkMod.createWsLinkDriver({ loadCloudSession: async () => null })
  const sentTypes: string[] = []

  const directResult = await driver.probeReachable!(
    makeDescriptor('ws://192.168.1.42:8789/v1/link', { scope: 'lan' }),
    {
      hostDeviceId,
      hostKey: hostKeys.publicKey,
      identity,
      handshakeTimeoutMs: 1_000,
      probeCapacity: false,
      platform: {
        os: 'android',
        createSocket: (url) => new FakeSocket(url, undefined, undefined, (frame, sock) => {
          sentTypes.push(frame.type)
          if (frame.type === 'hello') {
            sock.reply('hello.ack', {
              protocol: PROTOCOL_VERSION,
              serverVersion: 'ds-bot-direct/1',
              capabilities: ['transport.relay'],
            })
          }
        }) as unknown as WebSocket,
      },
      signal: new AbortController().signal,
    },
  )
  assert.equal(directResult.reachable, true)
  assert.equal(directResult.kind, 'direct-host')
  assert.deepEqual(sentTypes, ['hello'], 'probeReachable must never send connect.request')

  const relayAuthResult = await driver.probeReachable!(
    makeDescriptor('wss://relay.dsbot.app/v1/link', { scope: 'wan' }),
    {
      hostDeviceId,
      hostKey: hostKeys.publicKey,
      identity,
      handshakeTimeoutMs: 1_000,
      probeCapacity: false,
      platform: {
        os: 'android',
        createSocket: (url) => new FakeSocket(url, undefined, undefined, (frame, sock) => {
          if (frame.type === 'hello') {
            sock.reply('error', { code: 'ACCOUNT_AUTH_REQUIRED', message: 'Sign in required' })
          }
        }) as unknown as WebSocket,
      },
      signal: new AbortController().signal,
    },
  )
  assert.equal(relayAuthResult.reachable, true)
  assert.equal(relayAuthResult.kind, 'relay-server')
  assert.equal(relayAuthResult.authRequired, true)
  assert.equal(relayAuthResult.code, 'ACCOUNT_AUTH_REQUIRED')

  // Non-local ws:// on Android fails closed in probeReachable without opening a socket.
  let socketOpened = false
  const blocked = await driver.probeReachable!(
    makeDescriptor('ws://public.example/v1/link', { scope: 'wan' }),
    {
      hostDeviceId,
      hostKey: hostKeys.publicKey,
      identity,
      handshakeTimeoutMs: 1_000,
      probeCapacity: false,
      platform: {
        os: 'android',
        createSocket: () => {
          socketOpened = true
          throw new Error('must not open')
        },
      },
      signal: new AbortController().signal,
    },
  )
  assert.equal(blocked.reachable, false)
  assert.equal(blocked.code, 'ANDROID_RELAY_TLS_REQUIRED')
  assert.equal(socketOpened, false)
})

test('isLocalRelayHost in link matches DsBotRelaySockets.kt rules and Kotlin test vectors 1:1', () => {
  const kotlinSrc = readFileSync(new URL('../../plugins/android-native/DsBotRelaySockets.kt', import.meta.url), 'utf8')
  const kotlinTest = readFileSync(new URL('../../plugins/android-native-test/DsBotRelaySocketsTest.kt', import.meta.url), 'utf8')

  // Verify Kotlin cleartext policy remained intact and untouched.
  assert.match(kotlinSrc, /private val ULA_IPV6 = Regex\("\^f\[cd\]\[0-9a-f\]\{2\}:"\)/)
  assert.match(kotlinSrc, /a == 10 \|\| a == 127 \|\| \(a == 192 && b == 168\) \|\| \(a == 172 && b in 16\.\.31\)/)
  assert.match(kotlinSrc, /\|\| \(a == 169 && b == 254\) \|\| \(a == 100 && b in 64\.\.127\)/)

  // Extract every quoted host from the Kotlin allowed and rejected test lists and assert exact JS parity.
  const extractList = (name: string): string[] => {
    const match = new RegExp(`val ${name} = listOf\\(([\\s\\S]*?)\\)`).exec(kotlinTest)
    assert.ok(match, `missing ${name} list in DsBotRelaySocketsTest.kt`)
    return [...match[1]!.matchAll(/"([^"]*)"/g)].map(m => m[1]!)
  }
  const allowed = extractList('allowed')
  const rejected = extractList('rejected')
  assert.ok(allowed.length >= 15, 'expected Kotlin allowed host vectors')
  assert.ok(rejected.length >= 15, 'expected Kotlin rejected host vectors')

  for (const host of allowed) {
    assert.equal(isLocalRelayHost(host), true, `JS/Kotlin parity mismatch (should allow): ${host}`)
  }
  for (const host of rejected) {
    assert.equal(isLocalRelayHost(host), false, `JS/Kotlin parity mismatch (should reject): ${host}`)
  }

  // Extra edge cases that old loose regex in connection.ts used to get wrong.
  for (const bad of ['10.0.0.999', '192.168.1.300', '172.16.0.256', '010.0.0.1', '[fc00::1', 'fc00::1]']) {
    assert.equal(isLocalRelayHost(bad), false, `malformed host must be rejected: ${bad}`)
  }
})

test('pairingOfferToChannels, resolveDialChannels, and findCloudAuthRelayUrl handle v=1+alt, v=2, web, and LAN-first setups', () => {
  const offerV1Alt = parsePairingUri(pairingUri({
    server: 'wss://relay.dsbot.app/v1/link',
    alt: ['ws://192.168.1.42:8789/v1/link', 'wss://mac.tailnet.ts.net:8443/v1/link'],
    hostDeviceId,
    hostKey: hostKeys.publicKey,
    code: 'pair-code',
    name: 'Studio Mac',
  }))
  const chV1Alt = pairingOfferToChannels(offerV1Alt)
  assert.equal(chV1Alt.length, 3)
  assert.equal(chV1Alt[0]!.scope, 'wan')
  assert.equal(chV1Alt[1]!.scope, 'lan')
  assert.equal(chV1Alt[2]!.scope, 'wan')

  const offerV2 = parsePairingUri(pairingUri({
    server: '',
    channels: [
      { id: 'usb-1', driver: 'usb-aoa', scope: 'local-radio', dial: { driver: 'usb-aoa', params: { iface: 1 } } },
      { id: 'lan-1', driver: 'ws-link', scope: 'lan', dial: { driver: 'ws-link', url: 'ws://192.168.1.42:8789/v1/link' } },
    ],
    hostDeviceId,
    hostKey: hostKeys.publicKey,
    code: 'pair-code',
    name: 'Studio Mac',
  }))
  const chV2 = pairingOfferToChannels(offerV2)
  assert.deepEqual(chV2.map(c => c.id), ['usb-1', 'lan-1'])
  assert.equal(chV2[0]!.driver, 'usb-aoa')

  // Legacy Web Remote computer without `channels` gets webRemote: true synthesized for backward compatibility.
  const legacyWebChannels = resolveDialChannels({
    server: 'wss://relay.dsbot.app/v1/link',
    hostDeviceId,
    hostKey: hostKeys.publicKey,
    name: 'Studio Mac',
    device: 'browser',
  }, 'web')
  assert.equal(legacyWebChannels.length, 1)
  assert.equal(legacyWebChannels[0]!.capabilities?.webRemote, true)

  // findCloudAuthRelayUrl skips LAN ws:// and finds the first wss:// relay channel, or honors preferredUrl.
  const multiComputer = {
    server: 'ws://192.168.1.42:8789/v1/link',
    hostDeviceId,
    hostKey: hostKeys.publicKey,
    name: 'Studio Mac',
    channels: [
      {
        id: 'direct-lan',
        type: 'builtin:direct-lan',
        label: 'LAN',
        priority: 10,
        enabled: true,
        driver: 'ws-link' as const,
        scope: 'lan' as const,
        dial: { driver: 'ws-link' as const, url: 'ws://192.168.1.42:8789/v1/link' },
        source: 'host' as const,
      },
      {
        id: 'official-relay',
        type: 'builtin:official-relay',
        label: 'Official Relay',
        priority: 50,
        enabled: true,
        driver: 'ws-link' as const,
        scope: 'wan' as const,
        dial: { driver: 'ws-link' as const, url: 'wss://relay.dsbot.app/v1/link' },
        source: 'host' as const,
      },
    ],
  }
  assert.equal(findCloudAuthRelayUrl(multiComputer), 'wss://relay.dsbot.app/v1/link')
  assert.equal(
    findCloudAuthRelayUrl(multiComputer, 'wss://custom-auth.example/v1/link'),
    'wss://custom-auth.example/v1/link',
  )
  // Pure LAN computer returns null so Account.tsx falls back to DEFAULT_CLOUD_AUTH_ISSUER.
  assert.equal(findCloudAuthRelayUrl({
    ...multiComputer,
    channels: [multiComputer.channels[0]!],
  }), null)
  assert.equal(findCloudAuthRelayUrl({
    server: 'demo',
    hostDeviceId: 'demo',
    hostKey: 'demo',
    name: 'Demo',
  }), null)
})
