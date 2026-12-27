import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  LAN_MDNS_SERVICE_DOMAIN,
  RelayTransport,
  RpcClient,
  SecureTransport,
  deviceIdFor,
  generateKeyPair,
  lanDiscoveryTag,
  parsePairingUri,
  randomToken,
} from '../link.js'
import { startRelayServer } from '../../link/server/server.ts'
import { fakeContext } from './fake-ctx.js'
import { install as installPhone, remoteState } from '../src/host/phone.js'
import {
  LanDirectManager,
  LanMdnsResponder,
  buildMdnsResponse,
  buildMdnsServiceRecord,
  encodeDnsName,
  listPrivateLanInterfaces,
  parseMdnsQuery,
} from '../src/host/phone-lan.js'

function makeMdnsQuery(qname, { qtype = 12, qclass = 1, txId = 0x1234, unicast = false } = {}) {
  const header = Buffer.alloc(12)
  header.writeUInt16BE(txId, 0)
  header.writeUInt16BE(0, 2) // QR=0
  header.writeUInt16BE(1, 4) // QDCOUNT=1
  const qnameBuf = encodeDnsName(qname)
  const tail = Buffer.alloc(4)
  tail.writeUInt16BE(qtype, 0)
  tail.writeUInt16BE(unicast ? (qclass | 0x8000) : qclass, 2)
  return Buffer.concat([header, qnameBuf, tail])
}

class FakeUdpSocket extends EventEmitter {
  boundPort = null
  memberships = new Set()
  sent = []
  lastMulticastInterface = null
  closed = false

  bind(port) {
    this.boundPort = port
    queueMicrotask(() => this.emit('listening'))
  }

  addMembership(group, iface) {
    this.memberships.add(`${group}@${iface}`)
  }

  dropMembership(group, iface) {
    this.memberships.delete(`${group}@${iface}`)
  }

  setMulticastInterface(iface) {
    this.lastMulticastInterface = iface
  }

  setMulticastTTL() {}
  setMulticastLoopback() {}
  unref() {}

  send(buf, port, address) {
    this.sent.push({ buf: Buffer.from(buf), port, address, multicastInterface: this.lastMulticastInterface })
  }

  close(cb) {
    this.closed = true
    cb?.()
  }
}

async function until(read, check, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  do {
    const value = await read()
    if (check(value)) return value
    await new Promise(resolve => setTimeout(resolve, 20))
  } while (Date.now() < deadline)
  throw new Error('timed out')
}

function connectClient(url, offer, hello = {}, keys = generateKeyPair(), token = randomToken(16), modeLabel = 'Relay') {
  const self = { deviceId: deviceIdFor(keys.publicKey), ...keys }
  const relay = new RelayTransport(url, {
    deviceId: self.deviceId,
    identityKey: self.publicKey,
    accessToken: token,
    modeLabel,
    targetDeviceId: offer.hostDeviceId,
  })
  const secure = new SecureTransport(relay, self, {
    deviceId: offer.hostDeviceId,
    identityKey: offer.hostKey,
  }, { hello, handshakeTimeoutMs: 2_500 })
  return { client: new RpcClient(secure, 5_000), keys, self, token }
}

test('listPrivateLanInterfaces keeps only RFC 1918 private LAN NICs and rejects public, wildcard, loopback, Tailscale, and Docker', () => {
  const ifaces = listPrivateLanInterfaces(() => ({
    lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true, cidr: '127.0.0.1/8' }],
    en0: [
      { address: '192.168.1.25', netmask: '255.255.255.0', family: 'IPv4', internal: false, cidr: '192.168.1.25/24' },
      { address: 'fe80::1', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', internal: false, cidr: 'fe80::1/64' },
    ],
    eth0: [
      { address: '10.0.5.10', netmask: '255.255.255.0', family: 'IPv4', internal: false, cidr: '10.0.5.10/24' },
    ],
    wan0: [
      { address: '203.0.113.5', netmask: '255.255.255.0', family: 'IPv4', internal: false, cidr: '203.0.113.5/24' },
      { address: '0.0.0.0', netmask: '255.255.255.0', family: 'IPv4', internal: false, cidr: '0.0.0.0/24' },
    ],
    linklocal0: [
      { address: '169.254.10.2', netmask: '255.255.0.0', family: 'IPv4', internal: false, cidr: '169.254.10.2/16' },
    ],
    tailscale0: [
      { address: '100.64.0.9', netmask: '255.255.255.255', family: 'IPv4', internal: false, cidr: '100.64.0.9/32' },
    ],
    docker0: [
      { address: '172.17.0.1', netmask: '255.255.0.0', family: 'IPv4', internal: false, cidr: '172.17.0.1/16' },
    ],
    'vEthernet (WSL)': [
      { address: '172.24.0.1', netmask: '255.255.240.0', family: 'IPv4', internal: false, cidr: '172.24.0.1/20' },
    ],
  }))

  assert.deepEqual(ifaces.map(i => ({ name: i.name, host: i.host, cidr: i.cidr })), [
    { name: 'en0', host: '192.168.1.25', cidr: '192.168.1.0/24' },
    { name: 'eth0', host: '10.0.5.10', cidr: '10.0.5.0/24' },
  ])
})

test('LanMdnsResponder announces opaque records without leaking privacy, scopes multi-NIC replies by subnet, and sends TTL=0 goodbyes', async (t) => {
  const hostKeys = generateKeyPair()
  const hostDeviceId = deviceIdFor(hostKeys.publicKey)
  const tag = lanDiscoveryTag(hostKeys.publicKey)
  const fakeSocket = new FakeUdpSocket()

  const responder = new LanMdnsResponder({
    hostKey: hostKeys.publicKey,
    port: 5353,
    createSocketFn: () => fakeSocket,
  })
  t.after(() => responder.stop())
  await responder.start()

  responder.update([
    { host: '192.168.1.25', port: 8791, prefixLength: 24, cidr: '192.168.1.0/24' },
    { host: '10.0.5.10', port: 8792, prefixLength: 24, cidr: '10.0.5.0/24' },
  ])

  // Multicast membership only on explicit private LAN IPs.
  assert.deepEqual([...fakeSocket.memberships].sort(), [
    '224.0.0.251@10.0.5.10',
    '224.0.0.251@192.168.1.25',
  ])
  assert.equal(fakeSocket.sent.length, 2)

  // Verify zero privacy leakage in wire announcements.
  for (const packet of fakeSocket.sent) {
    const rawText = packet.buf.toString('latin1')
    assert.ok(rawText.includes(`h=${tag}`))
    assert.ok(rawText.includes('v=1'))
    assert.equal(rawText.includes(hostKeys.publicKey), false, 'mDNS must never broadcast host publicKey')
    assert.equal(rawText.includes(hostDeviceId), false, 'mDNS must never broadcast raw hostDeviceId')
    assert.equal(rawText.includes('pairing'), false)
  }

  // Query from 10.0.5.88 receives ONLY the 10.0.5.10 interface record (multi-NIC subnet isolation).
  const beforeQuery = fakeSocket.sent.length
  const queryBuf = makeMdnsQuery(LAN_MDNS_SERVICE_DOMAIN, { unicast: true, txId: 0x2222 })
  assert.notEqual(parseMdnsQuery(queryBuf), null)
  fakeSocket.emit('message', queryBuf, { address: '10.0.5.88', port: 54321 })
  assert.equal(fakeSocket.sent.length, beforeQuery + 1)
  const reply = fakeSocket.sent.at(-1)
  assert.equal(reply.address, '10.0.5.88')
  assert.equal(reply.port, 54321)
  assert.ok(reply.buf.includes(Buffer.from([10, 0, 5, 10])))
  assert.equal(reply.buf.includes(Buffer.from([192, 168, 1, 25])), false)

  // Queries from a public IP or unrelated private subnet are ignored completely.
  const beforeIgnored = fakeSocket.sent.length
  fakeSocket.emit('message', queryBuf, { address: '8.8.8.8', port: 5353 })
  fakeSocket.emit('message', queryBuf, { address: '192.168.99.5', port: 5353 })
  assert.equal(fakeSocket.sent.length, beforeIgnored)

  // Removing 10.0.5.10 sends TTL=0 goodbye and drops its multicast membership.
  const beforeRemove = fakeSocket.sent.length
  responder.update([{ host: '192.168.1.25', port: 8791, prefixLength: 24, cidr: '192.168.1.0/24' }])
  assert.equal(fakeSocket.memberships.has('224.0.0.251@10.0.5.10'), false)
  const goodbye = fakeSocket.sent.slice(beforeRemove).find(pkt => pkt.multicastInterface === '10.0.5.10')
  assert.ok(goodbye, 'expected goodbye packet on removed interface')

  // Dual-homed host with two NICs on the same private subnet responds for BOTH records,
  // including targeted SRV/A queries for the secondary instance (`-2`).
  responder.update([
    { host: '192.168.1.25', port: 8791, prefixLength: 24, cidr: '192.168.1.0/24' },
    { host: '192.168.1.26', port: 8792, prefixLength: 24, cidr: '192.168.1.0/24' },
  ])
  const beforeDualPtr = fakeSocket.sent.length
  fakeSocket.emit('message', queryBuf, { address: '192.168.1.99', port: 54322 })
  const dualReplies = fakeSocket.sent.slice(beforeDualPtr)
  assert.equal(dualReplies.length, 2, 'service PTR query on dual-homed same subnet must reply for both NICs')
  assert.ok(dualReplies.some(p => p.buf.includes(Buffer.from([192, 168, 1, 25]))))
  assert.ok(dualReplies.some(p => p.buf.includes(Buffer.from([192, 168, 1, 26]))))

  const secondaryRecord = buildMdnsServiceRecord(tag, '192.168.1.26', 8792, '2')
  const secondarySrvQuery = makeMdnsQuery(secondaryRecord.instanceFqdn, { qtype: 33, unicast: true, txId: 0x3333 })
  const beforeSecondary = fakeSocket.sent.length
  fakeSocket.emit('message', secondarySrvQuery, { address: '192.168.1.99', port: 54323 })
  const secondaryReplies = fakeSocket.sent.slice(beforeSecondary)
  assert.equal(secondaryReplies.length, 1, 'targeted SRV query for secondary same-subnet NIC must receive a reply')
  assert.ok(secondaryReplies[0].buf.includes(Buffer.from([192, 168, 1, 26])))
  const expectedGoodbye = buildMdnsResponse(buildMdnsServiceRecord(tag, '10.0.5.10', 8792, '2'), { ttl: 0 })
  assert.deepEqual(goodbye.buf, expectedGoodbye)

  // Stopping sends TTL=0 goodbye for remaining interface and closes the UDP socket.
  await responder.stop()
  assert.equal(fakeSocket.closed, true)
  assert.equal(fakeSocket.memberships.size, 0)
})

test('LanDirectManager binds each multi-NIC private IP explicitly and cleans up on network switch / disconnect', async (t) => {
  const hostKeys = generateKeyPair()
  const hostIdentity = { deviceId: deviceIdFor(hostKeys.publicKey), ...hostKeys }
  const boundHosts = []
  const stoppedHosts = []
  let currentIfaces = {
    en0: [{ address: '192.168.1.20', netmask: '255.255.255.0', family: 'IPv4', internal: false, cidr: '192.168.1.20/24' }],
    eth0: [{ address: '10.0.5.10', netmask: '255.255.255.0', family: 'IPv4', internal: false, cidr: '10.0.5.10/24' }],
    wan0: [{ address: '203.0.113.5', netmask: '255.255.255.0', family: 'IPv4', internal: false, cidr: '203.0.113.5/24' }],
  }

  let nextPort = 18791
  const manager = new LanDirectManager({
    identity: hostIdentity,
    name: 'Host',
    port: 0,
    portExplicit: true,
    admits: () => false,
    authorize: () => false,
    handle: async () => ({ ok: true }),
    networkInterfacesFn: () => currentIfaces,
    mdnsEnabled: false,
    refreshIntervalMs: 0,
    createDirectLinkFn: (opts) => {
      boundHosts.push(opts.host)
      const assignedPort = nextPort++
      return {
        status: 'online',
        listeningHost: opts.host,
        listeningPort: assignedPort,
        start() {},
        async waitOnline() {},
        async stop() { stoppedHosts.push(opts.host) },
        connectedDevices: () => [],
        disconnect() {},
        emit() {},
      }
    },
  })
  t.after(() => manager.stop())

  manager.start()
  await manager.refresh()
  assert.deepEqual(boundHosts.sort(), ['10.0.5.10', '192.168.1.20'])
  assert.equal(manager.status, 'online')
  assert.equal(manager.candidates().length, 2)

  // Switch Wi-Fi from 192.168.1.20 to 192.168.50.8 and drop eth0.
  currentIfaces = {
    wlan0: [{ address: '192.168.50.8', netmask: '255.255.255.0', family: 'IPv4', internal: false, cidr: '192.168.50.8/24' }],
  }
  await manager.refresh()
  assert.deepEqual(stoppedHosts.sort(), ['10.0.5.10', '192.168.1.20'])
  assert.deepEqual(manager.candidates().map(c => c.host), ['192.168.50.8'])

  // Lose network completely.
  currentIfaces = {}
  await manager.refresh()
  assert.equal(manager.status, 'offline')
  assert.equal(manager.error, 'No private LAN network interface found')
  assert.deepEqual(manager.candidates(), [])
  assert.ok(stoppedHosts.includes('192.168.50.8'))
})

test('host LAN Direct coexists with single Relay, serves RPC/binary/events while Relay is offline, enforces paired-only & revocation, and cleans up on disable', async (t) => {
  const relayServer = await startRelayServer({ maxNewDevicesPerHour: 1000 })
  let relayClosed = false
  const closeRelay = async () => {
    if (relayClosed) return
    relayClosed = true
    await relayServer.close()
  }
  t.after(closeRelay)

  const home = mkdtempSync(join(tmpdir(), 'dsb-phone-lan-'))
  const ctx = fakeContext()
  let tap
  let pushCalls = 0
  const rt = {
    home,
    ctx,
    state: { revision: 3 },
    load: async () => {},
    readOnly: () => undefined,
    feedTap: listener => { tap = listener; return () => { tap = undefined } },
    pushAllowLoopbackHttp: true,
    pushFetch: async () => { pushCalls += 1; return new Response('', { status: 201 }) },
  }

  // Bind real loopback-backed DirectHostLink while keeping LanDirectManager strictly validating private LAN interfaces.
  const fakePrivateIfaces = {
    en0: [{ address: '192.168.1.25', netmask: '255.255.255.0', family: 'IPv4', internal: false, cidr: '192.168.1.25/24' }],
  }
  // Use a real local private IPv4 when available on the host; otherwise exercise real DirectHostLink on loopback
  // alongside a dedicated LanDirectManager check above. Let's pick a real non-internal RFC 1918 IPv4 if present.
  const realLanIfaces = listPrivateLanInterfaces()
  if (realLanIfaces.length === 0) {
    t.skip('No local RFC 1918 interface available to bind real TCP socket in this sandbox')
    return
  }
  const chosenIface = realLanIfaces[0]

  installPhone(rt, {
    networkInterfacesFn: () => ({
      [chosenIface.name]: [{
        address: chosenIface.host,
        netmask: '255.255.255.0',
        family: 'IPv4',
        internal: false,
        cidr: `${chosenIface.host}/${chosenIface.prefixLength}`,
      }],
    }),
    mdnsEnabled: false,
    lanRefreshIntervalMs: 0,
  })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  rt.phoneServe(async (endpoint, payload, _signal, meta) => {
    if (endpoint === 'hello') return { ok: true, value: { api: 1, capabilities: ['notices'], boot: 'b1', seq: 1 } }
    if (endpoint === 'state') return { ok: true, value: { revision: 3, bots: [{ id: 'm1', name: 'Chief' }], phone: rt.phoneView() } }
    if (endpoint === 'file-download') {
      const bytes = new Uint8Array([1, 2, 3, 4, 5])
      if (meta?.supportsBinary) return { ok: true, value: { [Symbol.for('dsbot.host.rawBytes')]: bytes, size: 5 } }
      return { ok: true, value: { size: 5 } }
    }
    return { ok: true, value: { endpoint, payload } }
  })

  // 1. Default: LAN direct is strictly OFF until explicitly enabled.
  await rt.phoneEndpoint('phone-set', { server: relayServer.url, on: true })
  await until(async () => rt.phoneView(), v => v.status === 'online')
  assert.equal(rt.phoneView().lanDirect.enabled, false)
  assert.equal(rt.phoneView().lanDirect.status, 'off')
  assert.deepEqual(rt.phoneView().lanDirect.listening, [])

  // 2. Pair a phone and a browser through the single Relay.
  const pairPhoneRes = await rt.phoneEndpoint('phone-pair', {})
  const phoneOffer = parsePairingUri(pairPhoneRes.pairing.uri)
  const phoneKeys = generateKeyPair()
  const relayPhone = connectClient(phoneOffer.server, phoneOffer, { pairingCode: phoneOffer.code, name: 'Pixel' }, phoneKeys, randomToken(), 'Relay')
  t.after(() => relayPhone.client.close())
  await relayPhone.client.connect()

  const pairBrowserRes = await rt.phoneEndpoint('phone-pair', {})
  const browserOffer = parsePairingUri(pairBrowserRes.pairing.browserUri)
  const browserKeys = generateKeyPair()
  const relayBrowser = connectClient(browserOffer.server, browserOffer, { pairingCode: browserOffer.code, name: 'Chrome' }, browserKeys, randomToken(), 'Relay')
  t.after(() => relayBrowser.client.close())
  await relayBrowser.client.connect()

  // Register UnifiedPush on the phone to verify LAN suppresses offline pushes while connected.
  const pushReg = await relayPhone.client.rpc('bot', {
    endpoint: 'push-register',
    payload: { kind: 'unifiedpush', endpoint: 'http://127.0.0.1:9999/up' },
  })
  assert.equal(pushReg.ok, true)

  // 3. Explicitly enable Trusted LAN Direct — coexists with Relay without disconnecting Relay.
  const lanEventsOnPhone = []
  const lanEventsOnBrowser = []
  relayPhone.client.onEvent(e => { if (e.event === 'lan-direct') lanEventsOnPhone.push(e.data) })
  relayBrowser.client.onEvent(e => { if (e.event === 'lan-direct') lanEventsOnBrowser.push(e.data) })

  await rt.phoneEndpoint('phone-set', { lanDirect: { enabled: true, port: 0 } })
  const viewWithLan = await until(async () => rt.phoneView(), v => v.lanDirect.status === 'online' && v.lanDirect.listening.length === 1)
  assert.equal(viewWithLan.status, 'online')
  assert.equal(viewWithLan.lanDirect.listening[0].host, chosenIface.host)
  const lanPort = viewWithLan.lanDirect.listening[0].port
  const lanUrl = `ws://${chosenIface.host}:${lanPort}/v1/link`

  // Phone gets lan-direct hint event & hello.lanDirect; browser NEVER sees lanDirect!
  await until(async () => lanEventsOnPhone.length, len => len >= 1)
  assert.equal(lanEventsOnPhone.at(-1).enabled, true)
  assert.equal(lanEventsOnPhone.at(-1).candidates[0].host, chosenIface.host)
  assert.equal(lanEventsOnBrowser.length, 0)

  const phoneHello = await relayPhone.client.rpc('bot', { endpoint: 'hello', payload: {} })
  assert.equal(phoneHello.value.lanDirect.enabled, true)
  assert.equal(phoneHello.value.lanDirect.candidates[0].port, lanPort)
  const browserHello = await relayBrowser.client.rpc('bot', { endpoint: 'hello', payload: {} })
  assert.equal(browserHello.value.lanDirect, undefined)
  // remoteState strips local phone.lanDirect.
  assert.equal(remoteState({ phone: viewWithLan }).phone.lanDirect, undefined)

  // 4. LAN listener strictly refuses unpaired phones (even with an open pairing code!) and browsers.
  const openWhileLan = await rt.phoneEndpoint('phone-pair', {})
  const openOffer = parsePairingUri(openWhileLan.pairing.uri)
  const strangerKeys = generateKeyPair()
  const strangerLan = connectClient(lanUrl, openOffer, { pairingCode: openOffer.code, name: 'Stranger' }, strangerKeys, randomToken(16), 'Direct')
  await assert.rejects(strangerLan.client.connect(), { code: 'NOT_PAIRED' })
  await strangerLan.client.close()

  const browserLan = connectClient(lanUrl, phoneOffer, {}, browserKeys, randomToken(16), 'Direct')
  await assert.rejects(browserLan.client.connect(), { code: 'NOT_PAIRED' })
  await browserLan.client.close()

  // Unauthenticated LAN attempt claiming phone's deviceId with wrong key cannot evict active Relay phone!
  const spoofRelay = new RelayTransport(lanUrl, {
    deviceId: relayPhone.self.deviceId,
    identityKey: strangerKeys.publicKey,
    accessToken: randomToken(16),
    targetDeviceId: phoneOffer.hostDeviceId,
  })
  await assert.rejects(spoofRelay.connect(), { code: 'AUTH_INVALID' })
  assert.equal(rt.phoneView().phones.find(p => p.id === relayPhone.self.deviceId)?.connected, true)

  // 5. Real phone connects over LAN -> host evicts old Relay tunnel so only ONE business connection exists.
  const relayClosedPromise = new Promise(resolve => relayPhone.client.onClose(resolve))
  const lanPhone = connectClient(lanUrl, phoneOffer, { name: 'Pixel' }, phoneKeys, randomToken(16), 'Direct')
  t.after(() => lanPhone.client.close())
  await lanPhone.client.connect()
  await relayClosedPromise
  assert.equal(rt.phoneView().phones.find(p => p.id === relayPhone.self.deviceId)?.via, 'lan')

  // 6. Kill the Relay Server completely (simulating public internet outage) -> LAN RPC, binary, and events KEEP WORKING!
  await closeRelay()
  await until(async () => rt.phoneView(), v => v.status === 'offline')
  assert.equal(rt.phoneView().lanDirect.status, 'online')

  const stateRes = await lanPhone.client.rpc('bot', { endpoint: 'state', payload: {} })
  assert.equal(stateRes.ok, true)
  assert.equal(stateRes.value.bots[0].name, 'Chief')
  assert.equal(stateRes.value.phone.lanDirect, undefined)

  // Computer-only endpoints stay refused over LAN.
  const refused = await lanPhone.client.rpc('bot', { endpoint: 'phone-pair', payload: {} })
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'bot/refused')

  // Binary RPC works over LAN.
  const binRes = await lanPhone.client.rpcBinary('bot', { endpoint: 'file-download', payload: {} })
  assert.equal(binRes.result.ok, true)
  assert.deepEqual([...binRes.binary], [1, 2, 3, 4, 5])

  // Live feed events arrive over LAN and offline push is NOT triggered while LAN is connected.
  const receivedNotices = []
  lanPhone.client.onEvent(e => { if (e.event === 'notice') receivedNotices.push(e.data) })
  tap('notice', { seq: 2, kind: 'message', botId: 'm1', name: 'Chief', text: 'hello over lan', time: Date.now() })
  await until(async () => receivedNotices.length, len => len === 1)
  assert.equal(receivedNotices[0].text, 'hello over lan')
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(pushCalls, 0)

  // 7. Revocation immediately drops active LAN tunnel and prevents reconnect over LAN.
  const lanClosedOnRevoke = new Promise(resolve => lanPhone.client.onClose(resolve))
  await rt.phoneEndpoint('phone-remove', { id: relayPhone.self.deviceId })
  await lanClosedOnRevoke
  const retryRevoked = connectClient(lanUrl, phoneOffer, {}, phoneKeys, randomToken(16), 'Direct')
  await assert.rejects(retryRevoked.client.connect(), { code: 'NOT_PAIRED' })
  await retryRevoked.client.close()

  // 8. Disabling LAN Direct cleans up listener immediately.
  await rt.phoneEndpoint('phone-set', { lanDirect: { enabled: false } })
  await until(async () => rt.phoneView(), v => v.lanDirect.status === 'off' && v.lanDirect.listening.length === 0)
  // Silence unused variable warning in lint
  assert.ok(fakePrivateIfaces.en0.length === 1)
})

test('switching from Relay + LAN Direct to SSH/Tailscale mode cleanly stops LAN listeners and preserves compatibility', async (t) => {
  const relayServer = await startRelayServer({ maxNewDevicesPerHour: 1000 })
  t.after(() => relayServer.close())

  const realLanIfaces = listPrivateLanInterfaces()
  if (realLanIfaces.length === 0) {
    t.skip('No local RFC 1918 interface available to bind real TCP socket in this sandbox')
    return
  }
  const chosenIface = realLanIfaces[0]
  const home = mkdtempSync(join(tmpdir(), 'dsb-phone-lan-mode-'))
  const ctx = fakeContext()
  const rt = { home, ctx, state: { revision: 1 }, load: async () => {}, readOnly: () => undefined, feedTap: () => () => {} }
  installPhone(rt, {
    networkInterfacesFn: () => ({
      [chosenIface.name]: [{
        address: chosenIface.host,
        netmask: '255.255.255.0',
        family: 'IPv4',
        internal: false,
        cidr: `${chosenIface.host}/${chosenIface.prefixLength}`,
      }],
    }),
    mdnsEnabled: false,
    lanRefreshIntervalMs: 0,
  })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  rt.phoneServe(async () => ({ ok: true, value: {} }))

  await rt.phoneEndpoint('phone-set', { server: relayServer.url, on: true, lanDirect: { enabled: true, port: 0 } })
  await until(async () => rt.phoneView(), v => v.status === 'online' && v.lanDirect.status === 'online')

  // Switching to SSH manual mode stops LAN coexistence cleanly without breaking SSH DirectHostLink.
  await rt.phoneEndpoint('phone-set', { mode: 'ssh', ssh: { managed: false, localPort: 0 } })
  const sshView = await until(async () => rt.phoneView(), v => v.mode === 'ssh' && v.status === 'online')
  assert.equal(sshView.lanDirect.status, 'off')
  assert.deepEqual(sshView.lanDirect.listening, [])
  assert.equal(sshView.listening.host, '127.0.0.1')

  // Phones fetching hello in SSH mode still receive an explicit disabled lanDirect hint so
  // cached LAN candidates/opt-in from Relay+LAN do not survive the mode switch.
  const pairRes = await rt.phoneEndpoint('phone-pair', {})
  const offer = parsePairingUri(pairRes.pairing.uri)
  const sshPhone = connectClient(offer.server, offer, { pairingCode: offer.code, name: 'Pixel-SSH' }, generateKeyPair(), randomToken(16), 'Relay')
  t.after(() => sshPhone.client.close())
  await sshPhone.client.connect()
  const hello = await sshPhone.client.rpc('bot', { endpoint: 'hello', payload: {} })
  assert.equal(hello.ok, true)
  assert.deepEqual(hello.value.lanDirect, { enabled: false, candidates: [] })
})
