import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DirectHostLink } from '../src/direct-host.ts'
import { HostLinkHub } from '../src/host-hub.ts'
import type { HostCarrierSession } from '../src/host-tunnels.ts'
import { HostLink } from '../src/host.ts'
import { DeviceRegistry } from '../src/pairing.ts'
import { RelayTransport } from '../src/relay-transport.ts'
import { RpcClient } from '../src/rpc-client.ts'
import { SecureTransport } from '../src/secure-transport.ts'
import { deviceIdFor, generateKeyPair, randomToken } from '../src/keys.ts'
import type { SecureHandshakeTransport } from '../src/transport.ts'
import type { TransportStats } from '../src/frames.ts'
import { startRelayServer } from '../server/server.ts'

function identity() {
  const keys = generateKeyPair()
  return { deviceId: deviceIdFor(keys.publicKey), ...keys }
}

function paired(device: ReturnType<typeof identity>) {
  return { deviceId: device.deviceId, identityKey: device.publicKey, name: 'Phone', pairedAt: Date.now(), kind: 'phone' as const }
}

function connectWsPhone(
  url: string,
  host: ReturnType<typeof identity>,
  phone: ReturnType<typeof identity>,
  token = randomToken(),
) {
  const relay = new RelayTransport(url, {
    deviceId: phone.deviceId,
    identityKey: phone.publicKey,
    accessToken: token,
    targetDeviceId: host.deviceId,
  })
  const secure = new SecureTransport(relay, phone, { deviceId: host.deviceId, identityKey: host.publicKey }, {
    handshakeTimeoutMs: 3_000,
  })
  return new RpcClient(secure, 5_000)
}

/** In-memory non-WS plugin carrier proving HostLinkHub is genuinely transport-neutral. */
function connectCustomCarrierPhone(
  hub: HostLinkHub,
  channelId: string,
  connectionId: string,
  host: ReturnType<typeof identity>,
  phone: ReturnType<typeof identity>,
) {
  const toPhoneMsg = new Set<(data: Uint8Array) => void>()
  const toPhoneHs = new Set<(step: number, data: Uint8Array) => void>()
  const toPhoneClose = new Set<() => void>()
  let closeReason: Error | undefined
  let intake: { onHandshake(step: number, data: Uint8Array): void; onCiphertext(data: Uint8Array): void; onClosed(code?: string): void } | undefined
  let closed = false

  const carrier: HostCarrierSession = {
    channelId,
    connectionId,
    clientDeviceId: phone.deviceId,
    clientIdentityKey: phone.publicKey,
    async sendHandshake(step, data) {
      queueMicrotask(() => {
        if (!closed) for (const cb of toPhoneHs) cb(step, data)
      })
    },
    async sendCiphertext(ciphertext) {
      queueMicrotask(() => {
        if (!closed) for (const cb of toPhoneMsg) cb(ciphertext)
      })
    },
    close(code) {
      if (closed) return
      closed = true
      if (code !== undefined) closeReason = Object.assign(new Error(code), { code })
      for (const cb of toPhoneClose) cb()
    },
  }

  const clientCarrier: SecureHandshakeTransport = {
    async connect() {
      const admitted = hub.acceptCarrierSession(carrier)
      if (!admitted.accepted) {
        throw Object.assign(new Error(admitted.message), { code: admitted.code })
      }
      intake = admitted.intake
    },
    connectionInfo: () => ({ connectionId, localDeviceId: phone.deviceId, remoteDeviceId: host.deviceId }),
    async sendHandshake(step, data) { intake?.onHandshake(step, data) },
    async send(data) { intake?.onCiphertext(data) },
    onMessage(cb) { toPhoneMsg.add(cb); return () => toPhoneMsg.delete(cb) },
    onHandshake(cb) { toPhoneHs.add(cb); return () => toPhoneHs.delete(cb) },
    onClose(cb) { toPhoneClose.add(cb); return () => toPhoneClose.delete(cb) },
    get closeReason() { return closeReason },
    async close() {
      if (closed) return
      closed = true
      intake?.onClosed()
      for (const cb of toPhoneClose) cb()
    },
    getStats(): TransportStats {
      return { mode: closed ? 'Disconnected' : 'Plugin', connected: !closed, bytesSent: 0, bytesReceived: 0, channelId }
    },
  }

  const secure = new SecureTransport(clientCarrier, phone, { deviceId: host.deviceId, identityKey: host.publicKey }, {
    handshakeTimeoutMs: 3_000,
  })
  return { client: new RpcClient(secure, 5_000), closeReason: () => closeReason }
}

test('HostLinkHub validates channelId/connectionId and enforces deviceIdFor(clientIdentityKey) === clientDeviceId', () => {
  const host = identity()
  const phone = identity()
  const other = identity()
  const hub = new HostLinkHub({
    identity: host,
    admits: () => true,
    authorize: () => true,
    handle: async () => null,
  })

  const make = (overrides: Partial<HostCarrierSession>): HostCarrierSession => ({
    channelId: 'ch-1',
    connectionId: 'conn-1',
    clientDeviceId: phone.deviceId,
    clientIdentityKey: phone.publicKey,
    sendHandshake: async () => {},
    sendCiphertext: async () => {},
    close: () => {},
    ...overrides,
  })

  for (const badId of ['', 'a\0b', 'a\nb', 'x'.repeat(129)]) {
    const badCh = hub.acceptCarrierSession(make({ channelId: badId }))
    assert.equal(badCh.accepted, false)
    assert.equal(badCh.code, 'INVALID_MESSAGE')

    const badConn = hub.acceptCarrierSession(make({ connectionId: badId }))
    assert.equal(badConn.accepted, false)
    assert.equal(badConn.code, 'INVALID_MESSAGE')
  }

  const badIdentity = hub.acceptCarrierSession(make({ clientDeviceId: other.deviceId, clientIdentityKey: phone.publicKey }))
  assert.equal(badIdentity.accepted, false)
  assert.equal(badIdentity.code, 'INVALID_IDENTITY')

  const badKey = hub.acceptCarrierSession(make({ clientIdentityKey: 'not-a-valid-key' }))
  assert.equal(badKey.accepted, false)
  assert.equal(badKey.code, 'INVALID_IDENTITY')
})

test('HostLinkHub isolates identical connectionIds across channels, enforces cross-channel CONNECTION_REPLACED, shared quotas, emit, disconnect, and dropChannelTunnels', async (t) => {
  const host = identity()
  const phoneA = identity()
  const phoneB = identity()
  const phoneC = identity()
  const registry = new DeviceRegistry([phoneA, phoneB, phoneC].map(paired))
  const connectedEvents: Array<{ deviceId: string; channelId: string; replacedChannelId?: string }> = []
  const readyCounts: number[] = []

  const hub = new HostLinkHub({
    identity: host,
    name: 'Multi-Channel Host',
    admits: (id, key) => registry.admits(id, key),
    authorize: (id, key, hello) => registry.authorize(id, key, hello),
    handle: async (method, params, req) => ({ method, params, deviceId: req.deviceId }),
    maxTunnels: 2,
    onReadyCount: count => readyCounts.push(count),
    onDeviceConnected: info => connectedEvents.push(info),
  })
  t.after(() => hub.stopAll())

  const relayServer = await startRelayServer()
  t.after(() => relayServer.close())

  const direct = new DirectHostLink({
    host: '127.0.0.1',
    port: 0,
    identity: host,
    hub,
    channelId: 'direct-lan',
  })
  const relay = new HostLink({
    url: relayServer.url,
    identity: host,
    accessToken: randomToken(),
    hub,
    channelId: 'official-relay',
    retryMs: [50, 100],
  })
  t.after(() => direct.stop())
  t.after(() => relay.stop())

  direct.start()
  relay.start()
  await Promise.all([direct.waitOnline(), relay.waitOnline()])

  // 1. Phone A connects on direct-lan, Phone B connects on official-relay (concurrent multi-channel!).
  const clientADirect = connectWsPhone(direct.url!, host, phoneA)
  t.after(() => clientADirect.close())
  await clientADirect.connect()

  const clientBRelay = connectWsPhone(relayServer.url, host, phoneB)
  t.after(() => clientBRelay.close())
  await clientBRelay.connect()

  assert.deepEqual(hub.connectedDevices().sort(), [phoneA.deviceId, phoneB.deviceId].sort())
  assert.equal(hub.connectedDeviceChannels().get(phoneA.deviceId), 'direct-lan')
  assert.equal(hub.connectedDeviceChannels().get(phoneB.deviceId), 'official-relay')
  assert.deepEqual(await clientADirect.rpc('ping', { via: 'direct' }), { method: 'ping', params: { via: 'direct' }, deviceId: phoneA.deviceId })
  assert.deepEqual(await clientBRelay.rpc('ping', { via: 'relay' }), { method: 'ping', params: { via: 'relay' }, deviceId: phoneB.deviceId })

  // 2. Shared global maxTunnels=2 rejects Phone C even on a third custom plugin channel.
  const customC = connectCustomCarrierPhone(hub, 'plugin:ble', 'shared-conn-id', host, phoneC)
  t.after(() => customC.client.close())
  await assert.rejects(customC.client.connect(), (err: unknown) => (err as { code?: unknown })?.code === 'HOST_BUSY')

  // 3. Cross-channel CONNECTION_REPLACED: Phone A reconnects on custom plugin channel -> evicts its direct-lan tunnel!
  const directAClosed = new Promise<void>(resolve => clientADirect.onClose(resolve))
  const customA = connectCustomCarrierPhone(hub, 'plugin:ble', 'shared-conn-id', host, phoneA)
  t.after(() => customA.client.close())
  await customA.client.connect()
  await directAClosed

  assert.equal(clientADirect.closeReason?.message.includes('CONNECTION_REPLACED') || (clientADirect.closeReason as { code?: string } | undefined)?.code === 'CONNECTION_REPLACED', true)
  assert.equal(hub.connectedDeviceChannels().get(phoneA.deviceId), 'plugin:ble')
  assert.equal(hub.connectedDevices().length, 2)
  assert.deepEqual(connectedEvents.at(-1), {
    deviceId: phoneA.deviceId,
    channelId: 'plugin:ble',
    replacedChannelId: 'direct-lan',
  })

  // 4. Composite key isolation: another channel using the EXACT same connectionId 'shared-conn-id' does not collide!
  const customA2 = connectCustomCarrierPhone(hub, 'plugin:quic', 'shared-conn-id', host, phoneA)
  t.after(() => customA2.client.close())
  const bleAClosed = new Promise<void>(resolve => customA.client.onClose(resolve))
  await customA2.client.connect()
  await bleAClosed
  assert.equal((customA.closeReason() as { code?: string } | undefined)?.code, 'CONNECTION_REPLACED')
  assert.equal(hub.connectedDeviceChannels().get(phoneA.deviceId), 'plugin:quic')

  // 5. Unified hub.emit() delivers across channels and respects forDevice suppression.
  const eventsA: unknown[] = []
  const eventsB: unknown[] = []
  customA2.client.onEvent(e => eventsA.push(e))
  clientBRelay.onEvent(e => eventsB.push(e))
  hub.emit('link-channels', undefined, deviceId => (deviceId === phoneA.deviceId ? { version: 3 } : undefined))
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(eventsA.length, 1)
  assert.equal(eventsB.length, 0)

  // 6. dropChannelTunnels drops only target channel without touching other channels.
  const quicClosed = new Promise<void>(resolve => customA2.client.onClose(resolve))
  hub.dropChannelTunnels('plugin:quic', 'CHANNEL_STOPPED')
  await quicClosed
  assert.equal((customA2.closeReason() as { code?: string } | undefined)?.code, 'CHANNEL_STOPPED')
  assert.deepEqual(hub.connectedDevices(), [phoneB.deviceId])
  assert.deepEqual(await clientBRelay.rpc('still-up', null), { method: 'still-up', params: null, deviceId: phoneB.deviceId })

  // 7. Atomic disconnect(deviceId) drops Phone B across channels.
  const relayBClosed = new Promise<void>(resolve => clientBRelay.onClose(resolve))
  hub.disconnect(phoneB.deviceId)
  await relayBClosed
  assert.deepEqual(hub.connectedDevices(), [])
  assert.equal(readyCounts.at(-1), 0)
})

test('HostLinkHub serializes emit() behind async sendHandshake(2) and evicts replaced tunnels before onDeviceConnected', async () => {
  const host = identity()
  const phone = identity()
  const registry = new DeviceRegistry([paired(phone)])
  const wireOrder: string[] = []
  let oldClosedBeforeOnConnected = false
  let oldReceivedPostConnectedEmit = false
  let releaseAsyncHandshake!: () => void
  const asyncHandshakeGate = new Promise<void>(resolve => { releaseAsyncHandshake = resolve })

  const hub = new HostLinkHub({
    identity: host,
    admits: (id, key) => registry.admits(id, key),
    authorize: (id, key, hello) => registry.authorize(id, key, hello),
    handle: async () => null,
    onDeviceConnected: info => {
      if (info.channelId === 'ch-async') {
        oldClosedBeforeOnConnected = oldClosed
        // Emitting inside onDeviceConnected must reach only the new tunnel, never the evicted old tunnel.
        hub.emit('link-channels', { version: 9 })
      }
    },
  })

  // Connect initial tunnel on ch-old.
  let oldClosed = false
  const old = connectCustomCarrierPhone(hub, 'ch-old', 'conn-old', host, phone)
  old.client.onClose(() => { oldClosed = true })
  old.client.onEvent(e => { if (e.event === 'link-channels') oldReceivedPostConnectedEmit = true })
  await old.client.connect()

  // Connect replacement tunnel on ch-async whose sendHandshake(2) completes asynchronously.
  const toPhoneHs = new Set<(step: number, data: Uint8Array) => void>()
  const toPhoneMsg = new Set<(data: Uint8Array) => void>()
  const toPhoneClose = new Set<() => void>()
  let intake: { onHandshake(step: number, data: Uint8Array): void; onCiphertext(data: Uint8Array): void; onClosed(code?: string): void } | undefined
  let asyncClosed = false

  const asyncCarrier: HostCarrierSession = {
    channelId: 'ch-async',
    connectionId: 'conn-async',
    clientDeviceId: phone.deviceId,
    clientIdentityKey: phone.publicKey,
    async sendHandshake(step, data) {
      wireOrder.push('hs:start')
      await asyncHandshakeGate
      wireOrder.push('hs:done')
      for (const cb of toPhoneHs) cb(step, data)
    },
    async sendCiphertext(ciphertext) {
      wireOrder.push('ciphertext')
      for (const cb of toPhoneMsg) cb(ciphertext)
    },
    close() {
      asyncClosed = true
      for (const cb of toPhoneClose) cb()
    },
  }
  const clientCarrier: SecureHandshakeTransport = {
    async connect() {
      const res = hub.acceptCarrierSession(asyncCarrier)
      if (!res.accepted) throw new Error(res.code)
      intake = res.intake
    },
    connectionInfo: () => ({ connectionId: 'conn-async', localDeviceId: phone.deviceId, remoteDeviceId: host.deviceId }),
    async sendHandshake(step, data) { intake?.onHandshake(step, data) },
    async send(data) { intake?.onCiphertext(data) },
    onMessage(cb) { toPhoneMsg.add(cb); return () => toPhoneMsg.delete(cb) },
    onHandshake(cb) { toPhoneHs.add(cb); return () => toPhoneHs.delete(cb) },
    onClose(cb) { toPhoneClose.add(cb); return () => toPhoneClose.delete(cb) },
    async close() { asyncClosed = true; intake?.onClosed() },
    getStats: () => ({ mode: asyncClosed ? 'Disconnected' : 'Plugin', connected: !asyncClosed, bytesSent: 0, bytesReceived: 0 }),
  }
  const replacementClient = new RpcClient(new SecureTransport(clientCarrier, phone, { deviceId: host.deviceId, identityKey: host.publicKey }))
  const replacementEvents: unknown[] = []
  replacementClient.onEvent(e => replacementEvents.push(e))

  const connectPromise = replacementClient.connect()
  // Wait until sendHandshake(2) has started and is awaiting asyncHandshakeGate.
  for (let i = 0; i < 40 && !wireOrder.includes('hs:start'); i += 1) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.deepEqual(wireOrder, ['hs:start'])

  // Trigger concurrent hub.emit() while async sendHandshake(2) is still in flight!
  // emit() must skip unconfirmed tunnels (readyNotified === false) so forDevice is not
  // double-invoked and ciphertext is never queued before step 2 completes.
  let forDeviceCalls = 0
  hub.emit('concurrent-tick', undefined, () => {
    forDeviceCalls += 1
    return { n: 1 }
  })
  await new Promise(resolve => setTimeout(resolve, 15))
  assert.equal(forDeviceCalls, 1, 'forDevice must only fire for the already-confirmed old tunnel, not the unconfirmed replacement')
  assert.deepEqual(wireOrder, ['hs:start'], 'ciphertext must not be sent before async sendHandshake(2) resolves')

  releaseAsyncHandshake()
  await connectPromise
  await new Promise(resolve => setTimeout(resolve, 30))

  assert.equal(wireOrder[0], 'hs:start')
  assert.equal(wireOrder[1], 'hs:done')
  assert.ok(wireOrder.slice(2).every(step => step === 'ciphertext') && wireOrder.length >= 2)
  assert.equal(oldClosedBeforeOnConnected, true, 'replaced tunnel must be evicted before onDeviceConnected fires')
  assert.equal(oldReceivedPostConnectedEmit, false, 'evicted old tunnel must not receive emit() triggered in onDeviceConnected')
  assert.equal(replacementEvents.length, 1, 'replacement tunnel receives link-channels emitted in onDeviceConnected without duplicate pre-ready delivery')

  await replacementClient.close()
  await old.client.close()
  hub.stopAll()
})

test('HostLinkHub default dropChannelTunnels() and stopAll() close DirectHostLink peers and HostLink tunnels promptly, and failed sendHandshake(2) never flaps onReadyCount', async (t) => {
  const host = identity()
  const phoneA = identity()
  const phoneB = identity()
  const registry = new DeviceRegistry([phoneA, phoneB].map(paired))
  const readyCounts: number[] = []
  const hub = new HostLinkHub({
    identity: host,
    admits: (id, key) => registry.admits(id, key),
    authorize: (id, key, hello) => registry.authorize(id, key, hello),
    handle: async () => ({ ok: true }),
    onReadyCount: count => readyCounts.push(count),
  })
  t.after(() => hub.stopAll())

  // 1. Failing sendHandshake(2) must never emit a spurious 0 -> 1 -> 0 ready-count flap.
  const failingCarrier: HostCarrierSession = {
    channelId: 'ch-fail-hs',
    connectionId: 'conn-fail-hs',
    clientDeviceId: phoneA.deviceId,
    clientIdentityKey: phoneA.publicKey,
    async sendHandshake() { throw new Error('socket send failed') },
    async sendCiphertext() {},
    close() {},
  }
  const clientFailing: SecureHandshakeTransport = {
    async connect() {},
    async send() {},
    onMessage: () => () => {},
    onHandshake: () => () => {},
    connectionInfo: () => ({ connectionId: 'conn-fail-hs', localDeviceId: phoneA.deviceId, remoteDeviceId: host.deviceId }),
    async sendHandshake(step, data) { intake?.onHandshake(step, data) },
    async close() {},
    getStats: () => ({ mode: 'Plugin', connected: true, bytesSent: 0, bytesReceived: 0 }),
  }
  const accepted = hub.acceptCarrierSession(failingCarrier)
  assert.equal(accepted.accepted, true)
  const intake = accepted.intake
  const failingSecure = new SecureTransport(clientFailing, phoneA, { deviceId: host.deviceId, identityKey: host.publicKey }, { handshakeTimeoutMs: 100 })
  await assert.rejects(failingSecure.connect())
  assert.deepEqual(readyCounts, [], 'failed sendHandshake(2) must not emit spurious ready count increments')
  assert.deepEqual(hub.connectedDevices(), [])

  // 2. Default dropChannelTunnels(channelId) closes DirectHostLink peer WebSocket cleanly without leaving it orphaned.
  const direct = new DirectHostLink({
    host: '127.0.0.1',
    port: 0,
    identity: host,
    hub,
    channelId: 'direct-lan',
  })
  const relayServer = await startRelayServer()
  const relay = new HostLink({
    url: relayServer.url,
    identity: host,
    accessToken: randomToken(),
    hub,
    channelId: 'official-relay',
    retryMs: [50, 100],
  })
  t.after(() => direct.stop())
  t.after(() => relay.stop())
  t.after(() => relayServer.close())
  direct.start()
  relay.start()
  await Promise.all([direct.waitOnline(), relay.waitOnline()])

  const clientDirect = connectWsPhone(direct.url!, host, phoneA)
  const clientRelay = connectWsPhone(relayServer.url, host, phoneB)
  t.after(() => clientDirect.close())
  t.after(() => clientRelay.close())
  await Promise.all([clientDirect.connect(), clientRelay.connect()])

  const directClosed = new Promise<void>(resolve => clientDirect.onClose(resolve))
  hub.dropChannelTunnels('direct-lan')
  await Promise.race([
    directClosed,
    new Promise((_, reject) => setTimeout(() => reject(new Error('DirectHostLink client stayed open after default dropChannelTunnels()')), 1_500)),
  ])
  const directInternals = direct as unknown as { peers: Set<unknown> }
  assert.equal(directInternals.peers.size, 0, 'orphaned DirectHostLink peer must be cleaned up')

  // 3. Default hub.stopAll() promptly notifies HostLink relay clients instead of black-holing them.
  const relayClosed = new Promise<void>(resolve => clientRelay.onClose(resolve))
  hub.stopAll()
  await Promise.race([
    relayClosed,
    new Promise((_, reject) => setTimeout(() => reject(new Error('HostLink relay client was black-holed after default stopAll()')), 1_500)),
  ])
})

test('HostLinkHub keeps onReadyCount and connectedDevices accurate when an existing tunnel drops during async replacement sendHandshake(2)', async () => {
  const host = identity()
  const phone = identity()
  const registry = new DeviceRegistry([paired(phone)])
  const readyCounts: number[] = []
  const hub = new HostLinkHub({
    identity: host,
    admits: (id, key) => registry.admits(id, key),
    authorize: (id, key, hello) => registry.authorize(id, key, hello),
    handle: async () => ({ ok: true }),
    onReadyCount: count => readyCounts.push(count),
  })

  const startGatedReplacement = (channelId: string, connectionId: string) => {
    let hsStarted!: () => void
    const hsStartedPromise = new Promise<void>(resolve => { hsStarted = resolve })
    let finishHs!: (err?: Error) => void
    const hsGate = new Promise<void>((resolve, reject) => {
      finishHs = err => (err ? reject(err) : resolve())
    })
    const toPhoneHs = new Set<(step: number, data: Uint8Array) => void>()
    const toPhoneMsg = new Set<(data: Uint8Array) => void>()
    const toPhoneClose = new Set<() => void>()
    let intake: { onHandshake(step: number, data: Uint8Array): void; onCiphertext(data: Uint8Array): void; onClosed(code?: string): void } | undefined
    let closed = false

    const carrier: HostCarrierSession = {
      channelId,
      connectionId,
      clientDeviceId: phone.deviceId,
      clientIdentityKey: phone.publicKey,
      async sendHandshake(step, data) {
        hsStarted()
        await hsGate
        for (const cb of toPhoneHs) cb(step, data)
      },
      async sendCiphertext(ciphertext) {
        for (const cb of toPhoneMsg) cb(ciphertext)
      },
      close() {
        closed = true
        for (const cb of toPhoneClose) cb()
      },
    }
    const clientCarrier: SecureHandshakeTransport = {
      async connect() {
        const res = hub.acceptCarrierSession(carrier)
        if (!res.accepted) throw new Error(res.code)
        intake = res.intake
      },
      connectionInfo: () => ({ connectionId, localDeviceId: phone.deviceId, remoteDeviceId: host.deviceId }),
      async sendHandshake(step, data) { intake?.onHandshake(step, data) },
      async send(data) { intake?.onCiphertext(data) },
      onMessage(cb) { toPhoneMsg.add(cb); return () => toPhoneMsg.delete(cb) },
      onHandshake(cb) { toPhoneHs.add(cb); return () => toPhoneHs.delete(cb) },
      onClose(cb) { toPhoneClose.add(cb); return () => toPhoneClose.delete(cb) },
      async close() { closed = true; intake?.onClosed() },
      getStats: () => ({ mode: closed ? 'Disconnected' : 'Plugin', connected: !closed, bytesSent: 0, bytesReceived: 0 }),
    }
    const client = new RpcClient(new SecureTransport(clientCarrier, phone, { deviceId: host.deviceId, identityKey: host.publicKey }, { handshakeTimeoutMs: 2_000 }))
    return { client, hsStartedPromise, finishHs }
  }

  // Case 1: T1 is connected, T2 stalls in sendHandshake(2), T1 disconnects, then T2's sendHandshake(2) FAILS.
  const t1 = connectCustomCarrierPhone(hub, 'ch-1', 'conn-1', host, phone)
  await t1.client.connect()
  assert.deepEqual(readyCounts, [1])
  assert.equal(hub.connectedDeviceChannels().get(phone.deviceId), 'ch-1')

  const t2 = startGatedReplacement('ch-2', 'conn-2')
  const t2Connect = t2.client.connect().catch(() => {})
  await t2.hsStartedPromise

  // While T2 has not finished step-2 delivery, ch-1 remains the reported active channel.
  assert.equal(hub.connectedDeviceChannels().get(phone.deviceId), 'ch-1')
  assert.deepEqual(hub.connectedDevices(), [phone.deviceId])

  // T1 disconnects while T2 is still awaiting sendHandshake(2) -> readyCount must drop to 0 immediately.
  await t1.client.close()
  assert.deepEqual(readyCounts, [1, 0])
  assert.deepEqual(hub.connectedDevices(), [])
  assert.equal(hub.connectedDeviceChannels().size, 0)

  // T2's sendHandshake(2) now fails -> count stays 0 (no desync or duplicate emit).
  t2.finishHs(new Error('write EPIPE'))
  await t2Connect
  assert.deepEqual(readyCounts, [1, 0])
  assert.deepEqual(hub.connectedDevices(), [])

  // Case 2: T3 connects, T4 stalls in sendHandshake(2), T3 disconnects (count -> 0), then T4 SUCCEEDS (count -> 1).
  const t3 = connectCustomCarrierPhone(hub, 'ch-3', 'conn-3', host, phone)
  await t3.client.connect()
  assert.deepEqual(readyCounts, [1, 0, 1])

  const t4 = startGatedReplacement('ch-4', 'conn-4')
  const t4Connect = t4.client.connect()
  await t4.hsStartedPromise
  await t3.client.close()
  assert.deepEqual(readyCounts, [1, 0, 1, 0])

  t4.finishHs()
  await t4Connect
  assert.deepEqual(readyCounts, [1, 0, 1, 0, 1])
  assert.equal(hub.connectedDeviceChannels().get(phone.deviceId), 'ch-4')

  await t4.client.close()
  hub.stopAll()
})

test('HostLinkHub times out stalled async sendHandshake(2) to free maxTunnels, and HostLink rejects case-variant binary UUID collisions', async () => {
  const host = identity()
  const phoneA = identity()
  const phoneB = identity()
  const registry = new DeviceRegistry([phoneA, phoneB].map(paired))

  // 1. Stalled async carrier sendHandshake(2) must hit handshakeTimeoutMs and release maxTunnels=1.
  const hub = new HostLinkHub({
    identity: host,
    admits: (id, key) => registry.admits(id, key),
    authorize: (id, key, hello) => registry.authorize(id, key, hello),
    handle: async () => ({ ok: true }),
    maxTunnels: 1,
    handshakeTimeoutMs: 60,
  })
  let stalledCloseCode: string | undefined
  let intake!: { onHandshake(step: number, data: Uint8Array): void; onCiphertext(data: Uint8Array): void; onClosed(code?: string): void }
  const stalledCarrier: HostCarrierSession = {
    channelId: 'ch-stalled',
    connectionId: 'conn-stalled',
    clientDeviceId: phoneA.deviceId,
    clientIdentityKey: phoneA.publicKey,
    // Never resolves -> must be evicted by handshakeTimeoutMs!
    sendHandshake: () => new Promise<void>(() => {}),
    sendCiphertext: async () => {},
    close(code) { stalledCloseCode = code },
  }
  const accepted = hub.acceptCarrierSession(stalledCarrier)
  assert.equal(accepted.accepted, true)
  intake = accepted.intake
  const stalledClientCarrier: SecureHandshakeTransport = {
    async connect() {},
    async send() {},
    onMessage: () => () => {},
    onHandshake: () => () => {},
    connectionInfo: () => ({ connectionId: 'conn-stalled', localDeviceId: phoneA.deviceId, remoteDeviceId: host.deviceId }),
    async sendHandshake(step, data) { intake.onHandshake(step, data) },
    async close() {},
    getStats: () => ({ mode: 'Plugin', connected: true, bytesSent: 0, bytesReceived: 0 }),
  }
  const stalledSecure = new SecureTransport(stalledClientCarrier, phoneA, { deviceId: host.deviceId, identityKey: host.publicKey }, { handshakeTimeoutMs: 200 })
  await assert.rejects(stalledSecure.connect())
  // Wait slightly past handshakeTimeoutMs so HostLinkHub evicts the stalled tunnel.
  for (let i = 0; i < 30 && stalledCloseCode === undefined; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(stalledCloseCode, 'HANDSHAKE_TIMEOUT')

  // Slot is now free for phoneB!
  const healthyB = connectCustomCarrierPhone(hub, 'ch-ok', 'conn-ok', host, phoneB)
  await healthyB.client.connect()
  assert.deepEqual(hub.connectedDevices(), [phoneB.deviceId])
  await healthyB.client.close()
  hub.stopAll()

  // 2. HostLink.incoming() rejects case-variant duplicate binary UUID connectionIds without overwriting sessionsByHex.
  const sentFrames: string[] = []
  const fakeSocket = {
    readyState: 1,
    send(data: string) { sentFrames.push(data) },
    close() {},
  } as unknown as WebSocket
  const hostLink = new HostLink({
    url: 'ws://127.0.0.1:9999/v1/link',
    identity: host,
    accessToken: randomToken(),
    admits: (id, key) => registry.admits(id, key),
    authorize: (id, key, hello) => registry.authorize(id, key, hello),
    handle: async () => null,
  })
  const internal = hostLink as unknown as {
    socket: WebSocket
    serverBinaryRelay: boolean
    sessions: Map<string, unknown>
    sessionsByHex: Map<string, { connectionId: string }>
    incoming(payload: { connectionId: string; clientDeviceId: string; clientIdentityKey: string; binary?: boolean }): void
  }
  internal.socket = fakeSocket
  internal.serverBinaryRelay = true

  const lowerUuid = '550e8400-e29b-41d4-a716-446655440000'
  const upperUuid = '550E8400-E29B-41D4-A716-446655440000'
  internal.incoming({ connectionId: lowerUuid, clientDeviceId: phoneA.deviceId, clientIdentityKey: phoneA.publicKey, binary: true })
  assert.equal(internal.sessions.size, 1)
  assert.equal(internal.sessionsByHex.get('550e8400e29b41d4a716446655440000')?.connectionId, lowerUuid)

  internal.incoming({ connectionId: upperUuid, clientDeviceId: phoneB.deviceId, clientIdentityKey: phoneB.publicKey, binary: true })
  assert.equal(internal.sessions.size, 1, 'duplicate case-variant UUID must be rejected')
  assert.equal(internal.sessionsByHex.get('550e8400e29b41d4a716446655440000')?.connectionId, lowerUuid, 'sessionsByHex entry must remain intact')
  const lastControl = JSON.parse(sentFrames.at(-1)!) as { type: string; payload: { connectionId: string; code: string } }
  assert.equal(lastControl.type, 'connect.rejected')
  assert.equal(lastControl.payload.connectionId, upperUuid)
  assert.equal(lastControl.payload.code, 'INVALID_MESSAGE')
  await hostLink.stop()
})
