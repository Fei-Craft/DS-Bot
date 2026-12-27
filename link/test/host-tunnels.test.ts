import assert from 'node:assert/strict'
import test from 'node:test'
import {
  SecureMessageCodec,
  createMessage,
  decodeMessageWithBinary,
  withBinary,
} from '../src/frames.ts'
import {
  HostTunnelController,
  MAX_CALLS_PER_TUNNEL,
  MAX_EMIT_PENDING,
  makeTunnelKey,
  positiveLimit,
  transitionHostStatus,
  type HostCarrierSession,
  type HostLinkStatus,
  type HostTunnel,
} from '../src/host-tunnels.ts'
import type { NoiseIkSession } from '../src/noise.ts'

function makeStubNoise(onEncrypt?: (plaintext: Uint8Array) => void): NoiseIkSession {
  return {
    encrypt: (plaintext: Uint8Array) => {
      onEncrypt?.(plaintext)
      return plaintext
    },
    decrypt: (ciphertext: Uint8Array) => ciphertext,
    destroy: () => {},
  } as unknown as NoiseIkSession
}

function makeCarrier(
  overrides: Partial<HostCarrierSession> & { channelId: string; connectionId: string; clientDeviceId: string },
  sentCiphertexts: Uint8Array[] = [],
): HostCarrierSession {
  return {
    clientIdentityKey: `key-${overrides.clientDeviceId}`,
    sendHandshake: async () => {},
    sendCiphertext: async (ciphertext: Uint8Array) => {
      sentCiphertexts.push(Uint8Array.from(ciphertext))
    },
    close: () => {},
    ...overrides,
  }
}

function makeTunnel(
  overrides: Partial<HostTunnel> & { connectionId: string; deviceId: string; channelId?: string },
  sentCiphertexts: Uint8Array[] = [],
): HostTunnel {
  const channelId = overrides.channelId ?? 'relay'
  const carrier = overrides.carrier ?? makeCarrier({
    channelId,
    connectionId: overrides.connectionId,
    clientDeviceId: overrides.deviceId,
  }, sentCiphertexts)
  return {
    tunnelKey: makeTunnelKey(channelId, overrides.connectionId),
    channelId,
    carrier,
    binaryRpc: false,
    identityKey: `key-${overrides.deviceId}`,
    noise: makeStubNoise(),
    stage: 'ready',
    incoming: new SecureMessageCodec(),
    outgoing: new SecureMessageCodec(),
    sendTail: Promise.resolve(),
    calls: new Map(),
    ...overrides,
  }
}

test('positiveLimit accepts positive safe integers and falls back otherwise', () => {
  assert.equal(positiveLimit(5, 16), 5)
  assert.equal(positiveLimit(0, 16), 16)
  assert.equal(positiveLimit(-3, 16), 16)
  assert.equal(positiveLimit(1.5, 16), 16)
  assert.equal(positiveLimit(Number.NaN, 16), 16)
  assert.equal(positiveLimit(undefined, 16), 16)
})

test('transitionHostStatus updates status before waking waiters and invoking onStatus', () => {
  let current: HostLinkStatus = 'stopped'
  const waiters = new Set<() => void>()
  const events: string[] = []
  waiters.add(() => events.push(`waiter:${current}`))

  transitionHostStatus(current, 'stopped', next => { current = next }, waiters, status => events.push(`cb:${status}`))
  assert.equal(events.length, 0)
  assert.equal(waiters.size, 1)

  transitionHostStatus(current, 'online', next => { current = next }, waiters, status => events.push(`cb:${status}:${current}`))
  assert.equal(current, 'online')
  assert.equal(waiters.size, 0)
  assert.deepEqual(events, ['waiter:online', 'cb:online:online'])
})

test('HostTunnelController enforces ready-slot quotas, composite keys, pending eviction, and channel drops', () => {
  const dropped: Array<{ key: string; id: string; code: string | undefined }> = []
  const readyCounts: number[] = []
  const controller = new HostTunnelController<HostTunnel>({
    maxTunnels: 2,
    maxPendingTunnels: 3,
    maxPendingTunnelsPerDevice: 2,
    dropTunnel: (tunnel, code) => {
      dropped.push({ key: tunnel.tunnelKey, id: tunnel.connectionId, code })
      controller.releaseReadySlot(tunnel)
      controller.pendingTunnels.delete(tunnel.tunnelKey)
      controller.readyTunnels.delete(tunnel.tunnelKey)
    },
    handle: async () => null,
    onReadyCount: count => readyCounts.push(count),
  })

  // Same connectionId on two distinct channels stays isolated via composite tunnelKey.
  const readyA = makeTunnel({ channelId: 'direct-lan', connectionId: 'same-id', deviceId: 'dev-a' })
  const readyB = makeTunnel({ channelId: 'official-relay', connectionId: 'same-id', deviceId: 'dev-b' })
  controller.readyTunnels.set(readyA.tunnelKey, readyA)
  controller.readyTunnels.set(readyB.tunnelKey, readyB)
  assert.equal(controller.tunnelFor(readyA.tunnelKey), readyA)
  assert.equal(controller.tunnelFor(readyB.tunnelKey), readyB)
  assert.deepEqual(controller.connectedDevices(), ['dev-a', 'dev-b'])
  assert.deepEqual(Object.fromEntries(controller.connectedDeviceChannels()), {
    'dev-a': 'direct-lan',
    'dev-b': 'official-relay',
  })
  controller.notifyReadyCount()
  assert.deepEqual(readyCounts, [2])

  // A third distinct device cannot reserve a ready slot when full.
  const pendingC = makeTunnel({ connectionId: 'pending-c', deviceId: 'dev-c', stage: 'handshake' })
  controller.pendingTunnels.set(pendingC.tunnelKey, pendingC)
  assert.equal(controller.reserveReadySlot(pendingC), false)
  assert.equal(pendingC.readyReserved, undefined)

  // A replacement tunnel for an existing ready device keeps its slot even if the old tunnel drops mid-auth.
  const replacementA = makeTunnel({ channelId: 'tailscale', connectionId: 'replace-a', deviceId: 'dev-a', stage: 'handshake' })
  controller.pendingTunnels.set(replacementA.tunnelKey, replacementA)
  assert.equal(controller.reserveReadySlot(replacementA), true)
  controller.readyTunnels.delete(readyA.tunnelKey)
  assert.equal(controller.reserveReadySlot(pendingC), false)

  // Per-device and global pending eviction drop the oldest pending tunnels with PENDING_EVICTED.
  controller.pendingTunnels.clear()
  const p1 = makeTunnel({ connectionId: 'p1', deviceId: 'dev-x', stage: 'accepted' })
  const p2 = makeTunnel({ connectionId: 'p2', deviceId: 'dev-x', stage: 'accepted' })
  controller.pendingTunnels.set(p1.tunnelKey, p1)
  controller.pendingTunnels.set(p2.tunnelKey, p2)
  controller.makePendingRoom('dev-x')
  assert.deepEqual(dropped.map(d => ({ id: d.id, code: d.code })), [{ id: 'p1', code: 'PENDING_EVICTED' }])

  const p3 = makeTunnel({ connectionId: 'p3', deviceId: 'dev-y', stage: 'accepted' })
  const p4 = makeTunnel({ connectionId: 'p4', deviceId: 'dev-z', stage: 'accepted' })
  controller.pendingTunnels.set(p3.tunnelKey, p3)
  controller.pendingTunnels.set(p4.tunnelKey, p4)
  controller.makePendingRoom('dev-w')
  assert.deepEqual(dropped.slice(1).map(d => ({ id: d.id, code: d.code })), [{ id: 'p2', code: 'PENDING_EVICTED' }])

  // dropChannelTunnels only drops tunnels for that channel.
  controller.dropChannelTunnels('official-relay', 'CHANNEL_STOPPED')
  assert.deepEqual(dropped.at(-1), { key: readyB.tunnelKey, id: 'same-id', code: 'CHANNEL_STOPPED' })
  assert.equal(controller.pendingTunnels.has(p3.tunnelKey), true)

  // disconnect() revokes pending and ready tunnels across all channels for a device.
  controller.disconnect('dev-y')
  assert.deepEqual(dropped.at(-1), { key: p3.tunnelKey, id: 'p3', code: 'DEVICE_REVOKED' })
})

test('HostTunnelController emit backpressure drops slow tunnels and skips encoding when empty', async () => {
  const dropped: Array<{ id: string; code: string | undefined }> = []
  const sentPhone: Uint8Array[] = []
  const sentBrowser: Uint8Array[] = []
  let forDeviceCalls = 0
  const controller = new HostTunnelController<HostTunnel>({
    dropTunnel: (tunnel, code) => {
      dropped.push({ id: tunnel.connectionId, code })
      controller.readyTunnels.delete(tunnel.tunnelKey)
    },
    handle: async () => null,
  })

  // No ready tunnels: forDevice is never invoked and nothing is sent.
  controller.emit('tick', { n: 0 }, () => {
    forDeviceCalls += 1
    return { n: 0 }
  })
  assert.equal(forDeviceCalls, 0)

  // Backpressured tunnel at MAX_EMIT_PENDING is dropped immediately with SEND_FAILED.
  const slow = makeTunnel({ connectionId: 'slow', deviceId: 'dev-slow', emitPending: MAX_EMIT_PENDING })
  controller.readyTunnels.set(slow.tunnelKey, slow)
  controller.emit('tick', { n: 1 }, () => {
    forDeviceCalls += 1
    return { n: 1 }
  })
  assert.deepEqual(dropped, [{ id: 'slow', code: 'SEND_FAILED' }])
  assert.equal(forDeviceCalls, 0)

  // Returning undefined from forDevice suppresses delivery completely for that tunnel.
  const phoneTunnel = makeTunnel({ connectionId: 'c-phone', deviceId: 'dev-phone' }, sentPhone)
  const browserTunnel = makeTunnel({ connectionId: 'c-browser', deviceId: 'dev-browser' }, sentBrowser)
  controller.readyTunnels.set(phoneTunnel.tunnelKey, phoneTunnel)
  controller.readyTunnels.set(browserTunnel.tunnelKey, browserTunnel)
  controller.emit('link-channels', undefined, (deviceId) => (
    deviceId === 'dev-phone' ? { version: 1, channels: [] } : undefined
  ))
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(sentPhone.length, 1, 'only the allowed device tunnel should receive a frame')
  assert.equal(sentBrowser.length, 0, 'suppressed tunnel must not send anything')
  assert.equal(browserTunnel.emitPending ?? 0, 0)
})

test('HostTunnelController sendSecure serializes concurrent sends in strict Noise order', async () => {
  const sentPayloads: number[] = []
  const encryptOrder: number[] = []
  const controller = new HostTunnelController<HostTunnel>({
    dropTunnel: () => {},
    handle: async () => null,
  })

  let releaseGate!: () => void
  const gate = new Promise<void>(resolve => { releaseGate = resolve })
  const carrier = makeCarrier({
    channelId: 'relay',
    connectionId: 'serial-1',
    clientDeviceId: 'dev-serial',
    sendCiphertext: async (ciphertext: Uint8Array) => {
      sentPayloads.push(ciphertext.at(-1)!)
    },
  })
  const tunnel = makeTunnel({
    connectionId: 'serial-1',
    deviceId: 'dev-serial',
    carrier,
    sendTail: gate,
    noise: makeStubNoise(plaintext => encryptOrder.push(plaintext.at(-1)!)),
  })
  controller.readyTunnels.set(tunnel.tunnelKey, tunnel)

  const first = controller.sendSecure(tunnel, new Uint8Array([10]))
  const second = controller.sendSecure(tunnel, new Uint8Array([20]))
  await Promise.resolve()
  assert.equal(sentPayloads.length, 0)

  releaseGate()
  await Promise.all([first, second])

  assert.deepEqual(encryptOrder, [10, 20])
  assert.deepEqual(sentPayloads, [10, 20])
})

test('HostTunnelController serve validates requests, enforces MAX_CALLS_PER_TUNNEL, and frames binary/text replies', async () => {
  const sentFrames: Uint8Array[] = []
  const controller = new HostTunnelController<HostTunnel>({
    dropTunnel: (tunnel) => { controller.readyTunnels.delete(tunnel.tunnelKey) },
    handle: async (method, _params, request) => {
      if (method === 'binary') return withBinary({ ok: true, sawBinary: request.binary?.length ?? 0 }, new Uint8Array([7, 8, 9]))
      if (method === 'boom') {
        const err = new Error('custom failure') as Error & { code?: string }
        err.code = 'CUSTOM_CODE'
        throw err
      }
      return { ok: true }
    },
  })

  const tunnel = makeTunnel({
    channelId: 'direct-lan',
    connectionId: '11111111-2222-4333-8444-555555555555',
    binaryRpc: true,
    deviceId: 'dev-1',
  }, sentFrames)
  controller.readyTunnels.set(tunnel.tunnelKey, tunnel)

  const codec = new SecureMessageCodec()

  // 1. Invalid method -> INVALID_REQUEST
  await controller.serve(tunnel, createMessage('rpc.request', { method: '' }))
  assert.equal(sentFrames.length, 1)
  const invalidMsg = decodeMessageWithBinary(codec.decode(sentFrames[0]!)!).message
  assert.equal(invalidMsg.type, 'rpc.error')
  assert.equal((invalidMsg.payload as { code: string }).code, 'INVALID_REQUEST')

  // 2. Binary reply via DSBB sidecar
  await controller.serve(tunnel, createMessage('rpc.request', { method: 'binary' }), new Uint8Array([1, 2]))
  assert.equal(sentFrames.length, 2)
  const binReply = decodeMessageWithBinary(codec.decode(sentFrames[1]!)!)
  assert.equal(binReply.message.type, 'rpc.response')
  assert.deepEqual((binReply.message.payload as { result: unknown }).result, { ok: true, sawBinary: 2 })
  assert.deepEqual(binReply.binary, new Uint8Array([7, 8, 9]))

  // 3. Rate limit when MAX_CALLS_PER_TUNNEL calls are already in flight
  for (let i = 0; i < MAX_CALLS_PER_TUNNEL; i += 1) {
    tunnel.calls.set(`in-flight-${i}`, new AbortController())
  }
  await controller.serve(tunnel, createMessage('rpc.request', { method: 'ping' }))
  assert.equal(sentFrames.length, 3)
  const rateMsg = decodeMessageWithBinary(codec.decode(sentFrames[2]!)!).message
  assert.equal(rateMsg.type, 'rpc.error')
  assert.equal((rateMsg.payload as { code: string }).code, 'RATE_LIMITED')
  tunnel.calls.clear()

  // 4. Custom error code preserved
  await controller.serve(tunnel, createMessage('rpc.request', { method: 'boom' }))
  assert.equal(sentFrames.length, 4)
  const boomMsg = decodeMessageWithBinary(codec.decode(sentFrames[3]!)!).message
  assert.equal(boomMsg.type, 'rpc.error')
  assert.equal((boomMsg.payload as { code: string }).code, 'CUSTOM_CODE')
})
