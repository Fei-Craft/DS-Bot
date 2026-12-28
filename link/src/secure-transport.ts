import {
  SecureMessageCodec,
  createMessage,
  decodeMessage,
  encodeMessage,
  type TransportStats,
} from './frames.ts'
import { NoiseIkSession, createNoisePrologue } from './noise.ts'
import {
  P2P_BACKPRESSURE_TIMEOUT_MS,
  P2P_DATA_CHANNEL_LABEL,
  P2P_FRAME_CLOSE,
  P2P_FRAME_DATA_LAST,
  P2P_FRAME_DATA_MORE,
  P2P_FRAME_DATA_SINGLE,
  P2P_FRAME_HANDSHAKE_1,
  P2P_FRAME_HANDSHAKE_2,
  P2P_FRAME_PING,
  P2P_FRAME_PONG,
  P2P_KEEPALIVE_INTERVAL_MS,
  P2P_KEEPALIVE_TIMEOUT_MS,
  P2P_MAX_CANDIDATES_PER_UPGRADE,
  P2P_UPGRADE_TIMEOUT_MS,
  P2P_WEBRTC_FEATURE,
  P2pDataReassembler,
  buildIceServers,
  createP2pNoisePrologue,
  encodeP2pControlFrame,
  encodeP2pDataFrames,
  encodePingNonce,
  isLikelyJsonRemoteMessage,
  parseP2pSignal,
  waitForDataChannelCapacity,
  type P2pDataChannel,
  type P2pIceCandidate,
  type P2pPeerConnection,
  type P2pSignalPayload,
  type P2pUpgradeState,
  type P2pWebRtcRuntime,
  type TransportPath,
} from './p2p.ts'
import { BINARY_RPC_FEATURE, decodeHandshakeHello, encodeHandshakeHello, type HandshakeHello } from './pairing.ts'
import type { RemoteTransport, SecureHandshakeTransport } from './transport.ts'

export interface DeviceIdentity {
  deviceId: string
  publicKey: string
  privateKey: string
}

export interface PairedHost {
  deviceId: string
  identityKey: string
}

export interface ClientP2pOptions {
  enabled: boolean
  runtime?: P2pWebRtcRuntime
  stunServers?: readonly string[]
  upgradeTimeoutMs?: number
  keepaliveIntervalMs?: number
  keepaliveTimeoutMs?: number
  backpressureTimeoutMs?: number
  onStateChange?: (state: P2pUpgradeState) => void
}

export interface SecureTransportOptions {
  handshakeTimeoutMs?: number
  /** Sent inside the encrypted handshake: the Server never sees it. */
  hello?: HandshakeHello
  /** Optional post-authentication public-network WebRTC DataChannel upgrade (off by default). */
  p2p?: ClientP2pOptions
}

interface ClientP2pSession {
  upgradeId: string
  connectionId: string
  pc: P2pPeerConnection
  dc: P2pDataChannel
  stage: 'signaling' | 'connecting' | 'authenticating' | 'ready' | 'closed'
  noise?: NoiseIkSession
  reassembler: P2pDataReassembler
  incoming: SecureMessageCodec
  outgoing: SecureMessageCodec
  sendTail: Promise<void>
  remoteDescriptionSet: boolean
  localDescriptionSent: boolean
  pendingLocalCandidates: (P2pIceCandidate | null)[]
  pendingRemoteCandidates: (P2pIceCandidate | null)[]
  remoteCandidateCount: number
  localCandidateCount: number
  upgradeTimer?: ReturnType<typeof setTimeout>
  keepaliveTimer?: ReturnType<typeof setInterval>
  probeTimer?: ReturnType<typeof setTimeout>
  lastHeard: number
  pingSentAt: number
}

/** End-to-end Noise channel from this phone to one paired computer, over any carrier. */
export class SecureTransport implements RemoteTransport {
  private noise?: NoiseIkSession
  private unsubscribeInner?: () => void
  private unsubscribeInnerClose?: () => void
  private messageHandler?: (data: Uint8Array) => void
  private readonly pathHandlers = new Set<(path: TransportPath, reason?: string) => void>()
  private readonly incoming = new SecureMessageCodec()
  private readonly outgoing = new SecureMessageCodec()
  private closed = false
  private sendTail: Promise<void> = Promise.resolve()
  private readonly inner: SecureHandshakeTransport
  private readonly identity: DeviceIdentity
  private readonly host: PairedHost
  private readonly options: SecureTransportOptions
  private remoteHello?: HandshakeHello
  private localFeatures: string[] = [BINARY_RPC_FEATURE]
  private activePath: TransportPath = 'relay'
  private p2pSession?: ClientP2pSession
  private p2pBytesSent = 0
  private p2pBytesReceived = 0
  private p2pState: P2pUpgradeState = 'idle'

  constructor(inner: SecureHandshakeTransport, identity: DeviceIdentity, host: PairedHost, options: SecureTransportOptions = {}) {
    this.inner = inner
    this.identity = identity
    this.host = host
    this.options = options
    if (host.identityKey.length === 0) throw new Error('The paired computer has no identity key.')
  }

  async connect(): Promise<void> {
    this.closed = false
    this.activePath = 'relay'
    this.p2pBytesSent = 0
    this.p2pBytesReceived = 0
    this.incoming.reset()
    this.outgoing.reset()
    await this.inner.connect()
    const info = this.inner.connectionInfo()
    if (info.localDeviceId !== this.identity.deviceId || info.remoteDeviceId !== this.host.deviceId) {
      await this.inner.close()
      throw new Error('The Server connected this phone to a different device.')
    }
    const noise = new NoiseIkSession({
      role: 'initiator',
      localPrivateKey: this.identity.privateKey,
      localPublicKey: this.identity.publicKey,
      remotePublicKey: this.host.identityKey,
      prologue: createNoisePrologue(info.connectionId, this.host.deviceId, this.identity.deviceId),
    })
    this.noise = noise
    // Attach Relay message & close listeners BEFORE sending handshake step 1 so a
    // frame emitted immediately after step 2 (such as host replayFeed onReadyCount)
    // is never dropped before the async await resumes (which would desync Noise nonces).
    this.unsubscribeInner?.()
    this.unsubscribeInner = this.inner.onMessage(data => this.handleRelayCiphertext(data))
    this.unsubscribeInnerClose?.()
    this.unsubscribeInnerClose = this.inner.onClose?.(() => {
      this.teardownP2p('relay_closed', false)
    })
    const baseFeatures = this.options.hello?.features ?? [BINARY_RPC_FEATURE]
    const canOfferP2p = this.canOfferP2p()
    const features = canOfferP2p && !baseFeatures.includes(P2P_WEBRTC_FEATURE)
      ? [...baseFeatures, P2P_WEBRTC_FEATURE]
      : [...baseFeatures]
    this.localFeatures = features
    try {
      const localHello: HandshakeHello = {
        ...this.options.hello,
        features,
      }
      const reply = await waitForResponder(this.inner, noise, encodeHandshakeHello(localHello), this.options.handshakeTimeoutMs ?? 10_000)
      this.remoteHello = decodeHandshakeHello(reply)
    } catch (error) {
      this.unsubscribeInner?.()
      this.unsubscribeInner = undefined
      this.unsubscribeInnerClose?.()
      this.unsubscribeInnerClose = undefined
      noise.destroy()
      this.noise = undefined
      await this.inner.close()
      throw error
    }

    if (canOfferP2p) {
      if (this.remoteHello?.features?.includes(P2P_WEBRTC_FEATURE) === true) {
        // Post-auth background upgrade: never blocks Relay traffic before cutover.
        void this.startP2pUpgrade(info.connectionId)
      } else {
        this.setP2pState('unsupported')
      }
    } else if (this.options.p2p?.enabled === true) {
      this.setP2pState('unsupported')
    } else {
      this.setP2pState('disabled')
    }
  }

  /** Noise counters and fragment ids are not re-entrant, so sends run one at a time. */
  async send(data: Uint8Array): Promise<void> {
    const session = this.activePath === 'p2p' ? this.p2pSession : undefined
    if (session !== undefined && session.stage === 'ready') {
      const run = session.sendTail.then(() => this.sendOverP2p(session, data))
      session.sendTail = run.catch(() => undefined)
      return run
    }
    const run = this.sendTail.then(() => this.sendOverRelay(data))
    this.sendTail = run.catch(() => undefined)
    return run
  }

  onMessage(cb: (data: Uint8Array) => void): () => void {
    this.messageHandler = cb
    return () => {
      if (this.messageHandler === cb) this.messageHandler = undefined
    }
  }

  onClose(handler: () => void): () => void {
    return this.inner.onClose?.(handler) ?? (() => undefined)
  }

  transportPath(): TransportPath {
    return this.activePath
  }

  p2pUpgradeState(): P2pUpgradeState {
    return this.p2pState
  }

  onPathChange(cb: (path: TransportPath, reason?: string) => void): () => void {
    this.pathHandlers.add(cb)
    return () => this.pathHandlers.delete(cb)
  }

  fallbackToRelay(reason = 'fallback'): void {
    this.teardownP2p(reason, true)
  }

  get closeReason(): Error | undefined { return this.inner.closeReason }

  probe(timeoutMs?: number): void {
    this.inner.probe?.(timeoutMs)
    const session = this.p2pSession
    if (session !== undefined && session.stage === 'ready') {
      this.probeP2p(session, timeoutMs)
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.teardownP2p('client_closed', false)
    this.unsubscribeInner?.()
    this.unsubscribeInner = undefined
    this.unsubscribeInnerClose?.()
    this.unsubscribeInnerClose = undefined
    this.messageHandler = undefined
    this.incoming.reset()
    this.outgoing.reset()
    this.noise?.destroy()
    this.noise = undefined
    await this.inner.close()
  }

  getStats(): TransportStats {
    const base = this.inner.getStats()
    const mode = !base.connected
      ? 'Disconnected'
      : this.activePath === 'p2p'
        ? 'P2P'
        : 'Relay'
    return {
      mode,
      connected: base.connected,
      bytesSent: base.bytesSent + this.p2pBytesSent,
      bytesReceived: base.bytesReceived + this.p2pBytesReceived,
    }
  }

  /** Whether both sides negotiated raw binary sidecar RPC payloads over Noise. */
  supportsBinary(): boolean {
    return this.remoteHello?.features?.includes(BINARY_RPC_FEATURE) === true
  }

  /** Whether both sides negotiated optional WebRTC P2P upgrade. */
  supportsP2p(): boolean {
    return this.canOfferP2p() && this.remoteHello?.features?.includes(P2P_WEBRTC_FEATURE) === true
  }

  /** What the computer said about itself in the handshake, such as its name. */
  hostHello(): HandshakeHello | undefined { return this.remoteHello }

  private canOfferP2p(): boolean {
    return this.options.p2p?.enabled === true
      && this.options.p2p.runtime !== undefined
      && this.options.hello?.pairingCode === undefined
  }

  private setP2pState(next: P2pUpgradeState): void {
    if (this.p2pState === next) return
    this.p2pState = next
    try { this.options.p2p?.onStateChange?.(next) } catch {}
  }

  private emitPathChange(path: TransportPath, reason?: string): void {
    for (const handler of [...this.pathHandlers]) {
      try { handler(path, reason) } catch {}
    }
  }

  private handleRelayCiphertext(data: Uint8Array): void {
    const noise = this.noise
    if (noise === undefined || !noise.complete || this.closed) return
    let message: Uint8Array | undefined
    try {
      message = this.incoming.decode(noise.decrypt(data))
    } catch {
      void this.close()
      return
    }
    if (message === undefined) return
    if (isLikelyJsonRemoteMessage(message)) {
      try {
        const parsed = decodeMessage(message)
        if (parsed.type === 'p2p.signal') {
          this.handleP2pSignal(parsed.payload)
          return
        }
      } catch {
        // Non-signal or malformed JSON falls through to existing handler semantics.
      }
    }
    this.messageHandler?.(message)
  }

  private sendSignal(payload: P2pSignalPayload): void {
    if (this.closed || this.noise === undefined || !this.noise.complete) return
    const encoded = encodeMessage(createMessage('p2p.signal', payload))
    const run = this.sendTail.then(() => this.sendOverRelay(encoded))
    this.sendTail = run.catch(() => undefined)
    void run.catch(() => {
      // Signaling send failed; P2P upgrade cannot proceed cleanly.
      if (this.p2pSession?.upgradeId === payload.upgradeId) {
        this.teardownP2p('signal_failed', false)
      }
    })
  }

  private async startP2pUpgrade(connectionId: string): Promise<void> {
    const p2pOpts = this.options.p2p
    if (this.closed || p2pOpts?.enabled !== true || p2pOpts.runtime === undefined) return
    this.teardownP2p('superseded', false)

    const upgradeId = globalThis.crypto.randomUUID()
    let pc: P2pPeerConnection
    let dc: P2pDataChannel
    try {
      const effectiveStunServers = p2pOpts.stunServers !== undefined
        ? p2pOpts.stunServers
        : this.remoteHello?.p2pStunServers
      const iceServers = buildIceServers(effectiveStunServers)
      pc = p2pOpts.runtime.createPeerConnection({ iceServers })
      dc = pc.createDataChannel(P2P_DATA_CHANNEL_LABEL, { ordered: true })
    } catch {
      this.setP2pState('fallback')
      return
    }

    const session: ClientP2pSession = {
      upgradeId,
      connectionId,
      pc,
      dc,
      stage: 'signaling',
      reassembler: new P2pDataReassembler(),
      incoming: new SecureMessageCodec(),
      outgoing: new SecureMessageCodec(),
      sendTail: Promise.resolve(),
      remoteDescriptionSet: false,
      localDescriptionSent: false,
      pendingLocalCandidates: [],
      pendingRemoteCandidates: [],
      remoteCandidateCount: 0,
      localCandidateCount: 0,
      lastHeard: Date.now(),
      pingSentAt: 0,
    }
    this.p2pSession = session
    this.setP2pState('signaling')

    const timeoutMs = p2pOpts.upgradeTimeoutMs ?? P2P_UPGRADE_TIMEOUT_MS
    session.upgradeTimer = setTimeout(() => {
      if (this.p2pSession !== session || session.stage === 'ready') return
      this.teardownP2p('upgrade_timeout', true)
    }, timeoutMs)
    ;(session.upgradeTimer as { unref?: () => void }).unref?.()

    const emitLocalCandidate = (candidate: P2pIceCandidate | null): void => {
      if (candidate === null) {
        this.sendSignal({ upgradeId, kind: 'ice', candidate: '', endOfCandidates: true })
        return
      }
      if (session.localCandidateCount >= P2P_MAX_CANDIDATES_PER_UPGRADE) return
      session.localCandidateCount += 1
      this.sendSignal({
        upgradeId,
        kind: 'ice',
        candidate: candidate.candidate,
        ...(candidate.sdpMid !== undefined ? { sdpMid: candidate.sdpMid } : {}),
        ...(candidate.sdpMLineIndex !== undefined ? { sdpMLineIndex: candidate.sdpMLineIndex } : {}),
      })
    }

    pc.onicecandidate = (candidate) => {
      if (this.p2pSession !== session || session.stage === 'closed') return
      if (!session.localDescriptionSent) {
        if (session.pendingLocalCandidates.length < P2P_MAX_CANDIDATES_PER_UPGRADE + 1) {
          session.pendingLocalCandidates.push(candidate)
        }
        return
      }
      emitLocalCandidate(candidate)
    }

    const onPcState = () => {
      if (this.p2pSession !== session || session.stage === 'closed') return
      const cs = pc.connectionState
      const ics = pc.iceConnectionState
      if (cs === 'failed' || cs === 'disconnected' || cs === 'closed' || ics === 'failed' || ics === 'disconnected' || ics === 'closed') {
        this.teardownP2p(`ice_${cs || ics}`, true)
      }
    }
    pc.onconnectionstatechange = onPcState
    pc.oniceconnectionstatechange = onPcState

    dc.onopen = () => {
      if (this.p2pSession !== session || session.stage === 'closed') return
      this.startP2pNoiseHandshake(session)
    }
    dc.onclose = () => {
      if (this.p2pSession !== session || session.stage === 'closed') return
      this.teardownP2p('datachannel_closed', true)
    }
    dc.onerror = () => {
      if (this.p2pSession !== session || session.stage === 'closed') return
      this.teardownP2p('datachannel_error', true)
    }
    dc.onmessage = (raw) => {
      if (this.p2pSession !== session || session.stage === 'closed') return
      this.handleP2pFrame(session, raw)
    }

    try {
      const offer = await pc.createOffer()
      if (this.p2pSession !== session) return
      await pc.setLocalDescription(offer)
      if (this.p2pSession !== session) return
      const offerSdp = pc.localDescription?.sdp || offer.sdp
      this.sendSignal({ upgradeId, kind: 'offer', sdp: offerSdp })
      session.localDescriptionSent = true
      for (const queued of session.pendingLocalCandidates.splice(0)) {
        if (this.p2pSession !== session) return
        emitLocalCandidate(queued)
      }
    } catch {
      if (this.p2pSession === session) this.teardownP2p('offer_failed', true)
    }
  }

  private handleP2pSignal(rawPayload: unknown): void {
    let signal: P2pSignalPayload
    try {
      signal = parseP2pSignal(rawPayload)
    } catch {
      return
    }
    const session = this.p2pSession
    if (session === undefined || session.upgradeId !== signal.upgradeId || session.stage === 'closed') return

    if (signal.kind === 'reject') {
      this.teardownP2p(`rejected_${signal.code}`, false)
      return
    }
    if (signal.kind === 'close') {
      this.teardownP2p(signal.reason ?? 'peer_closed', false)
      return
    }
    if (signal.kind === 'answer') {
      if (session.stage !== 'signaling' || session.remoteDescriptionSet) return
      session.stage = 'connecting'
      this.setP2pState('connecting')
      void session.pc.setRemoteDescription({ type: 'answer', sdp: signal.sdp })
        .then(async () => {
          if (this.p2pSession !== session) return
          session.remoteDescriptionSet = true
          const queued = session.pendingRemoteCandidates.splice(0)
          for (const item of queued) {
            if (this.p2pSession !== session) return
            await session.pc.addIceCandidate(item).catch(() => undefined)
          }
        })
        .catch(() => {
          if (this.p2pSession === session) this.teardownP2p('answer_failed', true)
        })
      return
    }
    if (signal.kind === 'ice') {
      if (session.remoteCandidateCount >= P2P_MAX_CANDIDATES_PER_UPGRADE) return
      const cand: P2pIceCandidate | null = signal.endOfCandidates === true || signal.candidate === ''
        ? null
        : {
            candidate: signal.candidate,
            sdpMid: signal.sdpMid ?? null,
            sdpMLineIndex: signal.sdpMLineIndex ?? null,
          }
      if (cand !== null) session.remoteCandidateCount += 1
      if (!session.remoteDescriptionSet) {
        if (session.pendingRemoteCandidates.length < P2P_MAX_CANDIDATES_PER_UPGRADE + 1) {
          session.pendingRemoteCandidates.push(cand)
        }
        return
      }
      void session.pc.addIceCandidate(cand).catch(() => undefined)
    }
  }

  private startP2pNoiseHandshake(session: ClientP2pSession): void {
    if (session.stage === 'authenticating' || session.stage === 'ready' || session.stage === 'closed') return
    session.stage = 'authenticating'
    this.setP2pState('authenticating')
    try {
      const p2pNoise = new NoiseIkSession({
        role: 'initiator',
        localPrivateKey: this.identity.privateKey,
        localPublicKey: this.identity.publicKey,
        remotePublicKey: this.host.identityKey,
        prologue: createP2pNoisePrologue(session.connectionId, session.upgradeId, this.host.deviceId, this.identity.deviceId),
      })
      session.noise = p2pNoise
      const helloBytes = encodeHandshakeHello({
        ...(this.options.hello?.name !== undefined ? { name: this.options.hello.name } : {}),
        features: this.localFeatures,
      })
      const step1 = p2pNoise.writeHandshake(helloBytes)
      session.dc.send(encodeP2pControlFrame(P2P_FRAME_HANDSHAKE_1, step1))
    } catch {
      this.teardownP2p('p2p_handshake_failed', true)
    }
  }

  private handleP2pFrame(session: ClientP2pSession, raw: Uint8Array): void {
    if (raw.byteLength === 0) {
      this.teardownP2p('invalid_frame', true)
      return
    }
    session.lastHeard = Date.now()
    session.pingSentAt = 0
    if (session.probeTimer !== undefined) {
      clearTimeout(session.probeTimer)
      session.probeTimer = undefined
    }
    const frameType = raw[0]!
    const body = raw.subarray(1)

    if (frameType === P2P_FRAME_CLOSE) {
      this.teardownP2p('peer_closed', false)
      return
    }
    if (frameType === P2P_FRAME_HANDSHAKE_2) {
      if (session.stage !== 'authenticating' || session.noise === undefined) {
        this.teardownP2p('handshake_out_of_order', true)
        return
      }
      try {
        const reply = session.noise.readHandshake(body)
        if (!session.noise.complete) throw new Error('P2P Noise handshake incomplete')
        decodeHandshakeHello(reply)
      } catch {
        this.teardownP2p('p2p_auth_failed', true)
        return
      }
      if (session.upgradeTimer !== undefined) {
        clearTimeout(session.upgradeTimer)
        session.upgradeTimer = undefined
      }
      session.stage = 'ready'
      this.activePath = 'p2p'
      this.setP2pState('active')
      // onStateChange('active') may synchronously invoke fallbackToRelay() or close();
      // skip arming the keepalive timer or emitting a stale 'p2p' path event if torn down.
      if (this.p2pSession !== session || session.stage !== 'ready') return
      this.startP2pKeepalive(session)
      this.emitPathChange('p2p', 'upgraded')
      return
    }
    if (session.stage !== 'ready' || session.noise === undefined) {
      this.teardownP2p('unexpected_frame', true)
      return
    }
    if (frameType === P2P_FRAME_PING) {
      if (body.byteLength !== 8) {
        this.teardownP2p('invalid_ping', true)
        return
      }
      try {
        if (session.dc.readyState === 'open') session.dc.send(encodeP2pControlFrame(P2P_FRAME_PONG, body))
      } catch {
        this.teardownP2p('pong_failed', true)
      }
      return
    }
    if (frameType === P2P_FRAME_PONG) {
      if (body.byteLength !== 8) this.teardownP2p('invalid_pong', true)
      return
    }
    if (frameType === P2P_FRAME_DATA_SINGLE || frameType === P2P_FRAME_DATA_MORE || frameType === P2P_FRAME_DATA_LAST) {
      let message: Uint8Array | undefined
      try {
        const ciphertext = session.reassembler.push(frameType, body)
        if (ciphertext === undefined) return
        this.p2pBytesReceived += ciphertext.byteLength
        message = session.incoming.decode(session.noise.decrypt(ciphertext))
      } catch {
        this.teardownP2p('decrypt_failed', true)
        return
      }
      if (message !== undefined) this.messageHandler?.(message)
      return
    }
    this.teardownP2p('unknown_frame', true)
  }

  private startP2pKeepalive(session: ClientP2pSession): void {
    const intervalMs = this.options.p2p?.keepaliveIntervalMs ?? P2P_KEEPALIVE_INTERVAL_MS
    const timeoutMs = this.options.p2p?.keepaliveTimeoutMs ?? P2P_KEEPALIVE_TIMEOUT_MS
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) return
    session.keepaliveTimer = setInterval(() => {
      if (this.p2pSession !== session || session.stage !== 'ready') return
      const now = Date.now()
      if (session.pingSentAt > 0 && now - Math.max(session.lastHeard, session.pingSentAt) >= timeoutMs) {
        this.teardownP2p('keepalive_timeout', true)
        return
      }
      if (now - session.lastHeard >= intervalMs) {
        this.sendP2pPing(session, now)
      }
    }, Math.max(100, Math.min(intervalMs, 5_000)))
    ;(session.keepaliveTimer as { unref?: () => void }).unref?.()
  }

  private probeP2p(session: ClientP2pSession, timeoutMs?: number): void {
    const limit = timeoutMs ?? (this.options.p2p?.keepaliveTimeoutMs ?? P2P_KEEPALIVE_TIMEOUT_MS)
    this.sendP2pPing(session, Date.now())
    if (session.probeTimer !== undefined) clearTimeout(session.probeTimer)
    session.probeTimer = setTimeout(() => {
      session.probeTimer = undefined
      if (this.p2pSession !== session || session.stage !== 'ready' || session.pingSentAt === 0) return
      this.teardownP2p('probe_timeout', true)
    }, Math.max(50, limit))
    ;(session.probeTimer as { unref?: () => void }).unref?.()
  }

  private sendP2pPing(session: ClientP2pSession, now: number): void {
    if (session.dc.readyState !== 'open') {
      this.teardownP2p('datachannel_not_open', true)
      return
    }
    if (session.pingSentAt === 0) session.pingSentAt = now
    try {
      session.dc.send(encodeP2pControlFrame(P2P_FRAME_PING, encodePingNonce(now)))
    } catch {
      this.teardownP2p('ping_failed', true)
    }
  }

  private teardownP2p(reason: string, notifyPeer: boolean): void {
    const session = this.p2pSession
    if (session === undefined) return
    this.p2pSession = undefined
    const wasReady = session.stage === 'ready'
    session.stage = 'closed'
    if (session.upgradeTimer !== undefined) {
      clearTimeout(session.upgradeTimer)
      session.upgradeTimer = undefined
    }
    if (session.keepaliveTimer !== undefined) {
      clearInterval(session.keepaliveTimer)
      session.keepaliveTimer = undefined
    }
    if (session.probeTimer !== undefined) {
      clearTimeout(session.probeTimer)
      session.probeTimer = undefined
    }
    session.pendingLocalCandidates.length = 0
    session.pendingRemoteCandidates.length = 0
    session.reassembler.reset()
    session.incoming.reset()
    session.outgoing.reset()
    session.noise?.destroy()
    session.noise = undefined
    session.dc.onopen = null
    session.dc.onclose = null
    session.dc.onerror = null
    session.dc.onmessage = null
    session.dc.onbufferedamountlow = null
    session.pc.onicecandidate = null
    session.pc.ondatachannel = null
    session.pc.onconnectionstatechange = null
    session.pc.oniceconnectionstatechange = null
    if (notifyPeer && wasReady && session.dc.readyState === 'open') {
      try { session.dc.send(encodeP2pControlFrame(P2P_FRAME_CLOSE)) } catch {}
    }
    try { session.dc.close() } catch {}
    try { void session.pc.close() } catch {}
    if (notifyPeer && !this.closed && this.noise !== undefined && this.noise.complete) {
      this.sendSignal({ upgradeId: session.upgradeId, kind: 'close', reason })
    }
    if (this.activePath === 'p2p') {
      this.activePath = 'relay'
      this.setP2pState('fallback')
      this.emitPathChange('relay', reason)
    } else if (!this.closed) {
      this.setP2pState('fallback')
    }
  }

  private async sendOverP2p(session: ClientP2pSession, data: Uint8Array): Promise<void> {
    if (this.p2pSession !== session || session.stage !== 'ready' || session.noise === undefined || this.closed) {
      throw new Error('P2P channel is no longer active.')
    }
    const plaintextFrames = session.outgoing.encode(data)
    const backpressureTimeoutMs = this.options.p2p?.backpressureTimeoutMs ?? P2P_BACKPRESSURE_TIMEOUT_MS
    try {
      for (const plaintext of plaintextFrames) {
        if (this.p2pSession !== session || session.stage !== 'ready') {
          throw new Error('P2P channel closed during send.')
        }
        const ciphertext = session.noise.encrypt(plaintext)
        const wireFrames = encodeP2pDataFrames(ciphertext)
        for (const frame of wireFrames) {
          await waitForDataChannelCapacity(session.dc, backpressureTimeoutMs)
          if (this.p2pSession !== session || session.stage !== 'ready' || session.dc.readyState !== 'open') {
            throw new Error('P2P channel closed while waiting for buffer capacity.')
          }
          session.dc.send(frame)
        }
        this.p2pBytesSent += ciphertext.byteLength
      }
    } catch (error) {
      // Fall back to Relay for future calls, but NEVER replay this failed write automatically.
      this.teardownP2p('send_failed', true)
      throw error
    }
  }

  private async sendOverRelay(data: Uint8Array): Promise<void> {
    const plaintextFrames = this.outgoing.encode(data)
    try {
      for (const plaintext of plaintextFrames) await this.inner.send(this.requireNoise().encrypt(plaintext))
    } catch (error) {
      await this.close().catch(() => undefined)
      throw error
    }
  }

  private requireNoise(): NoiseIkSession {
    if (this.noise === undefined || !this.noise.complete || this.closed) throw new Error('The secure channel is not connected.')
    return this.noise
  }
}

async function waitForResponder(
  inner: SecureHandshakeTransport,
  noise: NoiseIkSession,
  hello: Uint8Array,
  timeoutMs: number,
): Promise<Uint8Array> {
  return await new Promise<Uint8Array>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => finish(new Error('The secure handshake timed out.')), timeoutMs)
    const unsubscribe = inner.onHandshake((step, data) => {
      if (settled) return
      try {
        if (step !== 2) throw new Error('The secure handshake arrived out of order.')
        const reply = noise.readHandshake(data)
        if (!noise.complete) throw new Error('The secure handshake did not complete.')
        finish(undefined, reply)
      } catch (error) {
        finish(error instanceof Error ? error : new Error('The secure handshake failed.'))
      }
    })
    const finish = (error?: Error, reply: Uint8Array = new Uint8Array()): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      unsubscribe()
      unsubscribeClose?.()
      if (error === undefined) resolve(reply)
      else reject(error)
    }
    const unsubscribeClose = inner.onClose?.(() => finish(inner.closeReason ?? new Error('The link closed during the secure handshake.')))
    inner.sendHandshake(1, noise.writeHandshake(hello)).catch(error => {
      finish(error instanceof Error ? error : new Error('The secure handshake failed.'))
    })
  })
}
