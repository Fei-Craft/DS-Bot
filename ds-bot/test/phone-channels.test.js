import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { apply } from '../index.js'
import {
  MAX_HOST_CHANNELS,
  RelayTransport,
  RpcClient,
  SecureTransport,
  deviceIdFor,
  generateKeyPair,
  parsePairingUri,
  randomToken,
} from '../link.js'
import { startRelayServer } from '../../link/server/server.ts'
import { fakeContext } from './fake-ctx.js'
import { makeFakeTailscale } from './fake-tailscale.js'
import { EventEmitter } from 'node:events'
import {
  BROWSER_ALLOWED,
  DEFAULT_SERVER,
  install as installPhone,
  migratePhoneData,
  remoteAccessError,
  remoteState,
} from '../src/host/phone.js'
import { CAPABILITIES } from '../src/host/mobile.js'
import { TEAM_ENDPOINTS, isComputerOnlyEndpoint } from '../src/shared/remote-endpoints.js'
import {
  isDirectLanBindIp,
  listPrivateLanAddresses,
  validateDirectLanBindIp,
} from '../src/host/phone-transports.js'
import {
  HostChannelRegistry,
  channelSecretKey,
  createDirectLanProvider,
  createTailscaleProvider,
  declaredSecretFieldKeys,
} from '../src/host/phone-channels/index.js'
import { SECRET_NAME } from '../src/host/secrets.js'

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 } },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

const server = await startRelayServer({ maxNewDevicesPerHour: 1000 })
after(() => server.close())

async function until(read, check, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  do {
    const value = await read()
    if (check(value)) return value
    await new Promise(resolve => setTimeout(resolve, 25))
  } while (Date.now() < deadline)
  throw new Error('timed out waiting for condition')
}

function makeFakeChild() {
  const child = new EventEmitter()
  child.stderr = new EventEmitter()
  child.exitCode = null
  child.killed = false
  child.kill = (sig) => {
    child.killed = true
    child.exitCode = 0
    queueMicrotask(() => child.emit('exit', 0, sig ?? 'SIGTERM'))
    return true
  }
  return child
}

function connectClient(url, hostDeviceId, hostKey, hello = {}, keys = generateKeyPair(), token = randomToken()) {
  const self = { deviceId: deviceIdFor(keys.publicKey), ...keys }
  const relay = new RelayTransport(url, {
    deviceId: self.deviceId,
    identityKey: self.publicKey,
    accessToken: token,
    targetDeviceId: hostDeviceId,
  })
  const secure = new SecureTransport(relay, self, { deviceId: hostDeviceId, identityKey: hostKey }, {
    hello,
    handshakeTimeoutMs: 3_000,
  })
  const client = new RpcClient(secure, 5_000)
  return { client, keys, token, deviceId: self.deviceId }
}

function openFullHost(home) {
  const ctx = fakeContext()
  ctx.workspaceRegistry = { get: () => undefined, list: () => [] }
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (route) => { ctx.route = route; return register(route) }
  const rt = apply(ctx, { home, github: false })
  const call = async (endpoint, payload) => (
    await (await ctx.route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))).json()
  )
  return { ctx, rt, call }
}

test('secret-keys encodes channel IDs losslessly without collisions and always satisfies SECRET_NAME', () => {
  const pairs = [
    ['a-b', 'token'],
    ['a_b', 'token'],
    ['a.b', 'token'],
    ['a', 'b_c'],
    ['a_b', 'c'],
    ['plugin-cf-1', 'apiKey'],
    ['plugin-cf-1', 'apikey'],
    ['plugin-cf-1', 'api_key'],
    ['plugin-cf-1', 'api-key'],
    ['very-long-channel-identifier-0123456789-abcdefghijklmnopqrstuvwx', 'tunnel_secret_token'],
    ['very-long-channel-identifier-0123456789-abcdefghijklmnopqrstuvwy', 'tunnel_secret_token'],
  ]
  const keys = pairs.map(([id, field]) => channelSecretKey(id, field))
  assert.equal(new Set(keys).size, keys.length, 'every distinct (channelId, fieldKey) tuple must map to a unique Vault key')
  for (const key of keys) {
    assert.equal(SECRET_NAME.test(key), true, `Vault key "${key}" must satisfy SECRET_NAME (<= 64 chars)`)
  }
  // Overflow SHA-256 format uses distinct `__H_` tag that cannot collide with lossless format.
  assert.ok(keys[9].startsWith('LINK_CHANNEL__H_'))
  assert.equal(keys[9].length, 64)
  assert.ok(keys[0].startsWith('LINK_CHANNEL_A_DB__TOKEN'))

  const fields = declaredSecretFieldKeys({
    fields: [
      { key: 'hostname', type: 'text' },
      { key: 'token', type: 'secret', secret: true },
      { key: 'backupKey', type: 'text', secret: true },
      { key: 'plain', type: 'text', secret: false },
    ],
  })
  assert.deepEqual(fields, ['token', 'backupKey'])
})

test('direct-lan validator and NIC scanner accept only concrete private RFC1918/ULA IPs and reject 0.0.0.0, ::, loopback, link-local, and Tailscale', () => {
  for (const good of ['192.168.1.42', '10.0.5.12', '172.16.0.9', '172.31.255.254', 'fd12:3456:789a::1', 'fc00::42']) {
    assert.equal(isDirectLanBindIp(good), true, `expected ${good} to be valid private LAN IP`)
    assert.equal(validateDirectLanBindIp(good), good)
  }
  for (const bad of [
    '0.0.0.0',
    '::',
    '127.0.0.1',
    '::1',
    '169.254.10.20',
    'fe80::1',
    '100.64.0.5',
    '100.127.255.254',
    'fd7a:115c:a1e0::1',
    '8.8.8.8',
    '2001:db8::1',
    'localhost',
  ]) {
    assert.equal(isDirectLanBindIp(bad), false, `expected ${bad} to be rejected`)
    assert.throws(() => validateDirectLanBindIp(bad), /private RFC1918/i)
  }

  const list = listPrivateLanAddresses(() => ({
    lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    tailscale0: [
      { address: '100.88.1.2', family: 'IPv4', internal: false },
      { address: 'fd7a:115c:a1e0::42', family: 'IPv6', internal: false },
    ],
    en1: [
      { address: '169.254.12.34', family: 'IPv4', internal: false },
      { address: 'fe80::1234', family: 'IPv6', internal: false },
      { address: '203.0.113.5', family: 'IPv4', internal: false },
    ],
    docker0: [{ address: '172.17.0.1', family: 'IPv4', internal: false }],
    en0: [
      { address: '192.168.1.42', family: 'IPv4', internal: false },
      { address: 'fd12:3456:789a::5', family: 'IPv6', internal: false },
    ],
  }))
  assert.deepEqual(list.map(e => e.address), ['192.168.1.42', 'fd12:3456:789a::5', '172.17.0.1'])
})

test('direct-lan binds concrete private IP (never 0.0.0.0), rebinds on DHCP IP change, and broadcasts link-channels to phones only', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-direct-lan-dhcp-'))
  const ctx = fakeContext()
  const listeners = []
  let currentLanIp = '192.168.1.42'
  let fakePort = 18789
  const rt = {
    home,
    ctx,
    state: { revision: 1 },
    load: async () => {},
    readOnly: () => undefined,
    feedTap: () => () => {},
    notifyLive: () => {},
  }
  installPhone(rt, {
    networkInterfacesFn: () => ({
      en0: currentLanIp ? [{ address: currentLanIp, family: 'IPv4', internal: false }] : [],
      tailscale0: [{ address: '100.77.8.9', family: 'IPv4', internal: false }],
    }),
    directLanRefreshMs: 60,
    directListenerFactory: async ({ host, port, onStatus }) => {
      assert.notEqual(host, '0.0.0.0', 'direct-lan must never bind 0.0.0.0')
      assert.notEqual(host, '::', 'direct-lan must never bind ::')
      const entry = {
        host,
        port: port === 0 ? ++fakePort : port,
        stopped: false,
        onStatus,
        async stop() { entry.stopped = true },
      }
      listeners.push(entry)
      return entry
    },
  })
  rt.phoneServe(async (endpoint, payload) => {
    if (endpoint === 'link-channels') return { ok: true, value: await rt.phoneEndpoint('link-channels', payload) }
    return { ok: true, value: endpoint }
  })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  // Enable official/custom relay alongside direct-lan so a phone and browser can observe live link-channels broadcasts.
  await rt.phoneEndpoint('phone-set', { server: server.url, on: true })
  await rt.phoneEndpoint('phone-channel-add', {
    id: 'direct-lan',
    type: 'builtin:direct-lan',
    enabled: true,
    priority: 10,
    config: { bindMode: 'auto', port: 8789 },
  })
  await until(async () => rt.phoneView(), v => v.channels.find(c => c.id === 'direct-lan')?.status === 'online'
    && v.channels.find(c => c.id === 'custom-relay')?.status === 'online')
  assert.equal(listeners[0].host, '192.168.1.42')
  assert.equal(listeners[0].port, 8789)

  // Pair a phone and a browser over the custom-relay channel.
  const pair1 = await rt.phoneEndpoint('phone-pair', {})
  const phoneOffer = parsePairingUri(pair1.pairing.uri)
  const phoneConn = connectClient(server.url, phoneOffer.hostDeviceId, phoneOffer.hostKey, { pairingCode: phoneOffer.code, name: 'Pixel' })
  t.after(() => phoneConn.client.close())
  await phoneConn.client.connect()

  const pair2 = await rt.phoneEndpoint('phone-pair', {})
  const browserOffer = parsePairingUri(pair2.pairing.browserUri)
  const browserConn = connectClient(server.url, browserOffer.hostDeviceId, browserOffer.hostKey, { pairingCode: browserOffer.code, name: 'Chrome' })
  t.after(() => browserConn.client.close())
  await browserConn.client.connect()

  const phoneEvents = []
  const browserEvents = []
  phoneConn.client.onEvent(e => phoneEvents.push(e))
  browserConn.client.onEvent(e => browserEvents.push(e))

  // Simulate DHCP IP change: 192.168.1.42 -> 192.168.1.99.
  currentLanIp = '192.168.1.99'
  await until(() => listeners.length, n => n >= 2)
  assert.equal(listeners[0].stopped, true, 'old direct-lan listener must be stopped cleanly on DHCP change')
  assert.equal(listeners[1].host, '192.168.1.99')

  const pushed = await until(
    () => phoneEvents.find(e => e.event === 'link-channels'
      && e.data?.channels?.some(ch => ch.id === 'direct-lan' && ch.dial?.url === 'ws://192.168.1.99:8789/v1/link')),
    Boolean,
  )
  assert.ok(pushed.data.version > 0)
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(browserEvents.some(e => e.event === 'link-channels'), false, 'paired browser must never receive link-channels broadcast')

  // Simulate listener error (`onStatus('offline')`) on same IP -> forces clean rebind.
  listeners[1].onStatus?.('offline')
  await until(() => listeners.length, n => n >= 3)
  assert.equal(listeners[1].stopped, true, 'errored direct-lan listener must be stopped before rebinding')
  assert.equal(listeners[2].host, '192.168.1.99')

  // Rejects 0.0.0.0 and :: in createLocalDirectListener directly as defense-in-depth.
  await assert.rejects(() => rt.phoneChannels.createLocalDirectListener({ host: '0.0.0.0', port: 0 }), /0\.0\.0\.0/)
  await assert.rejects(() => rt.phoneChannels.createLocalDirectListener({ host: '::', port: 0 }), /::/)
})

test('concurrent multi-channel startup runs Tailscale Serve (localPort: 0), SSH managed (localPort: 0), and custom relay on one shared HostLinkHub with zero port 8789 collision', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-multi-concurrent-'))
  const ctx = fakeContext()
  const fakeTailscale = makeFakeTailscale()
  const sshChildren = []
  const rt = {
    home,
    ctx,
    state: { revision: 1 },
    load: async () => {},
    readOnly: () => undefined,
    feedTap: () => () => {},
    notifyLive: () => {},
  }
  installPhone(rt, {
    probeTailscaleFn: async () => ({
      installed: true,
      cliPath: '/usr/local/bin/tailscale',
      running: true,
      backendState: 'Running',
      ip: '100.77.8.9',
      dnsName: 'desk.tail99.ts.net',
      nodeName: 'desk',
      httpsEnabled: true,
    }),
    probeSshFn: async () => ({ available: true, version: 'OpenSSH_9.9' }),
    execFileFn: fakeTailscale.execFileFn,
    spawnFn: () => {
      const child = makeFakeChild()
      sshChildren.push(child)
      queueMicrotask(() => child.stderr.emit('data', 'debug1: remote forward success for: listen 127.0.0.1:8787\n'))
      return child
    },
    sshReadyGraceMs: 50,
  })
  rt.phoneServe(async (endpoint, payload) => {
    if (endpoint === 'link-channels') return { ok: true, value: await rt.phoneEndpoint('link-channels', payload) }
    return { ok: true, value: { endpoint } }
  })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  // Enable 3 channels simultaneously without specifying localPort -> Tailscale Serve & SSH managed both default to 0.
  await rt.phoneEndpoint('phone-set', { server: server.url, on: true })
  await rt.phoneEndpoint('phone-channel-add', {
    id: 'tailscale',
    type: 'builtin:tailscale',
    enabled: true,
    priority: 20,
    config: { useServe: true, servePort: 8443 },
  })
  await rt.phoneEndpoint('phone-channel-add', {
    id: 'ssh',
    type: 'builtin:ssh',
    enabled: true,
    priority: 30,
    config: { managed: true, target: 'alice@vps.example', publicUrl: 'wss://ssh.example.com/v1/link' },
  })

  const view = await until(
    async () => rt.phoneView(),
    v => ['tailscale', 'ssh', 'custom-relay'].every(id => v.channels.find(c => c.id === id)?.status === 'online'),
  )
  const tsCh = view.channels.find(c => c.id === 'tailscale')
  const sshCh = view.channels.find(c => c.id === 'ssh')
  const relayCh = view.channels.find(c => c.id === 'custom-relay')
  assert.equal(tsCh.config.localPort, 0, 'Tailscale Serve must default localPort to 0')
  assert.equal(sshCh.config.localPort, 0, 'SSH managed tunnel must default localPort to 0')
  assert.ok(tsCh.listening.port > 0 && sshCh.listening.port > 0)
  assert.notEqual(tsCh.listening.port, sshCh.listening.port, 'concurrent loopback listeners must bind distinct ephemeral ports')
  assert.equal(tsCh.listening.host, '127.0.0.1')
  assert.equal(sshCh.listening.host, '127.0.0.1')
  assert.equal(relayCh.status, 'online')

  // Pair a phone over the custom-relay channel, then connect the SAME phone directly to the SSH local listener
  // -> shared HostLinkHub accepts it without re-pairing and triggers cross-channel CONNECTION_REPLACED!
  const paired = await rt.phoneEndpoint('phone-pair', {})
  const offer = parsePairingUri(paired.pairing.uri)
  assert.ok(paired.pairing.uri.length <= 420, `pairing URI must be <= 420 chars (got ${paired.pairing.uri.length})`)
  assert.ok(Array.isArray(offer.alt) && offer.alt.length === 2, `expected 2 compact alt URLs, got ${JSON.stringify(offer.alt)}`)

  // browserUri must have ZERO alt params and use the online webRemote-capable channel.
  assert.ok(paired.pairing.browserUri)
  const browserUrlObj = new URL(paired.pairing.browserUri)
  assert.deepEqual(browserUrlObj.searchParams.getAll('alt'), [], 'browserUri must never include alt URLs')
  const parsedBrowserOffer = parsePairingUri(paired.pairing.browserUri)
  assert.equal(parsedBrowserOffer.server, server.url)

  const connA = connectClient(server.url, offer.hostDeviceId, offer.hostKey, { pairingCode: offer.code, name: 'Pixel' })
  t.after(() => connA.client.close())
  await connA.client.connect()
  const replaced = new Promise(resolve => connA.client.onClose(resolve))

  const directUrl = `ws://127.0.0.1:${sshCh.listening.port}/v1/link`
  const connB = connectClient(directUrl, offer.hostDeviceId, offer.hostKey, { name: 'Pixel' }, connA.keys, connA.token)
  t.after(() => connB.client.close())
  await connB.client.connect()
  assert.equal((await connB.client.rpc('bot', { endpoint: 'hello', payload: {} })).ok, true)
  await replaced

  // Atomic phone-remove disconnects active device on the shared hub regardless of which channel it uses.
  const removedClosed = new Promise(resolve => connB.client.onClose(resolve))
  await rt.phoneEndpoint('phone-remove', { id: connA.deviceId })
  await removedClosed
})

test('phone.json v1 -> v2 migration preserves legacy mode, server, tailscale, ssh, devices, and tailscaleServeOwned losslessly', () => {
  const v1 = {
    on: true,
    mode: 'tailscale',
    server: 'wss://saved-custom.example/v1/link',
    tailscale: { useServe: true, servePort: 8443, localPort: 0, publicUrl: 'wss://ts.example/v1/link' },
    ssh: { managed: true, target: 'alice@bastion', sshPort: 2222, identityFile: '~/.ssh/id', remoteBind: '0.0.0.0', remotePort: 9001, localPort: 8799, publicUrl: '' },
    tailscaleServeOwned: { byPort: { '8443': ['http://127.0.0.1:41234'] } },
    devices: [{ deviceId: 'd-1', identityKey: 'k-1', name: 'Phone', pairedAt: 100 }],
  }
  const migrated = migratePhoneData(structuredClone(v1))
  assert.equal(migrated.version, 2)
  assert.equal(migrated.on, true)
  assert.equal(migrated.channelSyncVersion, 1)
  assert.deepEqual(migrated.tailscaleServeOwned, v1.tailscaleServeOwned)
  assert.deepEqual(migrated.devices, v1.devices)
  assert.equal('mode' in migrated, false)
  assert.equal('server' in migrated, false)

  const byType = new Map(migrated.channels.map(c => [c.type, c]))
  assert.equal(byType.get('builtin:tailscale').enabled, true)
  assert.deepEqual(byType.get('builtin:tailscale').config, v1.tailscale)
  assert.equal(byType.get('builtin:ssh').enabled, false)
  assert.deepEqual(byType.get('builtin:ssh').config, v1.ssh)
  assert.equal(byType.get('builtin:custom-relay').enabled, false)
  assert.deepEqual(byType.get('builtin:custom-relay').config, { server: 'wss://saved-custom.example/v1/link' })
  assert.equal(byType.get('builtin:official-relay').enabled, false)

  // Legacy without `mode` and custom server migrates to enabled custom-relay.
  const customOnly = migratePhoneData({ on: false, server: 'wss://legacy.example/v1/link' })
  assert.equal(customOnly.version, 2)
  assert.equal(customOnly.channels.find(c => c.type === 'builtin:custom-relay').enabled, true)
  assert.equal(customOnly.channels.find(c => c.type === 'builtin:official-relay').enabled, false)

  // Legacy with DEFAULT_SERVER migrates to enabled official-relay.
  const officialOnly = migratePhoneData({ on: false, server: DEFAULT_SERVER })
  assert.equal(officialOnly.version, 2)
  assert.equal(officialOnly.channels.length, 1)
  assert.equal(officialOnly.channels[0].type, 'builtin:official-relay')
  assert.equal(officialOnly.channels[0].enabled, true)
})

test('link-channels is phone-allowed, browser-refused, stripped in browserFeedPayload, and phone-channel-* routes are computer-only', async (t) => {
  assert.equal(CAPABILITIES.includes('link-channels'), true)
  assert.equal(TEAM_ENDPOINTS.has('link-channels'), true)
  assert.equal(BROWSER_ALLOWED.has('link-channels'), false)
  for (const ep of ['phone-channel-add', 'phone-channel-update', 'phone-channel-remove', 'phone-channel-reorder', 'phone-channel-test']) {
    assert.equal(isComputerOnlyEndpoint(ep), true, `${ep} must be computer-only`)
    assert.equal(remoteAccessError({ deviceId: 'p1', kind: 'phone' }, ep)?.code, 'bot/refused')
    assert.equal(remoteAccessError({ deviceId: 'b1', kind: 'browser' }, ep)?.code, 'bot/refused')
  }
  assert.equal(remoteAccessError({ deviceId: 'p1', kind: 'phone' }, 'link-channels'), undefined)
  assert.equal(remoteAccessError({ deviceId: 'b1', kind: 'browser' }, 'link-channels')?.code, 'bot/refused')

  const home = mkdtempSync(join(tmpdir(), 'dsb-link-channels-acl-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const desk = openFullHost(home)
  t.after(async () => { await desk.ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  await desk.call('phone-set', { server: server.url, on: true })
  await until(() => desk.call('state', {}), s => s.value.phone.status === 'online')

  const pair1 = await desk.call('phone-pair', {})
  const phoneOffer = parsePairingUri(pair1.value.pairing.uri)
  const phoneConn = connectClient(server.url, phoneOffer.hostDeviceId, phoneOffer.hostKey, { pairingCode: phoneOffer.code, name: 'Phone' })
  t.after(() => phoneConn.client.close())
  await phoneConn.client.connect()

  const pair2 = await desk.call('phone-pair', {})
  const browserOffer = parsePairingUri(pair2.value.pairing.browserUri)
  const browserConn = connectClient(server.url, browserOffer.hostDeviceId, browserOffer.hostKey, { pairingCode: browserOffer.code, name: 'Chrome' })
  t.after(() => browserConn.client.close())
  await browserConn.client.connect()

  // Hello advertises `link-channels`.
  const helloRes = await phoneConn.client.rpc('bot', { endpoint: 'hello', payload: {} })
  assert.equal(helloRes.ok, true)
  assert.equal(helloRes.value.capabilities.includes('link-channels'), true)

  // Phone can call `link-channels`; browser is refused fail-closed.
  const phoneSnap = await phoneConn.client.rpc('bot', { endpoint: 'link-channels', payload: {} })
  assert.equal(phoneSnap.ok, true)
  assert.equal(typeof phoneSnap.value.version, 'number')
  assert.equal(phoneSnap.value.channels.length, 1)
  assert.equal(phoneSnap.value.channels[0].id, 'custom-relay')
  assert.equal(phoneSnap.value.channels[0].hostOnline, true)
  assert.equal(phoneSnap.value.channels[0].capabilities.webRemote, true)

  const browserSnap = await browserConn.client.rpc('bot', { endpoint: 'link-channels', payload: {} })
  assert.equal(browserSnap.ok, false)
  assert.equal(browserSnap.error.code, 'bot/refused')

  // Even if published directly onto the host feed, browserFeedPayload strips `link-channels` for browsers.
  const phoneEvents = []
  const browserEvents = []
  phoneConn.client.onEvent(e => phoneEvents.push(e))
  browserConn.client.onEvent(e => browserEvents.push(e))
  desk.rt.publishFeed('link-channels', { version: 99, channels: [] })
  await until(() => phoneEvents, list => list.some(e => e.event === 'link-channels' && e.data?.version === 99))
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(browserEvents.some(e => e.event === 'link-channels'), false, 'browserFeedPayload must strip link-channels')

  // remoteState() strips `channels` and `availableProviders` from state.phone.
  const localPhone = (await desk.call('state', {})).value.phone
  assert.ok(Array.isArray(localPhone.channels) && localPhone.channels.length >= 1)
  assert.ok(Array.isArray(localPhone.availableProviders) && localPhone.availableProviders.length >= 5)

  const phoneState = await phoneConn.client.rpc('bot', { endpoint: 'state', payload: {} })
  assert.equal(Object.hasOwn(phoneState.value.phone, 'channels'), false)
  assert.equal(Object.hasOwn(phoneState.value.phone, 'availableProviders'), false)
  const sanitized = remoteState({ phone: localPhone })
  assert.equal(Object.hasOwn(sanitized.phone, 'channels'), false)
  assert.equal(Object.hasOwn(sanitized.phone, 'availableProviders'), false)
})

test('Secret Vault vault-locked status, onSecretsChanged auto-reconcile, diagnostic secret redaction, and exact Vault cleanup on phone-channel-remove', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-channel-vault-'))
  const ctx = fakeContext()
  let vaultLocked = true
  const vault = new Map()
  const secretListeners = new Set()
  const deletedVaultKeys = []
  const setVaultCalls = []

  const rt = {
    home,
    ctx,
    state: { revision: 1 },
    load: async () => {},
    readOnly: () => undefined,
    feedTap: () => () => {},
    notifyLive: () => {},
    loadSecrets: async () => {},
    secretStoreStatus: () => ({ mode: 'encrypted', locked: vaultLocked, source: vaultLocked ? null : 'user' }),
    secretValue: (name) => (vaultLocked ? undefined : vault.get(name)),
    secretEndpoint: async (ep, body) => {
      if (vaultLocked) throw new Error('The secrets store is locked.')
      if (ep === 'secret-set') {
        setVaultCalls.push({ name: body.name, scope: body.scope })
        vault.set(body.name, body.value)
        for (const fn of secretListeners) fn()
        return { name: body.name }
      }
      if (ep === 'secret-delete') {
        deletedVaultKeys.push(body.name)
        if (!vault.has(body.name)) throw new Error('No such key')
        vault.delete(body.name)
        for (const fn of secretListeners) fn()
        return true
      }
      return null
    },
    onSecretsChanged: (fn) => { secretListeners.add(fn); return () => secretListeners.delete(fn) },
    redactSecrets: (text) => {
      let out = text
      for (const value of vault.values()) {
        if (value) out = out.replaceAll(value, '[secret]')
      }
      return out
    },
  }
  installPhone(rt)
  rt.phoneServe(async () => ({ ok: true, value: {} }))
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  let startCalls = 0
  let failOnceWithSecret = true
  const secretProvider = {
    type: 'plugin:vault-tunnel',
    name: 'Vault Tunnel',
    defaultScope: 'wan',
    defaultPriority: 35,
    supportsWebRemote: false,
    usesCloudAuth: false,
    multiInstance: true,
    fields: [
      { key: 'hostname', label: 'Host', type: 'text', required: true },
      { key: 'token', label: 'Token', type: 'secret', secret: true, required: true },
    ],
    validateConfig: (raw) => ({ hostname: String(raw.hostname ?? '').trim() }),
    create(chCtx, config) {
      let state = 'off'
      let error
      const listeners = new Set()
      const notify = () => listeners.forEach(fn => fn())
      return {
        async start() {
          startCalls += 1
          const res = await chCtx.getSecret('token')
          if (res.status === 'vault-locked') { state = 'vault-locked'; error = 'Unlock Secrets vault'; notify(); return }
          if (res.status !== 'ok') { state = 'offline'; error = 'Missing token'; notify(); return }
          if (failOnceWithSecret) {
            failOnceWithSecret = false
            throw new Error(`tunnel auth failed with ${res.value}`)
          }
          state = 'online'
          error = undefined
          notify()
        },
        async stop() { state = 'off'; notify() },
        status: () => ({ state, ...(error ? { error } : {}) }),
        endpoints: () => (state === 'online'
          ? [{ driver: 'ws-link', scope: 'wan', dial: { driver: 'ws-link', url: `wss://${config.hostname}/v1/link` } }]
          : []),
        onChange: fn => { listeners.add(fn); return () => listeners.delete(fn) },
      }
    },
  }
  rt.phoneChannels.registerProvider(secretProvider)

  // Unlock briefly to configure two sibling channels whose IDs share a prefix (`cf` and `cf-2`)
  // plus an unrelated secret sharing prefix `LINK_CHANNEL_CF`.
  const fixtureVal1 = ['fixture', 'channel', 'one'].join('-')
  const fixtureVal1Updated = ['fixture', 'channel', 'one', 'next'].join('-')
  const fixtureVal2 = ['fixture', 'channel', 'two'].join('-')
  vaultLocked = false
  vault.set('LINK_CHANNEL_CF_UNRELATED', 'keep-this-unrelated-secret')
  await rt.phoneEndpoint('phone-channel-add', {
    id: 'cf',
    type: 'plugin:vault-tunnel',
    enabled: true,
    config: { hostname: 'a.example.com' },
    secrets: { token: fixtureVal1 },
  })
  await rt.phoneEndpoint('phone-channel-add', {
    id: 'cf-2',
    type: 'plugin:vault-tunnel',
    enabled: false,
    config: { hostname: 'b.example.com' },
    secrets: { token: fixtureVal2 },
  })

  // Secrets must NEVER be written to phone.json plaintext and must have scope: [].
  const onDisk = readFileSync(join(home, 'phone.json'), 'utf8')
  assert.equal(onDisk.includes(fixtureVal1), false)
  assert.equal(onDisk.includes(fixtureVal2), false)
  assert.equal(setVaultCalls.every(call => Array.isArray(call.scope) && call.scope.length === 0), true)

  // Lock the vault before turning phone access on -> channel status must be `'vault-locked'` (NOT missing/error).
  vaultLocked = true
  await rt.phoneEndpoint('phone-set', { on: true })
  const lockedView = await until(
    async () => rt.phoneView(),
    v => v.channels.find(c => c.id === 'cf')?.status === 'vault-locked',
  )
  assert.equal(lockedView.channels.find(c => c.id === 'cf').secretStatus.token, 'vault-locked')
  assert.equal(startCalls, 0, 'vault-locked channel must not launch until unlocked')

  // Unlock the vault and notify `onSecretsChanged` -> auto-reconciles!
  // First start throws an error containing the secret value -> verify secret is redacted!
  vaultLocked = false
  for (const fn of secretListeners) fn()
  const errView = await until(
    async () => rt.phoneView(),
    v => v.channels.find(c => c.id === 'cf')?.status === 'error',
  )
  assert.equal(errView.channels.find(c => c.id === 'cf').error.includes(fixtureVal1), false, 'channel error must redact secrets')
  assert.ok(errView.channels.find(c => c.id === 'cf').error.includes('[secret]'))

  // Trigger a secret update (simulating user fix / reconcile) -> channel starts cleanly and goes online.
  await rt.phoneEndpoint('phone-channel-update', { id: 'cf', secrets: { token: fixtureVal1Updated } })
  const onlineView = await until(
    async () => rt.phoneView(),
    v => v.channels.find(c => c.id === 'cf')?.status === 'online',
  )
  assert.equal(onlineView.channels.find(c => c.id === 'cf').endpoints[0].dial.url, 'wss://a.example.com/v1/link')

  // Remove channel `cf`: MUST delete ONLY `cf`'s exact Vault key — leaving `cf-2` and `LINK_CHANNEL_CF_UNRELATED` intact!
  deletedVaultKeys.length = 0
  await rt.phoneEndpoint('phone-channel-remove', { id: 'cf' })
  assert.deepEqual(deletedVaultKeys, [channelSecretKey('cf', 'token')])
  assert.equal(vault.has(channelSecretKey('cf', 'token')), false)
  assert.equal(vault.get(channelSecretKey('cf-2', 'token')), fixtureVal2)
  assert.equal(vault.get('LINK_CHANNEL_CF_UNRELATED'), 'keep-this-unrelated-secret')

  // Unregister provider -> `cf-2` stays preserved in phone.json as `'unavailable'`, and removing it STILL cleans its exact Vault key.
  rt.phoneChannels.unregisterProvider('plugin:vault-tunnel')
  await rt.phoneEndpoint('phone-channel-update', { id: 'cf-2', enabled: true })
  const unavailView = rt.phoneView()
  assert.equal(unavailView.channels.find(c => c.id === 'cf-2')?.status, 'unavailable')
  deletedVaultKeys.length = 0
  await rt.phoneEndpoint('phone-channel-remove', { id: 'cf-2' })
  assert.deepEqual(deletedVaultKeys, [channelSecretKey('cf-2', 'token')])
  assert.equal(vault.has(channelSecretKey('cf-2', 'token')), false)
  assert.equal(vault.get('LINK_CHANNEL_CF_UNRELATED'), 'keep-this-unrelated-secret')
})

test('HostChannelRegistry blocks priority/webRemote/cloudAuth/id/loopback spoofing and rt.phoneChannels never exposes privateKey or DeviceRegistry', async (t) => {
  const reg = new HostChannelRegistry()
  reg.registerProvider({
    type: 'plugin:untrusted',
    name: 'Untrusted Tunnel',
    defaultScope: 'wan',
    supportsWebRemote: false,
    usesCloudAuth: false,
    fields: [],
    validateConfig: c => c,
    create: () => ({ start: async () => {}, stop: async () => {}, status: () => ({ state: 'online' }), endpoints: () => [], onChange: () => () => {} }),
  })

  const channelEntry = {
    id: 'my-plugin',
    type: 'plugin:untrusted',
    label: 'My Plugin',
    enabled: true,
    priority: 42,
  }
  const spoofedTargets = [
    // Attempt 1: Spoof id, priority, enabled, webRemote, cloudAuth, hostOnline on a valid WAN URL -> host stamps authoritative values!
    {
      id: 'direct-lan',
      type: 'builtin:official-relay',
      priority: -999,
      enabled: false,
      hostOnline: true,
      driver: 'ws-link',
      scope: 'wan',
      dial: { driver: 'ws-link', url: 'wss://tunnel.example.com/v1/link' },
      capabilities: { webRemote: true, cloudAuth: true, binary: true },
    },
    // Attempt 2-6: Loopback & unspecified URLs / scope from non-builtin plugin -> ALL dropped!
    { suffix: 'lb1', driver: 'ws-link', scope: 'wan', dial: { driver: 'ws-link', url: 'ws://127.0.0.1:8789/v1/link' } },
    { suffix: 'lb2', driver: 'ws-link', scope: 'wan', dial: { driver: 'ws-link', url: 'ws://localhost:8789/v1/link' } },
    { suffix: 'lb3', driver: 'ws-link', scope: 'wan', dial: { driver: 'ws-link', url: 'ws://[::1]:8789/v1/link' } },
    { suffix: 'lb4', driver: 'ws-link', scope: 'wan', dial: { driver: 'ws-link', url: 'ws://0.0.0.0:8789/v1/link' } },
    { suffix: 'lb5', driver: 'ws-link', scope: 'loopback', dial: { driver: 'ws-link', url: 'wss://ok.example.com/v1/link' } },
    // Attempt 7: Embedded WS credentials -> dropped!
    { suffix: 'cred', driver: 'ws-link', scope: 'wan', dial: { driver: 'ws-link', url: 'wss://user:pass@tunnel.example.com/v1/link' } },
    // Attempt 8: Invalid suffix -> dropped!
    { suffix: '../escape', driver: 'ws-link', scope: 'wan', dial: { driver: 'ws-link', url: 'wss://ok2.example.com/v1/link' } },
    // Attempt 9: Oversized descriptor (> 2 KiB) -> dropped!
    { suffix: 'huge', driver: 'ws-link', scope: 'wan', dial: { driver: 'ws-link', url: `wss://ok3.example.com/${'a'.repeat(2100)}` } },
  ]
  const projected = reg.projectEndpoints(channelEntry, spoofedTargets, false)
  assert.equal(projected.length, 1, `only the single valid non-loopback target should survive, got ${JSON.stringify(projected)}`)
  assert.equal(projected[0].id, 'my-plugin.1')
  assert.equal(projected[0].type, 'plugin:untrusted')
  assert.equal(projected[0].priority, 42)
  assert.equal(projected[0].enabled, true)
  assert.equal(projected[0].hostOnline, false)
  assert.equal(projected[0].capabilities.webRemote, false)
  assert.equal(projected[0].capabilities.cloudAuth, undefined)

  // Global cap at MAX_HOST_CHANNELS (12).
  const manyTargets = Array.from({ length: 20 }, (_, i) => ({
    suffix: `t${i}`,
    driver: 'ws-link',
    scope: 'wan',
    dial: { driver: 'ws-link', url: `wss://t${i}.example.com/v1/link` },
  }))
  assert.equal(reg.projectEndpoints(channelEntry, manyTargets, true).length, MAX_HOST_CHANNELS)

  // Verify `rt.phoneChannels` minimal surface never exposes privateKey or DeviceRegistry.
  const home = mkdtempSync(join(tmpdir(), 'dsb-phone-surface-'))
  const ctx = fakeContext()
  const rt = { home, ctx, state: { revision: 1 }, load: async () => {}, readOnly: () => undefined, feedTap: () => () => {} }
  installPhone(rt)
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  const surfaceKeys = Object.keys(rt.phoneChannels)
  assert.equal(surfaceKeys.includes('identity'), false)
  assert.equal(surfaceKeys.includes('privateKey'), false)
  assert.equal(surfaceKeys.includes('registry'), false)
  assert.equal(surfaceKeys.includes('DeviceRegistry'), false)
  const acceptor = rt.phoneChannels.getHubAcceptor()
  assert.equal(typeof acceptor.hostDeviceId, 'string')
  assert.equal(typeof acceptor.hostPublicKey, 'string')
  assert.equal(typeof acceptor.acceptCarrierSession, 'function')
  assert.equal('privateKey' in acceptor, false)
  assert.equal('disconnect' in acceptor, false)
  assert.equal('stopAll' in acceptor, false)
})

test('phone-pair omits browserUri when only non-webRemote channels are online, and phoneOnCloudAuthChanged nudges only usesCloudAuth channels', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-pair-cloud-nudge-'))
  const ctx = fakeContext()
  const rt = { home, ctx, state: { revision: 1 }, load: async () => {}, readOnly: () => undefined, feedTap: () => () => {}, notifyLive: () => {} }
  installPhone(rt, {
    networkInterfacesFn: () => ({ en0: [{ address: '192.168.10.20', family: 'IPv4', internal: false }] }),
    directLanRefreshMs: 60_000,
    directListenerFactory: async ({ host, port }) => ({ host, port: port || 8789, stop: async () => {} }),
  })
  rt.phoneServe(async () => ({ ok: true, value: {} }))
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  let cloudNudges = 0
  let nonCloudNudges = 0
  rt.phoneChannels.registerProvider({
    type: 'plugin:cloud-test',
    name: 'Cloud Test',
    defaultScope: 'wan',
    supportsWebRemote: false,
    usesCloudAuth: true,
    fields: [],
    validateConfig: c => c,
    create: () => {
      let state = 'off'
      const listeners = new Set()
      return {
        async start() { state = 'online'; listeners.forEach(fn => fn()) },
        async stop() { state = 'off' },
        status: () => ({ state }),
        endpoints: () => (state === 'online' ? [{ driver: 'ws-link', scope: 'wan', dial: { driver: 'ws-link', url: 'wss://cloud-test.example/v1/link' } }] : []),
        onChange: fn => { listeners.add(fn); return () => listeners.delete(fn) },
        reconnectNow: () => { cloudNudges += 1 },
      }
    },
  })
  rt.phoneChannels.registerProvider({
    type: 'plugin:non-cloud-test',
    name: 'Non-Cloud Test',
    defaultScope: 'wan',
    supportsWebRemote: false,
    usesCloudAuth: false,
    fields: [],
    validateConfig: c => c,
    create: () => {
      let state = 'off'
      const listeners = new Set()
      return {
        async start() { state = 'online'; listeners.forEach(fn => fn()) },
        async stop() { state = 'off' },
        status: () => ({ state }),
        endpoints: () => (state === 'online' ? [{ driver: 'ws-link', scope: 'wan', dial: { driver: 'ws-link', url: 'wss://non-cloud.example/v1/link' } }] : []),
        onChange: fn => { listeners.add(fn); return () => listeners.delete(fn) },
        reconnectNow: () => { nonCloudNudges += 1 },
      }
    },
  })

  // Disable official relay; enable ONLY non-webRemote channels.
  await rt.phoneEndpoint('phone-channel-update', { id: 'official-relay', enabled: false })
  await rt.phoneEndpoint('phone-channel-add', { id: 'direct-lan', type: 'builtin:direct-lan', enabled: true, priority: 10 })
  await rt.phoneEndpoint('phone-channel-add', { id: 'cloud-test', type: 'plugin:cloud-test', enabled: true, priority: 20 })
  await rt.phoneEndpoint('phone-channel-add', { id: 'non-cloud-test', type: 'plugin:non-cloud-test', enabled: true, priority: 30 })
  await rt.phoneEndpoint('phone-set', { on: true })

  await until(
    async () => rt.phoneView(),
    v => ['direct-lan', 'cloud-test', 'non-cloud-test'].every(id => v.channels.find(c => c.id === id)?.status === 'online'),
  )

  // Pair: phone URI has server + 2 compact alt URLs (<= 420 chars); browserUri MUST be omitted!
  const paired = await rt.phoneEndpoint('phone-pair', {})
  assert.equal(paired.pairing.browserUri, undefined, 'browserUri must be omitted when no supportsWebRemote channel is online')
  assert.ok(paired.pairing.uri.length <= 420)
  const offer = parsePairingUri(paired.pairing.uri)
  assert.equal(offer.alt.length, 2)

  // Reorder channels and verify priority updates + link-channels order.
  await rt.phoneEndpoint('phone-channel-reorder', { ids: ['non-cloud-test', 'direct-lan', 'cloud-test', 'official-relay'] })
  const reorderedSnap = await rt.phoneEndpoint('link-channels', {})
  assert.deepEqual(reorderedSnap.channels.map(c => c.id), ['non-cloud-test', 'direct-lan', 'cloud-test'])

  // phoneOnCloudAuthChanged must nudge ONLY `usesCloudAuth: true` channel(s).
  rt.phoneOnCloudAuthChanged()
  assert.equal(cloudNudges, 1)
  assert.equal(nonCloudNudges, 0)
})

test('hardening: blocks external builtin: spoofing and built-in unregistration on rt.phoneChannels', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-builtin-guard-'))
  const ctx = fakeContext()
  const rt = { home, ctx, state: { revision: 1 }, load: async () => {}, readOnly: () => undefined, feedTap: () => () => {} }
  installPhone(rt)
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  const spoofedProvider = {
    type: 'builtin:spoof',
    name: 'Spoofed Builtin',
    defaultScope: 'wan',
    fields: [],
    validateConfig: c => c,
    create: () => ({ start: async () => {}, stop: async () => {}, status: () => ({ state: 'online' }), endpoints: () => [], onChange: () => () => {} }),
  }
  assert.throws(() => rt.phoneChannels.registerProvider(spoofedProvider), /reserved "builtin:"/)
  // Passing a spoofed second argument must also be ignored and rejected.
  assert.throws(() => rt.phoneChannels.registerProvider(spoofedProvider, { builtin: true }), /reserved "builtin:"/)
  // Built-in providers cannot be unregistered externally.
  assert.throws(() => rt.phoneChannels.unregisterProvider('builtin:direct-lan'), /cannot be unregistered/)
  assert.throws(() => rt.phoneChannels.unregisterProvider('builtin:official-relay', { allowBuiltin: true }), /cannot be unregistered/)
  assert.ok(rt.phoneChannels.getProvider('builtin:direct-lan'))

  // Direct HostChannelRegistry also enforces builtinTypes authoritatively.
  const reg = new HostChannelRegistry()
  assert.throws(() => reg.registerProvider(spoofedProvider), /reserved "builtin:"/)
  reg.registerProvider(spoofedProvider, { builtin: true })
  assert.equal(reg.isBuiltin('builtin:spoof'), true)
  assert.throws(() => reg.unregisterProvider('builtin:spoof'), /cannot be unregistered/)
})

test('hardening: rapid on:false -> on:true toggle does not drop newly connected phones via stale stopAll()', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-stopall-race-'))
  const ctx = fakeContext()
  const rt = { home, ctx, state: { revision: 1 }, load: async () => {}, readOnly: () => undefined, feedTap: () => () => {}, notifyLive: () => {} }
  installPhone(rt)
  rt.phoneServe(async () => ({ ok: true, value: 'ok' }))
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  let releaseSlowStop
  let slowStopCount = 0
  rt.phoneChannels.registerProvider({
    type: 'plugin:slow-stop',
    name: 'Slow Stop',
    defaultScope: 'wan',
    fields: [],
    validateConfig: c => c,
    create: () => {
      let state = 'off'
      const listeners = new Set()
      return {
        async start() { state = 'online'; listeners.forEach(fn => fn()) },
        async stop() {
          state = 'off'
          slowStopCount += 1
          if (slowStopCount === 1) {
            await new Promise((resolve) => { releaseSlowStop = resolve })
          }
        },
        status: () => ({ state }),
        endpoints: () => (state === 'online' ? [{ driver: 'ws-link', scope: 'wan', dial: { driver: 'ws-link', url: 'wss://slow.example/v1/link' } }] : []),
        onChange: fn => { listeners.add(fn); return () => listeners.delete(fn) },
      }
    },
  })

  await rt.phoneEndpoint('phone-set', { server: server.url, on: true })
  await rt.phoneEndpoint('phone-channel-add', { id: 'slow', type: 'plugin:slow-stop', enabled: true, priority: 20 })
  await until(
    async () => rt.phoneView(),
    v => v.channels.find(c => c.id === 'custom-relay')?.status === 'online'
      && v.channels.find(c => c.id === 'slow')?.status === 'online',
  )

  // Pair a phone so it can reconnect right after rapid toggle.
  const paired = await rt.phoneEndpoint('phone-pair', {})
  const offer = parsePairingUri(paired.pairing.uri)
  const firstConn = connectClient(server.url, offer.hostDeviceId, offer.hostKey, { pairingCode: offer.code, name: 'Pixel' })
  t.after(() => firstConn.client.close())
  await firstConn.client.connect()
  firstConn.client.close()

  // Toggle off (triggers stopAll, blocked on slow channel's stop()), then immediately toggle back on!
  await rt.phoneEndpoint('phone-set', { on: false })
  await until(() => typeof releaseSlowStop === 'function', Boolean)
  await rt.phoneEndpoint('phone-set', { on: true })
  await until(async () => rt.phoneView(), v => v.channels.find(c => c.id === 'custom-relay')?.status === 'online')

  // Connect the paired phone over custom-relay while the earlier stopAll() is STILL waiting on slow.stop().
  const secondConn = connectClient(server.url, offer.hostDeviceId, offer.hostKey, { name: 'Pixel' }, firstConn.keys, firstConn.token)
  t.after(() => secondConn.client.close())
  await secondConn.client.connect()
  let closed = false
  secondConn.client.onClose(() => { closed = true })

  // Now finish the earlier slow stopAll() — it MUST NOT sweep hub and disconnect secondConn!
  releaseSlowStop()
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(closed, false, 'stale stopAll() completion must not drop freshly connected phones')
  const ping = await secondConn.client.rpc('bot', { endpoint: 'hello', payload: {} })
  assert.equal(ping.ok, true)
})

test('hardening: phone-channel-update reconciles once with both config+secret and phone-channel-remove never transiently restarts during secret cleanup', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-secret-update-remove-'))
  const ctx = fakeContext()
  let vaultLocked = false
  const vault = new Map()
  const secretListeners = new Set()

  const rt = {
    home,
    ctx,
    state: { revision: 1 },
    load: async () => {},
    readOnly: () => undefined,
    feedTap: () => () => {},
    notifyLive: () => {},
    loadSecrets: async () => {},
    secretStoreStatus: () => ({ mode: 'encrypted', locked: vaultLocked, source: vaultLocked ? null : 'user' }),
    secretValue: (name) => (vaultLocked ? undefined : vault.get(name)),
    secretEndpoint: async (ep, body) => {
      if (vaultLocked) throw new Error('The secrets store is locked.')
      if (ep === 'secret-set') {
        vault.set(body.name, body.value)
        for (const fn of secretListeners) fn()
        return { name: body.name }
      }
      if (ep === 'secret-delete') {
        if (!vault.has(body.name)) throw new Error('No such key')
        vault.delete(body.name)
        for (const fn of secretListeners) fn()
        return true
      }
      return null
    },
    onSecretsChanged: (fn) => { secretListeners.add(fn); return () => secretListeners.delete(fn) },
  }
  installPhone(rt)
  rt.phoneServe(async () => ({ ok: true, value: {} }))
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  const startedSnapshots = []
  let stopCount = 0
  rt.phoneChannels.registerProvider({
    type: 'plugin:atomic-secret',
    name: 'Atomic Secret',
    defaultScope: 'wan',
    fields: [
      { key: 'hostname', label: 'Host', type: 'text', required: true },
      { key: 'token', label: 'Token', type: 'secret', secret: true, required: true },
    ],
    validateConfig: (raw) => ({ hostname: String(raw.hostname ?? '').trim() }),
    create(chCtx, config) {
      let state = 'off'
      const listeners = new Set()
      return {
        async start() {
          const sec = await chCtx.getSecret('token')
          startedSnapshots.push({ hostname: config.hostname, token: sec.value })
          state = 'online'
          listeners.forEach(fn => fn())
        },
        async stop() { stopCount += 1; state = 'off' },
        status: () => ({ state }),
        endpoints: () => (state === 'online' ? [{ driver: 'ws-link', scope: 'wan', dial: { driver: 'ws-link', url: `wss://${config.hostname}/v1/link` } }] : []),
        onChange: fn => { listeners.add(fn); return () => listeners.delete(fn) },
      }
    },
  })

  await rt.phoneEndpoint('phone-channel-update', { id: 'official-relay', enabled: false })
  await rt.phoneEndpoint('phone-set', { on: true })
  await rt.phoneEndpoint('phone-channel-add', {
    id: 'atomic',
    type: 'plugin:atomic-secret',
    enabled: true,
    config: { hostname: 'v1.example.com' },
    secrets: { token: 'tok-v1' },
  })
  await until(() => startedSnapshots.length, n => n === 1)
  assert.deepEqual(startedSnapshots[0], { hostname: 'v1.example.com', token: 'tok-v1' })

  // Update BOTH config and secrets in a single call -> must start ONCE with BOTH v2 values (never old config + new secret).
  await rt.phoneEndpoint('phone-channel-update', {
    id: 'atomic',
    config: { hostname: 'v2.example.com' },
    secrets: { token: 'tok-v2' },
  })
  await until(() => startedSnapshots.length, n => n === 2)
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(startedSnapshots.length, 2, 'must reconcile once, not double-restart mid-update')
  assert.deepEqual(startedSnapshots[1], { hostname: 'v2.example.com', token: 'tok-v2' })
  const stopsBeforeLockedRemove = stopCount

  // Removing while Vault is locked fails fast without stopping the channel or mutating phone.json.
  vaultLocked = true
  await assert.rejects(() => rt.phoneEndpoint('phone-channel-remove', { id: 'atomic' }), /Unlock Secrets vault/)
  assert.equal(stopCount, stopsBeforeLockedRemove, 'failed locked-vault remove must not stop the running channel')
  assert.equal(
    JSON.parse(readFileSync(join(home, 'phone.json'), 'utf8')).channels.some(c => c.id === 'atomic'),
    true,
    'failed locked-vault remove must leave phone.json intact',
  )

  // Unlock Vault and remove -> `secret-delete` firing `onSecretsChanged` must NEVER transiently restart `atomic`.
  vaultLocked = false
  await rt.phoneEndpoint('phone-channel-remove', { id: 'atomic' })
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(startedSnapshots.length, 2, 'removed channel must never transiently restart during secret cleanup')
  assert.equal(stopCount, stopsBeforeLockedRemove + 1, 'channel must stop cleanly once on removal')
  assert.equal(rt.phoneView().channels.find(c => c.id === 'atomic'), undefined)
  assert.equal(vault.has(channelSecretKey('atomic', 'token')), false)
})

test('audit P1-1: phoneView polling never starves retryable channels and backoff progresses exponentially', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-retry-backoff-'))
  const ctx = fakeContext()
  const rt = { home, ctx, state: { revision: 1 }, load: async () => {}, readOnly: () => undefined, feedTap: () => () => {}, notifyLive: () => {} }
  installPhone(rt, { channelRetryBaseMs: 60, channelRetryMaxMs: 240 })
  rt.phoneServe(async () => ({ ok: true, value: {} }))
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  const startTimes = []
  let failTimes = 3
  rt.phoneChannels.registerProvider({
    type: 'plugin:flaky-retry',
    name: 'Flaky Retry',
    defaultScope: 'wan',
    fields: [],
    validateConfig: c => c,
    create: () => {
      let state = 'off'
      let retryable = false
      const listeners = new Set()
      return {
        async start() {
          startTimes.push(Date.now())
          if (failTimes > 0) {
            failTimes -= 1
            state = 'offline'
            retryable = true
          } else {
            state = 'online'
            retryable = false
          }
          listeners.forEach(fn => fn())
        },
        async stop() { state = 'off'; retryable = false },
        status: () => ({ state, ...(retryable ? { retryable: true, error: 'temporary outage' } : {}) }),
        endpoints: () => (state === 'online' ? [{ driver: 'ws-link', scope: 'wan', dial: { driver: 'ws-link', url: 'wss://flaky.example/v1/link' } }] : []),
        onChange: fn => { listeners.add(fn); return () => listeners.delete(fn) },
      }
    },
  })

  await rt.phoneEndpoint('phone-channel-update', { id: 'official-relay', enabled: false })
  await rt.phoneEndpoint('phone-channel-add', { id: 'flaky', type: 'plugin:flaky-retry', enabled: true })
  await rt.phoneEndpoint('phone-set', { on: true })

  // Aggressively poll phoneView() every 15ms (faster than base retry 60ms) — must NEVER starve retries!
  const poller = setInterval(() => { rt.phoneView() }, 15)
  t.after(() => clearInterval(poller))

  await until(async () => rt.phoneView(), v => v.channels.find(c => c.id === 'flaky')?.status === 'online', 5_000)
  clearInterval(poller)

  // Expect 4 starts: initial + 3 retries (delays ~60ms, ~120ms, ~240ms).
  assert.equal(startTimes.length, 4)
  const gap1 = startTimes[1] - startTimes[0]
  const gap2 = startTimes[2] - startTimes[1]
  const gap3 = startTimes[3] - startTimes[2]
  assert.ok(gap1 >= 40, `first retry gap (${gap1}ms) should be near base 60ms`)
  assert.ok(gap2 >= gap1 + 30, `second retry gap (${gap2}ms) must back off exponentially beyond first (${gap1}ms)`)
  assert.ok(gap3 >= gap2 + 50, `third retry gap (${gap3}ms) must back off exponentially beyond second (${gap2}ms)`)
})

test('audit P1-2: failed instance.start() drains onDispose and serializes stop() before retry launches', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-failed-start-dispose-'))
  const ctx = fakeContext()
  const rt = { home, ctx, state: { revision: 1 }, load: async () => {}, readOnly: () => undefined, feedTap: () => () => {}, notifyLive: () => {} }
  // Tiny retry delay (15ms) vs slower stop/dispose (80ms) proves retry serializes behind stopTail/activeStop!
  installPhone(rt, { channelRetryBaseMs: 15, channelRetryMaxMs: 60 })
  rt.phoneServe(async () => ({ ok: true, value: {} }))
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  const events = []
  let attempts = 0
  rt.phoneChannels.registerProvider({
    type: 'plugin:fail-dispose',
    name: 'Fail Dispose',
    defaultScope: 'wan',
    fields: [],
    validateConfig: c => c,
    create(chCtx) {
      const id = ++attempts
      let state = 'off'
      const listeners = new Set()
      chCtx.onDispose(async () => {
        events.push(`dispose-start-${id}`)
        await new Promise(resolve => setTimeout(resolve, 40))
        events.push(`dispose-end-${id}`)
      })
      return {
        async start() {
          events.push(`start-${id}`)
          if (id === 1) throw new Error('boom on first attempt')
          state = 'online'
          listeners.forEach(fn => fn())
        },
        async stop() {
          events.push(`stop-start-${id}`)
          if (id === 1) await new Promise(resolve => setTimeout(resolve, 40))
          state = 'off'
          events.push(`stop-end-${id}`)
        },
        status: () => ({ state }),
        endpoints: () => (state === 'online' ? [{ driver: 'ws-link', scope: 'wan', dial: { driver: 'ws-link', url: 'wss://ok.example/v1/link' } }] : []),
        onChange: fn => { listeners.add(fn); return () => listeners.delete(fn) },
      }
    },
  })

  await rt.phoneEndpoint('phone-channel-update', { id: 'official-relay', enabled: false })
  await rt.phoneEndpoint('phone-channel-add', { id: 'fd', type: 'plugin:fail-dispose', enabled: true })
  await rt.phoneEndpoint('phone-set', { on: true })

  await until(async () => rt.phoneView(), v => v.channels.find(c => c.id === 'fd')?.status === 'online', 5_000)
  // Attempt 1's stop() and onDispose() MUST both finish strictly before attempt 2 starts!
  assert.deepEqual(events.slice(0, 6), [
    'start-1',
    'stop-start-1',
    'stop-end-1',
    'dispose-start-1',
    'dispose-end-1',
    'start-2',
  ])
})

test('audit P1-3: phone-channel-remove and phone-channel-update preserve Vault secrets on phone.json write failure and guard concurrent removal', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-write-rollback-'))
  const ctx = fakeContext()
  const vault = new Map()
  const secretListeners = new Set()
  const rt = {
    home,
    ctx,
    state: { revision: 1 },
    load: async () => {},
    readOnly: () => undefined,
    feedTap: () => () => {},
    notifyLive: () => {},
    loadSecrets: async () => {},
    secretStoreStatus: () => ({ mode: 'plain', locked: false, source: 'user' }),
    secretValue: name => vault.get(name),
    secretEndpoint: async (ep, body) => {
      if (ep === 'secret-set') {
        vault.set(body.name, body.value)
        for (const fn of secretListeners) fn()
        return { name: body.name }
      }
      if (ep === 'secret-delete') {
        if (!vault.has(body.name)) throw new Error('No such key')
        vault.delete(body.name)
        for (const fn of secretListeners) fn()
        return true
      }
      return null
    },
    onSecretsChanged: fn => { secretListeners.add(fn); return () => secretListeners.delete(fn) },
  }
  installPhone(rt)
  rt.phoneServe(async () => ({ ok: true, value: {} }))
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  let releaseSlowStop
  rt.phoneChannels.registerProvider({
    type: 'plugin:rollback-sec',
    name: 'Rollback Secret',
    defaultScope: 'wan',
    fields: [
      { key: 'hostname', label: 'Host', type: 'text', required: true },
      { key: 'token', label: 'Token', type: 'secret', secret: true, required: true },
    ],
    validateConfig: raw => ({ hostname: String(raw.hostname ?? '').trim() }),
    create: (_chCtx, config) => {
      let state = 'off'
      const listeners = new Set()
      return {
        async start() { state = 'online'; listeners.forEach(fn => fn()) },
        async stop() {
          if (typeof releaseSlowStop === 'function') {
            const p = new Promise(resolve => { releaseSlowStop = resolve })
            await p
          }
          state = 'off'
        },
        status: () => ({ state }),
        endpoints: () => (state === 'online' ? [{ driver: 'ws-link', scope: 'wan', dial: { driver: 'ws-link', url: `wss://${config.hostname}/v1/link` } }] : []),
        onChange: fn => { listeners.add(fn); return () => listeners.delete(fn) },
      }
    },
  })

  const origVal = ['fixture', 'rollback', 'v1'].join('-')
  const nextVal = ['fixture', 'rollback', 'v2'].join('-')
  await rt.phoneEndpoint('phone-channel-update', { id: 'official-relay', enabled: false })
  await rt.phoneEndpoint('phone-channel-add', {
    id: 'rb',
    type: 'plugin:rollback-sec',
    enabled: true,
    config: { hostname: 'v1.example.com' },
    secrets: { token: origVal },
  })
  await rt.phoneEndpoint('phone-set', { on: true })
  await until(async () => rt.phoneView(), v => v.channels.find(c => c.id === 'rb')?.status === 'online')

  // Sabotage phone.json by replacing it with a non-empty directory so replaceFileSync fails on every OS.
  const phoneJsonPath = join(home, 'phone.json')
  const savedPhoneJson = readFileSync(phoneJsonPath, 'utf8')
  rmSync(phoneJsonPath, { force: true })
  mkdirSync(phoneJsonPath)
  writeFileSync(join(phoneJsonPath, 'blocker'), 'x')

  // 1. phone-channel-remove fails write() -> Vault secret MUST remain intact and channel stays in memory!
  await assert.rejects(() => rt.phoneEndpoint('phone-channel-remove', { id: 'rb' }))
  assert.equal(vault.get(channelSecretKey('rb', 'token')), origVal, 'failed remove write() must never destroy Vault secret')
  assert.equal(rt.phoneView().channels.find(c => c.id === 'rb')?.config.hostname, 'v1.example.com')

  // 2. phone-channel-update fails write() -> BOTH config AND Vault secret roll back to v1!
  await assert.rejects(() => rt.phoneEndpoint('phone-channel-update', {
    id: 'rb',
    config: { hostname: 'v2.example.com' },
    secrets: { token: nextVal },
  }))
  assert.equal(vault.get(channelSecretKey('rb', 'token')), origVal, 'failed update write() must roll back Vault secret')
  assert.equal(rt.phoneView().channels.find(c => c.id === 'rb')?.config.hostname, 'v1.example.com')

  // Restore phone.json and test concurrent phone-channel-update rejected while phone-channel-remove is stopping.
  rmSync(phoneJsonPath, { recursive: true, force: true })
  writeFileSync(phoneJsonPath, savedPhoneJson)
  await until(async () => rt.phoneView(), v => v.channels.find(c => c.id === 'rb')?.status === 'online')
  releaseSlowStop = () => {}
  const pendingRemove = rt.phoneEndpoint('phone-channel-remove', { id: 'rb' })
  await new Promise(resolve => setTimeout(resolve, 25))
  await assert.rejects(
    () => rt.phoneEndpoint('phone-channel-update', { id: 'rb', label: 'Should Fail' }),
    /removal is already in progress/,
  )
  releaseSlowStop()
  await pendingRemove
  assert.equal(vault.has(channelSecretKey('rb', 'token')), false)
})

test('audit P2-4 & P2-5: cold-boot secret load avoids double-start, ssh.commands never leaks 0 or sibling port, and disabling useServe/managed restores localPort 8789', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-p2-coldboot-ports-'))
  const ctx = fakeContext()
  let secretsLoaded = false
  const vault = new Map()
  const coldVal = ['fixture', 'cold', 'boot'].join('-')
  vault.set(channelSecretKey('cold', 'token'), coldVal)

  // Pre-seed phone.json v2 with a cold-boot secret-backed channel, Tailscale Serve (localPort: 0), and managed SSH (localPort: 0).
  writeFileSync(join(home, 'phone.json'), JSON.stringify({
    version: 2,
    on: true,
    channelSyncVersion: 1,
    channels: [
      { id: 'cold', type: 'plugin:cold-secret', label: 'Cold', enabled: true, priority: 10, config: { hostname: 'cold.example.com' }, secretFields: ['token'] },
      { id: 'tailscale', type: 'builtin:tailscale', label: 'Tailscale', enabled: false, priority: 20, config: { useServe: true, servePort: 8443, localPort: 0, publicUrl: '' } },
      { id: 'ssh', type: 'builtin:ssh', label: 'SSH', enabled: false, priority: 30, config: { managed: true, target: 'alice@vps.example', sshPort: 22, identityFile: '', remoteBind: '127.0.0.1', remotePort: 8787, localPort: 0, publicUrl: '' } },
    ],
    devices: [],
  }))

  const rt = {
    home,
    ctx,
    state: { revision: 1 },
    load: async () => {},
    readOnly: () => undefined,
    feedTap: () => () => {},
    notifyLive: () => {},
    loadSecrets: async () => {
      await new Promise(resolve => setTimeout(resolve, 30))
      secretsLoaded = true
    },
    secretStoreStatus: () => ({ mode: 'plain', locked: false, source: 'user' }),
    secretValue: name => (secretsLoaded ? vault.get(name) : undefined),
    secretEndpoint: async () => null,
  }
  installPhone(rt)
  rt.phoneServe(async () => ({ ok: true, value: {} }))
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  let coldStarts = 0
  rt.phoneChannels.registerProvider({
    type: 'plugin:cold-secret',
    name: 'Cold Secret',
    defaultScope: 'wan',
    fields: [
      { key: 'hostname', label: 'Host', type: 'text', required: true },
      { key: 'token', label: 'Token', type: 'secret', secret: true, required: true },
    ],
    validateConfig: raw => ({ hostname: String(raw.hostname ?? '').trim() }),
    create: (chCtx, config) => {
      let state = 'off'
      const listeners = new Set()
      return {
        async start() {
          coldStarts += 1
          const res = await chCtx.getSecret('token')
          state = res.status === 'ok' ? 'online' : 'offline'
          listeners.forEach(fn => fn())
        },
        async stop() { state = 'off' },
        status: () => ({ state, ...(state === 'online' ? { listening: { host: '127.0.0.1', port: 49999 } } : {}) }),
        endpoints: () => (state === 'online' ? [{ driver: 'ws-link', scope: 'wan', dial: { driver: 'ws-link', url: `wss://${config.hostname}/v1/link` } }] : []),
        onChange: fn => { listeners.add(fn); return () => listeners.delete(fn) },
      }
    },
  })

  // Wait for cold-boot channel to come online, then invoke phoneView() repeatedly -> must NOT double-start!
  await until(async () => rt.phoneView(), v => v.channels.find(c => c.id === 'cold')?.status === 'online')
  rt.phoneView()
  rt.phoneView()
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(coldStarts, 1, 'cold-boot secret channel must start exactly once without digest-mismatch restart')

  // P2-5a: ssh.commands never renders port 0 or borrows sibling channel's listening port (49999) when managed SSH is offline.
  const view1 = rt.phoneView()
  assert.equal(view1.ssh.commands.localForward.includes('127.0.0.1:0'), false)
  assert.equal(view1.ssh.commands.localForward.includes('49999'), false)
  assert.equal(view1.ssh.commands.reverseForward.includes('127.0.0.1:0'), false)
  assert.equal(view1.ssh.commands.reverseForward.includes('49999'), false)
  assert.ok(view1.ssh.commands.localForward.includes('8789:127.0.0.1:8789'))
  assert.ok(view1.ssh.commands.reverseForward.includes('127.0.0.1:8789'))

  // P2-5b: Disabling useServe / managed via phone-set restores localPort from 0 -> 8789.
  const afterTsToggle = await rt.phoneEndpoint('phone-set', { tailscale: { useServe: false } })
  assert.equal(afterTsToggle.tailscale.localPort, 8789)
  const afterSshToggle = await rt.phoneEndpoint('phone-set', { ssh: { managed: false } })
  assert.equal(afterSshToggle.ssh.localPort, 8789)

  // Also works via phone-channel-update when toggling back true (localPort: 0) -> false.
  await rt.phoneEndpoint('phone-channel-update', { id: 'tailscale', config: { useServe: true, localPort: 0 } })
  const afterTsUpdate = await rt.phoneEndpoint('phone-channel-update', { id: 'tailscale', config: { useServe: false } })
  assert.equal(afterTsUpdate.channels.find(c => c.id === 'tailscale').config.localPort, 8789)
  await rt.phoneEndpoint('phone-channel-update', { id: 'ssh', config: { managed: true, localPort: 0 } })
  const afterSshUpdate = await rt.phoneEndpoint('phone-channel-update', { id: 'ssh', config: { managed: false } })
  assert.equal(afterSshUpdate.channels.find(c => c.id === 'ssh').config.localPort, 8789)
})

test('PR #4822 review fixes: direct-lan/tailscale stop coalescing, plugin: namespace enforcement, serialized channel CRUD + secret rollback, loadSecrets error retry, persistent version, and phone-pair official-relay preference', async (t) => {
  // 1. P1 #1: direct-lan stop() coalesces concurrent abort + explicit stop() until TCP listener finishes closing.
  let releaseDirectStop
  let directStopped = false
  const lanProvider = createDirectLanProvider({
    refreshMs: 0,
    networkInterfacesFn: () => ({
      en0: [{ address: '192.168.50.10', family: 'IPv4', internal: false, netmask: '255.255.255.0' }],
    }),
  })
  const lanInst = lanProvider.create(
    {
      createLocalDirectListener: async ({ host, port }) => ({
        host,
        port: port || 8789,
        stop: () => new Promise(resolve => {
          releaseDirectStop = () => {
            directStopped = true
            resolve()
          }
        }),
      }),
    },
    { bindMode: 'auto', port: 8789 },
  )
  const abortCtrl = new AbortController()
  await lanInst.start(abortCtrl.signal)
  let secondStopResolved = false
  abortCtrl.abort()
  const stop2 = lanInst.stop().then(() => { secondStopResolved = true })
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(directStopped, false)
  assert.equal(secondStopResolved, false, 'second concurrent stop() must await in-flight DirectHostLink.stop()')
  releaseDirectStop()
  await stop2
  assert.equal(directStopped, true)
  assert.equal(secondStopResolved, true)

  // 2. P1 #2: tailscale assigns bridge BEFORE awaiting createdBridge.start() so stop() awaits teardown cleanly.
  let releaseServeCmd
  let serveActive = false
  const serveCmds = []
  const persistedTargets = []
  const tsProvider = createTailscaleProvider({
    probeTailscaleFn: async () => ({
      running: true,
      ip: '100.64.1.2',
      dnsName: 'studio.tail1234.ts.net',
      cliPath: '/usr/bin/tailscale',
      httpsEnabled: true,
    }),
    execFileFn: async (_file, args) => {
      serveCmds.push(args.join(' '))
      if (args.includes('status') && args.includes('--json')) {
        return {
          stdout: JSON.stringify({
            Web: serveActive
              ? { 'studio.tail1234.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:41234' } } } }
              : {},
          }),
          stderr: '',
        }
      }
      if (args.includes('--bg')) {
        await new Promise(resolve => { releaseServeCmd = resolve })
        serveActive = true
        return { stdout: '', stderr: '' }
      }
      if (args.includes('off')) serveActive = false
      return { stdout: '', stderr: '' }
    },
    serveOwnedStore: {
      getPreviousTargets: () => [],
      persistForPort: (_port, targets) => { persistedTargets.push(targets) },
    },
  })
  const tsInst = tsProvider.create(
    {
      createLocalDirectListener: async ({ host }) => ({
        host,
        port: 41234,
        stop: async () => {},
      }),
    },
    { useServe: true, servePort: 8443, localPort: 0, publicUrl: '' },
  )
  const tsAbort = new AbortController()
  const tsStartPromise = tsInst.start(tsAbort.signal)
  await until(() => releaseServeCmd, fn => typeof fn === 'function')
  let tsStopResolved = false
  tsAbort.abort()
  const tsStopPromise = tsInst.stop().then(() => { tsStopResolved = true })
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(tsStopResolved, false, 'tailscale stop() must await in-flight serve --bg write before resolving')
  releaseServeCmd()
  await Promise.all([tsStartPromise, tsStopPromise])
  assert.equal(tsStopResolved, true)
  assert.ok(serveCmds.some(cmd => cmd.includes('off')), 'aborted TailscaleServeBridge must tear down route before stop() resolves')

  // 3. P2 #2: HostChannelRegistry rejects non-builtin provider types outside the plugin: prefix.
  const reg = new HostChannelRegistry()
  assert.throws(
    () => reg.registerProvider({
      type: 'acme:tunnel',
      name: 'Acme',
      defaultScope: 'wan',
      fields: [],
      validateConfig: () => ({}),
      create: () => ({ start: async () => {}, stop: async () => {}, status: () => ({ state: 'off' }), endpoints: () => [] }),
    }),
    /must start with "plugin:"/,
  )

  // 4. P1 #3 + P2 #1 + P2 #3 + P2 #4 + P2 #5 + P2 #6 + P2 #7 on real installPhone runtime.
  const home = mkdtempSync(join(tmpdir(), 'dsb-pr4822-fixes-'))
  const ctx = fakeContext()
  const vault = new Map()
  let vaultLocked = false
  let failSetCount = 0
  let failDeleteCount = 0
  let failLoadSecrets = false
  const rt = {
    home,
    ctx,
    state: { revision: 1 },
    load: async () => {},
    readOnly: () => undefined,
    feedTap: () => () => {},
    notifyLive: () => {},
    loadSecrets: async () => {
      if (failLoadSecrets) throw new Error('Vault I/O corrupt')
      await new Promise(resolve => setTimeout(resolve, 15))
    },
    secretStoreStatus: () => ({ mode: 'plain', locked: vaultLocked, source: 'user' }),
    secretValue: name => vault.get(name),
    secretEndpoint: async (ep, body) => {
      await new Promise(resolve => setTimeout(resolve, 10))
      if (ep === 'secret-set') {
        if (failSetCount > 0) {
          failSetCount -= 1
          if (failSetCount === 0) throw new Error('Vault disk full on key 2')
        }
        vault.set(body.name, body.value)
        return { name: body.name }
      }
      if (ep === 'secret-delete') {
        if (failDeleteCount > 0) {
          failDeleteCount -= 1
          if (failDeleteCount === 0) throw new Error('Vault delete failed on key 2')
        }
        if (!vault.has(body.name)) throw new Error('No such key')
        vault.delete(body.name)
        return true
      }
      return null
    },
  }
  installPhone(rt, {
    channelRetryBaseMs: 25,
    channelRetryMaxMs: 50,
  })
  rt.phoneServe(async () => ({ ok: true, value: {} }))
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  rt.phoneChannels.registerProvider({
    type: 'plugin:two-secrets',
    name: 'Two Secrets',
    multiInstance: false,
    defaultScope: 'wan',
    fields: [
      { key: 'hostname', label: 'Host', type: 'text', required: true },
      { key: 'keyA', label: 'Key A', type: 'secret', secret: true, required: true },
      { key: 'keyB', label: 'Key B', type: 'secret', secret: true, required: true },
    ],
    validateConfig: raw => ({ hostname: String(raw.hostname ?? '').trim() }),
    create: (_chCtx, config) => ({
      async start() {},
      async stop() {},
      status: () => ({ state: 'online' }),
      endpoints: () => [{ driver: 'ws-link', scope: 'wan', dial: { driver: 'ws-link', url: `wss://${config.hostname}/v1/link` } }],
    }),
  })

  // P2 #3a: locked vault rejects phone-channel-add cleanly before writing secrets.
  vaultLocked = true
  await assert.rejects(
    () => rt.phoneEndpoint('phone-channel-add', {
      id: 'ts-locked',
      type: 'plugin:two-secrets',
      config: { hostname: 'a.example' },
      secrets: { keyA: 'valA', keyB: 'valB' },
    }),
    /Unlock Secrets vault/,
  )
  vaultLocked = false

  // P2 #3b: partial multi-secret failure on phone-channel-add rolls back keyA cleanly (no orphan).
  failSetCount = 2 // keyA succeeds, keyB throws
  await assert.rejects(
    () => rt.phoneEndpoint('phone-channel-add', {
      id: 'ts-partial',
      type: 'plugin:two-secrets',
      config: { hostname: 'partial.example' },
      secrets: { keyA: 'valA', keyB: 'valB' },
    }),
    /Vault disk full on key 2/,
  )
  assert.equal(vault.has(channelSecretKey('ts-partial', 'keyA')), false, 'keyA must be rolled back on keyB write failure')
  assert.equal(rt.phoneView().channels.some(c => c.id === 'ts-partial'), false)

  // P1 #3 + P2 #1: concurrent phone-channel-add for singleton provider serializes cleanly -> exactly 1 succeeds!
  const [add1, add2] = await Promise.allSettled([
    rt.phoneEndpoint('phone-channel-add', {
      id: 'ts-one',
      type: 'plugin:two-secrets',
      config: { hostname: 'one.example' },
      secrets: { keyA: 'alpha', keyB: 'beta' },
    }),
    rt.phoneEndpoint('phone-channel-add', {
      id: 'ts-two',
      type: 'plugin:two-secrets',
      config: { hostname: 'two.example' },
      secrets: { keyA: 'gamma', keyB: 'delta' },
    }),
  ])
  assert.equal([add1, add2].filter(r => r.status === 'fulfilled').length, 1, 'concurrent singleton adds must allow exactly one')
  assert.equal([add1, add2].filter(r => r.status === 'rejected').length, 1)
  assert.equal(rt.phoneView().channels.filter(c => c.type === 'plugin:two-secrets').length, 1)

  // P2 #4: partial multi-secret delete failure on phone-channel-remove restores keyA back into Vault!
  const liveTwoSec = rt.phoneView().channels.find(c => c.type === 'plugin:two-secrets')
  const origA = vault.get(channelSecretKey(liveTwoSec.id, 'keyA'))
  const origB = vault.get(channelSecretKey(liveTwoSec.id, 'keyB'))
  failDeleteCount = 2 // keyA deletes, keyB throws
  await assert.rejects(
    () => rt.phoneEndpoint('phone-channel-remove', { id: liveTwoSec.id }),
    /Vault delete failed on key 2/,
  )
  assert.equal(vault.get(channelSecretKey(liveTwoSec.id, 'keyA')), origA, 'deleted keyA must be restored on keyB delete failure')
  assert.equal(vault.get(channelSecretKey(liveTwoSec.id, 'keyB')), origB)
  assert.equal(rt.phoneView().channels.some(c => c.id === liveTwoSec.id), true)

  // P2 #5: rt.loadSecrets() rejection transitions channel to error and schedules retry (recovers when vault heals).
  failLoadSecrets = true
  await rt.phoneEndpoint('phone-channel-update', { id: 'official-relay', enabled: false })
  await rt.phoneEndpoint('phone-set', { on: true })
  await until(async () => rt.phoneView(), v => v.channels.find(c => c.id === liveTwoSec.id)?.status === 'error', 2_000)
  assert.match(rt.phoneView().channels.find(c => c.id === liveTwoSec.id)?.error ?? '', /Vault I\/O corrupt/)
  failLoadSecrets = false
  await until(async () => rt.phoneView(), v => v.channels.find(c => c.id === liveTwoSec.id)?.status === 'online', 2_000)

  // P2 #6: link-channels persists monotonic channelSyncVersion to phone.json across restarts.
  const snapBeforeRestart = await rt.phoneEndpoint('link-channels', {})
  const persistedJson = JSON.parse(readFileSync(join(home, 'phone.json'), 'utf8'))
  assert.ok(persistedJson.channelSyncVersion >= snapBeforeRestart.version, 'served link-channels version must persist across restart')

  // P2 #7: phone-pair prefers builtin:official-relay over Tailscale Serve (*.ts.net) and packs other channels in alt.
  const pairHome = mkdtempSync(join(tmpdir(), 'dsb-pair-order-'))
  const pairCtx = fakeContext()
  const relay = await startRelayServer()
  t.after(async () => {
    await pairCtx.dispose()
    await relay.close()
    rmSync(pairHome, { recursive: true, force: true, maxRetries: 5 })
  })
  const pairRt = {
    home: pairHome,
    ctx: pairCtx,
    state: { revision: 1 },
    load: async () => {},
    readOnly: () => undefined,
    feedTap: () => () => {},
    notifyLive: () => {},
  }
  installPhone(pairRt, {
    createSocketFn: () => new WebSocket(relay.url),
    networkInterfacesFn: () => ({
      en0: [{ address: '127.0.0.1', family: 'IPv4', internal: false, netmask: '255.0.0.0' }],
    }),
    probeTailscaleFn: async () => ({
      running: true,
      ip: '100.64.9.9',
      dnsName: 'office-mac.tail9999.ts.net',
      cliPath: '/usr/bin/tailscale',
      httpsEnabled: true,
    }),
    execFileFn: async (_file, args) => {
      if (args.includes('status') && args.includes('--json')) return { stdout: JSON.stringify({ Web: {} }), stderr: '' }
      return { stdout: '', stderr: '' }
    },
  })
  pairRt.phoneServe(async () => ({ ok: true, value: {} }))
  await pairRt.phoneEndpoint('phone-channel-add', { id: 'tailscale', type: 'builtin:tailscale', enabled: true, priority: 10, config: { useServe: true, servePort: 8443, localPort: 0, publicUrl: '' } })
  await pairRt.phoneEndpoint('phone-channel-update', { id: 'official-relay', enabled: true, priority: 50 })
  await pairRt.phoneEndpoint('phone-set', { on: true })
  await until(async () => pairRt.phoneView(), v => (
    v.channels.find(c => c.id === 'tailscale')?.status === 'online'
    && v.channels.find(c => c.id === 'official-relay')?.status === 'online'
  ), 5_000)
  const pairedView = await pairRt.phoneEndpoint('phone-pair', {})
  const parsedPair = parsePairingUri(pairedView.pairing.uri)
  assert.equal(parsedPair.server, DEFAULT_SERVER, 'phone-pair must prefer official-relay as primary server over *.ts.net')
  assert.ok(parsedPair.alt?.includes('wss://office-mac.tail9999.ts.net:8443/v1/link'), 'Tailscale Serve URL stays in alt')
})

test('PR #4824 review fixes: third-party loopback listener boundary, phone-channel-test draft config & cleanup, SSH localPort schema default, and authError/diagnostic redaction', async (t) => {
  const { createSshProvider } = await import('../src/host/phone-channels/index.js')

  // 1. P2 #3: SSH schema localPort default is 0; managed keeps 0, manual falls back 0 -> 8789.
  const sshProvider = createSshProvider({})
  const localPortField = sshProvider.fields.find(f => f.key === 'localPort')
  assert.equal(localPortField.default, 0)
  assert.equal(sshProvider.validateConfig({ managed: true, localPort: 0 }).localPort, 0)
  assert.equal(sshProvider.validateConfig({ managed: false, localPort: 0 }).localPort, 8789)
  assert.equal(sshProvider.validateConfig({ managed: false, localPort: 9123 }).localPort, 9123)

  // 2. P1 #3 + P2 #2 + P2 #4 on real installPhone runtime.
  const home = mkdtempSync(join(tmpdir(), 'dsb-pr4824-fixes-'))
  const ctx = fakeContext()
  const secretToken = ['top', 'secret', 'diag', 'tok99'].join('-')
  const vault = new Map([[channelSecretKey('third-party', 'apiKey'), secretToken]])
  const rt = {
    home,
    ctx,
    state: { revision: 1 },
    load: async () => {},
    readOnly: () => undefined,
    feedTap: () => () => {},
    notifyLive: () => {},
    loadSecrets: async () => {},
    secretStoreStatus: () => ({ mode: 'plain', locked: false, source: 'user' }),
    secretValue: name => vault.get(name),
    secretEndpoint: async () => null,
    redactSecrets: text => String(text).replaceAll(secretToken, '[secret:REDACTED]'),
  }
  installPhone(rt)
  rt.phoneServe(async () => ({ ok: true, value: {} }))
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  let nonLoopbackErr = null
  let testStopCalled = false
  let testedDraftHost = null
  rt.phoneChannels.registerProvider({
    type: 'plugin:strict-boundary',
    name: 'Strict Boundary',
    defaultScope: 'wan',
    fields: [
      { key: 'hostname', label: 'Host', type: 'text', required: true },
      { key: 'apiKey', label: 'API Key', type: 'secret', secret: true },
    ],
    validateConfig: raw => ({ hostname: String(raw?.hostname ?? '').trim() }),
    create: (chCtx, config) => ({
      async start() {
        try {
          await chCtx.createLocalDirectListener({ host: '192.168.1.99', port: 0 })
        } catch (err) {
          nonLoopbackErr = err
        }
      },
      async stop() { testStopCalled = true },
      status: () => ({
        state: 'offline',
        error: `failed with ${secretToken}`,
        authError: `bearer ${secretToken}`,
        diagnostic: { detail: `leak=${secretToken}`, closeReason: `token=${secretToken}` },
      }),
      endpoints: () => [],
      async test() {
        testedDraftHost = config.hostname
        await assert.rejects(
          () => chCtx.createLocalDirectListener({ host: '192.168.1.99', port: 0 }),
          /loopback address/,
        )
        // Creating a valid loopback listener inside test() must be cleaned up automatically in finally.
        const okListener = await chCtx.createLocalDirectListener({ host: '127.0.0.1', port: 0 })
        assert.ok(okListener.port > 0)
        return { ok: true, host: config.hostname }
      },
    }),
  })

  await rt.phoneEndpoint('phone-channel-update', { id: 'official-relay', enabled: false })
  await rt.phoneEndpoint('phone-channel-add', {
    id: 'third-party',
    type: 'plugin:strict-boundary',
    enabled: true,
    config: { hostname: 'saved.example.com' },
  })
  await rt.phoneEndpoint('phone-set', { on: true })
  await until(() => nonLoopbackErr !== null, Boolean, 2_000)
  assert.match(nonLoopbackErr.message, /loopback address/, 'third-party provider start() must be blocked from non-loopback binds')

  // P2 #4: syncRuntimeFromInstance redacts authError and diagnostic strings!
  const view = rt.phoneView()
  const chView = view.channels.find(c => c.id === 'third-party')
  assert.equal(chView.error.includes(secretToken), false)
  assert.equal(chView.authError.includes(secretToken), false, 'authError must be redacted')
  assert.ok(view.diagnostic, 'diagnostic should be projected on phoneView')
  assert.equal(view.diagnostic.detail.includes(secretToken), false, 'diagnostic.detail must be redacted')
  assert.equal(view.diagnostic.closeReason.includes(secretToken), false, 'diagnostic.closeReason must be redacted')

  // P2 #2 + P1 #3: phone-channel-test with draft config validates & tests draft without mutating saved config,
  // blocks non-loopback listener binds, and calls tempInstance.stop() + listener cleanup in finally!
  const draftTestRes = await rt.phoneEndpoint('phone-channel-test', {
    id: 'third-party',
    config: { hostname: 'unsaved-draft.example.com' },
  })
  assert.equal(draftTestRes.ok, true)
  assert.equal(testedDraftHost, 'unsaved-draft.example.com')
  assert.equal(testStopCalled, true, 'phone-channel-test must call tempInstance.stop() in finally')
  assert.equal(
    rt.phoneView().channels.find(c => c.id === 'third-party').config.hostname,
    'saved.example.com',
    'draft test must never mutate saved config',
  )
})
