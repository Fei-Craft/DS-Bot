// Node-only WebRTC runtime loader backed by pure-TypeScript `werift`.
// Never imported by `link/src/index.ts` so React Native and browsers stay Node-free.
import type {
  P2pDataChannel,
  P2pIceCandidate,
  P2pIceServer,
  P2pPeerConnection,
  P2pSessionDescription,
  P2pWebRtcRuntime,
} from './p2p.ts'

interface WeriftModule {
  RTCPeerConnection: new (config?: {
    iceServers?: { urls: string }[]
    iceUseDefaultStunServer?: boolean
    iceGatheringCompletion?: 'blocking' | 'standard'
  }) => WeriftPeerConnection
}

interface WeriftDataChannel {
  readonly label: string
  readonly ordered: boolean
  readonly readyState: 'connecting' | 'open' | 'closing' | 'closed'
  readonly bufferedAmount: number
  bufferedAmountLowThreshold: number
  binaryType: string
  onopen?: (() => void) | null
  onclose?: (() => void) | null
  onerror?: ((event: unknown) => void) | null
  onmessage?: ((event: { data: unknown }) => void) | null
  onbufferedamountlow?: (() => void) | null
  stateChanged?: { subscribe: (cb: (state: string) => void) => unknown }
  onMessage?: { subscribe: (cb: (data: string | Buffer) => void) => unknown }
  send(data: Buffer | string): void
  close(): void
}

interface WeriftPeerConnection {
  readonly connectionState: string
  readonly iceConnectionState: string
  readonly localDescription?: { type: string; sdp: string } | null
  onicecandidate: ((event: { candidate?: { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null } | null }) => void) | null
  ondatachannel: ((event: { channel: WeriftDataChannel }) => void) | null
  onconnectionstatechange: (() => void) | null
  oniceconnectionstatechange: (() => void) | null
  createDataChannel(label: string, init?: { ordered?: boolean }): WeriftDataChannel
  createOffer(): Promise<{ type: string; sdp: string }>
  createAnswer(): Promise<{ type: string; sdp: string }>
  setLocalDescription(desc: { type: string; sdp: string }): Promise<unknown>
  setRemoteDescription(desc: { type: string; sdp: string }): Promise<unknown>
  addIceCandidate(candidate: { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null } | null): Promise<void>
  close(): Promise<void>
}

function toBytes(raw: unknown): Uint8Array | undefined {
  if (raw instanceof Uint8Array) return raw
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw)
  if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
  return undefined
}

function wrapDataChannel(raw: WeriftDataChannel): P2pDataChannel {
  const wrapper: P2pDataChannel = {
    get label() { return raw.label },
    get ordered() { return raw.ordered },
    get readyState() { return raw.readyState },
    get bufferedAmount() { return raw.bufferedAmount },
    get bufferedAmountLowThreshold() { return raw.bufferedAmountLowThreshold },
    set bufferedAmountLowThreshold(value: number) { raw.bufferedAmountLowThreshold = value },
    onopen: null,
    onclose: null,
    onerror: null,
    onmessage: null,
    onbufferedamountlow: null,
    send(data: Uint8Array) {
      raw.send(Buffer.from(data.buffer, data.byteOffset, data.byteLength))
    },
    close() {
      raw.onopen = null
      raw.onclose = null
      raw.onerror = null
      raw.onbufferedamountlow = null
      raw.onmessage = null
      try { raw.close() } catch {}
    },
  }
  raw.onopen = () => { wrapper.onopen?.() }
  raw.onclose = () => { wrapper.onclose?.() }
  raw.onerror = (event) => { wrapper.onerror?.(event) }
  raw.onbufferedamountlow = () => { wrapper.onbufferedamountlow?.() }
  raw.onmessage = (event) => {
    const bytes = toBytes(event.data)
    if (bytes !== undefined) wrapper.onmessage?.(bytes)
  }
  return wrapper
}

function wrapPeerConnection(raw: WeriftPeerConnection): P2pPeerConnection {
  const wrapper: P2pPeerConnection = {
    get connectionState() { return raw.connectionState },
    get iceConnectionState() { return raw.iceConnectionState },
    get localDescription(): P2pSessionDescription | null {
      const ld = raw.localDescription
      if (!ld || (ld.type !== 'offer' && ld.type !== 'answer') || typeof ld.sdp !== 'string') return null
      return { type: ld.type, sdp: ld.sdp }
    },
    onicecandidate: null,
    ondatachannel: null,
    onconnectionstatechange: null,
    oniceconnectionstatechange: null,
    createDataChannel(label: string, init: { ordered: true }) {
      return wrapDataChannel(raw.createDataChannel(label, { ordered: init.ordered }))
    },
    async createOffer(): Promise<P2pSessionDescription> {
      const desc = await raw.createOffer()
      return { type: 'offer', sdp: desc.sdp }
    },
    async createAnswer(): Promise<P2pSessionDescription> {
      const desc = await raw.createAnswer()
      return { type: 'answer', sdp: desc.sdp }
    },
    async setLocalDescription(desc: P2pSessionDescription): Promise<void> {
      await raw.setLocalDescription(desc)
    },
    async setRemoteDescription(desc: P2pSessionDescription): Promise<void> {
      await raw.setRemoteDescription(desc)
    },
    async addIceCandidate(candidate: P2pIceCandidate | null): Promise<void> {
      if (candidate === null) {
        await raw.addIceCandidate(null)
        return
      }
      await raw.addIceCandidate({
        candidate: candidate.candidate,
        sdpMid: candidate.sdpMid ?? undefined,
        sdpMLineIndex: candidate.sdpMLineIndex ?? undefined,
      })
    },
    close() {
      raw.onicecandidate = null
      raw.ondatachannel = null
      raw.onconnectionstatechange = null
      raw.oniceconnectionstatechange = null
      return raw.close().catch(() => undefined)
    },
  }
  raw.onicecandidate = (event) => {
    const c = event?.candidate
    if (!c || typeof c.candidate !== 'string' || c.candidate.length === 0) {
      wrapper.onicecandidate?.(null)
      return
    }
    wrapper.onicecandidate?.({
      candidate: c.candidate,
      sdpMid: c.sdpMid ?? null,
      sdpMLineIndex: c.sdpMLineIndex ?? null,
    })
  }
  raw.ondatachannel = (event) => {
    if (event?.channel) wrapper.ondatachannel?.(wrapDataChannel(event.channel))
  }
  raw.onconnectionstatechange = () => { wrapper.onconnectionstatechange?.() }
  raw.oniceconnectionstatechange = () => { wrapper.oniceconnectionstatechange?.() }
  return wrapper
}

let cachedPromise: Promise<P2pWebRtcRuntime | null> | null = null

/**
 * Dynamically loads the optional `werift` WebRTC runtime on Node hosts.
 * Returns null when the dependency is absent so hosts degrade cleanly to Relay.
 */
export function loadNodeWebRtcRuntime(): Promise<P2pWebRtcRuntime | null> {
  if (cachedPromise !== null) return cachedPromise
  cachedPromise = (async () => {
    try {
      const specifier = 'werift'
      const mod = await import(specifier) as Partial<WeriftModule>
      if (typeof mod.RTCPeerConnection !== 'function') return null
      const PeerCtor = mod.RTCPeerConnection
      return {
        createPeerConnection(config: { iceServers: P2pIceServer[] }): P2pPeerConnection {
          const pc = new PeerCtor({
            iceServers: config.iceServers.map(s => ({ urls: s.urls })),
            // Never secretly contact a hard-coded third-party STUN server when the user
            // configured custom or empty STUN servers; use W3C standard Trickle ICE.
            iceUseDefaultStunServer: false,
            iceGatheringCompletion: 'standard',
          })
          return wrapPeerConnection(pc)
        },
      } satisfies P2pWebRtcRuntime
    } catch {
      return null
    }
  })()
  return cachedPromise
}

export async function isNodeWebRtcAvailable(): Promise<boolean> {
  return (await loadNodeWebRtcRuntime()) !== null
}
