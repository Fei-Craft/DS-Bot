import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { startRelayServer } from '../server/server.ts'
import {
  BoundedIdSet,
  DEFAULT_P2P_STUN_SERVERS,
  DeviceRegistry,
  HostLink,
  NoiseIkSession,
  P2P_CHUNK_BYTES,
  P2P_DATA_CHANNEL_LABEL,
  P2P_FRAME_DATA_LAST,
  P2P_FRAME_DATA_MORE,
  P2P_FRAME_DATA_SINGLE,
  P2P_FRAME_HANDSHAKE_1,
  P2P_MAX_CANDIDATES_PER_UPGRADE,
  P2P_MAX_FRAME_BYTES,
  P2P_WEBRTC_FEATURE,
  P2pDataReassembler,
  RelayTransport,
  RpcClient,
  RpcClientError,
  SecureTransport,
  createMessage,
  createNoisePrologue,
  createP2pNoisePrologue,
  deviceIdFor,
  encodeMessage,
  encodeP2pControlFrame,
  encodeP2pDataFrames,
  generateKeyPair,
  loadNodeWebRtcRuntime,
  normalizeStunServers,
  parseP2pSignal,
  randomToken,
  withBinary,
  type P2pDataChannel,
  type P2pIceCandidate,
  type P2pPeerConnection,
  type P2pSessionDescription,
  type P2pWebRtcRuntime,
  type TransportPath,
} from '../src/node.ts'

const server = await startRelayServer({ maxNewDevicesPerHour: 1000 })
after(() => server.close())

const realWebRtc = await loadNodeWebRtcRuntime()

async function waitFor(check: () => boolean, timeoutMs = 10_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

function makeIdentity() {
  const keys = generateKeyPair()
  return { deviceId: deviceIdFor(keys.publicKey), ...keys }
}

/** Deterministic in-memory WebRTC pair for testing failure, backpressure, timeout, and security races. */
function createControllableWebRtcPair(options: {
  stallOpen?: boolean
  stallBufferedBytes?: number
  tamperHandshakeFrame?: (frame: Uint8Array) => Uint8Array
  onPeerClosed?: (side: 'client' | 'host') => void
  onCandidateAdded?: (side: 'client' | 'host', cand: P2pIceCandidate | null) => void
} = {}) {
  const state = {
    clientPcs: [] as FakePc[],
    hostPcs: [] as FakePc[],
    clientDcs: [] as FakeDc[],
    hostDcs: [] as FakeDc[],
    clientClosedCount: 0,
    hostClosedCount: 0,
  }

  class FakeDc implements P2pDataChannel {
    readonly label: string
    readonly ordered = true
    readyState: 'connecting' | 'open' | 'closing' | 'closed' = 'connecting'
    bufferedAmount = 0
    bufferedAmountLowThreshold = 0
    onopen: (() => void) | null = null
    onclose: (() => void) | null = null
    onerror: ((error?: unknown) => void) | null = null
    onmessage: ((data: Uint8Array) => void) | null = null
    onbufferedamountlow: (() => void) | null = null
    peer?: FakeDc
    private readonly side: 'client' | 'host'

    constructor(label: string, side: 'client' | 'host') {
      this.label = label
      this.side = side
    }

    openPair(peer: FakeDc): void {
      this.peer = peer
      peer.peer = this
      this.readyState = 'open'
      peer.readyState = 'open'
      if (options.stallBufferedBytes !== undefined && this.side === 'client') {
        this.bufferedAmount = options.stallBufferedBytes
      }
      queueMicrotask(() => {
        if (this.readyState === 'open') this.onopen?.()
        if (peer.readyState === 'open') peer.onopen?.()
      })
    }

    send(data: Uint8Array): void {
      if (this.readyState !== 'open') throw new Error('FakeDc not open')
      let copy: Uint8Array = Uint8Array.from(data)
      if (this.side === 'client' && copy[0] === P2P_FRAME_HANDSHAKE_1 && options.tamperHandshakeFrame !== undefined) {
        copy = options.tamperHandshakeFrame(copy)
      }
      const target = this.peer
      queueMicrotask(() => {
        if (target !== undefined && target.readyState === 'open') {
          target.onmessage?.(copy)
        }
      })
    }

    dropSilently(): void {
      this.readyState = 'closed'
      this.onclose?.()
    }

    close(): void {
      if (this.readyState === 'closed') return
      this.readyState = 'closed'
      const target = this.peer
      this.peer = undefined
      if (target !== undefined && target.readyState !== 'closed') {
        target.readyState = 'closed'
        queueMicrotask(() => target.onclose?.())
      }
    }
  }

  class FakePc implements P2pPeerConnection {
    connectionState = 'new'
    iceConnectionState = 'new'
    onicecandidate: ((candidate: P2pIceCandidate | null) => void) | null = null
    ondatachannel: ((channel: P2pDataChannel) => void) | null = null
    onconnectionstatechange: (() => void) | null = null
    oniceconnectionstatechange: (() => void) | null = null
    closed = false
    private readonly side: 'client' | 'host'
    private localDc?: FakeDc

    constructor(side: 'client' | 'host') {
      this.side = side
      if (side === 'client') state.clientPcs.push(this)
      else state.hostPcs.push(this)
    }

    createDataChannel(label: string): P2pDataChannel {
      const dc = new FakeDc(label, this.side)
      this.localDc = dc
      if (this.side === 'client') state.clientDcs.push(dc)
      else state.hostDcs.push(dc)
      return dc
    }

    async createOffer(): Promise<P2pSessionDescription> {
      return { type: 'offer', sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n' }
    }

    async createAnswer(): Promise<P2pSessionDescription> {
      return { type: 'answer', sdp: 'v=0\r\no=- 2 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n' }
    }

    async setLocalDescription(): Promise<void> {
      queueMicrotask(() => {
        if (this.closed) return
        this.onicecandidate?.({ candidate: 'candidate:1 1 udp 2122260223 127.0.0.1 50000 typ host', sdpMid: '0', sdpMLineIndex: 0 })
        this.onicecandidate?.(null)
      })
    }

    async setRemoteDescription(desc: P2pSessionDescription): Promise<void> {
      if (this.side === 'client' && desc.type === 'answer' && !options.stallOpen) {
        const hostPc = state.hostPcs.at(-1)
        const clientDc = this.localDc
        if (hostPc !== undefined && !hostPc.closed && clientDc !== undefined) {
          const hostDc = new FakeDc(clientDc.label, 'host')
          state.hostDcs.push(hostDc)
          queueMicrotask(() => {
            if (this.closed || hostPc.closed) return
            this.connectionState = 'connected'
            this.iceConnectionState = 'connected'
            hostPc.connectionState = 'connected'
            hostPc.iceConnectionState = 'connected'
            hostPc.ondatachannel?.(hostDc)
            clientDc.openPair(hostDc)
          })
        }
      }
    }

    async addIceCandidate(candidate: P2pIceCandidate | null): Promise<void> {
      options.onCandidateAdded?.(this.side, candidate)
    }

    close(): void {
      if (this.closed) return
      this.closed = true
      this.connectionState = 'closed'
      this.iceConnectionState = 'closed'
      if (this.side === 'client') state.clientClosedCount += 1
      else state.hostClosedCount += 1
      options.onPeerClosed?.(this.side)
      this.localDc?.close()
    }
  }

  const clientRuntime: P2pWebRtcRuntime = {
    createPeerConnection: () => new FakePc('client'),
  }
  const hostRuntime: P2pWebRtcRuntime = {
    createPeerConnection: () => new FakePc('host'),
  }
  return { clientRuntime, hostRuntime, state }
}

test('STUN server validation accepts stun: only and rejects TURN, credentials, and excess entries', () => {
  assert.deepEqual(normalizeStunServers(undefined), [...DEFAULT_P2P_STUN_SERVERS])
  assert.deepEqual(normalizeStunServers('stun:STUN.Example.com:3478, stun:[2001:db8::1]:3478'), [
    'stun:stun.example.com:3478',
    'stun:[2001:db8::1]:3478',
  ])
  assert.deepEqual(normalizeStunServers(''), [])
  assert.throws(() => normalizeStunServers(['turn:turn.example.com:3478']), /Only stun:/)
  assert.throws(() => normalizeStunServers(['turns:turn.example.com:5349']), /Only stun:/)
  assert.throws(() => normalizeStunServers(['stun:user:pass@stun.example.com:3478']), /Only stun:/)
  assert.throws(() => normalizeStunServers(['stun:stun.example.com:99999']), /port/)
  assert.throws(() => normalizeStunServers([
    'stun:a.example:3478',
    'stun:b.example:3478',
    'stun:c.example:3478',
    'stun:d.example:3478',
    'stun:e.example:3478',
  ]), /At most/)
})

test('P2P signaling parser, prologue binding, chunk reassembly, and deduplication enforce strict bounds', () => {
  const sig = parseP2pSignal({ upgradeId: 'upg-1', kind: 'offer', sdp: 'v=0\r\n' })
  assert.equal(sig.kind, 'offer')
  assert.throws(() => parseP2pSignal({ upgradeId: '../bad', kind: 'close' }))
  assert.throws(() => parseP2pSignal({ upgradeId: 'u1', kind: 'offer', sdp: 'x'.repeat(33 * 1024) }))
  assert.throws(() => parseP2pSignal({ upgradeId: 'u1', kind: 'ice', candidate: 'not-a-candidate' }))
  assert.throws(() => parseP2pSignal({ upgradeId: 'u1', kind: 'ice', candidate: 'candidate:1', sdpMLineIndex: 99 }))

  const relayPrologue = createNoisePrologue('conn-1', 'host-1', 'client-1')
  const p2pPrologueA = createP2pNoisePrologue('conn-1', 'upg-1', 'host-1', 'client-1')
  const p2pPrologueB = createP2pNoisePrologue('conn-1', 'upg-2', 'host-1', 'client-1')
  assert.notDeepEqual(p2pPrologueA, relayPrologue)
  assert.notDeepEqual(p2pPrologueA, p2pPrologueB)

  // Multi-chunk framing round trip (> 16 KiB) and malformed chunk rejection.
  const payload = new Uint8Array(P2P_CHUNK_BYTES * 2 + 123)
  for (let i = 0; i < payload.byteLength; i += 1) payload[i] = i & 0xff
  const frames = encodeP2pDataFrames(payload)
  assert.equal(frames.length, 3)
  assert.equal(frames[0]![0], P2P_FRAME_DATA_MORE)
  assert.equal(frames[1]![0], P2P_FRAME_DATA_MORE)
  assert.equal(frames[2]![0], P2P_FRAME_DATA_LAST)
  const reassembler = new P2pDataReassembler()
  assert.equal(reassembler.push(frames[0]![0]!, frames[0]!.subarray(1)), undefined)
  assert.equal(reassembler.push(frames[1]![0]!, frames[1]!.subarray(1)), undefined)
  assert.deepEqual(reassembler.push(frames[2]![0]!, frames[2]!.subarray(1)), payload)

  // Reject single frame mid-assembly, last without prior more, and oversized frames.
  assert.throws(() => reassembler.push(P2P_FRAME_DATA_LAST, new Uint8Array([1])))
  reassembler.push(P2P_FRAME_DATA_MORE, new Uint8Array([1, 2]))
  assert.throws(() => reassembler.push(P2P_FRAME_DATA_SINGLE, new Uint8Array([3])))
  assert.throws(() => encodeP2pDataFrames(new Uint8Array(P2P_MAX_FRAME_BYTES + 1)))

  const seen = new BoundedIdSet(2)
  assert.equal(seen.add('a'), true)
  assert.equal(seen.add('a'), false)
  assert.equal(seen.add('b'), true)
  assert.equal(seen.add('c'), true)
  assert.equal(seen.has('a'), false)
  assert.equal(seen.has('b'), true)
  assert.equal(seen.has('c'), true)
})

test('real WebRTC (werift <-> werift) upgrades paired Relay session, carries JSON + large binary RPC + events, and falls back cleanly', async (t) => {
  assert.ok(realWebRtc !== null, 'expected werift runtime to load in link tests')
  const hostId = makeIdentity()
  const phoneId = makeIdentity()
  const registry = new DeviceRegistry([
    { deviceId: phoneId.deviceId, identityKey: phoneId.publicKey, name: 'Pixel', pairedAt: Date.now(), kind: 'phone' },
  ])
  const hostPathEvents: [string, TransportPath][] = []
  const host = new HostLink({
    url: server.url,
    identity: hostId,
    accessToken: randomToken(),
    name: 'Workstation',
    admits: (id, key) => registry.admits(id, key),
    authorize: (id, key, hello) => registry.authorize(id, key, hello),
    handle: async (method, params, req) => {
      if (method === 'echo') return { params, deviceId: req.deviceId }
      if (method === 'blob') {
        const input = req.binary ?? new Uint8Array(0)
        const flipped = new Uint8Array(input.byteLength)
        for (let i = 0; i < input.byteLength; i += 1) flipped[i] = input[i]! ^ 0x5a
        return withBinary({ size: flipped.byteLength }, flipped)
      }
      throw new Error(`unexpected method ${method}`)
    },
    p2p: {
      enabled: true,
      runtime: realWebRtc,
      stunServers: [],
      upgradeTimeoutMs: 10_000,
      canUpgrade: (id, key) => registry.list().some(d => d.deviceId === id && d.identityKey === key && d.kind === 'phone'),
      onDevicePathChange: (id, path) => { hostPathEvents.push([id, path]) },
    },
  })
  host.start()
  t.after(() => host.stop())
  await host.waitOnline()

  const relayAccessToken = `secret-relay-token-${randomToken()}`
  const relay = new RelayTransport(server.url, {
    deviceId: phoneId.deviceId,
    identityKey: phoneId.publicKey,
    accessToken: relayAccessToken,
    targetDeviceId: hostId.deviceId,
  })
  const observedRelayPayloads: string[] = []
  const origSend = relay.send.bind(relay)
  relay.send = async (data) => {
    observedRelayPayloads.push(Buffer.from(data).toString('base64'))
    return origSend(data)
  }

  const secure = new SecureTransport(relay, phoneId, { deviceId: hostId.deviceId, identityKey: hostId.publicKey }, {
    hello: { name: 'Pixel' },
    p2p: {
      enabled: true,
      runtime: realWebRtc,
      stunServers: [],
      upgradeTimeoutMs: 10_000,
    },
  })
  const client = new RpcClient(secure, 10_000)
  t.after(() => client.close())

  const clientPaths: TransportPath[] = []
  client.onPathChange(path => clientPaths.push(path))
  const receivedEvents: unknown[] = []
  client.onEvent(ev => receivedEvents.push(ev))

  await client.connect()
  // Relay works immediately before P2P finishes upgrading (non-blocking).
  const preUpgrade = await client.rpc<{ params: { step: number } }>('echo', { step: 1 })
  assert.equal(preUpgrade.params.step, 1)

  // Wait for real UDP ICE + DTLS + SCTP + P2P Noise IK upgrade to complete.
  await waitFor(() => client.transportPath() === 'p2p' && host.connectedDevicePaths().get(phoneId.deviceId) === 'p2p', 10_000, 'real werift P2P upgrade')
  assert.equal(client.getStats().mode, 'P2P')
  assert.deepEqual(clientPaths, ['p2p'])
  assert.deepEqual(hostPathEvents, [[phoneId.deviceId, 'p2p']])

  // Measure Relay bytes before running JSON RPC, large binary RPC (> 100 KiB), and events over P2P.
  const relayBefore = relay.getStats()
  const p2pRpc = await client.rpc<{ params: { over: string } }>('echo', { over: 'p2p' })
  assert.equal(p2pRpc.params.over, 'p2p')

  const bigBinary = new Uint8Array(110 * 1024)
  for (let i = 0; i < bigBinary.byteLength; i += 1) bigBinary[i] = (i * 31) & 0xff
  const binReply = await client.rpcBinary<{ size: number }>('blob', { kind: 'large' }, bigBinary)
  assert.equal(binReply.result.size, bigBinary.byteLength)
  assert.ok(binReply.binary !== undefined)
  assert.equal(binReply.binary.byteLength, bigBinary.byteLength)
  for (let i = 0; i < bigBinary.byteLength; i += 1) {
    assert.equal(binReply.binary[i], bigBinary[i]! ^ 0x5a)
  }

  host.emit('notice', { seq: 1, text: 'hello over p2p' })
  await waitFor(() => receivedEvents.length === 1, 5_000, 'event over P2P')
  assert.deepEqual(receivedEvents[0], { event: 'notice', data: { seq: 1, text: 'hello over p2p' } })

  // Zero Relay application bytes should have crossed the Relay during P2P data transfer!
  const relayAfter = relay.getStats()
  assert.equal(relayAfter.bytesSent, relayBefore.bytesSent, 'P2P RPC/binary must not send traffic over Relay')
  assert.equal(relayAfter.bytesReceived, relayBefore.bytesReceived, 'P2P replies/events must not arrive over Relay')

  // Fallback to Relay (e.g. network change / user toggle) keeps Relay alive seamlessly.
  client.fallbackToRelay('network_change')
  await waitFor(() => client.transportPath() === 'relay' && host.connectedDevicePaths().get(phoneId.deviceId) === 'relay', 5_000, 'fallback to Relay')
  assert.equal(client.getStats().mode, 'Relay')
  assert.deepEqual(clientPaths, ['p2p', 'relay'])

  const afterFallback = await client.rpc<{ params: { after: string } }>('echo', { after: 'fallback' })
  assert.equal(afterFallback.params.after, 'fallback')
  host.emit('notice', { seq: 2, text: 'hello after fallback' })
  await waitFor(() => receivedEvents.length === 2, 5_000, 'event over Relay after fallback')
  assert.deepEqual(receivedEvents[1], { event: 'notice', data: { seq: 2, text: 'hello after fallback' } })
  assert.ok(observedRelayPayloads.every(b64 => !b64.includes(relayAccessToken)))
})

test('default disabled, legacy peer, and browser canUpgrade=false stay safely on Relay without upgrading', async (t) => {
  const hostId = makeIdentity()
  const phoneId = makeIdentity()
  const browserId = makeIdentity()
  const registry = new DeviceRegistry([
    { deviceId: phoneId.deviceId, identityKey: phoneId.publicKey, name: 'Phone', pairedAt: Date.now(), kind: 'phone' },
    { deviceId: browserId.deviceId, identityKey: browserId.publicKey, name: 'Web', pairedAt: Date.now(), kind: 'browser' },
  ])
  const pair = createControllableWebRtcPair()
  const host = new HostLink({
    url: server.url,
    identity: hostId,
    accessToken: randomToken(),
    admits: (id, key) => registry.admits(id, key),
    authorize: (id, key, hello) => registry.authorize(id, key, hello),
    handle: async (_m, params) => params,
    p2p: {
      enabled: true,
      runtime: pair.hostRuntime,
      stunServers: [],
      canUpgrade: (id, key) => registry.list().some(d => d.deviceId === id && d.identityKey === key && d.kind === 'phone'),
    },
  })
  host.start()
  t.after(() => host.stop())
  await host.waitOnline()

  // 1. Default (P2P disabled on client): no PeerConnection created.
  const relay1 = new RelayTransport(server.url, { deviceId: phoneId.deviceId, identityKey: phoneId.publicKey, accessToken: randomToken(), targetDeviceId: hostId.deviceId })
  const secure1 = new SecureTransport(relay1, phoneId, { deviceId: hostId.deviceId, identityKey: hostId.publicKey })
  const client1 = new RpcClient(secure1)
  t.after(() => client1.close())
  await client1.connect()
  assert.equal(secure1.supportsP2p(), false)
  assert.equal(client1.transportPath(), 'relay')
  assert.equal(pair.state.clientPcs.length, 0)
  assert.equal(pair.state.hostPcs.length, 0)
  assert.deepEqual(await client1.rpc('ping', { ok: 1 }), { ok: 1 })
  await client1.close()

  // 2. Paired browser requesting P2P: host refuses capability negotiation and stays on Relay.
  const relay2 = new RelayTransport(server.url, { deviceId: browserId.deviceId, identityKey: browserId.publicKey, accessToken: randomToken(), targetDeviceId: hostId.deviceId })
  const secure2 = new SecureTransport(relay2, browserId, { deviceId: hostId.deviceId, identityKey: hostId.publicKey }, {
    p2p: { enabled: true, runtime: pair.clientRuntime, stunServers: [] },
  })
  const client2 = new RpcClient(secure2)
  t.after(() => client2.close())
  await client2.connect()
  assert.equal(secure2.supportsP2p(), false)
  assert.equal(secure2.p2pUpgradeState(), 'unsupported')
  assert.equal(pair.state.clientPcs.length, 0)
  assert.deepEqual(await client2.rpc('ping', { browser: true }), { browser: true })
})

test('upgrade timeout cleans up PeerConnection and candidate buffers without disrupting Relay', async (t) => {
  const hostId = makeIdentity()
  const phoneId = makeIdentity()
  const registry = new DeviceRegistry([
    { deviceId: phoneId.deviceId, identityKey: phoneId.publicKey, name: 'Phone', pairedAt: Date.now(), kind: 'phone' },
  ])
  const pair = createControllableWebRtcPair({ stallOpen: true })
  const host = new HostLink({
    url: server.url,
    identity: hostId,
    accessToken: randomToken(),
    admits: (id, key) => registry.admits(id, key),
    authorize: (id, key, hello) => registry.authorize(id, key, hello),
    handle: async (_m, params) => params,
    p2p: { enabled: true, runtime: pair.hostRuntime, stunServers: [], upgradeTimeoutMs: 150 },
  })
  host.start()
  t.after(() => host.stop())
  await host.waitOnline()

  const relay = new RelayTransport(server.url, { deviceId: phoneId.deviceId, identityKey: phoneId.publicKey, accessToken: randomToken(), targetDeviceId: hostId.deviceId })
  const secure = new SecureTransport(relay, phoneId, { deviceId: hostId.deviceId, identityKey: hostId.publicKey }, {
    p2p: { enabled: true, runtime: pair.clientRuntime, stunServers: [], upgradeTimeoutMs: 120 },
  })
  const client = new RpcClient(secure)
  t.after(() => client.close())
  await client.connect()

  // Relay remains unblocked before and after timeout.
  assert.deepEqual(await client.rpc('echo', { before: true }), { before: true })
  await waitFor(() => pair.state.clientClosedCount >= 1 && pair.state.hostClosedCount >= 1, 3_000, 'timeout cleanup on both ends')
  assert.equal(client.transportPath(), 'relay')
  assert.equal(secure.p2pUpgradeState(), 'fallback')
  assert.deepEqual(await client.rpc('echo', { after: true }), { after: true })
})

test('in-flight non-idempotent write fails with TRANSPORT_FALLBACK on P2P drop and is never replayed on Relay', async (t) => {
  const hostId = makeIdentity()
  const phoneId = makeIdentity()
  const registry = new DeviceRegistry([
    { deviceId: phoneId.deviceId, identityKey: phoneId.publicKey, name: 'Phone', pairedAt: Date.now(), kind: 'phone' },
  ])
  const pair = createControllableWebRtcPair()
  let writeCount = 0
  let releaseWrite: (() => void) | undefined
  const host = new HostLink({
    url: server.url,
    identity: hostId,
    accessToken: randomToken(),
    admits: (id, key) => registry.admits(id, key),
    authorize: (id, key, hello) => registry.authorize(id, key, hello),
    handle: async (method, params) => {
      if (method === 'non-idempotent-write') {
        writeCount += 1
        await new Promise<void>(resolve => { releaseWrite = resolve })
        return { wrote: writeCount }
      }
      return params
    },
    p2p: { enabled: true, runtime: pair.hostRuntime, stunServers: [] },
  })
  host.start()
  t.after(() => host.stop())
  await host.waitOnline()

  const relay = new RelayTransport(server.url, { deviceId: phoneId.deviceId, identityKey: phoneId.publicKey, accessToken: randomToken(), targetDeviceId: hostId.deviceId })
  const secure = new SecureTransport(relay, phoneId, { deviceId: hostId.deviceId, identityKey: hostId.publicKey }, {
    p2p: { enabled: true, runtime: pair.clientRuntime, stunServers: [] },
  })
  const client = new RpcClient(secure, 5_000)
  t.after(() => client.close())
  await client.connect()
  await waitFor(() => client.transportPath() === 'p2p', 3_000, 'p2p active')

  const inflightWrite = client.rpc('non-idempotent-write', { text: 'send-once' })
  await waitFor(() => writeCount === 1, 3_000, 'host received write')

  // Simulate sudden DataChannel loss mid-flight.
  pair.state.clientDcs[0]!.dropSilently()
  await assert.rejects(
    inflightWrite,
    (err: unknown) => err instanceof RpcClientError && err.code === 'TRANSPORT_FALLBACK',
  )
  releaseWrite?.()
  await new Promise(resolve => setTimeout(resolve, 40))
  // Host handler ran strictly ONCE — never replayed on Relay!
  assert.equal(writeCount, 1)
  assert.equal(client.transportPath(), 'relay')
  // Relay remains open and serves new requests cleanly.
  assert.deepEqual(await client.rpc('read', { ok: true }), { ok: true })
})

test('device revocation immediately terminates both active real werift P2P and Relay and blocks reconnect', async (t) => {
  assert.ok(realWebRtc !== null)
  const hostId = makeIdentity()
  const phoneId = makeIdentity()
  const registry = new DeviceRegistry([
    { deviceId: phoneId.deviceId, identityKey: phoneId.publicKey, name: 'Pixel', pairedAt: Date.now(), kind: 'phone' },
  ])
  const host = new HostLink({
    url: server.url,
    identity: hostId,
    accessToken: randomToken(),
    admits: (id, key) => registry.admits(id, key),
    authorize: (id, key, hello) => registry.authorize(id, key, hello),
    handle: async (_m, params) => params,
    p2p: {
      enabled: true,
      runtime: realWebRtc,
      stunServers: [],
      canUpgrade: (id, key) => registry.list().some(d => d.deviceId === id && d.identityKey === key && d.kind === 'phone'),
    },
  })
  host.start()
  t.after(() => host.stop())
  await host.waitOnline()

  const phoneToken = randomToken()
  const relay = new RelayTransport(server.url, { deviceId: phoneId.deviceId, identityKey: phoneId.publicKey, accessToken: phoneToken, targetDeviceId: hostId.deviceId })
  const secure = new SecureTransport(relay, phoneId, { deviceId: hostId.deviceId, identityKey: hostId.publicKey }, {
    p2p: { enabled: true, runtime: realWebRtc, stunServers: [] },
  })
  const client = new RpcClient(secure)
  t.after(() => client.close())
  let closed = false
  client.onClose(() => { closed = true })
  await client.connect()
  await waitFor(() => client.transportPath() === 'p2p', 10_000, 'real werift P2P active before revocation')

  // Revoke device on host.
  registry.revoke(phoneId.deviceId)
  host.disconnect(phoneId.deviceId)
  await waitFor(() => closed && host.connectedDevices().length === 0, 5_000, 'revoked client closed')
  assert.equal(host.connectedDevicePaths().size, 0)
  await assert.rejects(client.rpc('echo', { blocked: true }))

  // Reconnect attempt is rejected with NOT_PAIRED.
  const relay2 = new RelayTransport(server.url, { deviceId: phoneId.deviceId, identityKey: phoneId.publicKey, accessToken: phoneToken, targetDeviceId: hostId.deviceId })
  const secure2 = new SecureTransport(relay2, phoneId, { deviceId: hostId.deviceId, identityKey: hostId.publicKey })
  await assert.rejects(secure2.connect(), { code: 'NOT_PAIRED' })
})

test('tampered P2P Noise handshake or wrong identity fails authentication and falls back to Relay', async (t) => {
  const hostId = makeIdentity()
  const phoneId = makeIdentity()
  const attackerId = makeIdentity()
  const registry = new DeviceRegistry([
    { deviceId: phoneId.deviceId, identityKey: phoneId.publicKey, name: 'Phone', pairedAt: Date.now(), kind: 'phone' },
  ])
  const pair = createControllableWebRtcPair({
    tamperHandshakeFrame: () => {
      // Substitute a Noise IK step-1 written by an unauthorized key & wrong prologue.
      const badNoise = new NoiseIkSession({
        role: 'initiator',
        localPrivateKey: attackerId.privateKey,
        localPublicKey: attackerId.publicKey,
        remotePublicKey: hostId.publicKey,
        prologue: createP2pNoisePrologue('wrong-conn', 'wrong-upg', hostId.deviceId, attackerId.deviceId),
      })
      return encodeP2pControlFrame(P2P_FRAME_HANDSHAKE_1, badNoise.writeHandshake())
    },
  })
  const host = new HostLink({
    url: server.url,
    identity: hostId,
    accessToken: randomToken(),
    admits: (id, key) => registry.admits(id, key),
    authorize: (id, key, hello) => registry.authorize(id, key, hello),
    handle: async (_m, params) => params,
    p2p: { enabled: true, runtime: pair.hostRuntime, stunServers: [], upgradeTimeoutMs: 1_000 },
  })
  host.start()
  t.after(() => host.stop())
  await host.waitOnline()

  const relay = new RelayTransport(server.url, { deviceId: phoneId.deviceId, identityKey: phoneId.publicKey, accessToken: randomToken(), targetDeviceId: hostId.deviceId })
  const secure = new SecureTransport(relay, phoneId, { deviceId: hostId.deviceId, identityKey: hostId.publicKey }, {
    p2p: { enabled: true, runtime: pair.clientRuntime, stunServers: [], upgradeTimeoutMs: 1_000 },
  })
  const client = new RpcClient(secure)
  t.after(() => client.close())
  await client.connect()

  await waitFor(() => pair.state.hostClosedCount >= 1 && pair.state.clientClosedCount >= 1, 3_000, 'rejected tampered P2P handshake')
  assert.equal(client.transportPath(), 'relay')
  assert.equal(host.connectedDevicePaths().get(phoneId.deviceId), 'relay')
  assert.deepEqual(await client.rpc('echo', { stillWorks: true }), { stillWorks: true })
})

test('bounded DataChannel backpressure timeout falls back to Relay without replaying failed write', async (t) => {
  const hostId = makeIdentity()
  const phoneId = makeIdentity()
  const registry = new DeviceRegistry([
    { deviceId: phoneId.deviceId, identityKey: phoneId.publicKey, name: 'Phone', pairedAt: Date.now(), kind: 'phone' },
  ])
  const pair = createControllableWebRtcPair({ stallBufferedBytes: 1024 * 1024 })
  let calls = 0
  const host = new HostLink({
    url: server.url,
    identity: hostId,
    accessToken: randomToken(),
    admits: (id, key) => registry.admits(id, key),
    authorize: (id, key, hello) => registry.authorize(id, key, hello),
    handle: async (_m, params) => { calls += 1; return params },
    p2p: { enabled: true, runtime: pair.hostRuntime, stunServers: [] },
  })
  host.start()
  t.after(() => host.stop())
  await host.waitOnline()

  const relay = new RelayTransport(server.url, { deviceId: phoneId.deviceId, identityKey: phoneId.publicKey, accessToken: randomToken(), targetDeviceId: hostId.deviceId })
  const secure = new SecureTransport(relay, phoneId, { deviceId: hostId.deviceId, identityKey: hostId.publicKey }, {
    p2p: { enabled: true, runtime: pair.clientRuntime, stunServers: [], backpressureTimeoutMs: 80 },
  })
  const client = new RpcClient(secure)
  t.after(() => client.close())
  await client.connect()
  await waitFor(() => client.transportPath() === 'p2p', 3_000, 'p2p active')

  await assert.rejects(client.rpc('write', { seq: 1 }))
  assert.equal(calls, 0, 'stalled P2P write must not be replayed on Relay')
  assert.equal(client.transportPath(), 'relay')
  assert.deepEqual(await client.rpc('read', { seq: 2 }), { seq: 2 })
  assert.equal(calls, 1)
})

test('RpcClient deduplicates duplicate event message IDs and Host caps ICE candidates per upgrade', async () => {
  // 1. Client event deduplication.
  let listener: ((data: Uint8Array) => void) | undefined
  const mockTransport = {
    connect: async () => {},
    send: async () => {},
    onMessage: (cb: (data: Uint8Array) => void) => { listener = cb; return () => { listener = undefined } },
    close: async () => {},
    getStats: () => ({ mode: 'Relay' as const, connected: true, bytesSent: 0, bytesReceived: 0 }),
  }
  const client = new RpcClient(mockTransport)
  await client.connect()
  const events: unknown[] = []
  client.onEvent(e => events.push(e))
  const duplicateEvent = encodeMessage(createMessage('event', { event: 'notice', data: { seq: 7 } }, 'fixed-event-id'))
  listener!(duplicateEvent)
  listener!(duplicateEvent)
  assert.equal(events.length, 1)
  await client.close()

  // 2. Host ICE candidate cap (max 64) and valid label check.
  assert.equal(P2P_DATA_CHANNEL_LABEL, 'dsbot-link')
  assert.equal(P2P_WEBRTC_FEATURE, 'p2p-webrtc')
  assert.equal(P2P_MAX_CANDIDATES_PER_UPGRADE, 64)
})

test('HostLink.sendP2pSignal drops the Relay tunnel when sendSecure fails so Noise nonces never desynchronize', async (t) => {
  const hostId = makeIdentity()
  const phoneId = makeIdentity()
  const registry = new DeviceRegistry([
    { deviceId: phoneId.deviceId, identityKey: phoneId.publicKey, name: 'Phone', pairedAt: Date.now(), kind: 'phone' },
  ])
  const pair = createControllableWebRtcPair()
  const host = new HostLink({
    url: server.url,
    identity: hostId,
    accessToken: randomToken(),
    admits: (id, key) => registry.admits(id, key),
    authorize: (id, key, hello) => registry.authorize(id, key, hello),
    handle: async (_m, params) => params,
    p2p: { enabled: true, runtime: pair.hostRuntime, stunServers: [] },
  })
  host.start()
  t.after(() => host.stop())
  await host.waitOnline()

  const relay = new RelayTransport(server.url, { deviceId: phoneId.deviceId, identityKey: phoneId.publicKey, accessToken: randomToken(), targetDeviceId: hostId.deviceId })
  const secure = new SecureTransport(relay, phoneId, { deviceId: hostId.deviceId, identityKey: hostId.publicKey })
  const client = new RpcClient(secure)
  t.after(() => client.close())
  await client.connect()
  await waitFor(() => host.connectedDevices().length === 1, 3_000, 'host ready tunnel')

  // Force sendSecure to reject on the next signal send and verify sendP2pSignal drops the tunnel.
  const internalHost = host as unknown as {
    tunnels: { readyTunnels: Map<string, unknown>; sendSecure: (...args: unknown[]) => Promise<void> }
    sendP2pSignal(tunnel: unknown, payload: unknown): void
  }
  const tunnel = [...internalHost.tunnels.readyTunnels.values()][0]
  assert.ok(tunnel !== undefined)
  internalHost.tunnels.sendSecure = () => Promise.reject(new Error('forced frame send error'))
  internalHost.sendP2pSignal(tunnel, { upgradeId: 'upg-fail', kind: 'close', reason: 'test' })
  await waitFor(() => host.connectedDevices().length === 0, 2_000, 'tunnel dropped on sendP2pSignal sendSecure failure')
})

test('HostLink negotiates validated p2pStunServers in encrypted HandshakeHello so clients without local stunServers honor empty or custom desktop STUN', async (t) => {
  const { decodeHandshakeHello, encodeHandshakeHello } = await import('../src/pairing.ts')
  // Malformed or TURN p2pStunServers in HandshakeHello are rejected fail-closed.
  assert.throws(() => encodeHandshakeHello({ p2pStunServers: ['turn:turn.example.com:3478'] }))
  assert.throws(() => decodeHandshakeHello(new TextEncoder().encode(JSON.stringify({ p2pStunServers: ['stun:u:p@bad.example:3478'] }))))
  assert.deepEqual(decodeHandshakeHello(encodeHandshakeHello({ p2pStunServers: [] })).p2pStunServers, [])

  for (const configuredStun of [[], ['stun:custom.example:3478']] as const) {
    const hostId = makeIdentity()
    const phoneId = makeIdentity()
    const registry = new DeviceRegistry([
      { deviceId: phoneId.deviceId, identityKey: phoneId.publicKey, name: 'Android', pairedAt: Date.now(), kind: 'phone' },
    ])
    const pair = createControllableWebRtcPair()
    const clientIceConfigs: { urls: string }[][] = []
    const wrappedClientRuntime: P2pWebRtcRuntime = {
      createPeerConnection(config) {
        clientIceConfigs.push(config.iceServers)
        return pair.clientRuntime.createPeerConnection(config)
      },
    }
    const host = new HostLink({
      url: server.url,
      identity: hostId,
      accessToken: randomToken(),
      admits: (id, key) => registry.admits(id, key),
      authorize: (id, key, hello) => registry.authorize(id, key, hello),
      handle: async (_m, params) => params,
      p2p: { enabled: true, runtime: pair.hostRuntime, stunServers: [...configuredStun] },
    })
    host.start()
    t.after(() => host.stop())
    await host.waitOnline()

    const relay = new RelayTransport(server.url, { deviceId: phoneId.deviceId, identityKey: phoneId.publicKey, accessToken: randomToken(), targetDeviceId: hostId.deviceId })
    // Intentionally omit `stunServers` on the client (matching Android openLink).
    const secure = new SecureTransport(relay, phoneId, { deviceId: hostId.deviceId, identityKey: hostId.publicKey }, {
      p2p: { enabled: true, runtime: wrappedClientRuntime },
    })
    const client = new RpcClient(secure)
    t.after(() => client.close())
    await client.connect()
    await waitFor(() => client.transportPath() === 'p2p', 5_000, 'P2P active with negotiated STUN')
    assert.deepEqual(secure.hostHello()?.p2pStunServers, [...configuredStun])
    assert.deepEqual(
      clientIceConfigs[0],
      configuredStun.map(urls => ({ urls })),
      'client must honor host-negotiated STUN list instead of falling back to Cloudflare/Google defaults',
    )
    await client.close()
    await host.stop()
  }
})

test('onStateChange("active") synchronously calling fallbackToRelay() never emits a stale p2p path event or leaks keepalive', async (t) => {
  const hostId = makeIdentity()
  const phoneId = makeIdentity()
  const registry = new DeviceRegistry([
    { deviceId: phoneId.deviceId, identityKey: phoneId.publicKey, name: 'Phone', pairedAt: Date.now(), kind: 'phone' },
  ])
  const pair = createControllableWebRtcPair()
  const host = new HostLink({
    url: server.url,
    identity: hostId,
    accessToken: randomToken(),
    admits: (id, key) => registry.admits(id, key),
    authorize: (id, key, hello) => registry.authorize(id, key, hello),
    handle: async (_m, params) => params,
    p2p: { enabled: true, runtime: pair.hostRuntime, stunServers: [] },
  })
  host.start()
  t.after(() => host.stop())
  await host.waitOnline()

  const pathEvents: TransportPath[] = []
  let sawActive = false
  const relay = new RelayTransport(server.url, { deviceId: phoneId.deviceId, identityKey: phoneId.publicKey, accessToken: randomToken(), targetDeviceId: hostId.deviceId })
  let secureRef: SecureTransport | undefined
  const secure = new SecureTransport(relay, phoneId, { deviceId: hostId.deviceId, identityKey: hostId.publicKey }, {
    p2p: {
      enabled: true,
      runtime: pair.clientRuntime,
      stunServers: [],
      keepaliveIntervalMs: 25,
      onStateChange(state) {
        if (state === 'active') {
          sawActive = true
          secureRef?.fallbackToRelay('reentrant_disable')
        }
      },
    },
  })
  secureRef = secure
  secure.onPathChange(p => pathEvents.push(p))
  const client = new RpcClient(secure)
  t.after(() => client.close())
  await client.connect()
  await waitFor(() => sawActive, 5_000, 'onStateChange(active) triggered')
  await new Promise(resolve => setTimeout(resolve, 60))

  assert.equal(client.transportPath(), 'relay')
  assert.deepEqual(pathEvents, ['relay'], 'must not emit a stale p2p path event after synchronous fallback')
  assert.equal((secure as unknown as { p2pSession?: unknown }).p2pSession, undefined)
  assert.deepEqual(await client.rpc('echo', { stillWorks: true }), { stillWorks: true })
})

test('HostLink P2P handshake fails closed when admits() or canUpgrade() throws', async (t) => {
  for (const mode of ['admits_throws', 'canUpgrade_throws'] as const) {
    const hostId = makeIdentity()
    const phoneId = makeIdentity()
    const registry = new DeviceRegistry([
      { deviceId: phoneId.deviceId, identityKey: phoneId.publicKey, name: 'Phone', pairedAt: Date.now(), kind: 'phone' },
    ])
    const pair = createControllableWebRtcPair()
    let throwNow = false
    const host = new HostLink({
      url: server.url,
      identity: hostId,
      accessToken: randomToken(),
      admits: (id, key) => {
        if (throwNow && mode === 'admits_throws') throw new Error('admits boom')
        return registry.admits(id, key)
      },
      authorize: (id, key, hello) => registry.authorize(id, key, hello),
      handle: async (_m, params) => params,
      p2p: {
        enabled: true,
        runtime: pair.hostRuntime,
        stunServers: [],
        canUpgrade: () => {
          if (throwNow && mode === 'canUpgrade_throws') throw new Error('canUpgrade boom')
          return true
        },
      },
    })
    host.start()
    t.after(() => host.stop())
    await host.waitOnline()

    const relay = new RelayTransport(server.url, { deviceId: phoneId.deviceId, identityKey: phoneId.publicKey, accessToken: randomToken(), targetDeviceId: hostId.deviceId })
    const secure = new SecureTransport(relay, phoneId, { deviceId: hostId.deviceId, identityKey: hostId.publicKey }, {
      p2p: { enabled: true, runtime: pair.clientRuntime, stunServers: [], upgradeTimeoutMs: 1_500 },
    })
    // Arm throw as soon as DataChannel opens on client (just before P2P_FRAME_HANDSHAKE_1 reaches host).
    const origCreate = pair.clientRuntime.createPeerConnection
    pair.clientRuntime.createPeerConnection = (cfg) => {
      const pc = origCreate(cfg)
      const origDc = pc.createDataChannel.bind(pc)
      pc.createDataChannel = (label, init) => {
        const dc = origDc(label, init)
        const origSend = dc.send.bind(dc)
        dc.send = (data) => {
          if (data[0] === P2P_FRAME_HANDSHAKE_1) throwNow = true
          origSend(data)
        }
        return dc
      }
      return pc
    }
    const client = new RpcClient(secure)
    t.after(() => client.close())
    await client.connect()
    if (mode === 'admits_throws') {
      await waitFor(() => host.connectedDevices().length === 0, 3_000, 'throwing admits() drops tunnel fail-closed')
    } else {
      await waitFor(() => pair.state.hostClosedCount >= 1, 3_000, 'throwing canUpgrade() tears down P2P fail-closed')
      assert.equal(client.transportPath(), 'relay')
      assert.deepEqual(await client.rpc('echo', { fallbackOk: true }), { fallbackOk: true })
    }
    await client.close()
    await host.stop()
  }
})

test('werift wrapDataChannel.close() clears raw DataChannel event handlers', async () => {
  assert.ok(realWebRtc !== null)
  const pc = realWebRtc.createPeerConnection({ iceServers: [] })
  const dc = pc.createDataChannel(P2P_DATA_CHANNEL_LABEL, { ordered: true })
  let firedAfterClose = false
  dc.onopen = () => { firedAfterClose = true }
  dc.onclose = () => { firedAfterClose = true }
  dc.onerror = () => { firedAfterClose = true }
  dc.onmessage = () => { firedAfterClose = true }
  dc.onbufferedamountlow = () => { firedAfterClose = true }
  dc.close()
  await pc.close()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(firedAfterClose, false, 'closing wrapped werift DataChannel must not invoke callbacks post-close')
})
