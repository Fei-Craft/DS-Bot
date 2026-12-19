import {
  SecureMessageCodec,
  createMessage,
  encodeMessage,
  isBinaryReply,
  type RemoteMessage,
  type RpcRequestPayload,
  type SecureHandshakePayload,
} from './frames.ts'
import { fromBase64Url, toBase64Url } from './keys.ts'
import { NoiseIkSession } from './noise.ts'
import { BINARY_RPC_FEATURE, decodeHandshakeHello, encodeHandshakeHello, type HandshakeHello } from './pairing.ts'

export interface HostRequest {
  deviceId: string
  signal: AbortSignal
  /** Raw binary payload attached to this RPC call, when the peer used DSBB framing. */
  binary?: Uint8Array
  /** Whether the peer negotiated raw binary RPC replies (`withBinary`). */
  supportsBinary: boolean
}

export type HostLinkStatus = 'stopped' | 'connecting' | 'online' | 'offline'

export interface BaseTunnel {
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
  // Unsettled emit() sends; a phone too far behind gets dropped and reconnects.
  emitPending?: number
}

export const MAX_CALLS_PER_TUNNEL = 32
export const MAX_EMIT_PENDING = 256
export const HANDSHAKE_TIMEOUT_MS = 15_000
export const DEFAULT_MAX_TUNNELS = 16
export const DEFAULT_MAX_PENDING_TUNNELS = 32
export const DEFAULT_MAX_PENDING_TUNNELS_PER_DEVICE = 4

export function positiveLimit(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback
}

export interface TunnelPoolHooks<T extends BaseTunnel> {
  name?: string
  maxTunnels?: number
  maxPendingTunnels?: number
  maxPendingTunnelsPerDevice?: number
  authorize(deviceId: string, identityKey: string, hello: HandshakeHello): boolean | Promise<boolean>
  handle(method: string, params: unknown, request: HostRequest): Promise<unknown>
  onStatus?: (status: HostLinkStatus) => void
  onReadyCount?: (count: number) => void
  sendSecure(tunnel: T, data: Uint8Array): Promise<void>
  sendHandshakeReply(tunnel: T, payload: SecureHandshakePayload): void
  dropTunnel(tunnel: T, code: string | undefined): void
  createError(code: string, message: string): Error
  errorCode(error: unknown, fallback: string): string
}

/**
 * Shared internal tunnel pool, status tracker, Noise handshake promotion, and RPC
 * dispatcher used by both the Relay host (`HostLink`) and the Direct host (`DirectHostLink`).
 */
export class TunnelPool<T extends BaseTunnel> {
  readonly pending = new Map<string, T>()
  readonly ready = new Map<string, T>()
  readonly statusWaiters = new Set<() => void>()
  private currentStatus: HostLinkStatus = 'stopped'
  private readonly hooks: TunnelPoolHooks<T>

  constructor(hooks: TunnelPoolHooks<T>) {
    this.hooks = hooks
  }

  get status(): HostLinkStatus {
    return this.currentStatus
  }

  setStatus(status: HostLinkStatus): void {
    if (status === this.currentStatus) return
    this.currentStatus = status
    for (const waiter of [...this.statusWaiters]) waiter()
    this.statusWaiters.clear()
    this.hooks.onStatus?.(status)
  }

  waitStatusChange(timeoutMs: number): Promise<void> {
    return new Promise<void>(resolve => {
      const done = (): void => {
        clearTimeout(timer)
        this.statusWaiters.delete(done)
        resolve()
      }
      const timer = setTimeout(done, timeoutMs)
      this.statusWaiters.add(done)
    })
  }

  /** Phones with a finished handshake. */
  connectedDevices(): string[] {
    return [...new Set([...this.ready.values()].map(tunnel => tunnel.deviceId))]
  }

  /** Ends every link of a device, for example when the user removes it. */
  disconnect(deviceId: string): void {
    for (const tunnel of [...this.pending.values(), ...this.ready.values()]) {
      if (tunnel.deviceId === deviceId) this.hooks.dropTunnel(tunnel, 'DEVICE_REVOKED')
    }
  }

  /** Tells every connected phone that something changed. */
  emit(event: string, data: unknown, forDevice?: (deviceId: string) => unknown): void {
    let shared: Uint8Array | undefined
    for (const tunnel of this.ready.values()) {
      if ((tunnel.emitPending ?? 0) >= MAX_EMIT_PENDING) {
        this.hooks.dropTunnel(tunnel, 'SEND_FAILED')
        continue
      }
      const message = forDevice === undefined
        ? (shared ??= encodeMessage(createMessage('event', { event, data })))
        : encodeMessage(createMessage('event', { event, data: forDevice(tunnel.deviceId) }))
      tunnel.emitPending = (tunnel.emitPending ?? 0) + 1
      void this.hooks.sendSecure(tunnel, message)
        .catch(() => this.hooks.dropTunnel(tunnel, 'SEND_FAILED'))
        .finally(() => { if (tunnel.emitPending !== undefined) tunnel.emitPending -= 1 })
    }
  }

  tunnelFor(connectionId: string): T | undefined {
    return this.pending.get(connectionId) ?? this.ready.get(connectionId)
  }

  readyLimit(): number {
    return positiveLimit(this.hooks.maxTunnels, DEFAULT_MAX_TUNNELS)
  }

  readyReservationUnion(): Set<string> {
    const devices = new Set([...this.ready.values()].map(tunnel => tunnel.deviceId))
    for (const tunnel of this.pending.values()) {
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
    try { this.hooks.onReadyCount?.(this.connectedDevices().length) } catch {}
  }

  makePendingRoom(deviceId: string): void {
    const perDevice = positiveLimit(this.hooks.maxPendingTunnelsPerDevice, DEFAULT_MAX_PENDING_TUNNELS_PER_DEVICE)
    const sameDevice = [...this.pending.values()].filter(tunnel => tunnel.deviceId === deviceId)
    for (let index = 0; index <= sameDevice.length - perDevice; index += 1) {
      this.hooks.dropTunnel(sameDevice[index]!, 'PENDING_EVICTED')
    }
    const maxPending = positiveLimit(this.hooks.maxPendingTunnels, DEFAULT_MAX_PENDING_TUNNELS)
    while (this.pending.size >= maxPending) {
      const oldest = this.pending.values().next().value
      if (oldest === undefined) break
      this.hooks.dropTunnel(oldest, 'PENDING_EVICTED')
    }
  }

  detachTunnel(tunnel: T, onDetached?: () => void): boolean {
    const wasPending = this.pending.get(tunnel.connectionId) === tunnel
    const wasReady = this.ready.get(tunnel.connectionId) === tunnel
    if (!wasPending && !wasReady) return false
    if (tunnel.handshakeTimer !== undefined) {
      clearTimeout(tunnel.handshakeTimer)
      tunnel.handshakeTimer = undefined
    }
    this.releaseReadySlot(tunnel)
    if (wasPending) this.pending.delete(tunnel.connectionId)
    if (wasReady) this.ready.delete(tunnel.connectionId)
    onDetached?.()
    if (wasReady) this.notifyReadyCount()
    for (const controller of tunnel.calls.values()) controller.abort(new Error('The phone link closed.'))
    tunnel.calls.clear()
    tunnel.noise.destroy()
    tunnel.incoming.reset()
    tunnel.outgoing.reset()
    return true
  }

  async handleHandshake(tunnel: T, payload: Partial<SecureHandshakePayload>): Promise<void> {
    try {
      if (payload.step !== 1 || tunnel.stage !== 'accepted' || typeof payload.data !== 'string') {
        throw this.hooks.createError('INVALID_MESSAGE', 'Handshake out of order.')
      }
      tunnel.stage = 'handshake'
      const hello = decodeHandshakeHello(tunnel.noise.readHandshake(fromBase64Url(payload.data)))
      if (!this.reserveReadySlot(tunnel)) {
        throw this.hooks.createError('HOST_BUSY', 'The computer has no free phone slot.')
      }
      let allowed: boolean
      try {
        if (this.pending.get(tunnel.connectionId) !== tunnel) return
        allowed = await this.hooks.authorize(tunnel.deviceId, tunnel.identityKey, hello)
      } catch (error) {
        this.hooks.dropTunnel(tunnel, 'HANDSHAKE_FAILED')
        throw error
      }
      if (this.pending.get(tunnel.connectionId) !== tunnel) return
      if (!allowed) throw this.hooks.createError('NOT_PAIRED', 'The phone is not paired.')
      tunnel.binaryRpc = hello.features?.includes(BINARY_RPC_FEATURE) === true
      const replyHello: HandshakeHello = {
        ...(this.hooks.name === undefined ? {} : { name: this.hooks.name }),
        ...(tunnel.binaryRpc ? { features: [BINARY_RPC_FEATURE] } : {}),
      }
      const reply = tunnel.noise.writeHandshake(encodeHandshakeHello(replyHello))
      if (tunnel.handshakeTimer !== undefined) {
        clearTimeout(tunnel.handshakeTimer)
        tunnel.handshakeTimer = undefined
      }
      // Only a device that proved its private key may occupy a ready slot. Put the
      // replacement into the ready map first so observers never see a vanished device.
      const replacing = [...this.ready.values()].filter(existing => existing.deviceId === tunnel.deviceId)
      this.pending.delete(tunnel.connectionId)
      this.releaseReadySlot(tunnel)
      tunnel.stage = 'ready'
      this.ready.set(tunnel.connectionId, tunnel)
      this.notifyReadyCount()
      this.hooks.sendHandshakeReply(tunnel, {
        connectionId: tunnel.connectionId,
        targetDeviceId: tunnel.deviceId,
        step: 2,
        data: toBase64Url(reply),
      })
      for (const existing of replacing) this.hooks.dropTunnel(existing, 'CONNECTION_REPLACED')
    } catch (error) {
      this.hooks.dropTunnel(tunnel, this.hooks.errorCode(error, 'HANDSHAKE_FAILED'))
    }
  }

  async serve(tunnel: T, message: RemoteMessage, binary?: Uint8Array): Promise<void> {
    if (message.type !== 'rpc.request' || tunnel.calls.has(message.id)) return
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
        const rawResult = await this.hooks.handle(method, params, {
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
    await this.hooks.sendSecure(tunnel, encodeMessage(reply, replyBinary)).catch(() => this.hooks.dropTunnel(tunnel, 'SEND_FAILED'))
  }
}
