// Portable channel descriptor, sanitization, merging, deterministic ordering,
// and client driver registry. Pure ES module with zero Node built-ins so React
// Native (Hermes), browsers, and desktop Node hosts import it cleanly.

import { utf8ByteLength } from './frames.ts'
import type { DeviceIdentity } from './keys.ts'
import { classifyHostScope, isLoopbackOrUnspecifiedHost } from './local-host.ts'
import type { SecureHandshakeTransport } from './transport.ts'

export type ChannelNetworkScope = 'loopback' | 'lan' | 'vpn' | 'wan' | 'local-radio'

export type ClientPlatformOs = 'android' | 'ios' | 'web' | 'node'

export interface WsLinkDialSpec {
  driver: 'ws-link'
  url: string
  requiresVpnInterface?: boolean
}

export interface CustomChannelDialSpec {
  driver: string
  params: Record<string, string | number | boolean>
}

export type ChannelDialSpec = WsLinkDialSpec | CustomChannelDialSpec

export function isWsLinkDial(dial: ChannelDialSpec): dial is WsLinkDialSpec {
  return dial.driver === 'ws-link' && typeof (dial as Partial<WsLinkDialSpec>).url === 'string'
}

/** Read-only channel descriptor authoritatively issued to clients by desktop HostChannelRegistry. */
export interface ChannelEndpointDescriptor {
  id: string
  type: string
  label: string
  /** Authoritatively assigned from desktop phone.json order (plugins cannot forge). */
  priority: number
  enabled: boolean
  driver: 'ws-link' | (string & {})
  scope: ChannelNetworkScope
  dial: ChannelDialSpec
  capabilities?: {
    /** Authoritatively set only when HostChannelProvider.supportsWebRemote === true. */
    webRemote?: boolean
    binary?: boolean
    /** Hint only; clients still independently check relay trust before sending Cloud JWT. */
    cloudAuth?: boolean
    /** Authoritatively set by host for end-to-end non-relay direct channels. */
    directHost?: boolean
  }
  /** Live desktop online state carried on link-channels snapshots to gate safe upgrades. */
  hostOnline?: boolean
  timeoutMs?: number
}

export interface StoredChannelEntry extends ChannelEndpointDescriptor {
  source: 'host' | 'local'
  /** Client-local enable/disable override (never written back to desktop). */
  localEnabled?: boolean
  /** Last dial outcome for Settings -> Computers diagnostics. */
  lastAttempt?: { at: number; ok: boolean; code?: string; rttMs?: number }
}

export interface ProbeReachableResult {
  reachable: boolean
  /** `direct-host` proves the peer is desktop DirectHostLink; `relay-server` only proves relay liveness. */
  kind: 'direct-host' | 'relay-server' | 'custom'
  rttMs?: number
  serverVersion?: string
  /** Optional host device ID reported by DirectHostLink in hello.ack for collision rejection. */
  hostDeviceId?: string
  authRequired?: boolean
  code?: string
}

export interface NetworkSnapshot {
  /** False on platforms without native connectivity inspection (fail-open). */
  known: boolean
  online: boolean
  hasWifi: boolean
  hasEthernet: boolean
  hasCellular: boolean
  hasVpn: boolean
  metered?: boolean
  generation?: number
}

export interface ClientPlatformHooks {
  readonly os: ClientPlatformOs
  /** Current page protocol on web (`'https:'` | `'http:'`) for mixed-content and loopback checks. */
  readonly pageProtocol?: string
  /** Current page hostname on web (e.g. `'localhost'`). */
  readonly pageHostname?: string
  /** Platform WebSocket constructor (e.g. Android Origin-stripping NativeWebSocket). */
  createSocket?: (url: string, channel: ChannelEndpointDescriptor) => WebSocket
  /** Optional fetch implementation for relay capacity probing or auth-info lookups. */
  fetch?: typeof fetch
  /** Optional per-channel Cloud JWT provider (must independently verify relay trust). */
  getAccountToken?: (
    channel: ChannelEndpointDescriptor,
    options: { forceRefresh: boolean; signal: AbortSignal },
  ) => string | undefined | Promise<string | undefined>
  /** Invalidates cached `/v1/auth-info` for a channel after an `ACCOUNT_AUTH_*` failure. */
  invalidateRelayAuthInfo?: (channel: ChannelEndpointDescriptor) => void
  /** Optional client watchdog tuning. */
  watchdogSilenceMs?: number
  probeTimeoutMs?: number
}

export interface ClientTransportContext {
  hostDeviceId: string
  hostKey: string
  identity: DeviceIdentity & { accessToken: string }
  handshakeTimeoutMs: number
  probeCapacity: boolean
  platform: ClientPlatformHooks
  /** Bound to the single-channel attempt budget (governs auth-info preflight and connect). */
  signal: AbortSignal
  /** Set during the single in-budget retry after `ACCOUNT_AUTH_EXPIRED`. */
  forceRefreshAuth?: boolean
}

export interface ClientChannelDriver {
  readonly driverId: string
  readonly supportedPlatforms: readonly ClientPlatformOs[]
  validateDescriptor(desc: ChannelEndpointDescriptor): string | null
  createTransport(
    desc: ChannelEndpointDescriptor,
    ctx: ClientTransportContext,
  ): Promise<SecureHandshakeTransport> | SecureHandshakeTransport
  /** Non-invasive read-only reachability check (must never send `connect.request`). */
  probeReachable?(
    desc: ChannelEndpointDescriptor,
    ctx: ClientTransportContext,
  ): Promise<ProbeReachableResult>
}

export const MAX_HOST_CHANNELS = 12
export const MAX_CHANNEL_DESCRIPTOR_BYTES = 2048
export const CHANNEL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
export const CHANNEL_DRIVER_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
export const LEGACY_CHANNEL_ID = 'legacy-primary'

const CHANNEL_SCOPES = new Set<ChannelNetworkScope>(['loopback', 'lan', 'vpn', 'wan', 'local-radio'])
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/
const FORBIDDEN_PARAM_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const MAX_TYPE_LENGTH = 64
const MAX_LABEL_LENGTH = 80
const MAX_TIMEOUT_MS = 120_000
const MIN_TIMEOUT_MS = 100

export class ClientChannelRegistry {
  private readonly drivers = new Map<string, ClientChannelDriver>()

  register(driver: ClientChannelDriver): () => void {
    const id = driver.driverId
    if (typeof id !== 'string' || !CHANNEL_DRIVER_RE.test(id)) {
      throw new Error(`Invalid channel driver id: ${String(id)}`)
    }
    this.drivers.set(id, driver)
    return () => {
      if (this.drivers.get(id) === driver) this.drivers.delete(id)
    }
  }

  unregister(driverId: string): boolean {
    return this.drivers.delete(driverId)
  }

  get(driverId: string): ClientChannelDriver | undefined {
    return this.drivers.get(driverId)
  }

  list(): ClientChannelDriver[] {
    return [...this.drivers.values()]
  }
}

export function isChannelNetworkScope(value: unknown): value is ChannelNetworkScope {
  return typeof value === 'string' && CHANNEL_SCOPES.has(value as ChannelNetworkScope)
}

/**
 * Validates a `ws:`/`wss:` WebSocket channel URL: rejects non-WS schemes, empty hosts,
 * embedded credentials, control characters, and (when disallowed) loopback/unspecified hosts.
 */
export function validateWsChannelUrl(
  rawUrl: unknown,
  options: { allowLoopback?: boolean } = {},
): string | null {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl !== rawUrl.trim() || CONTROL_CHARS_RE.test(rawUrl)) {
    return 'Channel URL must be a non-empty string without leading/trailing whitespace or control characters.'
  }
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return 'Channel URL is malformed.'
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    return 'Channel URL must use ws: or wss:.'
  }
  if (parsed.host.length === 0) {
    return 'Channel URL has no host.'
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return 'Channel URL must not contain embedded credentials.'
  }
  if (options.allowLoopback === false && isLoopbackOrUnspecifiedHost(parsed.hostname)) {
    return 'Loopback addresses are not allowed for this channel.'
  }
  return null
}

/** Validates and clones a `ChannelDialSpec`, returning `null` if malformed or disallowed. */
export function sanitizeChannelDialSpec(
  rawDial: unknown,
  expectedDriver: string,
  options: { allowLoopback?: boolean } = {},
): ChannelDialSpec | null {
  if (typeof rawDial !== 'object' || rawDial === null || Array.isArray(rawDial)) return null
  const dial = rawDial as Record<string, unknown>
  if (dial.driver !== expectedDriver) return null
  if (expectedDriver === 'ws-link') {
    if (validateWsChannelUrl(dial.url, options) !== null) return null
    if (dial.requiresVpnInterface !== undefined && typeof dial.requiresVpnInterface !== 'boolean') return null
    return {
      driver: 'ws-link',
      url: dial.url as string,
      ...(dial.requiresVpnInterface !== undefined ? { requiresVpnInterface: dial.requiresVpnInterface } : {}),
    }
  }
  if (typeof dial.params !== 'object' || dial.params === null || Array.isArray(dial.params)) return null
  const cleanParams: Record<string, string | number | boolean> = {}
  for (const [key, value] of Object.entries(dial.params as Record<string, unknown>)) {
    if (key.length === 0 || key.length > 64 || CONTROL_CHARS_RE.test(key) || FORBIDDEN_PARAM_KEYS.has(key)) {
      return null
    }
    if (typeof value === 'string') {
      if (CONTROL_CHARS_RE.test(value)) return null
      cleanParams[key] = value
    } else if (typeof value === 'number') {
      if (!Number.isFinite(value)) return null
      cleanParams[key] = value
    } else if (typeof value === 'boolean') {
      cleanParams[key] = value
    } else {
      return null
    }
  }
  return { driver: expectedDriver, params: cleanParams }
}

export interface SanitizeChannelOptions {
  /**
   * Whether loopback WS URLs and `scope: 'loopback'` are allowed.
   * Defaults to `false` when `type` begins with `'plugin:'` or `fromHostPlugin` is true,
   * and `true` otherwise (e.g. built-in SSH local forward or user-added local channels).
   */
  allowLoopback?: boolean
  /** Explicitly marks a descriptor as coming from a host plugin; always rejects loopback. */
  fromHostPlugin?: boolean
}

/**
 * Dual-ended sanitization gate for a single `ChannelEndpointDescriptor`.
 * Enforces ID regex, valid scope/dial spec, zero WS credentials, loopback rejection for
 * host plugins, and the 2 KiB serialized UTF-8 byte ceiling.
 */
export function sanitizeChannelDescriptor(
  raw: unknown,
  options: SanitizeChannelOptions = {},
): ChannelEndpointDescriptor | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (typeof obj.id !== 'string' || !CHANNEL_ID_RE.test(obj.id)) return null
  if (typeof obj.type !== 'string' || obj.type.length === 0 || obj.type.length > MAX_TYPE_LENGTH
    || CONTROL_CHARS_RE.test(obj.type) || obj.type.trim() !== obj.type) {
    return null
  }
  if (typeof obj.label !== 'string' || CONTROL_CHARS_RE.test(obj.label)) return null
  const label = obj.label.trim()
  if (label.length === 0 || label.length > MAX_LABEL_LENGTH) return null
  if (typeof obj.priority !== 'number' || !Number.isFinite(obj.priority)) return null
  const priority = Math.trunc(obj.priority)
  if (typeof obj.enabled !== 'boolean') return null
  if (typeof obj.driver !== 'string' || !CHANNEL_DRIVER_RE.test(obj.driver)) return null
  if (!isChannelNetworkScope(obj.scope)) return null

  const isPlugin = options.fromHostPlugin === true || obj.type.toLowerCase().startsWith('plugin:')
  const allowLoopback = isPlugin ? false : (options.allowLoopback ?? true)
  if (!allowLoopback && obj.scope === 'loopback') return null

  const dial = sanitizeChannelDialSpec(obj.dial, obj.driver, { allowLoopback })
  if (dial === null) return null

  let capabilities: ChannelEndpointDescriptor['capabilities']
  if (obj.capabilities !== undefined) {
    if (typeof obj.capabilities !== 'object' || obj.capabilities === null || Array.isArray(obj.capabilities)) return null
    const rawCaps = obj.capabilities as Record<string, unknown>
    const cleanCaps: NonNullable<ChannelEndpointDescriptor['capabilities']> = {}
    if (rawCaps.webRemote !== undefined) {
      if (typeof rawCaps.webRemote !== 'boolean') return null
      cleanCaps.webRemote = rawCaps.webRemote
    }
    if (rawCaps.binary !== undefined) {
      if (typeof rawCaps.binary !== 'boolean') return null
      cleanCaps.binary = rawCaps.binary
    }
    if (rawCaps.cloudAuth !== undefined) {
      if (typeof rawCaps.cloudAuth !== 'boolean') return null
      cleanCaps.cloudAuth = rawCaps.cloudAuth
    }
    if (rawCaps.directHost !== undefined) {
      if (typeof rawCaps.directHost !== 'boolean') return null
      cleanCaps.directHost = rawCaps.directHost
    }
    if (Object.keys(cleanCaps).length > 0) capabilities = cleanCaps
  }

  let hostOnline: boolean | undefined
  if (obj.hostOnline !== undefined) {
    if (typeof obj.hostOnline !== 'boolean') return null
    hostOnline = obj.hostOnline
  }

  let timeoutMs: number | undefined
  if (obj.timeoutMs !== undefined) {
    if (typeof obj.timeoutMs !== 'number' || !Number.isSafeInteger(obj.timeoutMs)
      || obj.timeoutMs < MIN_TIMEOUT_MS || obj.timeoutMs > MAX_TIMEOUT_MS) {
      return null
    }
    timeoutMs = obj.timeoutMs
  }

  const cleaned: ChannelEndpointDescriptor = {
    id: obj.id,
    type: obj.type,
    label,
    priority,
    enabled: obj.enabled,
    driver: obj.driver,
    scope: obj.scope,
    dial,
    ...(capabilities !== undefined ? { capabilities } : {}),
    ...(hostOnline !== undefined ? { hostOnline } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  }

  if (utf8ByteLength(JSON.stringify(cleaned)) > MAX_CHANNEL_DESCRIPTOR_BYTES) return null
  return cleaned
}

/** Sanitizes, deduplicates by `id`, and caps a list of host descriptors at `MAX_HOST_CHANNELS` (12). */
export function sanitizeChannelDescriptors(
  list: readonly unknown[],
  options: SanitizeChannelOptions = {},
): ChannelEndpointDescriptor[] {
  const result: ChannelEndpointDescriptor[] = []
  const seen = new Set<string>()
  for (const item of list) {
    if (result.length >= MAX_HOST_CHANNELS) break
    const cleaned = sanitizeChannelDescriptor(item, options)
    if (cleaned === null || seen.has(cleaned.id)) continue
    seen.add(cleaned.id)
    result.push(cleaned)
  }
  return result
}

/** Synthesizes a single `ws-link` channel from a legacy `SavedComputer.server` URL. */
export function synthesizeLegacyChannel(serverUrl: string): StoredChannelEntry {
  const scope = classifyHostScope(serverUrl)
  const label = scope === 'loopback'
    ? 'Local loopback'
    : scope === 'lan'
      ? 'Local network'
      : scope === 'vpn'
        ? 'VPN'
        : 'Primary server'
  return {
    id: LEGACY_CHANNEL_ID,
    type: 'builtin:legacy',
    label,
    priority: 0,
    enabled: true,
    driver: 'ws-link',
    scope,
    dial: { driver: 'ws-link', url: serverUrl },
    // Legacy single-server entries predate host-pushed link-channels snapshots, so Web Remote
    // must remain allowed here (while https: + ws: mixed-content and loopback guards still apply).
    capabilities: { binary: true, webRemote: true },
    source: 'host',
  }
}

export interface HostChannelsMergeInput {
  server: string
  channels?: readonly StoredChannelEntry[]
  localChannelOrder?: readonly string[]
  channelSyncVersion?: number
}

export interface HostChannelsMergeResult {
  server: string
  channels: StoredChannelEntry[]
  localChannelOrder?: string[]
  channelSyncVersion?: number
}

/**
 * Merges an authoritative host channel snapshot into a saved computer's stored channels:
 * - Preserves all client-local (`source: 'local'`) entries untouched.
 * - Preserves `localEnabled` and `lastAttempt` on matching `source: 'host'` entries.
 * - Removes deleted host entries and prunes stale IDs from `localChannelOrder`.
 * - Re-projects `server` to the highest-priority enabled `ws-link` URL for legacy compatibility.
 */
export function mergeHostChannels(
  saved: HostChannelsMergeInput,
  incoming: readonly unknown[],
  options: { version?: number; sanitize?: SanitizeChannelOptions } = {},
): HostChannelsMergeResult {
  const sanitizedIncoming = sanitizeChannelDescriptors(incoming, options.sanitize)
  const existing = saved.channels ?? []
  const localEntries = existing.filter(entry => entry.source === 'local')
  const localIds = new Set(localEntries.map(entry => entry.id))
  const prevHostById = new Map<string, StoredChannelEntry>()
  for (const entry of existing) {
    if (entry.source === 'host') prevHostById.set(entry.id, entry)
  }

  const mergedHost: StoredChannelEntry[] = []
  for (const desc of sanitizedIncoming) {
    // Never let a host descriptor overwrite a client-local channel ID.
    if (localIds.has(desc.id)) continue
    const prev = prevHostById.get(desc.id)
    mergedHost.push({
      ...desc,
      source: 'host',
      ...(prev?.localEnabled !== undefined ? { localEnabled: prev.localEnabled } : {}),
      ...(prev?.lastAttempt !== undefined ? { lastAttempt: prev.lastAttempt } : {}),
    })
  }

  const channels: StoredChannelEntry[] = [...mergedHost, ...localEntries]
  const liveIds = new Set(channels.map(entry => entry.id))
  const localChannelOrder = saved.localChannelOrder !== undefined
    ? saved.localChannelOrder.filter(id => liveIds.has(id))
    : undefined

  const orderedEnabled = resolveOrderedChannels({
    channels,
    ...(localChannelOrder !== undefined ? { localChannelOrder } : {}),
  })
  const firstEnabledWs = orderedEnabled.find(
    (entry): entry is ChannelEndpointDescriptor & { dial: { driver: 'ws-link'; url: string } } => entry.dial.driver === 'ws-link',
  )
  let nextServer = firstEnabledWs?.dial.url
  if (nextServer === undefined) {
    const anyWs = [...channels]
      .sort(compareDefaultChannelOrder)
      .find((entry): entry is StoredChannelEntry & { dial: { driver: 'ws-link'; url: string } } => entry.dial.driver === 'ws-link')
    // Never retain a stale pre-sync `saved.server` once the host explicitly synced an empty
    // or non-WS channel set, otherwise resolveOrderedChannels() would resurrect it as legacy-primary.
    nextServer = anyWs?.dial.url ?? ''
  }

  const nextVersion = options.version ?? saved.channelSyncVersion
  return {
    server: nextServer,
    channels,
    ...(localChannelOrder !== undefined ? { localChannelOrder } : {}),
    ...(nextVersion !== undefined ? { channelSyncVersion: nextVersion } : {}),
  }
}

export interface ChannelOrderSource {
  server?: string
  channels?: readonly (ChannelEndpointDescriptor | StoredChannelEntry)[]
  localChannelOrder?: readonly string[]
}

function compareAsciiId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function compareDefaultChannelOrder(
  a: ChannelEndpointDescriptor | StoredChannelEntry,
  b: ChannelEndpointDescriptor | StoredChannelEntry,
): number {
  if (a.priority !== b.priority) return a.priority - b.priority
  const aLocal = (a as StoredChannelEntry).source === 'local' ? 0 : 1
  const bLocal = (b as StoredChannelEntry).source === 'local' ? 0 : 1
  if (aLocal !== bLocal) return aLocal - bLocal
  return compareAsciiId(a.id, b.id)
}

/**
 * Produces the deterministic ordered list of enabled channels for dialing.
 * Falls back to a synthesized legacy channel when `channels` is absent or empty.
 */
export function resolveOrderedChannels(source: ChannelOrderSource): ChannelEndpointDescriptor[] {
  const rawList: readonly (ChannelEndpointDescriptor | StoredChannelEntry)[] =
    source.channels !== undefined && source.channels.length > 0
      ? source.channels
      : (typeof source.server === 'string' && source.server.length > 0 ? [synthesizeLegacyChannel(source.server)] : [])

  const enabled = rawList.filter(entry => {
    const localEnabled = (entry as StoredChannelEntry).localEnabled
    return (localEnabled ?? entry.enabled) !== false
  })

  if (source.localChannelOrder !== undefined && source.localChannelOrder.length > 0) {
    const orderIndex = new Map<string, number>()
    for (let i = 0; i < source.localChannelOrder.length; i += 1) {
      const id = source.localChannelOrder[i]!
      if (!orderIndex.has(id)) orderIndex.set(id, i)
    }
    return [...enabled].sort((a, b) => {
      const ai = orderIndex.get(a.id)
      const bi = orderIndex.get(b.id)
      if (ai !== undefined && bi !== undefined) return ai - bi
      if (ai !== undefined) return -1
      if (bi !== undefined) return 1
      return compareDefaultChannelOrder(a, b)
    })
  }

  return [...enabled].sort(compareDefaultChannelOrder)
}

/**
 * Returns true iff at least one enabled channel has a registered, platform-compatible
 * driver whose `validateDescriptor()` passes. Replaces legacy `isValidWsServerUrl(server)` gates.
 */
export function hasDialableChannel(
  source: ChannelOrderSource,
  registry: ClientChannelRegistry,
  platformOs?: ClientPlatformOs,
): boolean {
  const ordered = resolveOrderedChannels(source)
  for (const ch of ordered) {
    const driver = registry.get(ch.driver)
    if (driver === undefined) continue
    if (platformOs !== undefined && !driver.supportedPlatforms.includes(platformOs)) continue
    if (driver.validateDescriptor(ch) === null) return true
  }
  return false
}
