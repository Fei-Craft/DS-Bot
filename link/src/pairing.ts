import {
  CHANNEL_DRIVER_RE,
  CHANNEL_ID_RE,
  isChannelNetworkScope,
  sanitizeChannelDialSpec,
  validateWsChannelUrl,
  type ChannelDialSpec,
  type ChannelNetworkScope,
} from './channels.ts'
import { deviceIdFor, dshDeviceIdFor, fromBase64Url, randomToken, toBase64Url } from './keys.ts'

export const BINARY_RPC_FEATURE = 'binary-rpc'

/** What each side tells the other inside the encrypted handshake. */
export interface HandshakeHello {
  name?: string
  pairingCode?: string
  features?: string[]
}

export interface PushSubscription {
  kind: 'unifiedpush'
  endpoint: string
  updatedAt: number
}

export interface PairedDevice {
  deviceId: string
  identityKey: string
  name: string
  pairedAt: number
  kind?: 'phone' | 'browser'
  push?: PushSubscription
}

/** Compact channel entry carried in `v=2` pairing URIs (`ch=<base64url>`). */
export interface PairingChannelHint {
  id: string
  type?: string
  label?: string
  driver: string
  scope: ChannelNetworkScope
  dial: ChannelDialSpec
  priority?: number
}

export type PairingProtocol = 'link' | 'dsh-remote'

/** What the computer's pairing QR code carries to the phone. */
export interface PairingOffer {
  device?: 'browser'
  protocol?: 'dsh-remote'
  server: string
  /** Up to 2 optional compact fallback `ws:`/`wss:` URLs (`v=1` extension; never emitted for browser offers). */
  alt?: string[]
  /** Compact channel descriptors for `v=2` offers (e.g. non-WS channels). */
  channels?: PairingChannelHint[]
  hostDeviceId: string
  hostKey: string
  code: string
  name: string
}

const MAX_NAME = 64
const MAX_CODE = 128
const MAX_PAIRING_URI_CHARS = 420
const MAX_PAIRING_ALT_URLS = 2
const MAX_V2_CHANNELS = 6
const MAX_V2_CH_JSON_BYTES = 2048
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/
const PAIRING_SCHEME = 'dsbot:'
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

function isAllowedDshServer(server: string): boolean {
  let parsed: URL
  try { parsed = new URL(server) } catch { return false }
  if (parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') return false
  if (parsed.protocol === 'https:') return parsed.host.length > 0
  if (parsed.protocol === 'http:') return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
  return false
}

export function encodeHandshakeHello(hello: HandshakeHello): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(checkHello(hello)))
}

export function decodeHandshakeHello(data: Uint8Array): HandshakeHello {
  if (data.byteLength === 0) return {}
  return checkHello(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)))
}

function checkHello(value: unknown): HandshakeHello {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('The handshake hello is invalid.')
  const { name, pairingCode, features } = value as Record<string, unknown>
  const hello: HandshakeHello = {}
  if (name !== undefined) {
    if (typeof name !== 'string' || name.length > MAX_NAME) throw new Error('The device name is invalid.')
    hello.name = name
  }
  if (pairingCode !== undefined) {
    if (typeof pairingCode !== 'string' || pairingCode.length === 0 || pairingCode.length > MAX_CODE) {
      throw new Error('The pairing code is invalid.')
    }
    hello.pairingCode = pairingCode
  }
  if (features !== undefined) {
    if (!Array.isArray(features) || features.length > 16 || !features.every(item => typeof item === 'string' && item.length > 0 && item.length <= 32)) {
      throw new Error('The handshake features are invalid.')
    }
    hello.features = features
  }
  return hello
}

function sanitizePairingChannelHint(raw: unknown): PairingChannelHint | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (typeof obj.id !== 'string' || !CHANNEL_ID_RE.test(obj.id)) return null
  if (typeof obj.driver !== 'string' || !CHANNEL_DRIVER_RE.test(obj.driver)) return null
  if (!isChannelNetworkScope(obj.scope)) return null

  let type: string | undefined
  if (obj.type !== undefined) {
    if (typeof obj.type !== 'string' || obj.type.length === 0 || obj.type.length > 64
      || CONTROL_CHARS_RE.test(obj.type) || obj.type.trim() !== obj.type) {
      return null
    }
    type = obj.type
  }
  const isPlugin = type !== undefined && type.toLowerCase().startsWith('plugin:')
  if (isPlugin && obj.scope === 'loopback') return null
  const dial = sanitizeChannelDialSpec(obj.dial, obj.driver, { allowLoopback: !isPlugin })
  if (dial === null) return null
  let label: string | undefined
  if (obj.label !== undefined) {
    if (typeof obj.label !== 'string' || CONTROL_CHARS_RE.test(obj.label)) return null
    const trimmed = obj.label.trim()
    if (trimmed.length === 0 || trimmed.length > 80) return null
    label = trimmed
  }
  let priority: number | undefined
  if (obj.priority !== undefined) {
    if (typeof obj.priority !== 'number' || !Number.isFinite(obj.priority)) return null
    priority = Math.trunc(obj.priority)
  }
  return {
    id: obj.id,
    ...(type !== undefined ? { type } : {}),
    ...(label !== undefined ? { label } : {}),
    driver: obj.driver,
    scope: obj.scope,
    dial,
    ...(priority !== undefined ? { priority } : {}),
  }
}

export function pairingUri(offer: PairingOffer): string {
  if (offer.protocol === 'dsh-remote' && offer.device === 'browser') {
    throw new Error('DSH Remote pairing does not support browser devices.')
  }
  if (offer.protocol !== 'dsh-remote' && offer.device !== 'browser' && offer.channels !== undefined && offer.channels.length > 0) {
    const cleanChannels: PairingChannelHint[] = []
    const seenIds = new Set<string>()
    for (const ch of offer.channels) {
      if (cleanChannels.length >= MAX_V2_CHANNELS) break
      const clean = sanitizePairingChannelHint(ch)
      if (clean === null || seenIds.has(clean.id)) {
        throw new Error('The pairing channel descriptor is invalid.')
      }
      seenIds.add(clean.id)
      cleanChannels.push(clean)
    }
    const encoded = new TextEncoder().encode(JSON.stringify(cleanChannels))
    if (encoded.byteLength > MAX_V2_CH_JSON_BYTES) {
      throw new Error('The pairing channel descriptors exceed the size limit.')
    }
    const query = new URLSearchParams({ v: '2' })
    if (offer.server.length > 0) {
      if (validateWsChannelUrl(offer.server) !== null) throw new Error('The pairing code names an invalid Server.')
      query.set('server', offer.server)
    }
    query.set('ch', toBase64Url(encoded))
    query.set('host', offer.hostDeviceId)
    query.set('key', offer.hostKey)
    query.set('code', offer.code)
    query.set('name', offer.name)
    return `${PAIRING_SCHEME}//pair?${query}`
  }

  const query = new URLSearchParams({
    v: '1',
    ...(offer.protocol === 'dsh-remote' ? { proto: 'dsh' } : {}),
    server: offer.server,
    host: offer.hostDeviceId,
    key: offer.hostKey,
    code: offer.code,
    name: offer.name,
  })
  if (offer.device !== undefined) query.set('device', offer.device)
  // Browser and DSH Remote offers stay single-origin and never include fallback `alt` URLs.
  if (offer.protocol !== 'dsh-remote' && offer.device !== 'browser' && offer.alt !== undefined && offer.alt.length > 0) {
    const seen = new Set<string>([offer.server])
    let added = 0
    for (const altUrl of offer.alt) {
      if (added >= MAX_PAIRING_ALT_URLS) break
      if (typeof altUrl !== 'string' || seen.has(altUrl)) continue
      if (validateWsChannelUrl(altUrl) !== null) continue
      const candidate = new URLSearchParams(query)
      candidate.append('alt', altUrl)
      if (`${PAIRING_SCHEME}//pair?${candidate}`.length > MAX_PAIRING_URI_CHARS) continue
      query.append('alt', altUrl)
      seen.add(altUrl)
      added += 1
    }
  }
  return `${PAIRING_SCHEME}//pair?${query}`
}

export function parsePairingUri(uri: string): PairingOffer {
  const url = new URL(uri)
  const version = url.searchParams.get('v')
  if (url.protocol !== PAIRING_SCHEME || url.host !== 'pair' || (version !== '1' && version !== '2')) {
    throw new Error('This is not a DS Bot pairing code.')
  }
  const field = (name: string): string => {
    const value = url.searchParams.get(name)
    if (value === null || value.length === 0) throw new Error(`The pairing code has no ${name}.`)
    return value
  }
  const proto = url.searchParams.get('proto')
  if (proto !== null && proto !== 'dsh') {
    throw new Error('The pairing code uses an unsupported protocol.')
  }
  const device = url.searchParams.get('device')
  if (device !== null && device !== 'browser') throw new Error('The pairing device is invalid.')
  const hostDeviceId = field('host')
  const hostKey = field('key')
  const code = field('code')
  const name = (url.searchParams.get('name') ?? '').slice(0, MAX_NAME)

  if (proto === 'dsh') {
    if (version !== '1') throw new Error('This is not a DS Bot pairing code.')
    if (device === 'browser') throw new Error('The pairing device is invalid.')
    const server = field('server')
    if (!isAllowedDshServer(server)) throw new Error('The pairing code names an invalid Server.')
    if (dshDeviceIdFor(hostKey) !== hostDeviceId) throw new Error('The pairing code does not match its computer.')
    return {
      protocol: 'dsh-remote',
      server: server.replace(/\/+$/, ''),
      hostDeviceId,
      hostKey,
      code,
      name,
    }
  }

  if (deviceIdFor(hostKey) !== hostDeviceId) throw new Error('The pairing code does not match its computer.')

  if (version === '2') {
    if (device === 'browser') throw new Error('The pairing device is invalid.')
    const chRaw = field('ch')
    let decodedBytes: Uint8Array
    try {
      decodedBytes = fromBase64Url(chRaw)
    } catch {
      throw new Error('The pairing code has invalid channel descriptors.')
    }
    if (decodedBytes.byteLength === 0 || decodedBytes.byteLength > MAX_V2_CH_JSON_BYTES) {
      throw new Error('The pairing code has invalid channel descriptors.')
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decodedBytes))
    } catch {
      throw new Error('The pairing code has invalid channel descriptors.')
    }
    if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > MAX_V2_CHANNELS) {
      throw new Error('The pairing code has invalid channel descriptors.')
    }
    const channels: PairingChannelHint[] = []
    const seenIds = new Set<string>()
    for (const item of parsed) {
      const clean = sanitizePairingChannelHint(item)
      if (clean === null || seenIds.has(clean.id)) {
        throw new Error('The pairing code has invalid channel descriptors.')
      }
      seenIds.add(clean.id)
      channels.push(clean)
    }
    const rawServer = url.searchParams.get('server') ?? ''
    if (rawServer.length > 0 && validateWsChannelUrl(rawServer) !== null) {
      throw new Error('The pairing code names an invalid Server.')
    }
    const firstWs = channels.find(
      (entry): entry is PairingChannelHint & { dial: { driver: 'ws-link'; url: string } } => entry.dial.driver === 'ws-link',
    )
    return {
      server: rawServer.length > 0 ? rawServer : (firstWs?.dial.url ?? ''),
      channels,
      hostDeviceId,
      hostKey,
      code,
      name,
    }
  }

  const server = field('server')
  if (validateWsChannelUrl(server) !== null) throw new Error('The pairing code names an invalid Server.')
  const offer: PairingOffer = {
    server,
    hostDeviceId,
    hostKey,
    code,
    name,
  }
  if (device === 'browser') {
    offer.device = device
  } else {
    const rawAlts = url.searchParams.getAll('alt')
    if (rawAlts.length > 0) {
      const seen = new Set<string>([server])
      const alts: string[] = []
      for (const altUrl of rawAlts) {
        if (validateWsChannelUrl(altUrl) !== null) throw new Error('The pairing code names an invalid Server.')
        if (seen.has(altUrl)) continue
        seen.add(altUrl)
        alts.push(altUrl)
        if (alts.length >= MAX_PAIRING_ALT_URLS) break
      }
      if (alts.length > 0) offer.alt = alts
    }
  }
  return offer
}

interface OpenPairing {
  code: string
  browserCode: string
  expiresAt: number
  misses: number
}

/**
 * The phones a computer trusts, and the one pairing code it may have open.
 * A code works once, ends after a time limit, and closes after a few wrong tries.
 */
export class DeviceRegistry {
  private readonly devices = new Map<string, PairedDevice>()
  private pairing?: OpenPairing
  private readonly onChange?: (devices: PairedDevice[]) => void
  private readonly now: () => number

  constructor(devices: PairedDevice[] = [], onChange?: (devices: PairedDevice[]) => void, now: () => number = Date.now) {
    for (const device of devices) {
      this.devices.set(device.deviceId, {
        ...device,
        kind: device.kind === 'browser' ? 'browser' : 'phone',
        ...(device.push !== undefined ? { push: { ...device.push } } : {}),
      })
    }
    this.onChange = onChange
    this.now = now
  }

  list(): PairedDevice[] {
    return [...this.devices.values()].map(device => ({
      ...device,
      ...(device.push !== undefined ? { push: { ...device.push } } : {}),
    }))
  }

  setPush(deviceId: string, push: PushSubscription | undefined): boolean {
    const device = this.devices.get(deviceId)
    if (device === undefined || device.kind !== 'phone') return false
    if (push === undefined) {
      if (device.push === undefined) return true
      delete device.push
    } else {
      device.push = { ...push }
    }
    this.onChange?.(this.list())
    return true
  }

  openPairing(ttlMs = 5 * 60_000): { code: string; browserCode: string; expiresAt: number } {
    this.pairing = { code: randomToken(18), browserCode: randomToken(18), expiresAt: this.now() + ttlMs, misses: 0 }
    return { code: this.pairing.code, browserCode: this.pairing.browserCode, expiresAt: this.pairing.expiresAt }
  }

  closePairing(): void { this.pairing = undefined }

  pairingOpen(): boolean {
    if (this.pairing !== undefined && this.now() >= this.pairing.expiresAt) this.pairing = undefined
    return this.pairing !== undefined
  }

  /** Whether a device may start a handshake: it is paired, or a pairing code is open. */
  admits(deviceId: string, identityKey: string): boolean {
    return this.matches(deviceId, identityKey) || this.pairingOpen()
  }

  /** The check after the handshake: a paired device, or a new one that holds the open code. */
  authorize(deviceId: string, identityKey: string, hello: HandshakeHello): boolean {
    if (this.matches(deviceId, identityKey)) return true
    if (hello.pairingCode === undefined || !this.pairingOpen()) return false
    const pairing = this.pairing!
    const kind = sameText(hello.pairingCode, pairing.browserCode) ? 'browser' : 'phone'
    if (kind === 'phone' && !sameText(hello.pairingCode, pairing.code)) {
      pairing.misses += 1
      if (pairing.misses >= 5) this.pairing = undefined
      return false
    }
    this.pairing = undefined
    // Keep pairings keyed strictly by deviceId so a phone paired over both direct/custom
    // relay (`d-...`) and official DSH Remote (UUIDv8) can coexist and switch modes without
    // losing authorization or UnifiedPush registration on the other transport.
    this.devices.set(deviceId, { deviceId, identityKey, name: hello.name ?? '', pairedAt: this.now(), kind })
    this.onChange?.(this.list())
    return true
  }

  revoke(deviceId: string): boolean {
    const removed = this.devices.delete(deviceId)
    if (removed) this.onChange?.(this.list())
    return removed
  }

  private matches(deviceId: string, identityKey: string): boolean {
    const device = this.devices.get(deviceId)
    return device !== undefined && sameText(device.identityKey, identityKey)
  }
}

function sameText(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a)
  const right = new TextEncoder().encode(b)
  let diff = left.length ^ right.length
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) diff |= (left[index] ?? 0) ^ (right[index] ?? 0)
  return diff === 0
}
