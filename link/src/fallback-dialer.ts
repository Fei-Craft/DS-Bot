// Deterministic ordered sequential fallback dialer across pluggable client channel
// drivers. Pure ES module with zero Node built-ins so React Native (Hermes), browsers,
// and desktop Node tools share identical fallback, timeout, cleanup, and error rules.

import {
  isWsLinkDial,
  type ChannelEndpointDescriptor,
  type ChannelNetworkScope,
  type ClientChannelDriver,
  type ClientChannelRegistry,
  type ClientPlatformHooks,
  type NetworkSnapshot,
  type StoredChannelEntry,
} from './channels.ts'
import { isAccountAuthError, relayErrorMessage } from './errors.ts'
import type { DeviceIdentity } from './keys.ts'
import { isLoopbackHost, isLoopbackOrUnspecifiedHost } from './local-host.ts'
import { RpcClient } from './rpc-client.ts'
import { SecureTransport } from './secure-transport.ts'
import type { SecureHandshakeTransport } from './transport.ts'

export type DialProfile = 'pair' | 'foreground' | 'resume' | 'keepalive' | 'periodic-sync'

export interface DialBudget {
  readonly totalMs: number
  readonly perScopeMs: Readonly<Record<ChannelNetworkScope, number>>
}

const DIAL_BUDGETS: Readonly<Record<DialProfile, DialBudget>> = {
  pair: {
    totalMs: 25_000,
    perScopeMs: { loopback: 2_000, lan: 2_500, vpn: 4_000, wan: 8_000, 'local-radio': 4_000 },
  },
  foreground: {
    totalMs: 22_000,
    perScopeMs: { loopback: 1_500, lan: 2_500, vpn: 4_000, wan: 8_000, 'local-radio': 4_000 },
  },
  resume: {
    totalMs: 6_000,
    perScopeMs: { loopback: 1_000, lan: 1_500, vpn: 2_000, wan: 3_500, 'local-radio': 2_000 },
  },
  keepalive: {
    totalMs: 24_000,
    perScopeMs: { loopback: 2_000, lan: 2_500, vpn: 4_000, wan: 8_000, 'local-radio': 4_000 },
  },
  'periodic-sync': {
    totalMs: 14_000,
    perScopeMs: { loopback: 1_500, lan: 2_000, vpn: 3_000, wan: 5_000, 'local-radio': 3_000 },
  },
}

const MIN_CHANNEL_BUDGET_MS = 600
const VPN_SHORT_PROBE_MS = 1_500
const PERIODIC_SYNC_FAST_PATH_MAX_MS = 4_000

// Only host-identity and pairing-revocation failures abort the entire fallback chain.
// Unauthenticated relay/control-plane rejections (UNSUPPORTED_PROTOCOL, UNSUPPORTED_VERSION,
// AUTH_INVALID) stay per-channel SkipChannel so one outdated, misconfigured, or hostile relay
// cannot lock out healthy fallback channels (AggregateDialError still surfaces them if all fail).
const TERMINAL_ALL_CODES = new Set([
  'PEER_IDENTITY_MISMATCH',
  'NOT_PAIRED',
  'DEVICE_REVOKED',
  'PAIRING_REJECTED',
])

const RATE_LIMITED_CHANNEL_CODES = new Set([
  'RATE_LIMITED',
  'SERVER_FULL',
  'HOST_BUSY',
  'SLOW_CONSUMER',
])

const CONFIG_BLOCKED_CODES = new Set([
  'ANDROID_RELAY_TLS_REQUIRED',
  'INVALID_CHANNEL_CONFIG',
  'DRIVER_UNAVAILABLE',
  'WEB_REMOTE_UNSUPPORTED',
])

export type DialErrorAction =
  | 'TerminalAll'
  | 'Aborted'
  | 'SkipChannel'
  | 'AuthRequiredChannel'
  | 'RateLimitedChannel'

export interface DialErrorClassification {
  action: DialErrorAction
  code: string
}

export interface ChannelAttemptRecord {
  channelId: string
  type: string
  driver: string
  outcome: 'connected' | 'failed' | 'skipped' | 'terminal'
  code?: string
  message?: string
  durationMs: number
}

export interface DialAttemptEvent {
  phase: 'dialing' | 'connected' | 'failed'
  channel: ChannelEndpointDescriptor
  index: number
  total: number
  code?: string
  durationMs?: number
}

export interface AuthFailureInfo {
  channelId: string
  url?: string
  code: string
  error: unknown
}

export interface AggregateDialErrorOptions {
  authFailure?: AuthFailureInfo
  allConfigBlocked?: boolean
  allRateLimited?: boolean
  allTerminal?: boolean
  terminalFailureCode?: string
  lastFailureCode?: string
}

export class AggregateDialError extends Error {
  readonly code: string
  readonly attempts: ChannelAttemptRecord[]
  readonly authFailure?: AuthFailureInfo
  readonly allConfigBlocked: boolean
  readonly allRateLimited: boolean
  readonly allTerminal: boolean
  readonly terminalFailureCode?: string
  readonly lastFailureCode?: string

  constructor(
    code: string,
    message: string,
    attempts: ChannelAttemptRecord[],
    options: AggregateDialErrorOptions = {},
  ) {
    super(message)
    this.name = 'AggregateDialError'
    this.code = code
    this.attempts = attempts
    this.authFailure = options.authFailure
    this.allConfigBlocked = options.allConfigBlocked === true
    this.allRateLimited = options.allRateLimited === true
    this.allTerminal = options.allTerminal === true
    this.terminalFailureCode = options.terminalFailureCode
    this.lastFailureCode = options.lastFailureCode
  }
}

export interface DialContext {
  hostDeviceId: string
  hostKey: string
  identity: DeviceIdentity & { accessToken: string }
  pairingCode?: string
  clientName?: string
  profile: DialProfile
  network: NetworkSnapshot
  platform: ClientPlatformHooks
  /** Per-channel rate-limit cooldown map (`channelId -> cooldownUntilMs`). */
  cooldowns?: ReadonlyMap<string, number>
  /** Optional `periodic-sync`-only hint naming the last known-good channel ID. */
  fastPathHintChannelId?: string
  /** Optional total budget override (defaults to `resolveDialBudget(profile).totalMs`). */
  totalBudgetMs?: number
  /** Optional RPC call default timeout passed to `new RpcClient(secure, rpcTimeoutMs)`. */
  rpcTimeoutMs?: number
  onAttempt?: (event: DialAttemptEvent) => void
  signal?: AbortSignal
  now?: () => number
}

export interface DialResult {
  client: RpcClient
  channel: ChannelEndpointDescriptor
  attempts: ChannelAttemptRecord[]
  elapsedMs: number
}

export type PrefilterResult =
  | { eligible: true; budgetCapMs?: number }
  | { eligible: false; reasonCode: string }

export function resolveDialBudget(profile: DialProfile): DialBudget {
  return DIAL_BUDGETS[profile]
}

/**
 * Classifies a single-channel dial failure into the 5 fallback decision classes.
 * Notably:
 * - `PEER_IDENTITY_MISMATCH` / `NOT_PAIRED` / `DEVICE_REVOKED` abort all remaining channels (`TerminalAll`).
 * - `HANDSHAKE_FAILED` and `ANDROID_RELAY_TLS_REQUIRED` stay per-channel (`SkipChannel`) so a bad relay
 *   or one cleartext channel cannot DoS or lock out healthy fallback channels.
 */
export function classifyDialError(error: unknown, parentAborted = false): DialErrorClassification {
  const code = typeof (error as { code?: unknown } | null | undefined)?.code === 'string'
    ? (error as { code: string }).code
    : undefined
  const name = typeof (error as { name?: unknown } | null | undefined)?.name === 'string'
    ? (error as { name: string }).name
    : undefined

  if (parentAborted || code === 'LINK_ABORTED' || name === 'AbortError') {
    return { action: 'Aborted', code: 'LINK_ABORTED' }
  }
  if (code !== undefined && TERMINAL_ALL_CODES.has(code)) {
    return { action: 'TerminalAll', code }
  }
  if (isAccountAuthError(error) && code !== undefined) {
    return { action: 'AuthRequiredChannel', code }
  }
  if (code !== undefined && RATE_LIMITED_CHANNEL_CODES.has(code)) {
    return { action: 'RateLimitedChannel', code }
  }
  return { action: 'SkipChannel', code: code ?? 'SERVER_UNREACHABLE' }
}

function isCleartextWsChannel(ch: ChannelEndpointDescriptor): boolean {
  return isWsLinkDial(ch.dial) && ch.dial.url.trim().toLowerCase().startsWith('ws:')
}

/**
 * Checks platform (Web mixed-content/webRemote) and network-scope eligibility before dialing.
 * Loopback and local-radio channels are never skipped due to offline or cellular network state.
 * Unknown network state (`network.known === false`) fails open.
 */
export function prefilterChannel(
  ch: ChannelEndpointDescriptor,
  driver: ClientChannelDriver,
  network: NetworkSnapshot,
  platform: ClientPlatformHooks,
): PrefilterResult {
  if (!driver.supportedPlatforms.includes(platform.os)) {
    return { eligible: false, reasonCode: 'DRIVER_UNAVAILABLE' }
  }

  if (platform.os === 'web') {
    if (ch.scope === 'local-radio') {
      return { eligible: false, reasonCode: 'DRIVER_UNAVAILABLE' }
    }
    if (ch.capabilities?.webRemote !== true) {
      return { eligible: false, reasonCode: 'WEB_REMOTE_UNSUPPORTED' }
    }
    if (platform.pageProtocol === 'https:' && isCleartextWsChannel(ch)) {
      return { eligible: false, reasonCode: 'WEB_REMOTE_UNSUPPORTED' }
    }
    const wsLoopbackTarget = isWsLinkDial(ch.dial) && isLoopbackOrUnspecifiedHost(ch.dial.url)
    if (ch.scope === 'loopback' || wsLoopbackTarget) {
      const loopbackPage = (platform.pageProtocol === 'http:' || platform.pageProtocol === 'https:')
        && typeof platform.pageHostname === 'string'
        && isLoopbackHost(platform.pageHostname)
      if (!loopbackPage) return { eligible: false, reasonCode: 'WEB_REMOTE_UNSUPPORTED' }
      if (isWsLinkDial(ch.dial) && !isLoopbackHost(ch.dial.url)) {
        return { eligible: false, reasonCode: 'WEB_REMOTE_UNSUPPORTED' }
      }
    }
  }

  if (ch.scope === 'loopback' || ch.scope === 'local-radio') {
    return { eligible: true }
  }

  if (!network.known) {
    return { eligible: true }
  }

  if (!network.online) {
    return { eligible: false, reasonCode: 'NETWORK_OFFLINE' }
  }

  if (ch.scope === 'lan') {
    if (!network.hasWifi && !network.hasEthernet) {
      // Split-tunnel VPNs (e.g. Android API 24-27 or VpnService without merged underlying
      // transports) can report TRANSPORT_VPN alone without Wi-Fi or Cellular; fail open
      // with a short probe budget instead of hard-skipping reachable LAN endpoints.
      if (network.hasVpn && !network.hasCellular) {
        return { eligible: true, budgetCapMs: VPN_SHORT_PROBE_MS }
      }
      return { eligible: false, reasonCode: 'SKIP_NETWORK_SCOPE' }
    }
    return { eligible: true }
  }

  if (ch.scope === 'vpn') {
    if (network.hasVpn) return { eligible: true }
    const requiresVpnInterface = isWsLinkDial(ch.dial) && ch.dial.requiresVpnInterface === true
    if (requiresVpnInterface && !network.hasWifi && !network.hasEthernet) {
      return { eligible: false, reasonCode: 'SKIP_NETWORK_SCOPE' }
    }
    // Without an active OS VPN interface, cap VPN attempts to a short probe so a dead
    // tailnet IP cannot stall fallback to WAN relays while still supporting router-level VPNs.
    return { eligible: true, budgetCapMs: VPN_SHORT_PROBE_MS }
  }

  return { eligible: true }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw Object.assign(
      new Error('Link dial aborted', signal.reason === undefined ? undefined : { cause: signal.reason }),
      { code: 'LINK_ABORTED' },
    )
  }
}

function buildDialQueue(
  orderedChannels: readonly ChannelEndpointDescriptor[],
  registry: ClientChannelRegistry,
  ctx: DialContext,
  nowMs: number,
): { queue: ChannelEndpointDescriptor[]; fastPathChannelId?: string } {
  const enabled = orderedChannels.filter(ch => {
    const localEnabled = (ch as StoredChannelEntry).localEnabled
    return (localEnabled ?? ch.enabled) !== false
  })
  if (ctx.profile !== 'periodic-sync' || !ctx.fastPathHintChannelId || enabled.length <= 1) {
    return { queue: enabled }
  }
  const hintIndex = enabled.findIndex(ch => ch.id === ctx.fastPathHintChannelId)
  if (hintIndex <= 0) {
    return {
      queue: enabled,
      ...(hintIndex === 0 ? { fastPathChannelId: enabled[0]!.id } : {}),
    }
  }
  const hint = enabled[hintIndex]!
  const cooldownUntil = ctx.cooldowns?.get(hint.id) ?? 0
  if (cooldownUntil > nowMs) return { queue: enabled }
  const driver = registry.get(hint.driver)
  if (driver === undefined || driver.validateDescriptor(hint) !== null) return { queue: enabled }
  if (!prefilterChannel(hint, driver, ctx.network, ctx.platform).eligible) return { queue: enabled }

  const reordered = [hint, ...enabled.slice(0, hintIndex), ...enabled.slice(hintIndex + 1)]
  return { queue: reordered, fastPathChannelId: hint.id }
}

const TERMINAL_PRIORITY: Readonly<Record<string, number>> = {
  PEER_IDENTITY_MISMATCH: 4,
  DEVICE_REVOKED: 3,
  NOT_PAIRED: 2,
  PAIRING_REJECTED: 1,
}

function pickHigherSeverityTerminal(
  current: { code: string; message: string } | undefined,
  next: { code: string; message: string },
): { code: string; message: string } {
  if (current === undefined) return next
  return (TERMINAL_PRIORITY[next.code] ?? 0) > (TERMINAL_PRIORITY[current.code] ?? 0) ? next : current
}

function buildAggregateFailure(
  attempts: ChannelAttemptRecord[],
  summary: {
    authFailure?: AuthFailureInfo
    allConfigBlocked: boolean
    allRateLimited: boolean
    allTerminal: boolean
    terminalFailure?: { code: string; message: string }
    allAttemptedTerminal: boolean
    lastFailureCode?: string
  },
): AggregateDialError {
  const {
    authFailure,
    allConfigBlocked,
    allRateLimited,
    allTerminal,
    terminalFailure,
    allAttemptedTerminal,
    lastFailureCode,
  } = summary
  if (allTerminal && terminalFailure !== undefined) {
    return new AggregateDialError(terminalFailure.code, terminalFailure.message, attempts, {
      allConfigBlocked: false,
      allRateLimited: false,
      allTerminal: true,
      terminalFailureCode: terminalFailure.code,
      lastFailureCode: terminalFailure.code,
    })
  }
  if (authFailure !== undefined) {
    const message = relayErrorMessage(
      authFailure.code,
      authFailure.error instanceof Error ? authFailure.error.message : undefined,
    )
    return new AggregateDialError(authFailure.code, message, attempts, {
      authFailure,
      allConfigBlocked,
      allRateLimited,
      allTerminal: false,
      ...(terminalFailure !== undefined ? { terminalFailureCode: terminalFailure.code } : {}),
      lastFailureCode: authFailure.code,
    })
  }
  if (allConfigBlocked) {
    const tlsBlocked = attempts.find(a => a.code === 'ANDROID_RELAY_TLS_REQUIRED')
    const firstConfig = tlsBlocked ?? attempts.find(a => a.code !== undefined && CONFIG_BLOCKED_CODES.has(a.code))
    const code = firstConfig?.code ?? 'INVALID_CHANNEL_CONFIG'
    const message = firstConfig?.message ?? 'No configured channel can be dialed on this device.'
    return new AggregateDialError(code, message, attempts, {
      allConfigBlocked: true,
      allRateLimited: false,
      allTerminal: false,
      lastFailureCode: code,
    })
  }
  if (allRateLimited) {
    const code = lastFailureCode !== undefined && RATE_LIMITED_CHANNEL_CODES.has(lastFailureCode)
      ? lastFailureCode
      : 'RATE_LIMITED'
    return new AggregateDialError(code, relayErrorMessage(code), attempts, {
      allConfigBlocked: false,
      allRateLimited: true,
      allTerminal: false,
      lastFailureCode: code,
    })
  }
  if (allAttemptedTerminal && terminalFailure !== undefined) {
    return new AggregateDialError(terminalFailure.code, terminalFailure.message, attempts, {
      allConfigBlocked: false,
      allRateLimited: false,
      allTerminal: false,
      terminalFailureCode: terminalFailure.code,
      lastFailureCode: terminalFailure.code,
    })
  }
  const detail = lastFailureCode ?? attempts.at(-1)?.code
  const message = detail !== undefined
    ? `All configured channels failed (${detail}).`
    : 'All configured channels failed.'
  return new AggregateDialError('ALL_CHANNELS_FAILED', message, attempts, {
    allConfigBlocked: false,
    allRateLimited: false,
    allTerminal: false,
    ...(terminalFailure !== undefined ? { terminalFailureCode: terminalFailure.code } : {}),
    ...(detail !== undefined ? { lastFailureCode: detail } : {}),
  })
}

function hasEligibleLaterChannel(
  queue: readonly ChannelEndpointDescriptor[],
  startIndex: number,
  registry: ClientChannelRegistry,
  network: NetworkSnapshot,
  platform: ClientPlatformHooks,
): boolean {
  for (let j = startIndex; j < queue.length; j += 1) {
    const candidate = queue[j]!
    const driver = registry.get(candidate.driver)
    if (driver === undefined || !driver.supportedPlatforms.includes(platform.os)) continue
    if (driver.validateDescriptor(candidate) !== null) continue
    if (prefilterChannel(candidate, driver, network, platform).eligible) return true
  }
  return false
}

/**
 * Dials channels strictly sequentially in priority order, applying platform/network
 * pre-filtering, per-channel and total deadline budgets, leak-free transport cleanup,
 * single in-budget `ACCOUNT_AUTH_EXPIRED` token refresh retries, and fallback-safe error handling.
 *
 * Unauthenticated pre-Noise rejections (`NOT_PAIRED`, `DEVICE_REVOKED`, `PAIRING_REJECTED`)
 * and single-channel `PEER_IDENTITY_MISMATCH` never abort remaining fallback channels because
 * every candidate channel independently enforces identical Noise_IK static-key pinning against
 * `ctx.hostKey`. They escalate to `allTerminal: true` only if all enabled channels fail with
 * terminal mismatch/revocation.
 */
export async function dialWithFallback(
  orderedChannels: readonly ChannelEndpointDescriptor[],
  registry: ClientChannelRegistry,
  ctx: DialContext,
): Promise<DialResult> {
  const now = ctx.now ?? Date.now
  const startedAt = now()
  const budget = resolveDialBudget(ctx.profile)
  const totalBudgetMs = ctx.totalBudgetMs ?? budget.totalMs
  const deadlineAt = startedAt + totalBudgetMs
  const attempts: ChannelAttemptRecord[] = []

  throwIfAborted(ctx.signal)

  const { queue, fastPathChannelId } = buildDialQueue(orderedChannels, registry, ctx, startedAt)
  if (queue.length === 0) {
    throw new AggregateDialError(
      'NO_DIALABLE_CHANNELS',
      'No enabled channels are configured for this computer.',
      attempts,
      { allConfigBlocked: true },
    )
  }

  let authFailure: AuthFailureInfo | undefined
  let terminalFailure: { code: string; message: string } | undefined
  let terminalFailedCount = 0
  let configBlockedCount = 0
  let rateLimitedFailedCount = 0
  let nonRateLimitedFailedCount = 0
  let networkOfflineSkippedCount = 0
  let scopeSkippedCount = 0
  let deadlineExceeded = false
  let lastFailureCode: string | undefined

  for (let i = 0; i < queue.length; i += 1) {
    throwIfAborted(ctx.signal)
    const ch = queue[i]!
    const attemptStart = now()

    const driver = registry.get(ch.driver)
    if (driver === undefined || !driver.supportedPlatforms.includes(ctx.platform.os)) {
      attempts.push({
        channelId: ch.id,
        type: ch.type,
        driver: ch.driver,
        outcome: 'skipped',
        code: 'DRIVER_UNAVAILABLE',
        durationMs: 0,
      })
      configBlockedCount += 1
      continue
    }

    const validationError = driver.validateDescriptor(ch)
    if (validationError !== null) {
      attempts.push({
        channelId: ch.id,
        type: ch.type,
        driver: ch.driver,
        outcome: 'skipped',
        code: 'INVALID_CHANNEL_CONFIG',
        message: validationError,
        durationMs: 0,
      })
      configBlockedCount += 1
      continue
    }

    const precheck = prefilterChannel(ch, driver, ctx.network, ctx.platform)
    if (!precheck.eligible) {
      attempts.push({
        channelId: ch.id,
        type: ch.type,
        driver: ch.driver,
        outcome: 'skipped',
        code: precheck.reasonCode,
        durationMs: 0,
      })
      if (CONFIG_BLOCKED_CODES.has(precheck.reasonCode)) configBlockedCount += 1
      else if (precheck.reasonCode === 'NETWORK_OFFLINE') networkOfflineSkippedCount += 1
      else if (precheck.reasonCode === 'SKIP_NETWORK_SCOPE') scopeSkippedCount += 1
      continue
    }

    // Skip rate-limited channels only while at least one later eligible candidate remains;
    // the final eligible candidate still gets a fallback attempt.
    const cooldownUntil = ctx.cooldowns?.get(ch.id) ?? 0
    if (cooldownUntil > attemptStart && hasEligibleLaterChannel(queue, i + 1, registry, ctx.network, ctx.platform)) {
      attempts.push({
        channelId: ch.id,
        type: ch.type,
        driver: ch.driver,
        outcome: 'skipped',
        code: 'CHANNEL_COOLDOWN',
        durationMs: 0,
      })
      continue
    }

    const remainingMs = deadlineAt - now()
    if (remainingMs < MIN_CHANNEL_BUDGET_MS) {
      attempts.push({
        channelId: ch.id,
        type: ch.type,
        driver: ch.driver,
        outcome: 'skipped',
        code: 'TOTAL_DEADLINE_EXCEEDED',
        durationMs: 0,
      })
      deadlineExceeded = true
      break
    }

    let perChannelMs = Math.min(ch.timeoutMs ?? budget.perScopeMs[ch.scope], remainingMs)
    if (precheck.budgetCapMs !== undefined) perChannelMs = Math.min(perChannelMs, precheck.budgetCapMs)
    if (fastPathChannelId === ch.id && i === 0) {
      perChannelMs = Math.min(perChannelMs, PERIODIC_SYNC_FAST_PATH_MAX_MS)
    }
    const perHandshakeMs = Math.min(perChannelMs, Math.max(500, Math.floor(perChannelMs * 0.6)))

    const attemptController = new AbortController()
    let timedOut = false
    const onParentAbort = () => attemptController.abort(ctx.signal?.reason)
    ctx.signal?.addEventListener('abort', onParentAbort, { once: true })
    const timer = setTimeout(() => {
      timedOut = true
      attemptController.abort(Object.assign(new Error(`Channel ${ch.id} timed out`), { code: 'CONNECT_TIMEOUT' }))
    }, perChannelMs)
    ;(timer as { unref?: () => void }).unref?.()

    const emitAttempt = (event: DialAttemptEvent): void => {
      try { ctx.onAttempt?.(event) } catch {}
    }

    const dialOnce = async (forceRefreshAuth: boolean): Promise<RpcClient> => {
      let inner: SecureHandshakeTransport | undefined
      let client: RpcClient | undefined
      try {
        // Bind both driver setup (e.g. /v1/auth-info preflight) and connect() to the
        // per-channel AbortController so no slow preflight can outrun the channel budget.
        inner = await driver.createTransport(ch, {
          hostDeviceId: ctx.hostDeviceId,
          hostKey: ctx.hostKey,
          identity: ctx.identity,
          handshakeTimeoutMs: perHandshakeMs,
          probeCapacity: ctx.profile !== 'periodic-sync' && ctx.profile !== 'resume',
          platform: ctx.platform,
          signal: attemptController.signal,
          forceRefreshAuth,
        })
        if (attemptController.signal.aborted) {
          await inner.close().catch(() => {})
          throw Object.assign(
            new Error(timedOut ? `Channel ${ch.label || ch.id} timed out` : 'Channel dial aborted'),
            { code: timedOut ? 'CONNECT_TIMEOUT' : 'LINK_ABORTED' },
          )
        }
        const secure = new SecureTransport(
          inner,
          ctx.identity,
          { deviceId: ctx.hostDeviceId, identityKey: ctx.hostKey },
          {
            hello: {
              ...(ctx.clientName !== undefined ? { name: ctx.clientName } : {}),
              ...(ctx.pairingCode !== undefined ? { pairingCode: ctx.pairingCode } : {}),
            },
            handshakeTimeoutMs: perHandshakeMs,
          },
        )
        client = new RpcClient(secure, ctx.rpcTimeoutMs)
        await client.connect(attemptController.signal)
        if (ctx.signal?.aborted) {
          await client.close().catch(() => {})
          throw Object.assign(new Error('Link dial aborted'), { code: 'LINK_ABORTED' })
        }
        return client
      } catch (err) {
        // Always settle teardown of partially initialized transports before returning so
        // the next channel never races with a lingering handshake for the same deviceId.
        if (client !== undefined) await client.close().catch(() => {})
        else if (inner !== undefined) await inner.close().catch(() => {})
        throw err
      }
    }

    let invalidatedAuthForError: unknown
    let expiredAuthBeforeRetry: unknown
    try {
      emitAttempt({ phase: 'dialing', channel: ch, index: i, total: queue.length })
      let connectedClient: RpcClient
      try {
        connectedClient = await dialOnce(false)
      } catch (firstErr) {
        if (!attemptController.signal.aborted && isAccountAuthError(firstErr)) {
          ctx.platform.invalidateRelayAuthInfo?.(ch)
          invalidatedAuthForError = firstErr
          if ((firstErr as { code?: unknown })?.code === 'ACCOUNT_AUTH_EXPIRED') {
            expiredAuthBeforeRetry = firstErr
            connectedClient = await dialOnce(true)
          } else {
            throw firstErr
          }
        } else {
          throw firstErr
        }
      }
      const durationMs = Math.max(0, now() - attemptStart)
      attempts.push({
        channelId: ch.id,
        type: ch.type,
        driver: ch.driver,
        outcome: 'connected',
        durationMs,
      })
      emitAttempt({ phase: 'connected', channel: ch, index: i, total: queue.length, durationMs })
      return {
        client: connectedClient,
        channel: ch,
        attempts,
        elapsedMs: Math.max(0, now() - startedAt),
      }
    } catch (rawError) {
      const parentAborted = ctx.signal?.aborted === true
      if (!parentAborted && isAccountAuthError(rawError) && rawError !== invalidatedAuthForError) {
        ctx.platform.invalidateRelayAuthInfo?.(ch)
      }
      // Classify rawError before checking timedOut so a timer firing during transport
      // close() teardown never overwrites PEER_IDENTITY_MISMATCH or auth failures.
      // When parent signal is NOT aborted, an internal per-channel AbortError stays per-channel
      // (SkipChannel) rather than aborting the remaining fallback candidates.
      const rawClassification = classifyDialError(rawError, parentAborted)
      let effectiveError: unknown = rawError
      let classification: DialErrorClassification = rawClassification
      if (!parentAborted && rawClassification.action === 'Aborted') {
        const code = timedOut ? 'CONNECT_TIMEOUT' : 'SERVER_UNREACHABLE'
        effectiveError = Object.assign(
          new Error(
            timedOut ? `Channel ${ch.label || ch.id} timed out` : `Channel ${ch.label || ch.id} aborted`,
            { cause: rawError },
          ),
          { code },
        )
        classification = { action: 'SkipChannel', code }
      }
      const durationMs = Math.max(0, now() - attemptStart)
      const message = effectiveError instanceof Error ? effectiveError.message : String(effectiveError)
      attempts.push({
        channelId: ch.id,
        type: ch.type,
        driver: ch.driver,
        outcome: classification.action === 'TerminalAll' ? 'terminal' : 'failed',
        code: classification.code,
        message,
        durationMs,
      })
      emitAttempt({
        phase: 'failed',
        channel: ch,
        index: i,
        total: queue.length,
        code: classification.code,
        durationMs,
      })

      if (classification.action === 'Aborted') {
        // Wrap in a fresh Error instead of mutating caught instances via Object.assign,
        // because WebIDL DOMException.code (from aborted fetch()) is a getter-only property.
        throw Object.assign(
          new Error(message, { cause: effectiveError }),
          { code: classification.code, attempts },
        )
      }

      lastFailureCode = classification.code
      if (classification.action === 'TerminalAll') {
        // Do NOT abort remaining fallback channels on an unauthenticated pre-Noise
        // rejection or single-channel identity mismatch (e.g. colliding RFC1918 LAN host
        // or compromised higher-priority relay). Every later channel still enforces full
        // Noise_IK pinning against ctx.hostKey; escalate to allTerminal only if all fail.
        terminalFailedCount += 1
        terminalFailure = pickHigherSeverityTerminal(terminalFailure, { code: classification.code, message })
      } else if (classification.action === 'AuthRequiredChannel') {
        authFailure ??= {
          channelId: ch.id,
          url: isWsLinkDial(ch.dial) ? ch.dial.url : undefined,
          code: classification.code,
          error: effectiveError,
        }
      } else {
        // Preserve ACCOUNT_AUTH_EXPIRED when the forced-refresh retry times out or hits
        // a transient network failure so callers still receive the actionable re-auth signal.
        if (expiredAuthBeforeRetry !== undefined) {
          authFailure ??= {
            channelId: ch.id,
            url: isWsLinkDial(ch.dial) ? ch.dial.url : undefined,
            code: 'ACCOUNT_AUTH_EXPIRED',
            error: expiredAuthBeforeRetry,
          }
        }
        if (classification.action === 'RateLimitedChannel') {
          rateLimitedFailedCount += 1
        } else if (CONFIG_BLOCKED_CODES.has(classification.code)) {
          configBlockedCount += 1
        } else {
          nonRateLimitedFailedCount += 1
        }
      }
    } finally {
      clearTimeout(timer)
      ctx.signal?.removeEventListener('abort', onParentAbort)
    }
  }

  // Only report allConfigBlocked when every enabled channel in queue is deterministically
  // config-blocked. Report allRateLimited whenever every actually dial-eligible channel
  // failed due to relay capacity/rate-limiting. Report allTerminal only when every enabled
  // channel was attempted (none skipped for scope/offline/auth/deadline) and hit a terminal
  // mismatch or pairing revocation code.
  const allConfigBlocked = configBlockedCount === queue.length
  const allRateLimited = authFailure === undefined
    && rateLimitedFailedCount > 0
    && nonRateLimitedFailedCount === 0
    && terminalFailedCount === 0
    && networkOfflineSkippedCount === 0
    && !deadlineExceeded
  const allAttemptedTerminal = authFailure === undefined
    && terminalFailedCount > 0
    && nonRateLimitedFailedCount === 0
    && rateLimitedFailedCount === 0
    && networkOfflineSkippedCount === 0
    && !deadlineExceeded
  const allTerminal = allAttemptedTerminal && scopeSkippedCount === 0
  throw buildAggregateFailure(attempts, {
    authFailure,
    allConfigBlocked,
    allRateLimited,
    allTerminal,
    terminalFailure,
    allAttemptedTerminal,
    lastFailureCode,
  })
}
