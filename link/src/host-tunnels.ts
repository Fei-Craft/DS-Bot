import {
  MAX_ENVELOPE_ID_LENGTH,
  SecureMessageCodec,
  createControlFrame,
  createMessage,
  encodeBinaryRelayFrame,
  encodeControlFrame,
  encodeMessage,
  isBinaryReply,
  utf8ByteLength,
  type ControlFrameByteLimits,
  type RelayPayload,
  type RemoteMessage,
  type RpcRequestPayload,
} from './frames.ts'
import { toBase64Url } from './keys.ts'
import type { NoiseIkSession } from './noise.ts'
import {
  BoundedIdSet,
  type P2pDataChannel,
  type P2pDataReassembler,
  type P2pIceCandidate,
  type P2pPeerConnection,
  type TransportPath,
} from './p2p.ts'
import { waitForRelayCapacity } from './transport.ts'

export interface HostRequest {
  deviceId: string
  signal: AbortSignal
  /** Raw binary payload attached to this RPC call, when the peer used DSBB framing. */
  binary?: Uint8Array
  /** Whether the peer negotiated raw binary RPC replies (`withBinary`). */
  supportsBinary: boolean
}

export type HostLinkStatus = 'stopped' | 'connecting' | 'online' | 'offline'

export interface HostP2pSession {
  upgradeId: string
  pc: P2pPeerConnection
  dc?: P2pDataChannel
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
  lastHeard: number
  pingSentAt: number
  // Unsettled emit() sends on this P2P session, tracked independently from Relay
  // so stalled P2P promises never poison Relay's backpressure counter after fallback.
  emitPending?: number
}

export interface HostTunnel {
  connectionId: string
  connectionIdBytes?: Uint8Array
  connectionIdHex?: string
  binaryRelay: boolean
  binaryRpc: boolean
  deviceId: string
  identityKey: string
  noise: NoiseIkSession
  stage: 'accepted' | 'handshake' | 'ready'
  incoming: SecureMessageCodec
  outgoing: SecureMessageCodec
  counter: number
  lastCounter: number
  sendTail: Promise<void>
  calls: Map<string, AbortController>
  handshakeTimer?: ReturnType<typeof setTimeout>
  readyReserved?: boolean
  // Unsettled Relay emit() sends; a phone too far behind gets dropped and reconnects.
  emitPending?: number
  // Fallback P2P emit counter when activePath === 'p2p' has no attached HostP2pSession.
  p2pEmitPending?: number
  /** Active data path for outbound events ('relay' or upgraded 'p2p'). */
  activePath?: TransportPath
  /** Whether both sides negotiated P2P capability during Noise handshake. */
  p2pNegotiated?: boolean
  /** Active or in-flight WebRTC DataChannel upgrade bound to this tunnel. */
  p2p?: HostP2pSession
  /** Bounded set of recently accepted rpc.request IDs to prevent duplicate execution across paths. */
  recentRequestIds?: BoundedIdSet
}

export interface HostTunnelSocket {
  readonly readyState: number
  readonly bufferedAmount?: number
}

export interface HostTunnelControllerOptions<T extends HostTunnel, S extends HostTunnelSocket = HostTunnelSocket> {
  maxTunnels?: number
  maxPendingTunnels?: number
  maxPendingTunnelsPerDevice?: number
  dropTunnel(tunnel: T, code: string | undefined): void
  getSocket(tunnel: T): S | undefined
  sendBinary(socket: S, frame: Uint8Array<ArrayBuffer>): void
  sendText(socket: S, frame: string): void
  sendP2p?(tunnel: T, data: Uint8Array, session?: HostP2pSession): Promise<void>
  onP2pSendFailure?(tunnel: T, reason: string, session?: HostP2pSession): void
  getLimits(): ControlFrameByteLimits
  handle(method: string, params: unknown, request: HostRequest): Promise<unknown>
  onReadyCount?: (count: number) => void
}

export const MAX_CALLS_PER_TUNNEL = 32
export const MAX_EMIT_PENDING = 256
export const DEFAULT_MAX_PENDING_TUNNELS = 32
export const DEFAULT_MAX_PENDING_TUNNELS_PER_DEVICE = 4

export function positiveLimit(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback
}

export function transitionHostStatus(
  current: HostLinkStatus,
  next: HostLinkStatus,
  apply: (status: HostLinkStatus) => void,
  statusWaiters: Set<() => void>,
  onStatus?: (status: HostLinkStatus) => void,
): void {
  if (next === current) return
  apply(next)
  for (const waiter of [...statusWaiters]) waiter()
  statusWaiters.clear()
  onStatus?.(next)
}

export class HostTunnelController<T extends HostTunnel, S extends HostTunnelSocket = HostTunnelSocket> {
  readonly pendingTunnels = new Map<string, T>()
  readonly readyTunnels = new Map<string, T>()
  private readonly options: HostTunnelControllerOptions<T, S>

  constructor(options: HostTunnelControllerOptions<T, S>) {
    this.options = options
  }

  /** Phones with a finished handshake. */
  connectedDevices(): string[] {
    return [...new Set([...this.readyTunnels.values()].map(tunnel => tunnel.deviceId))]
  }

  /** Active transport path per connected device ('p2p' when upgraded, else 'relay'). */
  connectedDevicePaths(): Map<string, TransportPath> {
    const out = new Map<string, TransportPath>()
    for (const tunnel of this.readyTunnels.values()) {
      const path: TransportPath = tunnel.activePath === 'p2p' ? 'p2p' : 'relay'
      if (out.get(tunnel.deviceId) !== 'p2p') out.set(tunnel.deviceId, path)
    }
    return out
  }

  /** Ends every link of a device, for example when the user removes it. */
  disconnect(deviceId: string): void {
    for (const tunnel of [...this.pendingTunnels.values(), ...this.readyTunnels.values()]) {
      if (tunnel.deviceId === deviceId) this.options.dropTunnel(tunnel, 'DEVICE_REVOKED')
    }
  }

  private emitOverRelay(tunnel: T, message: Uint8Array): void {
    tunnel.emitPending = (tunnel.emitPending ?? 0) + 1
    void this.sendSecure(tunnel, message)
      .catch(() => this.options.dropTunnel(tunnel, 'SEND_FAILED'))
      .finally(() => {
        if (tunnel.emitPending !== undefined && tunnel.emitPending > 0) tunnel.emitPending -= 1
      })
  }

  /** Tells every connected phone that something changed. Returning undefined from forDevice skips that device. */
  emit(event: string, data: unknown, forDevice?: (deviceId: string) => unknown): void {
    let shared: Uint8Array | undefined
    const maxFallbackResendPending = Math.max(1, Math.floor(MAX_EMIT_PENDING / 2))
    for (const tunnel of [...this.readyTunnels.values()]) {
      if (this.readyTunnels.get(tunnel.connectionId) !== tunnel) continue
      if (tunnel.activePath === 'p2p') {
        const p2pSession = tunnel.p2p
        const p2pPending = p2pSession !== undefined ? (p2pSession.emitPending ?? 0) : (tunnel.p2pEmitPending ?? 0)
        if (p2pPending >= MAX_EMIT_PENDING) {
          // A stalled P2P DataChannel can back up emits while Relay is still healthy:
          // tear down only the stalled P2P session and fall through to deliver over Relay.
          if (this.options.onP2pSendFailure !== undefined) {
            this.options.onP2pSendFailure(tunnel, 'emit_backpressure', p2pSession)
            if (p2pSession === undefined) tunnel.p2pEmitPending = 0
          } else {
            this.options.dropTunnel(tunnel, 'SEND_FAILED')
            continue
          }
        }
      }
      if (this.readyTunnels.get(tunnel.connectionId) !== tunnel) continue
      const useP2p = tunnel.activePath === 'p2p' && this.options.sendP2p !== undefined
      if (!useP2p && (tunnel.emitPending ?? 0) >= MAX_EMIT_PENDING) {
        this.options.dropTunnel(tunnel, 'SEND_FAILED')
        continue
      }
      let message: Uint8Array
      if (forDevice === undefined) {
        message = (shared ??= encodeMessage(createMessage('event', { event, data })))
      } else {
        const deviceData = forDevice(tunnel.deviceId)
        if (deviceData === undefined) continue
        message = encodeMessage(createMessage('event', { event, data: deviceData }))
      }
      if (useP2p) {
        const session = tunnel.p2p
        if (session !== undefined) {
          session.emitPending = (session.emitPending ?? 0) + 1
        } else {
          tunnel.p2pEmitPending = (tunnel.p2pEmitPending ?? 0) + 1
        }
        void this.options.sendP2p!(tunnel, message, session).catch(() => {
          this.options.onP2pSendFailure?.(tunnel, 'emit_send_failed', session)
          // Best-effort resend discrete events (such as notice/revision/live) over healthy Relay
          // after P2P falls back, while capping resend occupancy so P2P stalls never saturate Relay.
          if (
            event !== 'stream'
            && this.readyTunnels.get(tunnel.connectionId) === tunnel
            && tunnel.activePath !== 'p2p'
            && (tunnel.emitPending ?? 0) < maxFallbackResendPending
          ) {
            this.emitOverRelay(tunnel, message)
          }
        }).finally(() => {
          if (session !== undefined) {
            if (session.emitPending !== undefined && session.emitPending > 0) session.emitPending -= 1
          } else if (tunnel.p2pEmitPending !== undefined && tunnel.p2pEmitPending > 0) {
            tunnel.p2pEmitPending -= 1
          }
        })
      } else {
        this.emitOverRelay(tunnel, message)
      }
    }
  }

  tunnelFor(connectionId: string): T | undefined {
    return this.pendingTunnels.get(connectionId) ?? this.readyTunnels.get(connectionId)
  }

  readyLimit(): number {
    return positiveLimit(this.options.maxTunnels, 16)
  }

  readyReservationUnion(): Set<string> {
    const devices = new Set([...this.readyTunnels.values()].map(tunnel => tunnel.deviceId))
    for (const tunnel of this.pendingTunnels.values()) {
      if (tunnel.readyReserved === true) devices.add(tunnel.deviceId)
    }
    return devices
  }

  reserveReadySlot(tunnel: T): boolean {
    // A replacement reservation follows the device even if its old ready tunnel is
    // dropped while authorization is still unresolved; otherwise another device could
    // take that slot and the proven reconnect would commit above the ready quota.
    const devices = this.readyReservationUnion()
    if (!devices.has(tunnel.deviceId) && devices.size >= this.readyLimit()) return false
    tunnel.readyReserved = true
    return true
  }

  releaseReadySlot(tunnel: T): void {
    tunnel.readyReserved = undefined
  }

  notifyReadyCount(): void {
    try { this.options.onReadyCount?.(this.connectedDevices().length) } catch {}
  }

  makePendingRoom(deviceId: string): void {
    const perDevice = positiveLimit(this.options.maxPendingTunnelsPerDevice, DEFAULT_MAX_PENDING_TUNNELS_PER_DEVICE)
    const sameDevice = [...this.pendingTunnels.values()].filter(tunnel => tunnel.deviceId === deviceId)
    for (let index = 0; index <= sameDevice.length - perDevice; index += 1) {
      this.options.dropTunnel(sameDevice[index]!, 'PENDING_EVICTED')
    }
    const maxPending = positiveLimit(this.options.maxPendingTunnels, DEFAULT_MAX_PENDING_TUNNELS)
    while (this.pendingTunnels.size >= maxPending) {
      const oldest = this.pendingTunnels.values().next().value
      if (oldest === undefined) break
      this.options.dropTunnel(oldest, 'PENDING_EVICTED')
    }
  }

  async serve(tunnel: T, message: RemoteMessage, binary?: Uint8Array, replyPath: TransportPath = 'relay'): Promise<void> {
    if (
      message.type !== 'rpc.request'
      || typeof message.id !== 'string'
      || message.id.length === 0
      || message.id.length > MAX_ENVELOPE_ID_LENGTH
      || tunnel.calls.has(message.id)
    ) return
    const p2pSession = replyPath === 'p2p' ? tunnel.p2p : undefined
    const recent = (tunnel.recentRequestIds ??= new BoundedIdSet(512))
    if (!recent.add(message.id)) return
    const { method, params } = message.payload as Partial<RpcRequestPayload>
    const requestId = message.id
    let reply: RemoteMessage
    let replyBinary: Uint8Array | undefined
    if (typeof method !== 'string' || method.length === 0) {
      reply = createMessage('rpc.error', { requestId, code: 'INVALID_REQUEST', message: 'The call has no method.' })
    } else if (tunnel.calls.size >= MAX_CALLS_PER_TUNNEL) {
      reply = createMessage('rpc.error', { requestId, code: 'RATE_LIMITED', message: 'Too many calls at once.', retryable: true })
    } else {
      const controller = new AbortController()
      tunnel.calls.set(requestId, controller)
      try {
        const rawResult = await this.options.handle(method, params, {
          deviceId: tunnel.deviceId,
          signal: controller.signal,
          ...(binary !== undefined ? { binary } : {}),
          supportsBinary: tunnel.binaryRpc,
        })
        if (isBinaryReply(rawResult) && tunnel.binaryRpc) {
          reply = createMessage('rpc.response', { requestId, result: rawResult.value ?? null })
          replyBinary = rawResult.binary
        } else {
          reply = createMessage('rpc.response', { requestId, result: (isBinaryReply(rawResult) ? rawResult.value : rawResult) ?? null })
        }
      } catch (error) {
        const code = typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : 'HOST_ERROR'
        reply = createMessage('rpc.error', { requestId, code, message: error instanceof Error ? error.message : String(error) })
      } finally {
        tunnel.calls.delete(requestId)
      }
      if (controller.signal.aborted) return
    }
    if (this.tunnelFor(tunnel.connectionId) !== tunnel) return
    const encoded = encodeMessage(reply, replyBinary)
    if (replyPath === 'p2p' && this.options.sendP2p !== undefined) {
      // Reply on the same P2P channel that delivered the request; if P2P already fell
      // back or was replaced by a newer session, never cross-deliver on Relay or tear down
      // the superseding session.
      await this.options.sendP2p(tunnel, encoded, p2pSession).catch(() => {
        this.options.onP2pSendFailure?.(tunnel, 'reply_send_failed', p2pSession)
      })
      return
    }
    await this.sendSecure(tunnel, encoded).catch(() => this.options.dropTunnel(tunnel, 'SEND_FAILED'))
  }

  /** Noise counters are not re-entrant, so each tunnel sends one message at a time. */
  sendSecure(tunnel: T, data: Uint8Array): Promise<void> {
    const run = tunnel.sendTail.then(async () => {
      for (const plaintext of tunnel.outgoing.encode(data)) {
        const socket = this.options.getSocket(tunnel)
        if (this.tunnelFor(tunnel.connectionId) !== tunnel || socket === undefined) {
          throw new Error('The tunnel closed.')
        }
        const ciphertext = tunnel.noise.encrypt(plaintext)
        const limits = this.options.getLimits()
        if (tunnel.binaryRelay && tunnel.connectionIdBytes !== undefined) {
          const frame = encodeBinaryRelayFrame(tunnel.connectionIdBytes, tunnel.counter, ciphertext, limits)
          await waitForRelayCapacity(socket, frame.byteLength)
          if (this.tunnelFor(tunnel.connectionId) !== tunnel || this.options.getSocket(tunnel) !== socket || socket.readyState !== 1) {
            throw new Error('The tunnel closed.')
          }
          this.options.sendBinary(socket, frame)
        } else {
          const frame = encodeControlFrame(createControlFrame('relay', {
            connectionId: tunnel.connectionId,
            targetDeviceId: tunnel.deviceId,
            counter: tunnel.counter,
            ciphertext: toBase64Url(ciphertext),
          } satisfies RelayPayload), limits)
          await waitForRelayCapacity(socket, utf8ByteLength(frame))
          if (this.tunnelFor(tunnel.connectionId) !== tunnel || this.options.getSocket(tunnel) !== socket || socket.readyState !== 1) {
            throw new Error('The tunnel closed.')
          }
          this.options.sendText(socket, frame)
        }
        tunnel.counter += 1
      }
    })
    tunnel.sendTail = run.catch(() => undefined)
    return run
  }
}
