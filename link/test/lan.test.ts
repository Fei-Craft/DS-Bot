import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DeviceRegistry,
  DirectHostLink,
  RelayTransport,
  RpcClient,
  SecureTransport,
  buildLanDirectUrl,
  deviceIdFor,
  generateKeyPair,
  ipv4Cidr,
  isPrivateLanIpv4,
  isSamePrivateSubnet,
  lanDiscoveryTag,
  netmaskToPrefixLength,
  randomToken,
  sanitizeLanCandidate,
} from '../src/node.ts'

test('lanDiscoveryTag derives an opaque 16-hex tag without exposing the public key or deviceId', () => {
  const hostA = generateKeyPair()
  const hostB = generateKeyPair()
  const tagA = lanDiscoveryTag(hostA.publicKey)
  const tagB = lanDiscoveryTag(hostB.publicKey)
  assert.match(tagA, /^[0-9a-f]{16}$/)
  assert.equal(tagA, lanDiscoveryTag(hostA.publicKey))
  assert.notEqual(tagA, tagB)
  assert.equal(hostA.publicKey.includes(tagA), false)
  assert.equal(deviceIdFor(hostA.publicKey).includes(tagA), false)
  assert.throws(() => lanDiscoveryTag('not-a-key'))
})

test('isPrivateLanIpv4 and isSamePrivateSubnet enforce strict RFC 1918 private LAN rules', () => {
  for (const ip of ['10.0.0.1', '10.255.255.254', '172.16.0.1', '172.31.255.254', '192.168.0.1', '192.168.1.42']) {
    assert.equal(isPrivateLanIpv4(ip), true, `expected private LAN IPv4: ${ip}`)
  }
  for (const ip of [
    '0.0.0.0', '127.0.0.1', '169.254.1.1', '100.64.0.1', '100.127.255.254',
    '172.15.255.255', '172.32.0.1', '192.167.1.1', '8.8.8.8', '203.0.113.5',
    '224.0.0.251', '255.255.255.255', '192.168.01.1', '::1', 'fd00::1', 'host.local',
  ]) {
    assert.equal(isPrivateLanIpv4(ip), false, `expected rejected non-LAN address: ${ip}`)
  }

  assert.equal(netmaskToPrefixLength('255.255.255.0'), 24)
  assert.equal(netmaskToPrefixLength('255.255.0.0'), 16)
  assert.equal(netmaskToPrefixLength('255.0.0.0'), 8)
  assert.equal(netmaskToPrefixLength('255.0.255.0'), null)
  assert.equal(netmaskToPrefixLength('0.0.0.0'), null)
  assert.equal(ipv4Cidr('192.168.1.42', 24), '192.168.1.0/24')
  assert.equal(ipv4Cidr('192.168.1.42', 8), null) // narrower than 192.168.0.0/16 block

  const phoneSubnets = [{ ip: '192.168.1.50', prefixLength: 24 }]
  assert.equal(isSamePrivateSubnet('192.168.1.25', phoneSubnets), true)
  assert.equal(isSamePrivateSubnet('192.168.2.25', phoneSubnets), false)
  assert.equal(isSamePrivateSubnet('10.0.0.25', phoneSubnets), false)
  assert.equal(isSamePrivateSubnet('192.168.1.0', phoneSubnets), false) // network address
  assert.equal(isSamePrivateSubnet('192.168.1.255', phoneSubnets), false) // broadcast address
  assert.equal(isSamePrivateSubnet('8.8.8.8', [{ ip: '192.168.1.50', prefixLength: 0 }]), false)
  assert.equal(isSamePrivateSubnet('192.169.1.25', [{ ip: '192.168.1.50', prefixLength: 8 }]), false)

  assert.equal(buildLanDirectUrl('192.168.1.25', 8791), 'ws://192.168.1.25:8791/v1/link')
  assert.equal(buildLanDirectUrl('8.8.8.8', 8791), null)
  assert.equal(buildLanDirectUrl('127.0.0.1', 8791), null)
  assert.equal(buildLanDirectUrl('192.168.1.25', 0), null)
  assert.deepEqual(sanitizeLanCandidate({ host: '192.168.1.25', port: 8791, cidr: '192.168.1.0/24', extra: 'drop' }), {
    host: '192.168.1.25',
    port: 8791,
    cidr: '192.168.1.0/24',
  })
  assert.equal(sanitizeLanCandidate({ host: '203.0.113.5', port: 8791 }), null)
})

test('DeviceRegistry.isPaired rejects unpaired devices, pairing codes, browsers, wrong keys, and revoked devices', () => {
  const registry = new DeviceRegistry()
  const phoneKeys = generateKeyPair()
  const phoneId = deviceIdFor(phoneKeys.publicKey)
  const browserKeys = generateKeyPair()
  const browserId = deviceIdFor(browserKeys.publicKey)
  const strangerKeys = generateKeyPair()
  const strangerId = deviceIdFor(strangerKeys.publicKey)

  const open = registry.openPairing()
  // Even while pairing is open, isPaired refuses unpaired devices.
  assert.equal(registry.admits(phoneId, phoneKeys.publicKey), true)
  assert.equal(registry.isPaired(phoneId, phoneKeys.publicKey), false)
  assert.equal(registry.authorize(phoneId, phoneKeys.publicKey, { pairingCode: open.code, name: 'Pixel' }), true)
  assert.equal(registry.isPaired(phoneId, phoneKeys.publicKey, { kind: 'phone' }), true)
  assert.equal(registry.isPaired(phoneId, strangerKeys.publicKey, { kind: 'phone' }), false)

  const open2 = registry.openPairing()
  assert.equal(registry.authorize(browserId, browserKeys.publicKey, { pairingCode: open2.browserCode, name: 'Chrome' }), true)
  assert.equal(registry.isPaired(browserId, browserKeys.publicKey), true)
  assert.equal(registry.isPaired(browserId, browserKeys.publicKey, { kind: 'phone' }), false)
  assert.equal(registry.isPaired(strangerId, strangerKeys.publicKey, { kind: 'phone' }), false)

  registry.revoke(phoneId)
  assert.equal(registry.isPaired(phoneId, phoneKeys.publicKey, { kind: 'phone' }), false)
})

test('DirectHostLink onDeviceReady fires after Noise IK and RelayTransport reports Direct modeLabel', async (t) => {
  const hostKeys = generateKeyPair()
  const hostIdentity = { deviceId: deviceIdFor(hostKeys.publicKey), ...hostKeys }
  const phoneKeys = generateKeyPair()
  const phoneIdentity = { deviceId: deviceIdFor(phoneKeys.publicKey), ...phoneKeys }
  const readyEvents: string[] = []

  const direct = new DirectHostLink({
    host: '127.0.0.1',
    port: 0,
    identity: hostIdentity,
    name: 'Host',
    admits: (id, key) => id === phoneIdentity.deviceId && key === phoneIdentity.publicKey,
    authorize: (id, key) => id === phoneIdentity.deviceId && key === phoneIdentity.publicKey,
    handle: async (_method, params) => ({ ok: true, echo: params }),
    onDeviceReady: (deviceId) => readyEvents.push(deviceId),
  })
  direct.start()
  t.after(() => direct.stop())
  await direct.waitOnline(5_000)

  const transport = new RelayTransport(direct.url!, {
    deviceId: phoneIdentity.deviceId,
    identityKey: phoneIdentity.publicKey,
    accessToken: randomToken(16),
    modeLabel: 'Direct',
    targetDeviceId: hostIdentity.deviceId,
  })
  const secure = new SecureTransport(transport, phoneIdentity, {
    deviceId: hostIdentity.deviceId,
    identityKey: hostIdentity.publicKey,
  })
  const client = new RpcClient(secure, 5_000)
  t.after(() => client.close())
  await client.connect()

  assert.equal(client.getStats().mode, 'Direct')
  assert.deepEqual(readyEvents, [phoneIdentity.deviceId])
  const reply = await client.rpc<{ ok: boolean; echo: unknown }>('bot', { ping: 1 })
  assert.deepEqual(reply, { ok: true, echo: { ping: 1 } })
})
