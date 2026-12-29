// Opportunistic higher-priority channel upgrade coordinator.
// Safely upgrades an active lower-priority link (e.g. cloud relay) back to a strictly
// higher-priority channel (e.g. direct LAN or VPN) after network changes stabilize,
// without disturbing active transfers or causing false-positive disconnects.

import {
  prefilterChannel,
  resolveOrderedChannels,
  type ChannelAttemptRecord,
  type ChannelEndpointDescriptor,
  type ClientChannelRegistry,
  type ClientPlatformHooks,
  type ClientTransportContext,
  type NetworkSnapshot,
  type ProbeReachableResult,
} from '../../../link/src/index.ts'
import type { PhoneIdentity, SavedComputer } from '../store.ts'
import { hasActiveTransferHolds, onTransferHoldsIdle } from './transfer-hold.ts'

export const UPGRADE_DEBOUNCE_MS = 3_000
export const FOREGROUND_UPGRADE_HYSTERESIS_MS = 60_000
export const KEEPALIVE_UPGRADE_HYSTERESIS_MS = 180_000
export const UPGRADE_PROBE_FAILURE_COOLDOWN_MS = 300_000
export const UPGRADE_PROBE_TIMEOUT_MS = 2_500

const RELAY_CHANNEL_TYPES = new Set([
  'builtin:official-relay',
  'builtin:custom-relay',
])

export interface FindUpgradeCandidatesInput {
  computer: SavedComputer
  activeChannel: ChannelEndpointDescriptor | null
  network: NetworkSnapshot
  platform: ClientPlatformHooks
  registry: ClientChannelRegistry
  nowMs: number
  failureCooldowns?: ReadonlyMap<string, number>
  dialCooldowns?: ReadonlyMap<string, number>
}

/**
 * Strict non-invasive probe verification gate for opportunistic channel upgrades:
 * - Rejects unreachable probes, auth-required probes, colliding `hostDeviceId`s, and any
 *   channel whose live encrypted `link-channels` snapshot explicitly reports `hostOnline === false`.
 * - Rule 1 (direct-host allowlist): `probe.reachable === true && !probe.authRequired && probe.kind === 'direct-host'`
 *   ONLY for non-relay direct channels (never `builtin:official-relay` / `builtin:custom-relay`
 *   or `capabilities.directHost === false`, and never treating `probe.kind === 'custom'` as direct).
 * - Rule 2 (relay / custom): `probe.reachable === true && !probe.authRequired && candidate.hostOnline === true`
 *   (cross-checked against live encrypted `link-channels` host status).
 */
export function isProbeApprovedForUpgrade(
  candidate: ChannelEndpointDescriptor,
  probe: ProbeReachableResult,
  expectedHostDeviceId?: string,
): boolean {
  if (probe.reachable !== true) return false
  if (probe.authRequired === true) return false
  if (expectedHostDeviceId !== undefined
    && probe.hostDeviceId !== undefined
    && probe.hostDeviceId !== expectedHostDeviceId) {
    return false
  }
  if (candidate.hostOnline === false) return false
  if (probe.kind === 'direct-host') {
    const isKnownRelay = RELAY_CHANNEL_TYPES.has(candidate.type) || candidate.capabilities?.directHost === false
    if (!isKnownRelay) return true
    return candidate.hostOnline === true
  }
  return candidate.hostOnline === true
}

/**
 * Returns strictly higher-priority channels (index < activeIndex in `resolveOrderedChannels`)
 * that pass driver lookup, descriptor validation, `prefilterChannel`, and cooldown gates.
 */
export function findUpgradeCandidates(input: FindUpgradeCandidatesInput): ChannelEndpointDescriptor[] {
  const {
    computer,
    activeChannel,
    network,
    platform,
    registry,
    nowMs,
    failureCooldowns,
    dialCooldowns,
  } = input
  if (activeChannel === null) return []
  if (network.known && !network.online) return []

  const ordered = resolveOrderedChannels(computer)
  const activeIndex = ordered.findIndex(ch => ch.id === activeChannel.id)
  if (activeIndex <= 0) return []

  const candidates: ChannelEndpointDescriptor[] = []
  for (let i = 0; i < activeIndex; i += 1) {
    const candidate = ordered[i]!
    const driver = registry.get(candidate.driver)
    if (driver === undefined || typeof driver.probeReachable !== 'function') continue
    if (!driver.supportedPlatforms.includes(platform.os)) continue
    if (driver.validateDescriptor(candidate) !== null) continue
    if (!prefilterChannel(candidate, driver, network, platform).eligible) continue
    if ((failureCooldowns?.get(candidate.id) ?? 0) > nowMs) continue
    if ((dialCooldowns?.get(candidate.id) ?? 0) > nowMs) continue
    candidates.push(candidate)
  }
  return candidates
}

export interface ChannelUpgradeCoordinatorOptions {
  mode: 'foreground' | 'keepalive'
  registry: ClientChannelRegistry
  getPlatform: () => ClientPlatformHooks
  getComputer: () => SavedComputer | undefined
  getIdentity: () => PhoneIdentity | undefined
  getActiveChannel: () => ChannelEndpointDescriptor | null
  /** True only while a live session is active and eligible to consider an upgrade. */
  canUpgradeNow: () => boolean
  /**
   * Called after probe approval and final safety checks succeed.
   * Caller performs graceful cutover (`upgrading = true`, `await client.close()`, 0 ms reconnect).
   */
  onUpgrade: (candidate: ChannelEndpointDescriptor, probe: ProbeReachableResult) => void | Promise<void>
  /** Optional shared per-channel rate-limit cooldown map from FallbackDialer. */
  dialCooldowns?: ReadonlyMap<string, number>
  debounceMs?: number
  hysteresisMs?: number
  failureCooldownMs?: number
  probeTimeoutMs?: number
  now?: () => number
  hasActiveTransferHolds?: () => boolean
  onTransferHoldsIdle?: (listener: () => void) => () => void
}

export interface ChannelUpgradeCoordinator {
  onNetworkChange(snapshot: NetworkSnapshot): void
  /**
   * Feeds the post-cutover dial result back into the coordinator so a promoted candidate
   * that fails Noise_IK / handshake / connect (e.g. a colliding or rogue LAN responder)
   * enters the 5-minute cooldown instead of thrashing the healthy lower-priority link.
   */
  recordCutoverOutcome(connectedChannelId: string | null, attempts?: readonly ChannelAttemptRecord[]): void
  /**
   * Clears failure cooldowns for channels whose encrypted `link-channels` snapshot just
   * transitioned `hostOnline` to `true`, so reachable relays are not stuck in 5m backoff.
   */
  onHostChannelOnline(channelIds: string | Iterable<string>): void
  /** Cancels pending debounce, transfer-hold wait, and in-flight probes while keeping cooldown/hysteresis state. */
  cancelPending(): void
  /** Clears per-channel probe-failure cooldowns (e.g. after explicit user channel edits or reconnectNow). */
  clearCooldowns(): void
  /** Permanently cancels all timers, listeners, and in-flight probes on unmount / host switch / exit. */
  dispose(): void
}

export function createChannelUpgradeCoordinator(
  options: ChannelUpgradeCoordinatorOptions,
): ChannelUpgradeCoordinator {
  const debounceMs = options.debounceMs ?? UPGRADE_DEBOUNCE_MS
  const hysteresisMs = options.hysteresisMs ?? (
    options.mode === 'keepalive' ? KEEPALIVE_UPGRADE_HYSTERESIS_MS : FOREGROUND_UPGRADE_HYSTERESIS_MS
  )
  const failureCooldownMs = options.failureCooldownMs ?? UPGRADE_PROBE_FAILURE_COOLDOWN_MS
  const probeTimeoutMs = options.probeTimeoutMs ?? UPGRADE_PROBE_TIMEOUT_MS
  const now = options.now ?? Date.now
  const checkTransferHolds = options.hasActiveTransferHolds ?? hasActiveTransferHolds
  const subscribeTransferIdle = options.onTransferHoldsIdle ?? onTransferHoldsIdle

  const failureCooldowns = new Map<string, number>()
  let pendingUpgradeChannelId: string | null = null
  let lastUpgradeAt: number | undefined
  let latestNetwork: NetworkSnapshot | undefined
  let debounceTimer: ReturnType<typeof setTimeout> | undefined
  let offTransferIdle: (() => void) | undefined
  let activeProbeAbort: AbortController | undefined
  let generation = 0
  let disposed = false

  const clearDebounce = () => {
    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer)
      debounceTimer = undefined
    }
  }

  const clearTransferWait = () => {
    if (offTransferIdle !== undefined) {
      offTransferIdle()
      offTransferIdle = undefined
    }
  }

  const abortInFlightProbe = () => {
    if (activeProbeAbort !== undefined) {
      const controller = activeProbeAbort
      activeProbeAbort = undefined
      controller.abort(Object.assign(new Error('Upgrade probe cancelled'), { code: 'LINK_ABORTED' }))
    }
  }

  const cancelPending = () => {
    generation += 1
    clearDebounce()
    clearTransferWait()
    abortInFlightProbe()
  }

  const deferUntilTransfersIdle = (runGen: number) => {
    clearTransferWait()
    offTransferIdle = subscribeTransferIdle(() => {
      clearTransferWait()
      if (disposed || runGen !== generation) return
      void evaluate(runGen)
    })
  }

  const probeCandidate = async (
    candidate: ChannelEndpointDescriptor,
    computer: SavedComputer,
    identity: PhoneIdentity,
    platform: ClientPlatformHooks,
    runGen: number,
  ): Promise<{ cancelled: boolean; probe: ProbeReachableResult }> => {
    const driver = options.registry.get(candidate.driver)
    if (driver === undefined || typeof driver.probeReachable !== 'function') {
      return { cancelled: false, probe: { reachable: false, kind: 'relay-server', code: 'DRIVER_UNAVAILABLE' } }
    }
    const controller = new AbortController()
    activeProbeAbort = controller
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort(Object.assign(new Error(`Upgrade probe for ${candidate.id} timed out`), { code: 'CONNECT_TIMEOUT' }))
    }, probeTimeoutMs)
    ;(timer as { unref?: () => void }).unref?.()

    const ctx: ClientTransportContext = {
      hostDeviceId: computer.hostDeviceId,
      hostKey: computer.hostKey,
      identity,
      handshakeTimeoutMs: probeTimeoutMs,
      probeCapacity: false,
      platform,
      signal: controller.signal,
    }
    try {
      const result = await driver.probeReachable(candidate, ctx)
      const cancelled = disposed || runGen !== generation
      if (timedOut && !cancelled) {
        return { cancelled: false, probe: { reachable: false, kind: result.kind, code: 'CONNECT_TIMEOUT' } }
      }
      return { cancelled, probe: result }
    } catch (err) {
      const cancelled = disposed || runGen !== generation
      const code = timedOut
        ? 'CONNECT_TIMEOUT'
        : (typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : 'SERVER_UNREACHABLE')
      return { cancelled, probe: { reachable: false, kind: 'relay-server', code } }
    } finally {
      clearTimeout(timer)
      if (activeProbeAbort === controller) activeProbeAbort = undefined
    }
  }

  const evaluate = async (runGen: number): Promise<void> => {
    if (disposed || runGen !== generation) return
    if (!options.canUpgradeNow()) return
    const network = latestNetwork
    if (network === undefined || (network.known && !network.online)) return

    const currentNow = now()
    if (lastUpgradeAt !== undefined && (currentNow - lastUpgradeAt) < hysteresisMs) return

    const computer = options.getComputer()
    const identity = options.getIdentity()
    if (computer === undefined || identity === undefined) return
    const platform = options.getPlatform()

    const candidates = findUpgradeCandidates({
      computer,
      activeChannel: options.getActiveChannel(),
      network,
      platform,
      registry: options.registry,
      nowMs: currentNow,
      failureCooldowns,
      dialCooldowns: options.dialCooldowns,
    })
    if (candidates.length === 0) return

    if (checkTransferHolds()) {
      deferUntilTransfersIdle(runGen)
      return
    }

    for (const candidate of candidates) {
      if (disposed || runGen !== generation || !options.canUpgradeNow()) return
      if (checkTransferHolds()) {
        deferUntilTransfersIdle(runGen)
        return
      }

      const { cancelled, probe } = await probeCandidate(candidate, computer, identity, platform, runGen)
      if (cancelled || disposed || runGen !== generation) return

      // Never cut over while a transfer started mid-probe; wait for transfers to finish
      // and re-verify both network eligibility and reachability fresh before closing.
      if (checkTransferHolds()) {
        deferUntilTransfersIdle(runGen)
        return
      }

      if (!options.canUpgradeNow()) return

      // Re-check latest computer/network/channel ordering in case link-channels sync or
      // user edits changed hostOnline or channel priority while the probe was in flight.
      const freshComputer = options.getComputer()
      const freshNetwork = latestNetwork
      if (freshComputer === undefined || freshNetwork === undefined || (freshNetwork.known && !freshNetwork.online)) {
        return
      }
      const freshCandidates = findUpgradeCandidates({
        computer: freshComputer,
        activeChannel: options.getActiveChannel(),
        network: freshNetwork,
        platform: options.getPlatform(),
        registry: options.registry,
        nowMs: now(),
        failureCooldowns,
        dialCooldowns: options.dialCooldowns,
      })
      const freshCandidate = freshCandidates.find(ch => ch.id === candidate.id)
      if (freshCandidate === undefined) continue

      if (!isProbeApprovedForUpgrade(freshCandidate, probe, freshComputer.hostDeviceId)) {
        failureCooldowns.set(candidate.id, now() + failureCooldownMs)
        continue
      }

      const cutoverNow = now()
      if (lastUpgradeAt !== undefined && (cutoverNow - lastUpgradeAt) < hysteresisMs) return
      if (checkTransferHolds()) {
        deferUntilTransfersIdle(runGen)
        return
      }

      lastUpgradeAt = cutoverNow
      pendingUpgradeChannelId = freshCandidate.id
      generation += 1
      try {
        await options.onUpgrade(freshCandidate, probe)
      } catch {
        // Cutover errors are handled inside the session owner; never leak unhandled rejections.
      }
      return
    }
  }

  return {
    onNetworkChange(snapshot: NetworkSnapshot) {
      if (disposed) return
      latestNetwork = snapshot
      // Always cancel any in-flight debounce, transfer-hold deferral, or probe so a
      // flapping network restarts the 3 s stability window from the newest snapshot.
      cancelPending()
      if (snapshot.known && !snapshot.online) return
      if (!options.canUpgradeNow()) return
      const computer = options.getComputer()
      if (computer === undefined) return
      const candidates = findUpgradeCandidates({
        computer,
        activeChannel: options.getActiveChannel(),
        network: snapshot,
        platform: options.getPlatform(),
        registry: options.registry,
        nowMs: now(),
        failureCooldowns,
        dialCooldowns: options.dialCooldowns,
      })
      if (candidates.length === 0) return

      const runGen = generation
      debounceTimer = setTimeout(() => {
        debounceTimer = undefined
        void evaluate(runGen)
      }, debounceMs)
      ;(debounceTimer as { unref?: () => void }).unref?.()
    },

    recordCutoverOutcome(connectedChannelId: string | null, attempts?: readonly ChannelAttemptRecord[]) {
      if (disposed || pendingUpgradeChannelId === null) return
      const targetId = pendingUpgradeChannelId
      pendingUpgradeChannelId = null
      if (connectedChannelId === targetId) {
        failureCooldowns.delete(targetId)
        return
      }
      // Put the promoted candidate into cooldown whenever the cutover did not land on it
      // (including when the promoted direct-host candidate failed handshake/identity checks
      // and FallbackDialer fell back to a lower-priority relay).
      const targetAttempt = attempts?.find(a => a.channelId === targetId)
      if (targetAttempt === undefined || targetAttempt.outcome !== 'connected') {
        failureCooldowns.set(targetId, now() + failureCooldownMs)
      }
    },

    onHostChannelOnline(channelIds: string | Iterable<string>) {
      if (disposed) return
      if (typeof channelIds === 'string') {
        failureCooldowns.delete(channelIds)
        return
      }
      for (const id of channelIds) failureCooldowns.delete(id)
    },

    cancelPending,

    clearCooldowns() {
      pendingUpgradeChannelId = null
      failureCooldowns.clear()
    },

    dispose() {
      if (disposed) return
      disposed = true
      pendingUpgradeChannelId = null
      cancelPending()
      failureCooldowns.clear()
      latestNetwork = undefined
    },
  }
}
