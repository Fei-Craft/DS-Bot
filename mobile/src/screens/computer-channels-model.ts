import {
  CHANNEL_ID_RE,
  classifyHostScope,
  isLocalRelayHost,
  isWsLinkDial,
  prefilterChannel,
  sanitizeChannelDescriptor,
  synthesizeLegacyChannel,
  validateWsChannelUrl,
  type ChannelEndpointDescriptor,
  type ChannelNetworkScope,
  type ChannelOrderSource,
  type ClientChannelDriver,
  type ClientChannelRegistry,
  type ClientPlatformHooks,
  type ClientPlatformOs,
  type DeviceIdentity,
  type NetworkSnapshot,
  type ProbeReachableResult,
  type StoredChannelEntry,
} from '../../../link/src/index.ts'
import type { LocalChannelInput, SavedComputer, StoredComputer } from '../store.ts'
import { t } from '../ui/i18n.ts'

export type TranslateFn = (key: string, params?: Record<string, string | number>) => string

export type ChannelProbeStatus =
  | 'testing'
  | 'direct-reachable'
  | 'relay-reachable'
  | 'custom-reachable'
  | 'auth-required'
  | 'skipped'
  | 'unreachable'

export type ChannelProbeTone = 'ok' | 'warn' | 'muted' | 'danger'

export interface ChannelProbeView {
  channelId: string
  status: ChannelProbeStatus
  tone: ChannelProbeTone
  text: string
  rttMs?: number
  code?: string
}

export function isChannelEffectivelyEnabled(ch: ChannelEndpointDescriptor | StoredChannelEntry): boolean {
  const localEnabled = (ch as StoredChannelEntry).localEnabled
  return (localEnabled ?? ch.enabled) !== false
}

function compareAsciiId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function compareDefaultChannelOrder(a: StoredChannelEntry, b: StoredChannelEntry): number {
  if (a.priority !== b.priority) return a.priority - b.priority
  const aLocal = a.source === 'local' ? 0 : 1
  const bLocal = b.source === 'local' ? 0 : 1
  if (aLocal !== bLocal) return aLocal - bLocal
  return compareAsciiId(a.id, b.id)
}

/**
 * Returns ALL channels (both enabled and disabled) in the exact deterministic order
 * used by `resolveOrderedChannels()`. Filtering this list by `isChannelEffectivelyEnabled`
 * always yields the exact dial order.
 */
export function resolveDisplayChannels(source: ChannelOrderSource): StoredChannelEntry[] {
  const rawList: StoredChannelEntry[] =
    source.channels !== undefined && source.channels.length > 0
      ? source.channels.map(entry => ({
        ...entry,
        source: (entry as StoredChannelEntry).source === 'local' ? 'local' : 'host',
      }))
      : (typeof source.server === 'string' && source.server.length > 0 ? [synthesizeLegacyChannel(source.server)] : [])

  if (source.localChannelOrder !== undefined && source.localChannelOrder.length > 0) {
    const orderIndex = new Map<string, number>()
    for (let i = 0; i < source.localChannelOrder.length; i += 1) {
      const id = source.localChannelOrder[i]!
      if (!orderIndex.has(id)) orderIndex.set(id, i)
    }
    return [...rawList].sort((a, b) => {
      const ai = orderIndex.get(a.id)
      const bi = orderIndex.get(b.id)
      if (ai !== undefined && bi !== undefined) return ai - bi
      if (ai !== undefined) return -1
      if (bi !== undefined) return 1
      return compareDefaultChannelOrder(a, b)
    })
  }

  return [...rawList].sort(compareDefaultChannelOrder)
}

export function scopeShortLabel(scope: ChannelNetworkScope, translate: TranslateFn = t): string {
  switch (scope) {
    case 'loopback': return translate('Loopback')
    case 'lan': return translate('LAN')
    case 'vpn': return translate('VPN')
    case 'wan': return translate('WAN')
    case 'local-radio': return translate('Local link')
  }
}

export function defaultLabelForScope(scope: ChannelNetworkScope): string {
  switch (scope) {
    case 'loopback': return 'Local loopback'
    case 'lan': return 'Local network'
    case 'vpn': return 'VPN'
    case 'wan': return 'Custom relay'
    case 'local-radio': return 'Local link'
  }
}

export function formatChannelBrief(
  ch: Pick<ChannelEndpointDescriptor, 'label' | 'scope'>,
  translate: TranslateFn = t,
): string {
  const label = translate(ch.label || defaultLabelForScope(ch.scope))
  const scopeTag = scopeShortLabel(ch.scope, translate)
  if (label.toLowerCase().includes(scopeTag.toLowerCase())) {
    return label
  }
  return `${label} (${scopeTag})`
}

export function formatComputerSubtitle(args: {
  active: boolean
  online: boolean
  activeChannel?: ChannelEndpointDescriptor | null
  fingerprintText?: string
  translate?: TranslateFn
}): string {
  const translate = args.translate ?? t
  const fp = args.fingerprintText ?? '…'
  if (!args.active) return `${translate('Not connected')} · ${fp}`
  if (!args.online) return `${translate('Connecting…')} · ${fp}`
  if (args.activeChannel) {
    const brief = formatChannelBrief(args.activeChannel, translate)
    return `${translate('Connected via {channel}', { channel: brief })} · ${fp}`
  }
  return `${translate('Connected')} · ${fp}`
}

export function channelEndpointHint(ch: Pick<ChannelEndpointDescriptor, 'driver' | 'dial'>): string {
  if (isWsLinkDial(ch.dial)) {
    try {
      const parsed = new URL(ch.dial.url)
      return parsed.host || ch.dial.url
    } catch {
      return ch.dial.url
    }
  }
  return ch.driver
}

function failureCodeLabel(code: string | undefined, translate: TranslateFn): string {
  switch (code) {
    case 'CONNECT_TIMEOUT':
    case 'HANDSHAKE_TIMEOUT':
      return translate('Timed out')
    case 'HOST_OFFLINE':
      return translate('Host offline')
    case 'SERVER_UNREACHABLE':
      return translate('Unreachable')
    case 'ANDROID_RELAY_TLS_REQUIRED':
      return translate('TLS required')
    case 'ACCOUNT_AUTH_REQUIRED':
    case 'ACCOUNT_AUTH_EXPIRED':
    case 'ACCOUNT_AUTH_INVALID':
      return translate('Sign-in required')
    case 'RATE_LIMITED':
    case 'SERVER_FULL':
    case 'HOST_BUSY':
    case 'SLOW_CONSUMER':
      return translate('Rate limited')
    case 'INVALID_CHANNEL_CONFIG':
    case 'DRIVER_UNAVAILABLE':
      return translate('Invalid configuration')
    case 'PEER_IDENTITY_MISMATCH':
      return translate('Key mismatch')
    default:
      return code ? translate('Failed ({code})', { code }) : translate('Unreachable')
  }
}

export function formatAttemptSummary(
  attempt: StoredChannelEntry['lastAttempt'] | undefined,
  translate: TranslateFn = t,
): string | null {
  if (!attempt) return null
  if (attempt.ok) {
    if (typeof attempt.rttMs === 'number' && Number.isFinite(attempt.rttMs)) {
      return translate('Last connected ({rtt} ms)', { rtt: Math.max(0, Math.round(attempt.rttMs)) })
    }
    return translate('Last connected')
  }
  const reason = failureCodeLabel(attempt.code, translate)
  if (typeof attempt.rttMs === 'number' && Number.isFinite(attempt.rttMs) && attempt.rttMs > 0) {
    return `${reason} (${Math.round(attempt.rttMs)} ms)`
  }
  return reason
}

export function formatChannelSubtitle(ch: StoredChannelEntry, translate: TranslateFn = t): string {
  const enabled = isChannelEffectivelyEnabled(ch)
  const parts: string[] = [
    scopeShortLabel(ch.scope, translate),
    ch.source === 'local' ? translate('Local') : translate('Host'),
    channelEndpointHint(ch),
  ]
  if (!enabled) {
    parts.push(translate('Disabled'))
  } else {
    const attemptText = formatAttemptSummary(ch.lastAttempt, translate)
    if (attemptText !== null) parts.push(attemptText)
  }
  return parts.filter(Boolean).join(' · ')
}

function isAccountAuthCode(code: string | undefined): boolean {
  return code === 'ACCOUNT_AUTH_REQUIRED' || code === 'ACCOUNT_AUTH_EXPIRED' || code === 'ACCOUNT_AUTH_INVALID'
}

export function classifyPrefilterSkip(
  channelId: string,
  reasonCode: string,
  scope: ChannelNetworkScope,
  network: NetworkSnapshot,
  translate: TranslateFn = t,
): ChannelProbeView {
  if (reasonCode === 'NETWORK_OFFLINE') {
    return { channelId, status: 'skipped', tone: 'muted', text: translate('Skipped (Offline)'), code: reasonCode }
  }
  if (reasonCode === 'SKIP_NETWORK_SCOPE') {
    if (network.known && network.hasCellular && !network.hasWifi && !network.hasEthernet) {
      return { channelId, status: 'skipped', tone: 'muted', text: translate('Skipped (Cellular)'), code: reasonCode }
    }
    if (scope === 'vpn' && network.known && !network.hasVpn) {
      return { channelId, status: 'skipped', tone: 'muted', text: translate('Skipped (No VPN)'), code: reasonCode }
    }
    return { channelId, status: 'skipped', tone: 'muted', text: translate('Skipped (Network)'), code: reasonCode }
  }
  if (reasonCode === 'WEB_REMOTE_UNSUPPORTED') {
    return { channelId, status: 'skipped', tone: 'muted', text: translate('Skipped (Web unsupported)'), code: reasonCode }
  }
  if (reasonCode === 'DRIVER_UNAVAILABLE') {
    return { channelId, status: 'unreachable', tone: 'danger', text: translate('Driver unavailable'), code: reasonCode }
  }
  return {
    channelId,
    status: 'skipped',
    tone: 'muted',
    text: translate('Skipped ({reason})', { reason: reasonCode }),
    code: reasonCode,
  }
}

/**
 * Classifies a non-invasive `probeReachable()` result into user-facing copy while
 * strictly distinguishing direct-host liveness (`Computer reachable`) from relay-only
 * liveness (`Relay reachable`) and account auth requirements (`Sign-in required`).
 */
export function classifyProbeResult(
  channelId: string,
  probe: ProbeReachableResult,
  translate: TranslateFn = t,
): ChannelProbeView {
  if (probe.authRequired === true || isAccountAuthCode(probe.code)) {
    return {
      channelId,
      status: 'auth-required',
      tone: 'warn',
      text: translate('Sign-in required'),
      ...(probe.rttMs !== undefined ? { rttMs: probe.rttMs } : {}),
      code: probe.code ?? 'ACCOUNT_AUTH_REQUIRED',
    }
  }

  if (probe.reachable) {
    const rtt = typeof probe.rttMs === 'number' && Number.isFinite(probe.rttMs) ? Math.max(0, Math.round(probe.rttMs)) : undefined
    if (probe.kind === 'direct-host') {
      return {
        channelId,
        status: 'direct-reachable',
        tone: 'ok',
        text: rtt !== undefined ? translate('Computer reachable ({rtt} ms)', { rtt }) : translate('Computer reachable'),
        ...(rtt !== undefined ? { rttMs: rtt } : {}),
      }
    }
    if (probe.kind === 'relay-server') {
      return {
        channelId,
        status: 'relay-reachable',
        tone: 'ok',
        text: rtt !== undefined ? translate('Relay reachable ({rtt} ms)', { rtt }) : translate('Relay reachable'),
        ...(rtt !== undefined ? { rttMs: rtt } : {}),
      }
    }
    return {
      channelId,
      status: 'custom-reachable',
      tone: 'ok',
      text: rtt !== undefined ? translate('Reachable ({rtt} ms)', { rtt }) : translate('Reachable'),
      ...(rtt !== undefined ? { rttMs: rtt } : {}),
    }
  }

  const code = typeof probe.code === 'string' && probe.code.length > 0 ? probe.code : undefined
  if (code === 'LINK_ABORTED') {
    return { channelId, status: 'skipped', tone: 'muted', text: translate('Canceled'), code }
  }
  if (code === 'ANDROID_RELAY_TLS_REQUIRED') {
    return { channelId, status: 'unreachable', tone: 'danger', text: translate('TLS required'), code }
  }
  if (code === 'CONNECT_TIMEOUT' || code === 'HANDSHAKE_TIMEOUT') {
    return { channelId, status: 'unreachable', tone: 'danger', text: translate('Timed out'), code }
  }
  if (code === 'INVALID_CHANNEL_CONFIG') {
    return { channelId, status: 'unreachable', tone: 'danger', text: translate('Invalid configuration'), code }
  }
  if (code === 'SERVER_UNREACHABLE' || code === undefined) {
    return { channelId, status: 'unreachable', tone: 'danger', text: translate('Unreachable'), ...(code !== undefined ? { code } : {}) }
  }
  return {
    channelId,
    status: 'unreachable',
    tone: 'danger',
    text: translate('Unreachable ({code})', { code }),
    code,
  }
}

export interface SequentialProbeOptions {
  channels: readonly StoredChannelEntry[]
  hostDeviceId: string
  hostKey: string
  identity: DeviceIdentity & { accessToken: string }
  registry: ClientChannelRegistry
  network: NetworkSnapshot
  platform: ClientPlatformHooks
  signal?: AbortSignal
  perChannelTimeoutMs?: number
  onProgress?: (view: ChannelProbeView) => void
  translate?: TranslateFn
}

const DEFAULT_PROBE_TIMEOUT_MS = 4_000
const MAX_PROBE_TIMEOUT_MS = 5_000

/**
 * Runs a non-invasive sequential read-only probe across all displayed channels in order.
 * Only calls `prefilterChannel()` and `driver.probeReachable()` — never opens a session
 * or sends `connect.request`, so an active live connection is never disrupted.
 */
export async function runSequentialChannelProbe(options: SequentialProbeOptions): Promise<ChannelProbeView[]> {
  const translate = options.translate ?? t
  const defaultTimeout = options.perChannelTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
  const results: ChannelProbeView[] = []

  const emit = (view: ChannelProbeView) => {
    options.onProgress?.(view)
  }

  for (const ch of options.channels) {
    if (options.signal?.aborted) break

    if (!isChannelEffectivelyEnabled(ch)) {
      const skipped: ChannelProbeView = {
        channelId: ch.id,
        status: 'skipped',
        tone: 'muted',
        text: translate('Skipped (Disabled)'),
        code: 'CHANNEL_DISABLED',
      }
      results.push(skipped)
      emit(skipped)
      continue
    }

    const driver = options.registry.get(ch.driver)
    if (!driver) {
      const missing: ChannelProbeView = {
        channelId: ch.id,
        status: 'unreachable',
        tone: 'danger',
        text: translate('Driver unavailable'),
        code: 'DRIVER_UNAVAILABLE',
      }
      results.push(missing)
      emit(missing)
      continue
    }

    const precheck = prefilterChannel(ch, driver, options.network, options.platform)
    if (!precheck.eligible) {
      const skipped = classifyPrefilterSkip(ch.id, precheck.reasonCode, ch.scope, options.network, translate)
      results.push(skipped)
      emit(skipped)
      continue
    }

    if (driver.validateDescriptor(ch) !== null) {
      const invalid: ChannelProbeView = {
        channelId: ch.id,
        status: 'unreachable',
        tone: 'danger',
        text: translate('Invalid configuration'),
        code: 'INVALID_CHANNEL_CONFIG',
      }
      results.push(invalid)
      emit(invalid)
      continue
    }

    if (typeof driver.probeReachable !== 'function') {
      const unsupported: ChannelProbeView = {
        channelId: ch.id,
        status: 'skipped',
        tone: 'muted',
        text: translate('Probe unsupported'),
        code: 'PROBE_UNSUPPORTED',
      }
      results.push(unsupported)
      emit(unsupported)
      continue
    }

    emit({ channelId: ch.id, status: 'testing', tone: 'muted', text: translate('Testing…') })

    const baseTimeout = ch.timeoutMs !== undefined ? Math.min(ch.timeoutMs, MAX_PROBE_TIMEOUT_MS) : defaultTimeout
    const timeoutMs = Math.max(500, precheck.budgetCapMs !== undefined ? Math.min(baseTimeout, precheck.budgetCapMs) : baseTimeout)
    const attemptController = new AbortController()
    const onParentAbort = () => attemptController.abort(options.signal?.reason)
    options.signal?.addEventListener('abort', onParentAbort, { once: true })
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      attemptController.abort(Object.assign(new Error('Probe timed out'), { code: 'CONNECT_TIMEOUT' }))
    }, timeoutMs)
    ;(timer as { unref?: () => void }).unref?.()

    try {
      const raw = await driver.probeReachable(ch, {
        hostDeviceId: options.hostDeviceId,
        hostKey: options.hostKey,
        identity: options.identity,
        handshakeTimeoutMs: timeoutMs,
        probeCapacity: false,
        platform: options.platform,
        signal: attemptController.signal,
      })
      const effective: ProbeReachableResult = timedOut && !options.signal?.aborted && !raw.reachable
        ? { ...raw, code: 'CONNECT_TIMEOUT' }
        : raw
      const view = classifyProbeResult(ch.id, effective, translate)
      results.push(view)
      emit(view)
    } catch (err) {
      const code = timedOut && !options.signal?.aborted
        ? 'CONNECT_TIMEOUT'
        : (options.signal?.aborted
            ? 'LINK_ABORTED'
            : (typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : 'SERVER_UNREACHABLE'))
      const view = classifyProbeResult(ch.id, { reachable: false, kind: 'relay-server', code }, translate)
      results.push(view)
      emit(view)
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onParentAbort)
    }
  }

  return results
}

function generateLocalChannelId(scope: ChannelNetworkScope, existingIds: ReadonlySet<string>): string {
  const base = `local-${scope}`
  if (CHANNEL_ID_RE.test(base) && !existingIds.has(base)) return base
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${base}-${i}`
    if (CHANNEL_ID_RE.test(candidate) && !existingIds.has(candidate)) return candidate
  }
  return `local-${Date.now().toString(36)}`
}

function defaultPriorityForLocalScope(scope: ChannelNetworkScope): number {
  switch (scope) {
    case 'loopback': return 5
    case 'lan': return 15
    case 'vpn': return 25
    case 'local-radio': return 8
    case 'wan': return 45
  }
}

export type LocalChannelValidationResult =
  | { ok: true; channel: LocalChannelInput }
  | { ok: false; code: 'INVALID_CHANNEL_CONFIG' | 'ANDROID_RELAY_TLS_REQUIRED'; message: string }

/**
 * Validates user input for a local / companion `ws-link` endpoint using `ws-link`'s
 * `validateDescriptor` plus Android cleartext policy parity (`isLocalRelayHost`).
 */
export function validateAndBuildLocalChannel(
  input: { url: string; label?: string },
  options: {
    platformOs: ClientPlatformOs
    existingIds: readonly string[]
    driver?: Pick<ClientChannelDriver, 'validateDescriptor'>
    translate?: TranslateFn
  },
): LocalChannelValidationResult {
  const translate = options.translate ?? t
  const rawUrl = input.url.trim()
  if (rawUrl.length === 0) {
    return {
      ok: false,
      code: 'INVALID_CHANNEL_CONFIG',
      message: translate('Enter a WebSocket URL (ws:// or wss://).'),
    }
  }

  const urlErr = validateWsChannelUrl(rawUrl, { allowLoopback: true })
  if (urlErr !== null) {
    return {
      ok: false,
      code: 'INVALID_CHANNEL_CONFIG',
      message: translate(urlErr),
    }
  }

  const parsed = new URL(rawUrl)
  if (options.platformOs === 'android' && parsed.protocol === 'ws:' && !isLocalRelayHost(parsed.hostname)) {
    return {
      ok: false,
      code: 'ANDROID_RELAY_TLS_REQUIRED',
      message: translate(
        'Use wss:// for the Server. On Android, ws:// is only for private, IPv4 link-local, or loopback addresses on trusted networks.',
      ),
    }
  }

  const scope = classifyHostScope(rawUrl)
  const existingSet = new Set(options.existingIds)
  const id = generateLocalChannelId(scope, existingSet)
  const trimmedLabel = (input.label ?? '').trim()
  const label = (trimmedLabel.length > 0 ? trimmedLabel : defaultLabelForScope(scope)).slice(0, 80)

  const candidate: LocalChannelInput = {
    id,
    type: scope === 'loopback' ? 'local:loopback' : scope === 'lan' ? 'local:lan' : scope === 'vpn' ? 'local:vpn' : 'local:custom',
    label,
    priority: defaultPriorityForLocalScope(scope),
    enabled: true,
    driver: 'ws-link',
    scope,
    dial: { driver: 'ws-link', url: rawUrl },
    capabilities: { binary: true },
  }

  if (options.driver !== undefined) {
    const driverErr = options.driver.validateDescriptor(candidate)
    if (driverErr !== null) {
      return {
        ok: false,
        code: 'INVALID_CHANNEL_CONFIG',
        message: translate(driverErr),
      }
    }
  }

  const sanitized = sanitizeChannelDescriptor(candidate, { allowLoopback: true })
  if (sanitized === null) {
    return {
      ok: false,
      code: 'INVALID_CHANNEL_CONFIG',
      message: translate('Invalid local channel descriptor.'),
    }
  }

  return { ok: true, channel: sanitized }
}

export interface ChannelStoreOps {
  setLocalChannelOrder: (hostDeviceId: string, order: readonly string[]) => Promise<StoredComputer | undefined>
  setChannelLocalEnabled: (hostDeviceId: string, channelId: string, enabled: boolean) => Promise<StoredComputer | undefined>
  upsertLocalChannel: (hostDeviceId: string, channel: LocalChannelInput) => Promise<StoredComputer | undefined>
  removeLocalChannel: (hostDeviceId: string, channelId: string) => Promise<StoredComputer | undefined>
}

export interface ChannelMutationContext {
  hostDeviceId: string
  activeHostDeviceId?: string | null
  activeChannelId?: string | null
  store: ChannelStoreOps
  onChannelsMutated?: (updatedComputer?: SavedComputer, options?: { reconnect?: boolean }) => void
  reconnectNow?: () => void
  reloadComputers?: () => void
}

function notifyActiveHostMutation(
  ctx: ChannelMutationContext,
  updated: StoredComputer | undefined,
  forceReconnect: boolean,
): StoredComputer | undefined {
  if (updated === undefined) return undefined
  if (ctx.activeHostDeviceId !== undefined && ctx.activeHostDeviceId !== null && ctx.hostDeviceId === ctx.activeHostDeviceId) {
    if (ctx.onChannelsMutated !== undefined) {
      ctx.onChannelsMutated(updated, forceReconnect ? { reconnect: true } : undefined)
    } else if (forceReconnect) {
      ctx.reconnectNow?.()
    }
    ctx.reloadComputers?.()
  }
  return updated
}

export async function reorderChannel(
  displayChannels: readonly StoredChannelEntry[],
  fromIndex: number,
  delta: -1 | 1,
  ctx: ChannelMutationContext,
): Promise<StoredComputer | undefined> {
  const toIndex = fromIndex + delta
  if (fromIndex < 0 || fromIndex >= displayChannels.length || toIndex < 0 || toIndex >= displayChannels.length) {
    return undefined
  }
  const nextIds = displayChannels.map(ch => ch.id)
  const moved = nextIds[fromIndex]!
  nextIds[fromIndex] = nextIds[toIndex]!
  nextIds[toIndex] = moved
  const updated = await ctx.store.setLocalChannelOrder(ctx.hostDeviceId, nextIds)
  return notifyActiveHostMutation(ctx, updated, false)
}

export async function toggleChannelEnabled(
  channelId: string,
  nextEnabled: boolean,
  ctx: ChannelMutationContext,
): Promise<StoredComputer | undefined> {
  const updated = await ctx.store.setChannelLocalEnabled(ctx.hostDeviceId, channelId, nextEnabled)
  // Force reconnect when disabling the currently active channel OR while offline/dialing
  // (`activeChannelId === null`) so an in-flight dial never attaches a disabled channel.
  const forceReconnect = !nextEnabled && (ctx.activeChannelId === channelId || ctx.activeChannelId === null)
  return notifyActiveHostMutation(ctx, updated, forceReconnect)
}

export async function addLocalChannel(
  channel: LocalChannelInput,
  ctx: ChannelMutationContext,
): Promise<StoredComputer | undefined> {
  const updated = await ctx.store.upsertLocalChannel(ctx.hostDeviceId, channel)
  return notifyActiveHostMutation(ctx, updated, false)
}

export async function deleteLocalChannel(
  channelId: string,
  ctx: ChannelMutationContext,
): Promise<StoredComputer | undefined> {
  const updated = await ctx.store.removeLocalChannel(ctx.hostDeviceId, channelId)
  const forceReconnect = ctx.activeChannelId === channelId || ctx.activeChannelId === null
  return notifyActiveHostMutation(ctx, updated, forceReconnect)
}
