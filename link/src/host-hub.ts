// Shared multi-channel Noise_IK responder and tunnel coordinator for desktop hosts.
// Pure ES module with zero Node built-ins so HostLink can compose it cleanly while
// link/src/node.ts exposes it for desktop multi-channel runtimes.

import { SecureMessageCodec, decodeMessageWithBinary } from './frames.ts'
import {
  HostTunnelController,
  makeTunnelKey,
  type HostCarrierSession,
  type HostRequest,
  type HostTunnel,
} from './host-tunnels.ts'
import { deviceIdFor, type DeviceIdentity } from './keys.ts'
import { NoiseIkSession, createNoisePrologue } from './noise.ts'
import { BINARY_RPC_FEATURE, decodeHandshakeHello, encodeHandshakeHello, type HandshakeHello } from './pairing.ts'

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000
const MAX_HUB_ID_LENGTH = 128
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/

class HubError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

export interface HostLinkHubOptions {
  identity: DeviceIdentity
  name?: string
  admits(deviceId: string, identityKey: string): boolean
  authorize(deviceId: string, identityKey: string, hello: HandshakeHello): boolean | Promise<boolean>
  handle(method: string, params: unknown, request: HostRequest): Promise<unknown>
  maxTunnels?: number
  maxPendingTunnels?: number
  maxPendingTunnelsPerDevice?: number
  handshakeTimeoutMs?: number
  onReadyCount?: (count: number) => void
  onDeviceConnected?: (info: { deviceId: string; channelId: string; replacedChannelId?: string }) => void
}

export interface HostSessionIntake {
  onHandshake(step: number, data: Uint8Array): void
  onCiphertext(ciphertext: Uint8Array): void
  onClosed(code?: string): void
}

export type HostAcceptResult =
  | { accepted: true; intake: HostSessionIntake }
  | { accepted: false; code: string; message: string }

/** Least-privilege acceptor passed to channel adapters/plugins (never exposes privateKey or DeviceRegistry). */
export interface HostLinkHubAcceptor {
  readonly hostDeviceId: string
  readonly hostPublicKey: string
  acceptCarrierSession(carrier: HostCarrierSession): HostAcceptResult
}

function isValidHubId(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_HUB_ID_LENGTH
    && !CONTROL_CHARS_RE.test(value)
}

/**
 * Owns the desktop host's Noise_IK responder, shared `HostTunnelController`, global
 * pending/ready quotas, cross-channel composite key isolation, and cross-channel
 * `CONNECTION_REPLACED` / `DEVICE_REVOKED` enforcement.
 */
export class HostLinkHub implements HostLinkHubAcceptor {
  readonly hostDeviceId: string
  readonly hostPublicKey: string
  private readonly options: HostLinkHubOptions
  private readonly tunnels: HostTunnelController<HostTunnel>

  constructor(options: HostLinkHubOptions) {
    if (deviceIdFor(options.identity.publicKey) !== options.identity.deviceId) {
      throw new Error('The computer\'s device id does not match its identity key.')
    }
    this.options = options
    this.hostDeviceId = options.identity.deviceId
    this.hostPublicKey = options.identity.publicKey
    this.tunnels = new HostTunnelController<HostTunnel>({
      maxTunnels: options.maxTunnels,
      maxPendingTunnels: options.maxPendingTunnels,
      maxPendingTunnelsPerDevice: options.maxPendingTunnelsPerDevice,
      dropTunnel: (tunnel, code) => this.dropTunnel(tunnel, code, true),
      handle: (method, params, request) => this.options.handle(method, params, request),
      onReadyCount: options.onReadyCount,
    })
  }

  acceptCarrierSession(carrier: HostCarrierSession): HostAcceptResult {
    // Never trust carrier metadata from relays or plugins: validate IDs before
    // building the composite tunnelKey or Noise prologue.
    if (!isValidHubId(carrier.channelId) || !isValidHubId(carrier.connectionId)) {
      return { accepted: false, code: 'INVALID_MESSAGE', message: 'Invalid channel or connection identifier.' }
    }
    if (!isValidHubId(carrier.clientDeviceId) || typeof carrier.clientIdentityKey !== 'string') {
      return { accepted: false, code: 'INVALID_IDENTITY', message: 'Invalid client identity.' }
    }
    let validIdentity = false
    try {
      validIdentity = deviceIdFor(carrier.clientIdentityKey) === carrier.clientDeviceId
    } catch {
      validIdentity = false
    }
    if (!validIdentity) {
      return { accepted: false, code: 'INVALID_IDENTITY', message: 'Client device id does not match its identity key.' }
    }

    const tunnelKey = makeTunnelKey(carrier.channelId, carrier.connectionId)
    if (this.tunnels.tunnelFor(tunnelKey) !== undefined) {
      return { accepted: false, code: 'INVALID_MESSAGE', message: 'Connection identifier is already in use.' }
    }

    let admitted = false
    try {
      admitted = this.options.admits(carrier.clientDeviceId, carrier.clientIdentityKey) === true
    } catch {
      admitted = false
    }
    if (!admitted) {
      return { accepted: false, code: 'NOT_PAIRED', message: 'NOT_PAIRED' }
    }

    this.tunnels.makePendingRoom(carrier.clientDeviceId)
    const { identity } = this.options
    const tunnel: HostTunnel = {
      tunnelKey,
      channelId: carrier.channelId,
      connectionId: carrier.connectionId,
      carrier,
      binaryRpc: false,
      deviceId: carrier.clientDeviceId,
      identityKey: carrier.clientIdentityKey,
      noise: new NoiseIkSession({
        role: 'responder',
        localPrivateKey: identity.privateKey,
        localPublicKey: identity.publicKey,
        remotePublicKey: carrier.clientIdentityKey,
        // Keep the raw connectionId in the Noise prologue for wire parity with SecureTransport.
        prologue: createNoisePrologue(carrier.connectionId, identity.deviceId, carrier.clientDeviceId),
      }),
      stage: 'accepted',
      readyNotified: false,
      incoming: new SecureMessageCodec(),
      outgoing: new SecureMessageCodec(),
      sendTail: Promise.resolve(),
      calls: new Map(),
    }

    const handshakeTimeoutMs = this.options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
    if (Number.isFinite(handshakeTimeoutMs) && handshakeTimeoutMs > 0) {
      tunnel.handshakeTimer = setTimeout(() => {
        tunnel.handshakeTimer = undefined
        if (tunnel.stage !== 'ready' || tunnel.readyNotified === false) {
          this.dropTunnel(tunnel, 'HANDSHAKE_TIMEOUT', true)
        }
      }, handshakeTimeoutMs)
      ;(tunnel.handshakeTimer as { unref?: () => void }).unref?.()
    }

    this.tunnels.pendingTunnels.set(tunnelKey, tunnel)
    const intake: HostSessionIntake = {
      onHandshake: (step, data) => { void this.handleHandshake(tunnel, step, data) },
      onCiphertext: (ciphertext) => { this.handleCiphertext(tunnel, ciphertext) },
      onClosed: () => { this.dropTunnel(tunnel, undefined, false) },
    }
    return { accepted: true, intake }
  }

  connectedDevices(): string[] {
    return this.tunnels.connectedDevices()
  }

  connectedDeviceChannels(): Map<string, string> {
    return this.tunnels.connectedDeviceChannels()
  }

  /** Broadcasts an event to ready tunnels across all channels. Returning undefined from forDevice skips that device. */
  emit(event: string, data: unknown, forDevice?: (deviceId: string) => unknown): void {
    this.tunnels.emit(event, data, forDevice)
  }

  /** Atomically disconnects every pending and ready tunnel of a device across all channels. */
  disconnect(deviceId: string): void {
    this.tunnels.disconnect(deviceId)
  }

  /** Drops every pending and ready tunnel belonging to a single channel. */
  dropChannelTunnels(channelId: string, code = 'CHANNEL_STOPPED'): void {
    this.tunnels.dropChannelTunnels(channelId, code)
  }

  /** Drops every pending and ready tunnel across all channels. */
  stopAll(code = 'CHANNEL_STOPPED'): void {
    for (const tunnel of [...this.tunnels.pendingTunnels.values(), ...this.tunnels.readyTunnels.values()]) {
      this.dropTunnel(tunnel, code, true)
    }
  }

  private async handleHandshake(tunnel: HostTunnel, step: number, data: Uint8Array): Promise<void> {
    if (this.tunnels.pendingTunnels.get(tunnel.tunnelKey) !== tunnel) return
    try {
      if (step !== 1 || tunnel.stage !== 'accepted') {
        throw new HubError('INVALID_MESSAGE', 'Handshake out of order.')
      }
      tunnel.stage = 'handshake'
      const hello = decodeHandshakeHello(tunnel.noise.readHandshake(data))
      if (!this.tunnels.reserveReadySlot(tunnel)) {
        throw new HubError('HOST_BUSY', 'The computer has no free phone slot.')
      }
      let allowed: boolean
      try {
        if (this.tunnels.pendingTunnels.get(tunnel.tunnelKey) !== tunnel) return
        allowed = await this.options.authorize(tunnel.deviceId, tunnel.identityKey, hello)
      } catch {
        this.dropTunnel(tunnel, 'HANDSHAKE_FAILED', true)
        return
      }
      if (this.tunnels.pendingTunnels.get(tunnel.tunnelKey) !== tunnel) return
      if (!allowed) throw new HubError('NOT_PAIRED', 'The phone is not paired.')

      tunnel.binaryRpc = hello.features?.includes(BINARY_RPC_FEATURE) === true
      const replyHello: HandshakeHello = {
        ...(this.options.name === undefined ? {} : { name: this.options.name }),
        ...(tunnel.binaryRpc ? { features: [BINARY_RPC_FEATURE] } : {}),
      }
      const reply = tunnel.noise.writeHandshake(encodeHandshakeHello(replyHello))

      // Only a device that proved its static private key may occupy a ready slot.
      // Insert the replacement before evicting older tunnels (across all channels) so
      // ready-count observers never see a transient 0 during same-device replacement,
      // and gate sendTail behind handshake step-2 delivery so concurrent replies never
      // write ciphertext ahead of an async sendHandshake(). Keep handshakeTimer armed
      // across `await hsSent` so a stalled async carrier cannot permanently leak a slot.
      const replacing = [...this.tunnels.readyTunnels.values()].filter(
        existing => existing.deviceId === tunnel.deviceId && existing.tunnelKey !== tunnel.tunnelKey,
      )
      const replacedChannelId = replacing[0]?.channelId
      this.tunnels.pendingTunnels.delete(tunnel.tunnelKey)
      this.tunnels.releaseReadySlot(tunnel)
      tunnel.stage = 'ready'
      this.tunnels.readyTunnels.set(tunnel.tunnelKey, tunnel)

      let hsSent: Promise<void>
      try {
        hsSent = Promise.resolve(tunnel.carrier.sendHandshake(2, reply))
      } catch (err) {
        hsSent = Promise.reject(err)
      }
      tunnel.sendTail = hsSent.catch(() => undefined)

      await hsSent
      if (this.tunnels.readyTunnels.get(tunnel.tunnelKey) !== tunnel) return
      if (tunnel.handshakeTimer !== undefined) {
        clearTimeout(tunnel.handshakeTimer)
        tunnel.handshakeTimer = undefined
      }
      // Notify ready count only after step 2 leaves the wire so failed handshakes never
      // emit a spurious 0 -> 1 -> 0 observer flap, while still firing before replacing
      // eviction so same-device replacement never dips to 0.
      tunnel.readyNotified = true
      this.tunnels.notifyReadyCount()
      for (const existing of replacing) {
        this.dropTunnel(existing, 'CONNECTION_REPLACED', true)
      }
      try {
        this.options.onDeviceConnected?.({
          deviceId: tunnel.deviceId,
          channelId: tunnel.channelId,
          ...(replacedChannelId !== undefined ? { replacedChannelId } : {}),
        })
      } catch {}
    } catch (error) {
      this.dropTunnel(tunnel, error instanceof HubError ? error.code : 'HANDSHAKE_FAILED', true)
    }
  }

  private handleCiphertext(tunnel: HostTunnel, ciphertext: Uint8Array): void {
    if (this.tunnels.readyTunnels.get(tunnel.tunnelKey) !== tunnel || tunnel.stage !== 'ready') {
      this.dropTunnel(tunnel, 'INVALID_MESSAGE', true)
      return
    }
    try {
      const plain = tunnel.incoming.decode(tunnel.noise.decrypt(ciphertext))
      if (plain === undefined) return
      const { message, binary } = decodeMessageWithBinary(plain)
      void this.tunnels.serve(tunnel, message, binary)
    } catch {
      this.dropTunnel(tunnel, 'INVALID_MESSAGE', true)
    }
  }

  private dropTunnel(tunnel: HostTunnel, code: string | undefined, notifyCarrier: boolean): void {
    const wasPending = this.tunnels.pendingTunnels.get(tunnel.tunnelKey) === tunnel
    const wasReady = this.tunnels.readyTunnels.get(tunnel.tunnelKey) === tunnel
    if (!wasPending && !wasReady) return
    if (tunnel.handshakeTimer !== undefined) {
      clearTimeout(tunnel.handshakeTimer)
      tunnel.handshakeTimer = undefined
    }
    this.tunnels.releaseReadySlot(tunnel)
    const wasNotifiedReady = wasReady && tunnel.readyNotified === true
    if (wasPending) this.tunnels.pendingTunnels.delete(tunnel.tunnelKey)
    if (wasReady) this.tunnels.readyTunnels.delete(tunnel.tunnelKey)
    if (wasNotifiedReady) this.tunnels.notifyReadyCount()
    for (const controller of tunnel.calls.values()) controller.abort(new Error('The phone link closed.'))
    tunnel.calls.clear()
    tunnel.noise.destroy()
    tunnel.incoming.reset()
    tunnel.outgoing.reset()
    if (notifyCarrier) {
      try { tunnel.carrier.close(code, code) } catch {}
    }
  }
}
