import { NativeModules, Platform } from 'react-native'
import type {
  P2pDataChannel,
  P2pIceCandidate,
  P2pIceServer,
  P2pPeerConnection,
  P2pSessionDescription,
  P2pWebRtcRuntime,
} from '../../link/src/index.ts'

interface RnDataChannel {
  readonly label: string
  readonly ordered?: boolean
  readonly readyState: 'connecting' | 'open' | 'closing' | 'closed'
  readonly bufferedAmount: number
  bufferedAmountLowThreshold: number
  addEventListener(type: string, listener: (event: any) => void): void
  removeEventListener(type: string, listener: (event: any) => void): void
  send(data: Uint8Array): void
  close(): void
}

interface RnPeerConnection {
  readonly connectionState: string
  readonly iceConnectionState: string
  readonly localDescription?: { type?: string | null; sdp?: string } | null
  addEventListener(type: string, listener: (event: any) => void): void
  removeEventListener(type: string, listener: (event: any) => void): void
  createDataChannel(label: string, init?: { ordered?: boolean }): RnDataChannel
  createOffer(): Promise<{ type: string; sdp: string }>
  createAnswer(): Promise<{ type: string; sdp: string }>
  setLocalDescription(desc: { type: string; sdp: string }): Promise<void>
  setRemoteDescription(desc: { type: string; sdp: string }): Promise<void>
  addIceCandidate(candidate: { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null }): Promise<void>
  close(): void
}

interface RnWebRtcModule {
  RTCPeerConnection: new (config?: { iceServers?: { urls: string }[] }) => RnPeerConnection
}

function toBytes(raw: unknown): Uint8Array | undefined {
  if (raw instanceof Uint8Array) return raw
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw)
  if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
  return undefined
}

function wrapDataChannel(raw: RnDataChannel): P2pDataChannel {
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
      raw.send(data)
    },
    close() {
      raw.removeEventListener('open', onOpen)
      raw.removeEventListener('close', onClose)
      raw.removeEventListener('error', onError)
      raw.removeEventListener('message', onMessage)
      raw.removeEventListener('bufferedamountlow', onBufferedAmountLow)
      try { raw.close() } catch {}
    },
  }
  const onOpen = () => { wrapper.onopen?.() }
  const onClose = () => { wrapper.onclose?.() }
  const onError = (event: unknown) => { wrapper.onerror?.(event) }
  const onBufferedAmountLow = () => { wrapper.onbufferedamountlow?.() }
  const onMessage = (event: { data?: unknown }) => {
    const bytes = toBytes(event?.data)
    if (bytes !== undefined) wrapper.onmessage?.(bytes)
  }
  raw.addEventListener('open', onOpen)
  raw.addEventListener('close', onClose)
  raw.addEventListener('error', onError)
  raw.addEventListener('message', onMessage)
  raw.addEventListener('bufferedamountlow', onBufferedAmountLow)
  return wrapper
}

function wrapPeerConnection(raw: RnPeerConnection): P2pPeerConnection {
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
      if (candidate === null || candidate.candidate === '') return
      // react-native-webrtc requires at least one of sdpMid or sdpMLineIndex.
      const hasMid = candidate.sdpMid !== undefined && candidate.sdpMid !== null
      const hasIdx = candidate.sdpMLineIndex !== undefined && candidate.sdpMLineIndex !== null
      await raw.addIceCandidate({
        candidate: candidate.candidate,
        sdpMid: candidate.sdpMid ?? null,
        sdpMLineIndex: hasIdx ? candidate.sdpMLineIndex : (hasMid ? null : 0),
      })
    },
    close() {
      raw.removeEventListener('icecandidate', onIceCandidate)
      raw.removeEventListener('datachannel', onDataChannel)
      raw.removeEventListener('connectionstatechange', onConnectionStateChange)
      raw.removeEventListener('iceconnectionstatechange', onIceConnectionStateChange)
      try { raw.close() } catch {}
    },
  }
  const onIceCandidate = (event: { candidate?: { candidate?: string; sdpMid?: string | null; sdpMLineIndex?: number | null } | null }) => {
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
  const onDataChannel = (event: { channel?: RnDataChannel }) => {
    if (event?.channel) wrapper.ondatachannel?.(wrapDataChannel(event.channel))
  }
  const onConnectionStateChange = () => { wrapper.onconnectionstatechange?.() }
  const onIceConnectionStateChange = () => { wrapper.oniceconnectionstatechange?.() }
  raw.addEventListener('icecandidate', onIceCandidate)
  raw.addEventListener('datachannel', onDataChannel)
  raw.addEventListener('connectionstatechange', onConnectionStateChange)
  raw.addEventListener('iceconnectionstatechange', onIceConnectionStateChange)
  return wrapper
}

let cachedRuntime: P2pWebRtcRuntime | null | undefined

/**
 * Loads the Android native `react-native-webrtc` runtime lazily.
 * Degrades cleanly to null when running outside Android or when the native module
 * is not linked into the binary.
 */
export function loadAndroidWebRtcRuntime(): P2pWebRtcRuntime | null {
  if (Platform.OS !== 'android') return null
  if (cachedRuntime !== undefined) return cachedRuntime
  try {
    if (!NativeModules || NativeModules.WebRTCModule == null) {
      cachedRuntime = null
      return null
    }
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('react-native-webrtc') as Partial<RnWebRtcModule>
    if (typeof mod?.RTCPeerConnection !== 'function') {
      cachedRuntime = null
      return null
    }
    const PeerCtor = mod.RTCPeerConnection
    cachedRuntime = {
      createPeerConnection(config: { iceServers: P2pIceServer[] }): P2pPeerConnection {
        const pc = new PeerCtor({
          iceServers: config.iceServers.map(s => ({ urls: s.urls })),
        })
        return wrapPeerConnection(pc)
      },
    }
    return cachedRuntime
  } catch {
    cachedRuntime = null
    return null
  }
}

export function isAndroidWebRtcAvailable(): boolean {
  return loadAndroidWebRtcRuntime() !== null
}
