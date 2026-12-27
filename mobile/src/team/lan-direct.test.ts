import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { after, before, test } from 'node:test'
import {
  DirectHostLink,
  HostLink,
  LINK_PATH,
  deviceIdFor,
  generateKeyPair,
  lanDiscoveryTag,
  randomToken,
  type LanCandidate,
  type LanSubnet,
} from '../../../link/src/node.ts'
import { startRelayServer } from '../../../link/server/server.ts'
import type { PhoneIdentity, SavedComputer } from '../store.ts'
import {
  clearAllLanCandidates,
  clearLanCandidates,
  clearLanDirectOptIn,
  hasLanDirectOptIn,
  loadLanCandidates,
  saveLanCandidates,
  setLanCacheStorageForTest,
  setLanDirectOptIn,
} from './lan-cache.ts'
import { LAN_MAX_CANDIDATES, selectLanCandidates, tryLanDirectConnect } from './lan-direct.ts'

let hooks: ReturnType<typeof registerHooks> | undefined
let openLinkFn: typeof import('../connection.ts').openLink
let callBotFn: typeof import('../connection.ts').callBot
let cloudTokenRequests = 0

before(async () => {
  hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'react-native' || specifier === './team/cloud-auth.ts') {
        return { url: `mock:lan:${specifier}`, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === 'mock:lan:react-native') {
        return { format: 'module', shortCircuit: true, source: `export const Platform = { OS: 'android', constants: {} }; export const NativeModules = (globalThis.__lanTestNativeModules ??= {})` }
      }
      if (url === 'mock:lan:./team/cloud-auth.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const canSendCloudTokenToRelay = () => true
            export const loadCloudSession = async () => ({ issuer: 'https://auth.dsbot.app' })
            export const resolveRelayTokenIssuer = async () => 'https://auth.dsbot.app'
            export const getCloudAccessToken = async () => { globalThis.__lanTestCloudTokenCalls = (globalThis.__lanTestCloudTokenCalls ?? 0) + 1; return 'cloud-jwt-secret' }
            export const isAccountAuthError = () => false
            export const invalidateRelayAuthInfo = () => {}
          `,
        }
      }
      return nextLoad(url, context)
    },
  })
  const conn = await import('../connection.ts')
  openLinkFn = conn.openLink
  callBotFn = conn.callBot
})

after(() => {
  hooks?.deregister()
  setLanCacheStorageForTest(null)
})

function makeMemoryStorage() {
  const map = new Map<string, string>()
  return {
    map,
    storage: {
      async getItemAsync(key: string) { return map.get(key) ?? null },
      async setItemAsync(key: string, value: string) { map.set(key, value) },
      async deleteItemAsync(key: string) { map.delete(key) },
    },
  }
}

function makeIdentity(): PhoneIdentity {
  const keys = generateKeyPair()
  return { deviceId: deviceIdFor(keys.publicKey), ...keys, accessToken: `relay-long-term-${randomToken(12)}` }
}

function makeHost() {
  const keys = generateKeyPair()
  return { deviceId: deviceIdFor(keys.publicKey), ...keys }
}

/** Rewrites a private LAN ws:// URL to the local test DirectHostLink port while preserving exact URL validation. */
function patchWebSocketForPrivateAlias(aliasMap: Map<string, string>, onCreate?: (requestedUrl: string, sentFrames: string[]) => void) {
  const RealWS = globalThis.WebSocket
  ;(globalThis as { WebSocket?: unknown }).WebSocket = class extends RealWS {
    constructor(url: string | URL, protocols?: string | string[]) {
      const raw = String(url)
      const rewritten = aliasMap.get(raw) ?? raw
      super(rewritten, protocols)
      const sent: string[] = []
      onCreate?.(raw, sent)
      const origSend = this.send.bind(this)
      this.send = ((data: Parameters<WebSocket['send']>[0]) => {
        if (typeof data === 'string') sent.push(data)
        return origSend(data)
      }) as typeof this.send
    }
  } as unknown as typeof WebSocket
  return () => { globalThis.WebSocket = RealWS }
}

test('selectLanCandidates filters strictly to same private subnet, valid tag, and rejects public/loopback/wrong-tag hints', () => {
  const host = makeHost()
  const tag = lanDiscoveryTag(host.publicKey)
  const computer: SavedComputer = {
    server: 'wss://relay.dsbot.app/v1/link',
    hostDeviceId: host.deviceId,
    hostKey: host.publicKey,
    name: 'Workstation',
  }
  const localSubnets: LanSubnet[] = [{ ip: '192.168.1.42', prefixLength: 24 }]
  const selected = selectLanCandidates({
    computer,
    localSubnets,
    discovered: [
      { host: '192.168.1.25', port: 8791, v: '1', tag }, // valid fresh mDNS
      { host: '192.168.1.26', port: 8791, v: '1', tag: '0000000000000000' }, // wrong tag
      { host: '192.168.1.27', port: 8791, v: '2', tag }, // unsupported version
      { host: '192.168.2.25', port: 8791, v: '1', tag }, // different subnet
      { host: '8.8.8.8', port: 8791, v: '1', tag }, // public IP
      { host: '127.0.0.1', port: 8791, v: '1', tag }, // loopback
      { host: '100.64.1.2', port: 8791, v: '1', tag }, // CGNAT / Tailscale
    ],
    cached: [
      { host: '192.168.1.25', port: 8791 }, // duplicate of mDNS
      { host: '192.168.1.30', port: 8791 }, // valid same-subnet cache
      { host: '10.0.0.5', port: 8791 }, // different subnet
      { host: '203.0.113.9', port: 8791 }, // public IP
    ],
  })

  assert.deepEqual(selected.map(c => ({ url: c.url, source: c.source })), [
    { url: 'ws://192.168.1.25:8791/v1/link', source: 'mdns' },
    { url: 'ws://192.168.1.30:8791/v1/link', source: 'cache' },
  ])
})

test('lan-cache persists private candidates, clears on disable/revoke, and invalidates on hostKey change or TTL expiry', async () => {
  const { storage } = makeMemoryStorage()
  setLanCacheStorageForTest(storage)
  await clearAllLanCandidates()

  const host = makeHost()
  await saveLanCandidates(host.deviceId, host.publicKey, [
    { host: '192.168.1.25', port: 8791, cidr: '192.168.1.0/24' },
    { host: '8.8.8.8', port: 8791 }, // dropped as public
    { host: '127.0.0.1', port: 8791 }, // dropped as loopback
  ], 1_000)

  const loaded = await loadLanCandidates(host.deviceId, host.publicKey, 2_000)
  assert.deepEqual(loaded, [{ host: '192.168.1.25', port: 8791, cidr: '192.168.1.0/24' }])

  // Key rotation / re-pair clears stale candidates.
  const otherHost = makeHost()
  assert.deepEqual(await loadLanCandidates(host.deviceId, otherHost.publicKey, 2_000), [])

  // TTL expiry evicts stale cache.
  await saveLanCandidates(host.deviceId, host.publicKey, [{ host: '192.168.1.25', port: 8791 }], 1_000)
  assert.deepEqual(await loadLanCandidates(host.deviceId, host.publicKey, 1_000 + 8 * 24 * 60 * 60 * 1000), [])

  // Explicit clear (on disable / revocation / removeComputer).
  await saveLanCandidates(host.deviceId, host.publicKey, [{ host: '192.168.1.25', port: 8791 }], 1_000)
  await clearLanCandidates(host.deviceId)
  assert.deepEqual(await loadLanCandidates(host.deviceId, host.publicKey, 2_000), [])
})

test('Android prefers LAN direct when public internet & single Relay are down (via NSD and via cache) without touching saved server', async (t) => {
  const host = makeHost()
  const phone = makeIdentity()
  const tag = lanDiscoveryTag(host.publicKey)

  const direct = new DirectHostLink({
    host: '127.0.0.1',
    port: 0,
    identity: host,
    name: 'Home-PC',
    admits: (id, key) => id === phone.deviceId && key === phone.publicKey,
    authorize: (id, key) => id === phone.deviceId && key === phone.publicKey,
    handle: async (_method, params) => ({ ok: true, value: { via: 'lan', params } }),
  })
  direct.start()
  t.after(() => direct.stop())
  await direct.waitOnline(5_000)

  const lanAlias = `ws://192.168.1.25:${direct.listeningPort}${LINK_PATH}`
  const restoreWs = patchWebSocketForPrivateAlias(new Map([[lanAlias, direct.url!]]))
  t.after(restoreWs)

  // Saved server points to a completely dead/unreachable single Relay (public internet down).
  const computer: SavedComputer = {
    server: 'wss://127.0.0.1:1/v1/link',
    hostDeviceId: host.deviceId,
    hostKey: host.publicKey,
    name: 'Home-PC',
  }
  const originalServer = computer.server

  // Case A: Cold cache, discovered locally via Android NSD/mDNS.
  const savedFromNsd: LanCandidate[] = []
  const clientA = await openLinkFn(computer, phone, undefined, {
    lanDirect: {
      budgetMs: 1_000,
      deps: {
        getLocalLanSubnets: async () => [{ ip: '192.168.1.42', prefixLength: 24 }],
        discoverLanServices: async () => [{ host: '192.168.1.25', port: direct.listeningPort!, v: '1', tag }],
        loadLanCandidates: async () => [],
        saveLanCandidates: async (_id, _key, cands) => { savedFromNsd.push(...cands) },
      },
    },
  })
  t.after(() => clientA.close())
  assert.equal(clientA.getStats().mode, 'Direct')
  const ansA = await callBotFn<{ via: string }>(clientA, 'state', {})
  assert.equal(ansA.via, 'lan')
  assert.equal(computer.server, originalServer, 'LAN direct must never overwrite SavedComputer.server')
  assert.equal(savedFromNsd[0]?.host, '192.168.1.25')
  await clientA.close()

  // Case B: mDNS blocked/silent, connects via cached private candidate.
  const clientB = await openLinkFn(computer, phone, undefined, {
    lanDirect: {
      budgetMs: 1_000,
      deps: {
        getLocalLanSubnets: async () => [{ ip: '192.168.1.42', prefixLength: 24 }],
        discoverLanServices: async () => [],
        loadLanCandidates: async () => [{ host: '192.168.1.25', port: direct.listeningPort! }],
      },
    },
  })
  t.after(() => clientB.close())
  assert.equal(clientB.getStats().mode, 'Direct')
  const ansB = await callBotFn<{ via: string }>(clientB, 'state', {})
  assert.equal(ansB.via, 'lan')
})

test('Same-LAN priority over live Relay keeps one Direct connection and never overwrites saved server', async (t) => {
  const relayServer = await startRelayServer({ maxNewDevicesPerHour: 1000 })
  t.after(() => relayServer.close())

  const host = makeHost()
  const phone = makeIdentity()
  const tag = lanDiscoveryTag(host.publicKey)

  const hostLink = new HostLink({
    url: relayServer.url,
    identity: host,
    accessToken: randomToken(),
    name: 'Dual-PC',
    admits: (id, key) => id === phone.deviceId && key === phone.publicKey,
    authorize: (id, key) => id === phone.deviceId && key === phone.publicKey,
    handle: async () => ({ ok: true, value: { from: 'relay' } }),
  })
  hostLink.start()
  t.after(() => hostLink.stop())
  await hostLink.waitOnline(5_000)

  const direct = new DirectHostLink({
    host: '127.0.0.1',
    port: 0,
    identity: host,
    name: 'Dual-PC',
    admits: (id, key) => id === phone.deviceId && key === phone.publicKey,
    authorize: (id, key) => id === phone.deviceId && key === phone.publicKey,
    handle: async () => ({ ok: true, value: { from: 'lan' } }),
  })
  direct.start()
  t.after(() => direct.stop())
  await direct.waitOnline(5_000)

  const lanAlias = `ws://192.168.1.25:${direct.listeningPort}${LINK_PATH}`
  const dialed: string[] = []
  const restoreWs = patchWebSocketForPrivateAlias(new Map([[lanAlias, direct.url!]]), url => dialed.push(url))
  t.after(restoreWs)

  const computer: SavedComputer = {
    server: relayServer.url,
    hostDeviceId: host.deviceId,
    hostKey: host.publicKey,
    name: 'Dual-PC',
  }
  const client = await openLinkFn(computer, phone, undefined, {
    lanDirect: {
      budgetMs: 1_000,
      deps: {
        getLocalLanSubnets: async () => [{ ip: '192.168.1.42', prefixLength: 24 }],
        discoverLanServices: async () => [{ host: '192.168.1.25', port: direct.listeningPort!, v: '1', tag }],
        loadLanCandidates: async () => [],
      },
    },
  })
  t.after(() => client.close())
  assert.equal(client.getStats().mode, 'Direct')
  assert.deepEqual(dialed, [lanAlias], 'must not dial Relay when LAN succeeds')
  assert.equal(computer.server, relayServer.url, 'saved server URL must stay unchanged')
  assert.equal(hostLink.connectedDevices().length, 0)
  assert.equal(direct.connectedDevices().length, 1)
  const ans = await callBotFn<{ from: string }>(client, 'state', {})
  assert.equal(ans.from, 'lan')
})

test('LAN candidates NEVER receive long-term Relay accessToken, cloud credentials, or pairingCode, and wrong host key falls back to Relay', async (t) => {
  const relayServer = await startRelayServer({ maxNewDevicesPerHour: 1000 })
  t.after(() => relayServer.close())

  const host = makeHost()
  const rogueHost = makeHost()
  const phone = makeIdentity()
  const tag = lanDiscoveryTag(host.publicKey)

  // Real host online on single Relay.
  const hostLink = new HostLink({
    url: relayServer.url,
    identity: host,
    accessToken: randomToken(),
    name: 'Real-PC',
    admits: (id, key) => id === phone.deviceId && key === phone.publicKey,
    authorize: (id, key) => id === phone.deviceId && key === phone.publicKey,
    handle: async () => ({ ok: true, value: { from: 'real-relay' } }),
  })
  hostLink.start()
  t.after(() => hostLink.stop())
  await hostLink.waitOnline(5_000)

  // Rogue DirectHostLink with a DIFFERENT Noise keypair impersonating the computer on the same LAN.
  const wrongKeyDirect = new DirectHostLink({
    host: '127.0.0.1',
    port: 0,
    identity: rogueHost,
    name: 'Wrong-Key-PC',
    admits: () => true,
    authorize: () => true,
    handle: async () => ({ ok: true, value: { from: 'rogue' } }),
  })
  wrongKeyDirect.start()
  t.after(() => wrongKeyDirect.stop())
  await wrongKeyDirect.waitOnline(5_000)

  const wrongKeyAlias = `ws://192.168.1.98:${wrongKeyDirect.listeningPort}${LINK_PATH}`
  const dialedUrls: string[] = []
  const framesByUrl = new Map<string, string[]>()
  const restoreWs = patchWebSocketForPrivateAlias(
    new Map([[wrongKeyAlias, wrongKeyDirect.url!]]),
    (url, sent) => {
      dialedUrls.push(url)
      framesByUrl.set(url, sent)
    },
  )
  t.after(restoreWs)

  const computer: SavedComputer = {
    server: relayServer.url,
    hostDeviceId: host.deviceId,
    hostKey: host.publicKey,
    name: 'Real-PC',
  }

  ;(globalThis as { __lanTestCloudTokenCalls?: number }).__lanTestCloudTokenCalls = 0
  cloudTokenRequests = 0

  // 1. Wrong-key DirectHostLink fails Noise IK authentication and falls back cleanly to the single Relay!
  const client = await openLinkFn(computer, phone, undefined, {
    lanDirect: {
      budgetMs: 600,
      staggerMs: 40,
      deps: {
        getLocalLanSubnets: async () => [{ ip: '192.168.1.42', prefixLength: 24 }],
        discoverLanServices: async () => [
          { host: '192.168.1.98', port: wrongKeyDirect.listeningPort!, v: '1', tag },
        ],
        loadLanCandidates: async () => [],
      },
    },
  })
  t.after(() => client.close())
  assert.equal(client.getStats().mode, 'Relay')
  const ans = await callBotFn<{ from: string }>(client, 'state', {})
  assert.equal(ans.from, 'real-relay')

  // Verify the unauthenticated LAN peer NEVER received the long-term Relay accessToken or cloud accountToken!
  const lanFrames = framesByUrl.get(wrongKeyAlias) ?? []
  const lanHellos = lanFrames
    .map(raw => JSON.parse(raw) as { type: string; payload: Record<string, unknown> })
    .filter(frame => frame.type === 'hello')
  assert.ok(lanHellos.length >= 1, 'LAN candidate should have received a hello frame')
  for (const frame of lanHellos) {
    assert.equal(typeof frame.payload.accessToken, 'string')
    assert.ok((frame.payload.accessToken as string).length >= 16)
    assert.notEqual(frame.payload.accessToken, phone.accessToken, 'must NEVER send long-term Relay accessToken to LAN candidate')
    assert.equal(frame.payload.accountToken, undefined, 'must NEVER send cloud accountToken to LAN candidate')
  }
  await client.close()

  // 2. Pairing mode (pairingCode provided) NEVER dials any LAN candidate.
  const beforePairDials = dialedUrls.length
  const pairClient = await openLinkFn(computer, phone, 'one-time-pairing-secret', {
    lanDirect: {
      budgetMs: 300,
      deps: {
        getLocalLanSubnets: async () => [{ ip: '192.168.1.42', prefixLength: 24 }],
        discoverLanServices: async () => [{ host: '192.168.1.98', port: wrongKeyDirect.listeningPort!, v: '1', tag }],
        loadLanCandidates: async () => [{ host: '192.168.1.98', port: wrongKeyDirect.listeningPort! }],
      },
    },
  })
  t.after(() => pairClient.close())
  const pairDials = dialedUrls.slice(beforePairDials)
  assert.deepEqual(pairDials, [relayServer.url], 'pairing must never dial LAN candidates')

  // 3. Off-LAN (cellular / empty localSubnets OR different subnet) immediately dials Relay with zero LAN sockets.
  const beforeOffLanDials = dialedUrls.length
  const offLanClient = await openLinkFn(computer, phone, undefined, {
    lanDirect: {
      budgetMs: 300,
      deps: {
        getLocalLanSubnets: async () => [],
        discoverLanServices: async () => [{ host: '192.168.1.98', port: wrongKeyDirect.listeningPort!, v: '1', tag }],
        loadLanCandidates: async () => [{ host: '192.168.1.98', port: wrongKeyDirect.listeningPort! }],
      },
    },
  })
  t.after(() => offLanClient.close())
  assert.deepEqual(dialedUrls.slice(beforeOffLanDials), [relayServer.url])
  assert.equal(offLanClient.getStats().mode, 'Relay')

  const beforeDiffSubnet = dialedUrls.length
  const diffSubnetClient = await openLinkFn(computer, phone, undefined, {
    lanDirect: {
      budgetMs: 300,
      deps: {
        getLocalLanSubnets: async () => [{ ip: '192.168.2.42', prefixLength: 24 }],
        discoverLanServices: async () => [{ host: '192.168.1.98', port: wrongKeyDirect.listeningPort!, v: '1', tag }],
        loadLanCandidates: async () => [{ host: '192.168.1.98', port: wrongKeyDirect.listeningPort! }],
      },
    },
  })
  t.after(() => diffSubnetClient.close())
  assert.deepEqual(dialedUrls.slice(beforeDiffSubnet), [relayServer.url])
  assert.equal(diffSubnetClient.getStats().mode, 'Relay')
  assert.equal(cloudTokenRequests, 0)
})

test('short budget aborts hanging LAN candidate, closes its socket, and falls back quickly to Relay', async (t) => {
  const relayServer = await startRelayServer({ maxNewDevicesPerHour: 1000 })
  t.after(() => relayServer.close())

  const host = makeHost()
  const phone = makeIdentity()
  const tag = lanDiscoveryTag(host.publicKey)

  const hostLink = new HostLink({
    url: relayServer.url,
    identity: host,
    accessToken: randomToken(),
    name: 'Fallback-PC',
    admits: (id, key) => id === phone.deviceId && key === phone.publicKey,
    authorize: (id, key) => id === phone.deviceId && key === phone.publicKey,
    handle: async () => ({ ok: true, value: { api: 1, capabilities: [], boot: 'b-old', seq: 1 } }),
  })
  hostLink.start()
  t.after(() => hostLink.stop())
  await hostLink.waitOnline(5_000)

  // Blackholed LAN candidate: opens and never answers hello.
  let closedBlackhole = false
  const RealWS = globalThis.WebSocket
  const blackholeUrl = `ws://192.168.1.77:8791${LINK_PATH}`
  ;(globalThis as { WebSocket?: unknown }).WebSocket = class {
    onopen: (() => void) | null = null
    onmessage: ((event: { data: unknown }) => void) | null = null
    onerror: (() => void) | null = null
    onclose: (() => void) | null = null
    binaryType = 'arraybuffer'
    readyState = 0
    constructor(url: string | URL, protocols?: string | string[]) {
      if (String(url) !== blackholeUrl) {
        return new RealWS(url, protocols) as never
      }
      setTimeout(() => {
        if (this.readyState === 3) return
        this.readyState = 1
        this.onopen?.()
      }, 0)
    }
    send() {}
    close() {
      if (this.readyState === 3) return
      this.readyState = 3
      closedBlackhole = true
      this.onclose?.()
    }
  } as unknown as typeof WebSocket
  t.after(() => { globalThis.WebSocket = RealWS })

  const computer: SavedComputer = {
    server: relayServer.url,
    hostDeviceId: host.deviceId,
    hostKey: host.publicKey,
    name: 'Fallback-PC',
  }

  const started = Date.now()
  const client = await openLinkFn(computer, phone, undefined, {
    lanDirect: {
      budgetMs: 180,
      deps: {
        getLocalLanSubnets: async () => [{ ip: '192.168.1.42', prefixLength: 24 }],
        discoverLanServices: async () => [{ host: '192.168.1.77', port: 8791, v: '1', tag }],
        loadLanCandidates: async () => [],
      },
    },
  })
  t.after(() => client.close())
  const elapsed = Date.now() - started

  assert.equal(closedBlackhole, true, 'timed-out LAN candidate socket must be closed cleanly')
  assert.ok(elapsed < 2_500, `fallback took too long: ${elapsed}ms`)
  assert.equal(client.getStats().mode, 'Relay')
  // Older host hello without `lanDirect` works cleanly.
  const hello = await callBotFn<{ api: number; lanDirect?: unknown }>(client, 'hello', {})
  assert.equal(hello.api, 1)
  assert.equal(hello.lanDirect, undefined)
})

test('queued stale cached candidates never crowd out fresh mDNS discoveries within LAN_MAX_CANDIDATES', async () => {
  const host = makeHost()
  const tag = lanDiscoveryTag(host.publicKey)
  const computer: SavedComputer = {
    server: 'wss://relay.example.invalid/v1/link',
    hostDeviceId: host.deviceId,
    hostKey: host.publicKey,
    name: 'Stale-Cache-PC',
  }
  const cached: LanCandidate[] = ['10', '11', '12', '13'].map(last => ({ host: `192.168.1.${last}`, port: 8791 }))
  const dials: string[] = []
  let closedWinner = 0
  const fakeClient = { close: async () => { closedWinner += 1 } } as never

  const result = await tryLanDirectConnect({
    computer,
    budgetMs: 1_500,
    discoveryBudgetMs: 500,
    staggerMs: 20,
    dialCandidate: (url) => {
      dials.push(url)
      if (url.startsWith('ws://192.168.1.99:')) return Promise.resolve(fakeClient)
      // Stale DHCP-lease cached entries hang far longer than mDNS resolution.
      return new Promise<never>(() => {})
    },
    deps: {
      getLocalLanSubnets: async () => [{ ip: '192.168.1.42', prefixLength: 24 }],
      discoverLanServices: async () => {
        await new Promise(resolve => setTimeout(resolve, 40))
        return [{ host: '192.168.1.99', port: 8791, v: '1', tag }]
      },
      loadLanCandidates: async () => cached,
    },
  })

  assert.ok(result !== null, 'live mDNS candidate must be dialed and win')
  assert.equal(result.candidate.host, '192.168.1.99')
  assert.equal(result.candidate.source, 'mdns')
  assert.ok(dials.includes('ws://192.168.1.99:8791/v1/link'))
  assert.ok(dials.length <= LAN_MAX_CANDIDATES, `must dial at most ${LAN_MAX_CANDIDATES} candidates, got ${dials.length}`)
  assert.equal(closedWinner, 0, 'winning client must stay open')
})

test('aborting tryLanDirectConnect settles immediately while mDNS discovery is still pending', async () => {
  const host = makeHost()
  const computer: SavedComputer = {
    server: 'wss://relay.example.invalid/v1/link',
    hostDeviceId: host.deviceId,
    hostKey: host.publicKey,
    name: 'Abort-PC',
  }
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 30)

  const started = Date.now()
  await assert.rejects(
    tryLanDirectConnect({
      computer,
      signal: controller.signal,
      budgetMs: 5_000,
      discoveryBudgetMs: 3_000,
      dialCandidate: () => new Promise<never>(() => {}),
      deps: {
        getLocalLanSubnets: async () => [{ ip: '192.168.1.42', prefixLength: 24 }],
        discoverLanServices: () => new Promise<never>(() => {}),
        loadLanCandidates: async () => [{ host: '192.168.1.10', port: 8791 }],
      },
    }),
    (err: unknown) => (err as { code?: string })?.code === 'LINK_ABORTED',
  )
  assert.ok(Date.now() - started < 500, 'abort must settle without waiting for mDNS or budget timers')
})

test('per-host LAN Direct opt-in gates default Android openLink and clears on disable or hostKey change', async (t) => {
  const { storage } = makeMemoryStorage()
  setLanCacheStorageForTest(storage)
  t.after(async () => { await clearAllLanCandidates(); setLanCacheStorageForTest(null) })

  const host = makeHost()
  const otherHost = makeHost()
  const phone = makeIdentity()
  const computer: SavedComputer = {
    // Unreachable loopback Relay fails fast after LAN-first probing is decided.
    server: 'ws://127.0.0.1:1/v1/link',
    hostDeviceId: host.deviceId,
    hostKey: host.publicKey,
    name: 'OptIn-PC',
  }

  await setLanDirectOptIn(host.deviceId, host.publicKey, true)
  assert.equal(await hasLanDirectOptIn(host.deviceId, host.publicKey), true)
  assert.equal(await hasLanDirectOptIn(host.deviceId, otherHost.publicKey), false, 'opt-in is bound to pinned hostKey')

  await setLanDirectOptIn(host.deviceId, host.publicKey, false)
  assert.equal(await hasLanDirectOptIn(host.deviceId, host.publicKey), false)

  const nativeCalls: string[] = []
  const nativeModules = (globalThis as { __lanTestNativeModules?: Record<string, unknown> }).__lanTestNativeModules!
  nativeModules.DsBotLanDiscovery = {
    getLocalLanSubnets: async () => {
      nativeCalls.push('subnets')
      return [{ ip: '192.168.1.42', prefixLength: 24 }]
    },
    discoverLanServices: async () => {
      nativeCalls.push('discover')
      return []
    },
  }
  t.after(() => { delete nativeModules.DsBotLanDiscovery })

  // 1. Default Android connect without observed LAN Direct opt-in: zero mDNS / subnet probing.
  await assert.rejects(openLinkFn(computer, phone, undefined, { handshakeTimeoutMs: 1_000 }))
  assert.deepEqual(nativeCalls, [], 'never opted-in host must not trigger native LAN probing on default connect')

  // 2. Host opted in (observed via hello/feed hint): default Android connect probes LAN.
  await setLanDirectOptIn(host.deviceId, host.publicKey, true)
  await assert.rejects(openLinkFn(computer, phone, undefined, { handshakeTimeoutMs: 1_000 }))
  assert.deepEqual(nativeCalls, ['subnets', 'discover'])

  // 3. Opt-in revoked (e.g. host disabled LAN Direct or switched mode): back to zero probing.
  nativeCalls.length = 0
  await setLanDirectOptIn(host.deviceId, host.publicKey, false)
  await assert.rejects(openLinkFn(computer, phone, undefined, { handshakeTimeoutMs: 1_000 }))
  assert.deepEqual(nativeCalls, [])

  // 4. clearLanDirectOptIn (called by removeComputer) clears opt-in by hostDeviceId alone.
  await setLanDirectOptIn(host.deviceId, host.publicKey, true)
  assert.equal(await hasLanDirectOptIn(host.deviceId, host.publicKey), true)
  await clearLanDirectOptIn(host.deviceId)
  assert.equal(await hasLanDirectOptIn(host.deviceId, host.publicKey), false)
})

test('fast-failing stale cached entries preserve dedicated dial slots for delayed mDNS and release deferred cache if mDNS is empty', async () => {
  const host = makeHost()
  const tag = lanDiscoveryTag(host.publicKey)
  const computer: SavedComputer = {
    server: 'wss://relay.example.invalid/v1/link',
    hostDeviceId: host.deviceId,
    hostKey: host.publicKey,
    name: 'FastFail-Cache-PC',
  }
  const staleCached: LanCandidate[] = ['10', '11', '12', '13'].map(last => ({ host: `192.168.1.${last}`, port: 8791 }))
  const fakeClient = { close: async () => {} } as never

  // Case A: All stale cached entries reject immediately (ECONNREFUSED), while NSD resolves 60ms later.
  const dialsA: string[] = []
  const resA = await tryLanDirectConnect({
    computer,
    budgetMs: 1_200,
    discoveryBudgetMs: 500,
    staggerMs: 10,
    dialCandidate: async (url) => {
      dialsA.push(url)
      if (url.startsWith('ws://192.168.1.99:')) return fakeClient
      throw new Error('ECONNREFUSED')
    },
    deps: {
      getLocalLanSubnets: async () => [{ ip: '192.168.1.42', prefixLength: 24 }],
      discoverLanServices: async () => {
        await new Promise(resolve => setTimeout(resolve, 60))
        return [{ host: '192.168.1.99', port: 8791, v: '1', tag }]
      },
      loadLanCandidates: async () => staleCached,
    },
  })
  assert.ok(resA !== null, 'delayed mDNS candidate must still have a reserved dial slot')
  assert.equal(resA.candidate.host, '192.168.1.99')
  assert.equal(resA.candidate.source, 'mdns')
  assert.ok(dialsA.length <= LAN_MAX_CANDIDATES)

  // Case B: mDNS returns empty; deferred cached entry #3 is released and dialed after discovery finishes.
  const dialsB: string[] = []
  const resB = await tryLanDirectConnect({
    computer,
    budgetMs: 1_200,
    discoveryBudgetMs: 500,
    staggerMs: 10,
    dialCandidate: async (url) => {
      dialsB.push(url)
      if (url.startsWith('ws://192.168.1.12:')) return fakeClient
      throw new Error('ECONNREFUSED')
    },
    deps: {
      getLocalLanSubnets: async () => [{ ip: '192.168.1.42', prefixLength: 24 }],
      discoverLanServices: async () => {
        await new Promise(resolve => setTimeout(resolve, 40))
        return []
      },
      loadLanCandidates: async () => staleCached,
    },
  })
  assert.ok(resB !== null, 'deferred cached entry must be tried when mDNS finds nothing')
  assert.equal(resB.candidate.host, '192.168.1.12')
  assert.ok(dialsB.length <= LAN_MAX_CANDIDATES)
})

test('failed LAN direct dials never issue cleartext HTTP /v1/auth-info capacity probes', async (t) => {
  const host = makeHost()
  const phone = makeIdentity()
  const tag = lanDiscoveryTag(host.publicKey)
  const computer: SavedComputer = {
    server: 'ws://127.0.0.1:1/v1/link',
    hostDeviceId: host.deviceId,
    hostKey: host.publicKey,
    name: 'NoProbe-PC',
  }
  const origFetch = globalThis.fetch
  const probedUrls: string[] = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    probedUrls.push(url)
    return origFetch(input, init)
  }) as typeof fetch
  t.after(() => { globalThis.fetch = origFetch })

  const RealWS = globalThis.WebSocket
  const failingLanUrl = `ws://192.168.1.88:8791${LINK_PATH}`
  ;(globalThis as { WebSocket?: unknown }).WebSocket = class {
    onopen: (() => void) | null = null
    onmessage: ((event: { data: unknown }) => void) | null = null
    onerror: ((event: unknown) => void) | null = null
    onclose: ((event: { code: number; reason: string; wasClean: boolean }) => void) | null = null
    binaryType = 'arraybuffer'
    readyState = 0
    constructor(url: string | URL, protocols?: string | string[]) {
      if (String(url) !== failingLanUrl) return new RealWS(url, protocols) as never
      setTimeout(() => {
        this.readyState = 3
        this.onerror?.(new Error('connect ECONNREFUSED'))
        this.onclose?.({ code: 1006, reason: '', wasClean: false })
      }, 5)
    }
    send() {}
    close() { this.readyState = 3 }
  } as unknown as typeof WebSocket
  t.after(() => { globalThis.WebSocket = RealWS })

  await assert.rejects(openLinkFn(computer, phone, undefined, {
    handshakeTimeoutMs: 500,
    lanDirect: {
      budgetMs: 250,
      deps: {
        getLocalLanSubnets: async () => [{ ip: '192.168.1.42', prefixLength: 24 }],
        discoverLanServices: async () => [{ host: '192.168.1.88', port: 8791, v: '1', tag }],
        loadLanCandidates: async () => [],
      },
    },
  }))
  assert.equal(
    probedUrls.some(url => url.includes('192.168.1.88')),
    false,
    `LAN dial must not probe cleartext HTTP capacity endpoint, got: ${JSON.stringify(probedUrls)}`,
  )
})
