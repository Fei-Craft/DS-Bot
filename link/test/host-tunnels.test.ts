import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MAX_ENVELOPE_ID_LENGTH,
  SecureMessageCodec,
  createMessage,
  decodeBinaryRelayFrame,
  decodeControlFrame,
  decodeMessageWithBinary,
  encodeMessage,
  uuidBytesToHex,
  uuidToBytes,
  withBinary,
} from '../src/frames.ts'
import {
  HostTunnelController,
  MAX_CALLS_PER_TUNNEL,
  MAX_EMIT_PENDING,
  positiveLimit,
  transitionHostStatus,
  type HostLinkStatus,
  type HostP2pSession,
  type HostTunnel,
  type HostTunnelSocket,
} from '../src/host-tunnels.ts'
import { fromBase64Url } from '../src/keys.ts'
import type { NoiseIkSession } from '../src/noise.ts'

function makeStubNoise(): NoiseIkSession {
  return {
    encrypt: (plaintext: Uint8Array) => plaintext,
    decrypt: (ciphertext: Uint8Array) => ciphertext,
    destroy: () => {},
  } as unknown as NoiseIkSession
}

function makeTunnel(overrides: Partial<HostTunnel> & { connectionId: string; deviceId: string }): HostTunnel {
  return {
    binaryRelay: false,
    binaryRpc: false,
    identityKey: `key-${overrides.deviceId}`,
    noise: makeStubNoise(),
    stage: 'ready',
    incoming: new SecureMessageCodec(),
    outgoing: new SecureMessageCodec(),
    counter: 0,
    lastCounter: -1,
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

  // No-op transition does not fire waiters or callback.
  transitionHostStatus(current, 'stopped', next => { current = next }, waiters, status => events.push(`cb:${status}`))
  assert.equal(events.length, 0)
  assert.equal(waiters.size, 1)

  transitionHostStatus(current, 'online', next => { current = next }, waiters, status => events.push(`cb:${status}:${current}`))
  assert.equal(current, 'online')
  assert.equal(waiters.size, 0)
  assert.deepEqual(events, ['waiter:online', 'cb:online:online'])
})

test('HostTunnelController enforces ready-slot quotas, replacement reservations, and pending eviction', () => {
  const dropped: Array<{ id: string; code: string | undefined }> = []
  const readyCounts: number[] = []
  const controller = new HostTunnelController<HostTunnel>({
    maxTunnels: 2,
    maxPendingTunnels: 3,
    maxPendingTunnelsPerDevice: 2,
    dropTunnel: (tunnel, code) => {
      dropped.push({ id: tunnel.connectionId, code })
      controller.releaseReadySlot(tunnel)
      controller.pendingTunnels.delete(tunnel.connectionId)
      controller.readyTunnels.delete(tunnel.connectionId)
    },
    getSocket: () => ({ readyState: 1 }),
    sendBinary: () => {},
    sendText: () => {},
    getLimits: () => ({}),
    handle: async () => null,
    onReadyCount: count => readyCounts.push(count),
  })

  const readyA = makeTunnel({ connectionId: 'ready-a', deviceId: 'dev-a' })
  const readyB = makeTunnel({ connectionId: 'ready-b', deviceId: 'dev-b' })
  controller.readyTunnels.set(readyA.connectionId, readyA)
  controller.readyTunnels.set(readyB.connectionId, readyB)
  assert.deepEqual(controller.connectedDevices(), ['dev-a', 'dev-b'])
  controller.notifyReadyCount()
  assert.deepEqual(readyCounts, [2])

  // A third distinct device cannot reserve a ready slot when full.
  const pendingC = makeTunnel({ connectionId: 'pending-c', deviceId: 'dev-c', stage: 'handshake' })
  controller.pendingTunnels.set(pendingC.connectionId, pendingC)
  assert.equal(controller.reserveReadySlot(pendingC), false)
  assert.equal(pendingC.readyReserved, undefined)

  // A replacement tunnel for an existing ready device can reserve its own slot,
  // and keeps the slot reserved even if the old ready tunnel drops mid-authorization.
  const replacementA = makeTunnel({ connectionId: 'replace-a', deviceId: 'dev-a', stage: 'handshake' })
  controller.pendingTunnels.set(replacementA.connectionId, replacementA)
  assert.equal(controller.reserveReadySlot(replacementA), true)
  controller.readyTunnels.delete(readyA.connectionId)
  assert.equal(controller.reserveReadySlot(pendingC), false)

  // Per-device and global pending eviction drop the oldest pending tunnels with PENDING_EVICTED.
  controller.pendingTunnels.clear()
  const p1 = makeTunnel({ connectionId: 'p1', deviceId: 'dev-x', stage: 'accepted' })
  const p2 = makeTunnel({ connectionId: 'p2', deviceId: 'dev-x', stage: 'accepted' })
  controller.pendingTunnels.set(p1.connectionId, p1)
  controller.pendingTunnels.set(p2.connectionId, p2)
  controller.makePendingRoom('dev-x')
  assert.deepEqual(dropped, [{ id: 'p1', code: 'PENDING_EVICTED' }])

  const p3 = makeTunnel({ connectionId: 'p3', deviceId: 'dev-y', stage: 'accepted' })
  const p4 = makeTunnel({ connectionId: 'p4', deviceId: 'dev-z', stage: 'accepted' })
  controller.pendingTunnels.set(p3.connectionId, p3)
  controller.pendingTunnels.set(p4.connectionId, p4)
  controller.makePendingRoom('dev-w')
  assert.deepEqual(dropped.slice(1), [{ id: 'p2', code: 'PENDING_EVICTED' }])

  // disconnect() revokes both pending and ready tunnels for a device.
  controller.disconnect('dev-b')
  assert.deepEqual(dropped.at(-1), { id: 'ready-b', code: 'DEVICE_REVOKED' })
})

test('HostTunnelController emit backpressure drops slow tunnels and skips encoding when empty', async () => {
  const dropped: Array<{ id: string; code: string | undefined }> = []
  const sentTexts: string[] = []
  let forDeviceCalls = 0
  const socket: HostTunnelSocket = { readyState: 1 }
  const controller = new HostTunnelController<HostTunnel>({
    dropTunnel: (tunnel, code) => {
      dropped.push({ id: tunnel.connectionId, code })
      controller.readyTunnels.delete(tunnel.connectionId)
    },
    getSocket: () => socket,
    sendBinary: () => {},
    sendText: (_sock, frame) => sentTexts.push(frame),
    getLimits: () => ({}),
    handle: async () => null,
  })

  // No ready tunnels: forDevice is never invoked and nothing is sent.
  controller.emit('tick', { n: 0 }, () => {
    forDeviceCalls += 1
    return { n: 0 }
  })
  assert.equal(forDeviceCalls, 0)
  assert.equal(sentTexts.length, 0)

  // Backpressured tunnel at MAX_EMIT_PENDING is dropped immediately with SEND_FAILED
  // without invoking forDevice or encoding.
  const slow = makeTunnel({ connectionId: 'slow', deviceId: 'dev-slow', emitPending: MAX_EMIT_PENDING })
  controller.readyTunnels.set(slow.connectionId, slow)
  controller.emit('tick', { n: 1 }, () => {
    forDeviceCalls += 1
    return { n: 1 }
  })
  assert.deepEqual(dropped, [{ id: 'slow', code: 'SEND_FAILED' }])
  assert.equal(forDeviceCalls, 0)
  assert.equal(sentTexts.length, 0)

  // Returning undefined from forDevice suppresses delivery for that tunnel completely
  // while still sending to other ready tunnels.
  const phoneTunnel = makeTunnel({ connectionId: 'c-phone', deviceId: 'dev-phone' })
  const browserTunnel = makeTunnel({ connectionId: 'c-browser', deviceId: 'dev-browser' })
  controller.readyTunnels.set(phoneTunnel.connectionId, phoneTunnel)
  controller.readyTunnels.set(browserTunnel.connectionId, browserTunnel)
  controller.emit('send-confirmed', undefined, (deviceId) => (
    deviceId === 'dev-phone' ? { requestId: 'r1', sessionId: 'agent-s1' } : undefined
  ))
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(sentTexts.length, 1, 'only the allowed device tunnel should receive a frame')
  assert.equal(phoneTunnel.counter, 1)
  assert.equal(browserTunnel.counter, 0, 'suppressed tunnel must not advance its cipher counter or send anything')
  assert.equal(browserTunnel.emitPending ?? 0, 0)
})

test('HostTunnelController emit backpressure on P2P tears down only P2P, keeps Relay alive while stalled P2P settles asynchronously, and delivers events over Relay', async () => {
  const dropped: Array<{ id: string; code: string | undefined }> = []
  const p2pFailures: Array<{ id: string; reason: string; upgradeId: string | undefined }> = []
  const sentTexts: string[] = []
  const socket: HostTunnelSocket = { readyState: 1 }
  let rejectP2pSends!: (err: Error) => void
  const p2pBlocked = new Promise<void>((_resolve, reject) => { rejectP2pSends = reject })
  const controller = new HostTunnelController<HostTunnel>({
    dropTunnel: (tunnel, code) => {
      dropped.push({ id: tunnel.connectionId, code })
      controller.readyTunnels.delete(tunnel.connectionId)
    },
    getSocket: () => socket,
    sendBinary: () => {},
    sendText: (_sock, frame) => sentTexts.push(frame),
    sendP2p: () => p2pBlocked,
    onP2pSendFailure: (tunnel, reason, session) => {
      if (tunnel.p2p !== undefined && session !== undefined && tunnel.p2p !== session) return
      if (tunnel.activePath === 'p2p') p2pFailures.push({ id: tunnel.connectionId, reason, upgradeId: session?.upgradeId })
      // Mirrors HostLink.teardownTunnelP2p: flip path back to Relay synchronously while
      // the 256 queued P2P promises are STILL unsettled (async waitForDataChannelCapacity).
      tunnel.p2p = undefined
      tunnel.activePath = 'relay'
    },
    getLimits: () => ({}),
    handle: async () => null,
  })

  const sessionA = { upgradeId: 'upg-a', stage: 'ready' } as unknown as HostP2pSession
  const p2pTunnel = makeTunnel({
    connectionId: 'p2p-stall',
    deviceId: 'dev-p2p',
    activePath: 'p2p',
    p2p: sessionA,
  })
  controller.readyTunnels.set(p2pTunnel.connectionId, p2pTunnel)

  for (let i = 0; i < MAX_EMIT_PENDING; i += 1) controller.emit('stream', { n: i })
  assert.equal(sessionA.emitPending, MAX_EMIT_PENDING)
  assert.equal(p2pTunnel.emitPending ?? 0, 0, 'Relay emitPending must stay isolated from P2P backpressure')

  // Overflowing emit triggers P2P teardown and immediately delivers over healthy Relay
  // even BEFORE the 256 stalled P2P promises settle!
  let forDeviceCalls = 0
  controller.emit('notice', undefined, () => {
    forDeviceCalls += 1
    return { seq: 1 }
  })
  assert.deepEqual(p2pFailures, [{ id: 'p2p-stall', reason: 'emit_backpressure', upgradeId: 'upg-a' }])
  assert.equal(dropped.length, 0, 'Relay tunnel must not be dropped when P2P backpressure overflows')
  assert.equal(controller.readyTunnels.get('p2p-stall'), p2pTunnel)
  assert.equal(p2pTunnel.activePath, 'relay')
  assert.equal(forDeviceCalls, 1, 'overflowing notice event falls through to Relay instead of being dropped')

  // Immediately emit another event while all 256 P2P promises are STILL pending: Relay stays alive!
  controller.emit('notice', { seq: 2 })
  assert.equal(dropped.length, 0, 'immediate post-fallback Relay emit must not be poisoned by unsettled P2P emits')
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(sentTexts.length, 2)
  assert.equal(p2pTunnel.emitPending ?? 0, 0)

  // Stalled P2P sends later reject asynchronously and drain sessionA.emitPending without killing Relay.
  rejectP2pSends(new Error('datachannel stalled'))
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(sessionA.emitPending, 0)
  assert.equal(dropped.length, 0)

  // Without an onP2pSendFailure handler, the previous dropTunnel fallback still applies.
  const controllerNoP2p = new HostTunnelController<HostTunnel>({
    dropTunnel: (tunnel, code) => dropped.push({ id: tunnel.connectionId, code }),
    getSocket: () => socket,
    sendBinary: () => {},
    sendText: () => {},
    getLimits: () => ({}),
    handle: async () => null,
  })
  const orphanP2p = makeTunnel({
    connectionId: 'p2p-no-handler',
    deviceId: 'dev-orphan',
    activePath: 'p2p',
    p2pEmitPending: MAX_EMIT_PENDING,
  })
  controllerNoP2p.readyTunnels.set(orphanP2p.connectionId, orphanP2p)
  controllerNoP2p.emit('tick', { n: 3 })
  assert.deepEqual(dropped, [{ id: 'p2p-no-handler', code: 'SEND_FAILED' }])
})

test('HostTunnelController resends failed discrete P2P emits over Relay and scopes failures to the failing P2P session', async () => {
  const sentTexts: string[] = []
  const teardownCalls: Array<{ reason: string; upgradeId: string | undefined }> = []
  const socket: HostTunnelSocket = { readyState: 1 }
  let rejectSessionA!: (err: Error) => void
  const sessionAPromise = new Promise<void>((_resolve, reject) => { rejectSessionA = reject })
  const controller = new HostTunnelController<HostTunnel>({
    dropTunnel: () => { throw new Error('must not drop healthy Relay tunnel') },
    getSocket: () => socket,
    sendBinary: () => {},
    sendText: (_sock, frame) => sentTexts.push(frame),
    sendP2p: (_tunnel, _data, session) => (session?.upgradeId === 'upg-a' ? sessionAPromise : Promise.resolve()),
    onP2pSendFailure: (tunnel, reason, session) => {
      if (session !== undefined && tunnel.p2p !== session) return
      teardownCalls.push({ reason, upgradeId: session?.upgradeId })
      tunnel.p2p = undefined
      tunnel.activePath = 'relay'
    },
    getLimits: () => ({}),
    handle: async () => null,
  })

  // 1. Failed P2P notice emit falls back and resends over Relay.
  const sessionA = { upgradeId: 'upg-a', stage: 'ready' } as unknown as HostP2pSession
  const tunnel = makeTunnel({ connectionId: 't-resend', deviceId: 'dev-1', activePath: 'p2p', p2p: sessionA })
  controller.readyTunnels.set(tunnel.connectionId, tunnel)
  controller.emit('notice', { seq: 42 })
  rejectSessionA(new Error('dc closed'))
  await new Promise(resolve => setTimeout(resolve, 15))
  assert.deepEqual(teardownCalls, [{ reason: 'emit_send_failed', upgradeId: 'upg-a' }])
  assert.equal(tunnel.activePath, 'relay')
  assert.equal(sentTexts.length, 1, 'failed P2P notice must resend over Relay')
  const codec = new SecureMessageCodec()
  const relayPayload = decodeControlFrame(sentTexts[0]!, {}).payload as { ciphertext: string }
  const resentMsg = decodeMessageWithBinary(codec.decode(fromBase64Url(relayPayload.ciphertext))!).message
  assert.equal(resentMsg.type, 'event')
  assert.deepEqual(resentMsg.payload, { event: 'notice', data: { seq: 42 } })

  // 2. Stale replaced session A send rejection never tears down superseding session B.
  let rejectStaleA!: (err: Error) => void
  const staleAPromise = new Promise<void>((_resolve, reject) => { rejectStaleA = reject })
  const sessionA2 = { upgradeId: 'upg-a2', stage: 'ready' } as unknown as HostP2pSession
  const sessionB = { upgradeId: 'upg-b', stage: 'ready' } as unknown as HostP2pSession
  const staleTeardownCalls: Array<{ reason: string; upgradeId: string | undefined }> = []
  const controller2 = new HostTunnelController<HostTunnel>({
    dropTunnel: () => { throw new Error('must not drop tunnel') },
    getSocket: () => socket,
    sendBinary: () => {},
    sendText: () => {},
    sendP2p: (_t, _d, session) => (session === sessionA2 ? staleAPromise : Promise.resolve()),
    onP2pSendFailure: (t, reason, session) => {
      if (session !== undefined && t.p2p !== session) return
      staleTeardownCalls.push({ reason, upgradeId: session?.upgradeId })
      t.p2p = undefined
      t.activePath = 'relay'
    },
    getLimits: () => ({}),
    handle: async () => null,
  })
  const tunnel2 = makeTunnel({ connectionId: 't-stale', deviceId: 'dev-2', activePath: 'p2p', p2p: sessionA2 })
  controller2.readyTunnels.set(tunnel2.connectionId, tunnel2)
  controller2.emit('notice', { seq: 1 })
  // Session B supersedes session A2 before A2's send rejects.
  tunnel2.p2p = sessionB
  tunnel2.activePath = 'p2p'
  rejectStaleA(new Error('old dc closed'))
  await new Promise(resolve => setTimeout(resolve, 15))
  assert.equal(staleTeardownCalls.length, 0, 'stale session A2 failure must not tear down superseding session B')
  assert.equal(tunnel2.p2p, sessionB)
  assert.equal(tunnel2.activePath, 'p2p')
})

test('oversized message.id is rejected by decodeMessageWithBinary and ignored by HostTunnelController.serve', async () => {
  const oversizedId = 'x'.repeat(MAX_ENVELOPE_ID_LENGTH + 1)
  const rawOversized = new TextEncoder().encode(JSON.stringify({
    v: 1,
    id: oversizedId,
    type: 'rpc.request',
    timestamp: Date.now(),
    payload: { method: 'ping', params: {} },
  }))
  assert.throws(() => decodeMessageWithBinary(rawOversized), /invalid/i)

  // Valid max-length id still decodes cleanly.
  const maxId = 'x'.repeat(MAX_ENVELOPE_ID_LENGTH)
  const validEncoded = encodeMessage(createMessage('rpc.request', { method: 'ping', params: {} }, maxId))
  assert.equal(decodeMessageWithBinary(validEncoded).message.id, maxId)

  let handleCalls = 0
  const controller = new HostTunnelController<HostTunnel>({
    dropTunnel: () => {},
    getSocket: () => ({ readyState: 1 }),
    sendBinary: () => {},
    sendText: () => {},
    getLimits: () => ({}),
    handle: async () => { handleCalls += 1; return { ok: true } },
  })
  const tunnel = makeTunnel({ connectionId: 't-id-cap', deviceId: 'dev-cap' })
  controller.readyTunnels.set(tunnel.connectionId, tunnel)
  await controller.serve(tunnel, createMessage('rpc.request', { method: 'ping' }, oversizedId))
  assert.equal(handleCalls, 0)
  assert.equal(tunnel.recentRequestIds?.has(oversizedId) ?? false, false)
})

test('HostTunnelController sendSecure serializes concurrent sends with monotonic counters', async () => {
  const sentFrames: Array<{ counter: number; payload: number }> = []
  const encryptOrder: number[] = []
  const socket: HostTunnelSocket = { readyState: 1 }
  const controller = new HostTunnelController<HostTunnel>({
    dropTunnel: () => {},
    getSocket: () => socket,
    sendBinary: () => {},
    sendText: (_sock, frame) => {
      const parsed = decodeControlFrame(frame, {})
      const relay = parsed.payload as { counter: number; ciphertext: string }
      const codec = new SecureMessageCodec()
      const decoded = codec.decode(fromBase64Url(relay.ciphertext))!
      sentFrames.push({ counter: relay.counter, payload: decoded[0]! })
    },
    getLimits: () => ({}),
    handle: async () => null,
  })

  let releaseGate!: () => void
  const gate = new Promise<void>(resolve => { releaseGate = resolve })
  const tunnel = makeTunnel({
    connectionId: 'serial-1',
    deviceId: 'dev-serial',
    sendTail: gate,
    noise: {
      encrypt: (plaintext: Uint8Array) => {
        encryptOrder.push(plaintext.at(-1)!)
        return plaintext
      },
      decrypt: (ciphertext: Uint8Array) => ciphertext,
      destroy: () => {},
    } as unknown as NoiseIkSession,
  })
  controller.readyTunnels.set(tunnel.connectionId, tunnel)

  const first = controller.sendSecure(tunnel, new Uint8Array([10]))
  const second = controller.sendSecure(tunnel, new Uint8Array([20]))
  await Promise.resolve()
  assert.equal(sentFrames.length, 0)

  releaseGate()
  await Promise.all([first, second])

  assert.deepEqual(encryptOrder, [10, 20])
  assert.deepEqual(sentFrames, [
    { counter: 0, payload: 10 },
    { counter: 1, payload: 20 },
  ])
  assert.equal(tunnel.counter, 2)
})

test('HostTunnelController serve validates requests, enforces MAX_CALLS_PER_TUNNEL, and frames binary/text replies', async () => {
  const sentTexts: string[] = []
  const sentBinaries: Uint8Array[] = []
  const socket: HostTunnelSocket = { readyState: 1 }
  const controller = new HostTunnelController<HostTunnel>({
    dropTunnel: (tunnel) => { controller.readyTunnels.delete(tunnel.connectionId) },
    getSocket: () => socket,
    sendBinary: (_sock, frame) => sentBinaries.push(frame),
    sendText: (_sock, frame) => sentTexts.push(frame),
    getLimits: () => ({}),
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

  const connId = '11111111-2222-4333-8444-555555555555'
  const idBytes = uuidToBytes(connId)!
  const tunnel = makeTunnel({
    connectionId: connId,
    connectionIdBytes: idBytes,
    connectionIdHex: uuidBytesToHex(idBytes),
    binaryRelay: true,
    binaryRpc: true,
    deviceId: 'dev-1',
  })
  controller.readyTunnels.set(tunnel.connectionId, tunnel)

  // 1. Invalid method -> INVALID_REQUEST
  await controller.serve(tunnel, createMessage('rpc.request', { method: '' }))
  assert.equal(sentBinaries.length, 1)
  const decodedInvalid = decodeBinaryRelayFrame(sentBinaries[0]!, {})
  const codec = new SecureMessageCodec()
  const invalidMsg = decodeMessageWithBinary(codec.decode(decodedInvalid.ciphertext)!).message
  assert.equal(invalidMsg.type, 'rpc.error')
  assert.equal((invalidMsg.payload as { code: string }).code, 'INVALID_REQUEST')

  // 2. Binary reply over binary relay
  await controller.serve(tunnel, createMessage('rpc.request', { method: 'binary' }), new Uint8Array([1, 2]))
  assert.equal(sentBinaries.length, 2)
  const decodedBin = decodeBinaryRelayFrame(sentBinaries[1]!, {})
  const binReply = decodeMessageWithBinary(codec.decode(decodedBin.ciphertext)!)
  assert.equal(binReply.message.type, 'rpc.response')
  assert.deepEqual((binReply.message.payload as { result: unknown }).result, { ok: true, sawBinary: 2 })
  assert.deepEqual(binReply.binary, new Uint8Array([7, 8, 9]))

  // 3. Rate limit when MAX_CALLS_PER_TUNNEL calls are already in flight
  for (let i = 0; i < MAX_CALLS_PER_TUNNEL; i += 1) {
    tunnel.calls.set(`in-flight-${i}`, new AbortController())
  }
  tunnel.binaryRelay = false
  await controller.serve(tunnel, createMessage('rpc.request', { method: 'ping' }))
  assert.equal(sentTexts.length, 1)
  const relayFrame = decodeControlFrame(sentTexts[0]!, {})
  const payload = relayFrame.payload as { ciphertext: string }
  const rateMsg = decodeMessageWithBinary(codec.decode(fromBase64Url(payload.ciphertext))!).message
  assert.equal(rateMsg.type, 'rpc.error')
  assert.equal((rateMsg.payload as { code: string }).code, 'RATE_LIMITED')
  tunnel.calls.clear()

  // 4. Custom error code preserved
  await controller.serve(tunnel, createMessage('rpc.request', { method: 'boom' }))
  assert.equal(sentTexts.length, 2)
  const boomFrame = decodeControlFrame(sentTexts[1]!, {})
  const boomMsg = decodeMessageWithBinary(codec.decode(fromBase64Url((boomFrame.payload as { ciphertext: string }).ciphertext))!).message
  assert.equal(boomMsg.type, 'rpc.error')
  assert.equal((boomMsg.payload as { code: string }).code, 'CUSTOM_CODE')
})
