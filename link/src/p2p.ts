export const P2P_WEBRTC_FEATURE = 'p2p-webrtc'
export const P2P_DATA_CHANNEL_LABEL = 'dsbot-link'

// Public STUN-only servers used only when the user explicitly opts into P2P upgrade.
// TURN servers and credentials are intentionally excluded by policy.
export const DEFAULT_P2P_STUN_SERVERS: readonly string[] = [
  'stun:stun.cloudflare.com:3478',
  'stun:stun.l.google.com:19302',
]

export const P2P_MAX_STUN_SERVERS = 4
export const P2P_MAX_SDP_BYTES = 32 * 1024
export const P2P_MAX_CANDIDATE_BYTES = 1024
export const P2P_MAX_CANDIDATES_PER_UPGRADE = 64
export const P2P_CHUNK_BYTES = 16 * 1024
export const P2P_MAX_FRAME_BYTES = 65_535 + 16
export const P2P_BUFFERED_HIGH_WATER = 512 * 1024
export const P2P_BUFFERED_LOW_WATER = 128 * 1024
export const P2P_BACKPRESSURE_TIMEOUT_MS = 10_000
export const P2P_UPGRADE_TIMEOUT_MS = 15_000
export const P2P_KEEPALIVE_INTERVAL_MS = 10_000
export const P2P_KEEPALIVE_TIMEOUT_MS = 15_000

export const P2P_FRAME_HANDSHAKE_1 = 0x01
export const P2P_FRAME_HANDSHAKE_2 = 0x02
export const P2P_FRAME_DATA_SINGLE = 0x03
export const P2P_FRAME_DATA_MORE = 0x04
export const P2P_FRAME_DATA_LAST = 0x05
export const P2P_FRAME_PING = 0x06
export const P2P_FRAME_PONG = 0x07
export const P2P_FRAME_CLOSE = 0x08

export type TransportPath = 'relay' | 'p2p'

export type P2pUpgradeState =
  | 'idle'
  | 'disabled'
  | 'unsupported'
  | 'signaling'
  | 'connecting'
  | 'authenticating'
  | 'active'
  | 'fallback'

export interface P2pIceServer {
  urls: string
}

export interface P2pSessionDescription {
  type: 'offer' | 'answer'
  sdp: string
}

export interface P2pIceCandidate {
  candidate: string
  sdpMid?: string | null
  sdpMLineIndex?: number | null
}

export interface P2pDataChannel {
  readonly label: string
  readonly ordered?: boolean
  readonly readyState: 'connecting' | 'open' | 'closing' | 'closed'
  readonly bufferedAmount: number
  bufferedAmountLowThreshold?: number
  onopen: (() => void) | null
  onclose: (() => void) | null
  onerror: ((error?: unknown) => void) | null
  onmessage: ((data: Uint8Array) => void) | null
  onbufferedamountlow?: (() => void) | null
  send(data: Uint8Array): void
  close(): void
}

export interface P2pPeerConnection {
  readonly connectionState: string
  readonly iceConnectionState: string
  readonly localDescription?: P2pSessionDescription | null
  onicecandidate: ((candidate: P2pIceCandidate | null) => void) | null
  ondatachannel: ((channel: P2pDataChannel) => void) | null
  onconnectionstatechange: (() => void) | null
  oniceconnectionstatechange: (() => void) | null
  createDataChannel(label: string, init: { ordered: true }): P2pDataChannel
  createOffer(): Promise<P2pSessionDescription>
  createAnswer(): Promise<P2pSessionDescription>
  setLocalDescription(desc: P2pSessionDescription): Promise<void>
  setRemoteDescription(desc: P2pSessionDescription): Promise<void>
  addIceCandidate(candidate: P2pIceCandidate | null): Promise<void>
  close(): void | Promise<void>
}

export interface P2pWebRtcRuntime {
  createPeerConnection(config: { iceServers: P2pIceServer[] }): P2pPeerConnection
}

export type P2pSignalPayload =
  | { upgradeId: string; kind: 'offer'; sdp: string }
  | { upgradeId: string; kind: 'answer'; sdp: string }
  | { upgradeId: string; kind: 'ice'; candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null; endOfCandidates?: boolean }
  | { upgradeId: string; kind: 'reject'; code: string; message?: string }
  | { upgradeId: string; kind: 'close'; reason?: string }

const STUN_URL_RE = /^stun:(?:(?<host>[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*)|\[(?<ipv6>[0-9a-f:]+)\])(?::(?<port>\d{1,5}))?$/i
const UPGRADE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const CODE_RE = /^[A-Za-z0-9_.-]{1,64}$/
const textEncoder = new TextEncoder()

function hasControlChars(text: string, allowLineBreaks = false): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (allowLineBreaks && (code === 0x0a || code === 0x0d)) continue
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

/** Validates a single STUN-only URI (rejects turn:, turns:, credentials, query/path/fragment). */
export function normalizeStunServerUrl(raw: unknown): string {
  const trimmed = String(raw ?? '').trim()
  if (trimmed.length === 0 || trimmed.length > 256 || hasControlChars(trimmed)) {
    throw new Error('STUN server address is invalid')
  }
  const match = STUN_URL_RE.exec(trimmed)
  if (match === null || match.groups === undefined) {
    throw new Error('Only stun: server addresses without credentials are allowed')
  }
  const portText = match.groups.port
  if (portText !== undefined) {
    const port = Number(portText)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('STUN server port must be between 1 and 65535')
    }
  }
  const host = match.groups.host !== undefined
    ? match.groups.host.toLowerCase()
    : `[${match.groups.ipv6!.toLowerCase()}]`
  return portText === undefined ? `stun:${host}` : `stun:${host}:${Number(portText)}`
}

/** Validates and deduplicates up to P2P_MAX_STUN_SERVERS STUN-only URIs. */
export function normalizeStunServers(raw: unknown, fallback: readonly string[] = DEFAULT_P2P_STUN_SERVERS): string[] {
  if (raw === undefined || raw === null) return [...fallback]
  let items: unknown[]
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed === '') return []
    items = trimmed.split(/[\s,]+/).filter(Boolean)
  } else if (Array.isArray(raw)) {
    items = raw
  } else {
    throw new Error('STUN servers must be a list of stun: addresses')
  }
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of items) {
    const normalized = normalizeStunServerUrl(item)
    if (seen.has(normalized)) continue
    seen.add(normalized)
    out.push(normalized)
    if (out.length > P2P_MAX_STUN_SERVERS) {
      throw new Error(`At most ${P2P_MAX_STUN_SERVERS} STUN servers are allowed`)
    }
  }
  return out
}

export function buildIceServers(stunServers?: readonly string[]): P2pIceServer[] {
  const list = stunServers === undefined ? [...DEFAULT_P2P_STUN_SERVERS] : normalizeStunServers(stunServers)
  return list.map(urls => ({ urls }))
}

/**
 * Cryptographically binds a P2P DataChannel Noise IK handshake to the active
 * Relay session, the current upgrade attempt, and both paired device IDs.
 */
export function createP2pNoisePrologue(
  connectionId: string,
  upgradeId: string,
  hostDeviceId: string,
  clientDeviceId: string,
): Uint8Array {
  for (const [name, value] of Object.entries({ connectionId, upgradeId, hostDeviceId, clientDeviceId })) {
    if (value.length === 0 || value.includes('\0')) {
      throw new TypeError(`${name} is not safe for a P2P Noise prologue`)
    }
  }
  return textEncoder.encode(
    `DS-BOT-P2P\0v=1\0connection=${connectionId}\0upgrade=${upgradeId}\0host=${hostDeviceId}\0client=${clientDeviceId}`,
  )
}

export function parseP2pSignal(payload: unknown): P2pSignalPayload {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new Error('P2P signal payload is invalid.')
  }
  const obj = payload as Record<string, unknown>
  const upgradeId = obj.upgradeId
  const kind = obj.kind
  if (typeof upgradeId !== 'string' || !UPGRADE_ID_RE.test(upgradeId)) {
    throw new Error('P2P signal upgradeId is invalid.')
  }
  if (kind === 'offer' || kind === 'answer') {
    const sdp = obj.sdp
    if (typeof sdp !== 'string' || sdp.length === 0 || textEncoder.encode(sdp).byteLength > P2P_MAX_SDP_BYTES || hasControlChars(sdp, true)) {
      throw new Error('P2P signal SDP is invalid.')
    }
    return { upgradeId, kind, sdp }
  }
  if (kind === 'ice') {
    const endOfCandidates = obj.endOfCandidates === true
    const candidate = obj.candidate
    if (typeof candidate !== 'string' || textEncoder.encode(candidate).byteLength > P2P_MAX_CANDIDATE_BYTES || hasControlChars(candidate)) {
      throw new Error('P2P signal ICE candidate is invalid.')
    }
    if (!endOfCandidates && candidate.length > 0 && !candidate.startsWith('candidate:')) {
      throw new Error('P2P signal ICE candidate format is invalid.')
    }
    const sdpMid = obj.sdpMid
    if (sdpMid !== undefined && sdpMid !== null && (typeof sdpMid !== 'string' || sdpMid.length > 32 || hasControlChars(sdpMid))) {
      throw new Error('P2P signal sdpMid is invalid.')
    }
    const sdpMLineIndex = obj.sdpMLineIndex
    if (sdpMLineIndex !== undefined && sdpMLineIndex !== null && (typeof sdpMLineIndex !== 'number' || !Number.isSafeInteger(sdpMLineIndex) || sdpMLineIndex < 0 || sdpMLineIndex > 64)) {
      throw new Error('P2P signal sdpMLineIndex is invalid.')
    }
    return {
      upgradeId,
      kind: 'ice',
      candidate,
      ...(sdpMid !== undefined ? { sdpMid } : {}),
      ...(sdpMLineIndex !== undefined ? { sdpMLineIndex } : {}),
      ...(endOfCandidates ? { endOfCandidates: true } : {}),
    }
  }
  if (kind === 'reject') {
    const code = obj.code
    if (typeof code !== 'string' || !CODE_RE.test(code)) {
      throw new Error('P2P signal reject code is invalid.')
    }
    const message = typeof obj.message === 'string' && !hasControlChars(obj.message) ? obj.message.slice(0, 128) : undefined
    return { upgradeId, kind: 'reject', code, ...(message !== undefined ? { message } : {}) }
  }
  if (kind === 'close') {
    const reason = typeof obj.reason === 'string' && !hasControlChars(obj.reason) ? obj.reason.slice(0, 128) : undefined
    return { upgradeId, kind: 'close', ...(reason !== undefined ? { reason } : {}) }
  }
  throw new Error('P2P signal kind is invalid.')
}

/** Wraps one typed wire frame for the ordered reliable DataChannel. */
export function encodeP2pControlFrame(type: number, payload: Uint8Array = new Uint8Array(0)): Uint8Array {
  const out = new Uint8Array(1 + payload.byteLength)
  out[0] = type
  out.set(payload, 1)
  return out
}

/** Splits one Noise ciphertext into <= P2P_CHUNK_BYTES frames for SCTP compatibility. */
export function encodeP2pDataFrames(ciphertext: Uint8Array, chunkBytes = P2P_CHUNK_BYTES): Uint8Array[] {
  if (ciphertext.byteLength === 0 || ciphertext.byteLength > P2P_MAX_FRAME_BYTES) {
    throw new Error('P2P ciphertext exceeds frame bounds.')
  }
  if (ciphertext.byteLength <= chunkBytes) {
    return [encodeP2pControlFrame(P2P_FRAME_DATA_SINGLE, ciphertext)]
  }
  const frames: Uint8Array[] = []
  for (let offset = 0; offset < ciphertext.byteLength; offset += chunkBytes) {
    const end = Math.min(ciphertext.byteLength, offset + chunkBytes)
    const isLast = end >= ciphertext.byteLength
    const slice = ciphertext.subarray(offset, end)
    frames.push(encodeP2pControlFrame(isLast ? P2P_FRAME_DATA_LAST : P2P_FRAME_DATA_MORE, slice))
  }
  return frames
}

/** Reassembles ordered multi-chunk Noise ciphertexts on a reliable DataChannel with strict size bounds. */
export class P2pDataReassembler {
  private chunks: Uint8Array[] = []
  private totalBytes = 0

  push(frameType: number, payload: Uint8Array): Uint8Array | undefined {
    if (frameType === P2P_FRAME_DATA_SINGLE) {
      if (this.chunks.length > 0 || payload.byteLength === 0 || payload.byteLength > P2P_MAX_FRAME_BYTES) {
        this.reset()
        throw new Error('P2P single data frame is invalid.')
      }
      return payload
    }
    if (frameType === P2P_FRAME_DATA_MORE || frameType === P2P_FRAME_DATA_LAST) {
      if (payload.byteLength === 0 || (frameType === P2P_FRAME_DATA_LAST && this.chunks.length === 0)) {
        this.reset()
        throw new Error('P2P data chunk sequence is invalid.')
      }
      const nextTotal = this.totalBytes + payload.byteLength
      if (nextTotal > P2P_MAX_FRAME_BYTES) {
        this.reset()
        throw new Error('P2P reassembled frame exceeds limit.')
      }
      this.chunks.push(Uint8Array.from(payload))
      this.totalBytes = nextTotal
      if (frameType === P2P_FRAME_DATA_MORE) return undefined
      const out = new Uint8Array(this.totalBytes)
      let offset = 0
      for (const part of this.chunks) {
        out.set(part, offset)
        offset += part.byteLength
      }
      this.reset()
      return out
    }
    this.reset()
    throw new Error('Unknown P2P data frame type.')
  }

  reset(): void {
    this.chunks = []
    this.totalBytes = 0
  }
}

export function encodePingNonce(nonce: number): Uint8Array {
  const buf = new Uint8Array(8)
  const view = new DataView(buf.buffer)
  view.setFloat64(0, nonce)
  return buf
}

/** Bounds outbound DataChannel buffering without reordering frames. Call from serialized sends. */
export async function waitForDataChannelCapacity(
  dc: P2pDataChannel,
  timeoutMs = P2P_BACKPRESSURE_TIMEOUT_MS,
  highWater = P2P_BUFFERED_HIGH_WATER,
  lowWater = P2P_BUFFERED_LOW_WATER,
): Promise<void> {
  if (dc.readyState !== 'open') throw new Error('P2P data channel is not open')
  if ((dc.bufferedAmount ?? 0) <= highWater) return
  try { dc.bufferedAmountLowThreshold = Math.min(lowWater, highWater) } catch {}
  const started = Date.now()
  let waitMs = 15
  while ((dc.bufferedAmount ?? 0) > highWater) {
    const elapsed = Date.now() - started
    if (dc.readyState !== 'open' || elapsed >= timeoutMs) {
      throw new Error('P2P data channel backpressure timed out or closed')
    }
    const remaining = Math.max(1, timeoutMs - elapsed)
    const stepMs = Math.min(waitMs, remaining)
    await new Promise<void>(resolve => {
      let settled = false
      const prevLow = dc.onbufferedamountlow
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (dc.onbufferedamountlow === onLow) dc.onbufferedamountlow = prevLow ?? null
        resolve()
      }
      const onLow = () => {
        prevLow?.()
        done()
      }
      const timer = setTimeout(done, stepMs)
      ;(timer as { unref?: () => void }).unref?.()
      dc.onbufferedamountlow = onLow
    })
    waitMs = Math.min(waitMs * 2, 100)
  }
  if (dc.readyState !== 'open') throw new Error('P2P data channel closed while draining')
}

/** Fixed-capacity FIFO ID set to prevent duplicate RPC execution or duplicate event delivery. */
export class BoundedIdSet {
  private readonly maxSize: number
  private readonly ids = new Set<string>()

  constructor(maxSize = 512) {
    this.maxSize = maxSize
  }

  has(id: string): boolean {
    return this.ids.has(id)
  }

  add(id: string): boolean {
    if (this.ids.has(id)) return false
    if (this.ids.size >= this.maxSize) {
      const oldest = this.ids.values().next().value
      if (oldest !== undefined) this.ids.delete(oldest)
    }
    this.ids.add(id)
    return true
  }

  clear(): void {
    this.ids.clear()
  }
}

/** Quick check for whether a decrypted plaintext envelope is a JSON `p2p.signal` frame (never DSBB binary). */
export function isLikelyJsonRemoteMessage(data: Uint8Array): boolean {
  return data.byteLength > 0 && data[0] === 0x7b // '{'
}
