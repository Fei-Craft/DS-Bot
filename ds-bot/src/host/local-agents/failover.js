// Same-engine cross-account quota failover, cooldown tracking, and recovery.
//
// A Bot stays bound to its configured local-agent route (e.g. `local-antigravity`
// or `local-antigravity@work`). When that route hits `LOCAL_AGENT_QUOTA`, this
// pool selects a healthy signed-in sibling of the exact same CLI engine without
// rewriting the Bot's saved model config, tracks per-route cooldown deadlines
// parsed from CLI error text or quota meters, and returns cleanly once cooldowns
// expire or credentials/quota recover.
import { fingerprintsComparable } from './accounts.js'
import { ENGINES, splitProfileRoute } from './engines.js'

export const DEFAULT_COOLDOWN_MS = 5 * 60_000
const ESCALATED_COOLDOWN_MS = [5 * 60_000, 15 * 60_000, 30 * 60_000]
export const MIN_COOLDOWN_MS = 15_000
export const MAX_COOLDOWN_MS = 7 * 24 * 60 * 60_000

const clampCooldown = ms => Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, Math.round(ms)))

export function baseRouteOf(route) {
  if (typeof route !== 'string' || route === '') return null
  const split = splitProfileRoute(route)
  if (split !== null) return split.baseRoute
  return Object.hasOwn(ENGINES, route) ? route : null
}

function parseCompoundDurationMs(text) {
  // Matches compound reset strings like "Resets in 71h49m38s", "resets in 1d 2h",
  // "try again in 15 minutes", "retry after 90s", "available in 2h 15m".
  const trigger = /\b(?:resets?|retry|try again|available|wait|cooldown|limit resets?)\s*(?:in|after)?\s*[:=]?\s*((?:\d+(?:\.\d+)?\s*(?:days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?![a-z])[\s,]*){1,4})/i.exec(text)
  if (trigger === null) return null
  const body = trigger[1]
  const unitRe = /(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?![a-z])/gi
  let totalMs = 0
  let matched = false
  for (let m = unitRe.exec(body); m !== null; m = unitRe.exec(body)) {
    const value = Number(m[1])
    if (!Number.isFinite(value) || value < 0) continue
    const unit = m[2].toLowerCase()
    matched = true
    if (unit.startsWith('d')) totalMs += value * 24 * 3_600_000
    else if (unit.startsWith('h')) totalMs += value * 3_600_000
    else if (unit.startsWith('m')) totalMs += value * 60_000
    else if (unit.startsWith('s')) totalMs += value * 1_000
  }
  return matched && totalMs > 0 ? totalMs : null
}

function parseIsoResetMs(text, nowMs) {
  const match = /\b(?:resets?|until|after|at)\s+(?:at\s+)?(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))\b/i.exec(text)
  if (match === null) return null
  const target = Date.parse(match[1])
  if (!Number.isFinite(target) || target <= nowMs) return null
  return target - nowMs
}

function activeNumericWindows(quotaView) {
  if (quotaView?.status !== 'ok' || !Array.isArray(quotaView.groups)) return []
  const windows = []
  for (const group of quotaView.groups) {
    for (const win of group?.windows ?? []) {
      if (win?.disabled === true) continue
      if (typeof win?.remainingFraction === 'number' && Number.isFinite(win.remainingFraction)) {
        windows.push(win)
      }
    }
  }
  return windows
}

function allQuotaWindows(quotaView) {
  if (quotaView?.status !== 'ok' || !Array.isArray(quotaView.groups)) return []
  const windows = []
  for (const group of quotaView.groups) {
    for (const win of group?.windows ?? []) {
      if (win && typeof win === 'object') windows.push(win)
    }
  }
  return windows
}

function earliestFutureResetAt(windows, nowMs) {
  let earliest = null
  for (const win of windows) {
    if (typeof win?.resetAt === 'number' && Number.isFinite(win.resetAt) && win.resetAt > nowMs) {
      if (earliest === null || win.resetAt < earliest) earliest = win.resetAt
    }
  }
  return earliest
}

// Extracts the earliest blocking reset time from an already-fetched quota snapshot.
function quotaResetAfterExhaustionMs(quotaView, nowMs) {
  if (quotaView?.status === 'ok' && quotaView.ordinaryUsageAllowed === false) {
    const earliest = earliestFutureResetAt(allQuotaWindows(quotaView), nowMs)
    return earliest === null ? null : earliest - nowMs
  }
  const windows = activeNumericWindows(quotaView)
  let earliest = null
  for (const win of windows) {
    if (win.remainingFraction <= 0 && typeof win.resetAt === 'number' && win.resetAt > nowMs) {
      if (earliest === null || win.resetAt < earliest) earliest = win.resetAt
    }
  }
  return earliest === null ? null : earliest - nowMs
}

// A route is passively treated as exhausted from cached quota only when every
// active numeric window is depleted and carries a future reset timestamp, or when
// the snapshot explicitly denies ordinary usage (`ordinaryUsageAllowed: false`).
function passiveQuotaCooldown(quotaView, nowMs) {
  if (quotaView?.stale === true) return null
  if (quotaView?.status === 'ok' && quotaView.ordinaryUsageAllowed === false) {
    const windows = allQuotaWindows(quotaView)
    const hasResetTimestamp = windows.some(win => typeof win.resetAt === 'number' && Number.isFinite(win.resetAt))
    const earliestReset = earliestFutureResetAt(windows, nowMs)
    if (hasResetTimestamp && earliestReset === null) return null
    const fetchedAt = typeof quotaView.fetchedAt === 'number' && Number.isFinite(quotaView.fetchedAt)
      ? quotaView.fetchedAt
      : null
    if (earliestReset === null && fetchedAt === null) return null
    const cooldownUntil = earliestReset ?? (fetchedAt + DEFAULT_COOLDOWN_MS)
    if (nowMs >= cooldownUntil) return null
    return {
      exhaustedAt: fetchedAt ?? nowMs,
      cooldownUntil,
      remainingMs: Math.max(0, cooldownUntil - nowMs),
      resetsAtKnown: earliestReset !== null,
      reason: 'ordinary-usage-denied',
      source: 'quota-probe',
    }
  }
  const windows = activeNumericWindows(quotaView)
  if (windows.length === 0) return null
  let earliestReset = null
  for (const win of windows) {
    if (win.remainingFraction > 0) return null
    if (typeof win.resetAt === 'number' && win.resetAt > nowMs) {
      if (earliestReset === null || win.resetAt < earliestReset) earliestReset = win.resetAt
    }
  }
  if (earliestReset === null) return null
  return {
    exhaustedAt: quotaView.fetchedAt ?? nowMs,
    cooldownUntil: earliestReset,
    remainingMs: earliestReset - nowMs,
    resetsAtKnown: true,
    reason: 'quota-meter-exhausted',
    source: 'quota-probe',
  }
}

export function quotaViewProvesHealthy(quotaView, sinceMs = 0) {
  if (quotaView?.status !== 'ok' || quotaView.stale === true || quotaView.ordinaryUsageAllowed === false) return false
  if (sinceMs > 0) {
    if (typeof quotaView.fetchedAt !== 'number' || !Number.isFinite(quotaView.fetchedAt) || quotaView.fetchedAt <= sinceMs) {
      return false
    }
  }
  const windows = activeNumericWindows(quotaView)
  if (windows.length === 0) return false
  return windows.every(win => win.remainingFraction > 0)
}

function minRemainingFractionOf(quotaView) {
  if (quotaView?.stale === true) return null
  const windows = activeNumericWindows(quotaView)
  if (windows.length === 0) return null
  let min = 1
  for (const win of windows) {
    if (win.remainingFraction < min) min = win.remainingFraction
  }
  return min
}

export function parseQuotaCooldownMs(error, { now = Date.now(), quotaView = null, consecutiveExhaustions = 1 } = {}) {
  const providerAfter = error?.providerRetryAfterMs ?? error?.retryAfterMs
  if (typeof providerAfter === 'number' && Number.isFinite(providerAfter) && providerAfter > 0) {
    const cooldownMs = clampCooldown(providerAfter)
    return { cooldownMs, cooldownUntil: now + cooldownMs, resetsAtKnown: true }
  }
  const message = typeof error === 'string' ? error : String(error?.message ?? '')
  if (message !== '') {
    const fromDuration = parseCompoundDurationMs(message)
    if (fromDuration !== null) {
      const cooldownMs = clampCooldown(fromDuration)
      return { cooldownMs, cooldownUntil: now + cooldownMs, resetsAtKnown: true }
    }
    const fromIso = parseIsoResetMs(message, now)
    if (fromIso !== null) {
      const cooldownMs = clampCooldown(fromIso)
      return { cooldownMs, cooldownUntil: now + cooldownMs, resetsAtKnown: true }
    }
  }
  const fromQuota = quotaResetAfterExhaustionMs(quotaView, now)
  if (fromQuota !== null) {
    const cooldownMs = clampCooldown(fromQuota)
    return { cooldownMs, cooldownUntil: now + cooldownMs, resetsAtKnown: true }
  }
  const idx = Math.min(Math.max(0, (Number.isInteger(consecutiveExhaustions) ? consecutiveExhaustions : 1) - 1), ESCALATED_COOLDOWN_MS.length - 1)
  const cooldownMs = ESCALATED_COOLDOWN_MS[idx]
  return { cooldownMs, cooldownUntil: now + cooldownMs, resetsAtKnown: false }
}

export function formatCooldownRemaining(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return 'now'
  const totalSeconds = Math.max(1, Math.ceil(ms / 1_000))
  if (totalSeconds < 60) return `${totalSeconds}s`
  const totalMinutes = Math.ceil(totalSeconds / 60)
  if (totalMinutes < 60) return `${totalMinutes}m`
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  if (hours < 24) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`
  const days = Math.floor(hours / 24)
  const remHours = hours % 24
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`
}

const accountCooldownKey = (route, fingerprint) => `${route}::${fingerprint}`
const normalizeFingerprint = value => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null)

export class QuotaFailoverPool {
  constructor({ now = Date.now } = {}) {
    this.now = now
    // A warm worker can outlive an account change even on a healthy route.
    this.currentAccounts = new Map()
    this.cooldowns = new Map()         // route -> { route, baseRoute, accountFingerprint, exhaustedAt, cooldownUntil, resetsAtKnown, consecutiveExhaustions, reason }
    this.accountCooldowns = new Map()  // `${route}::${fingerprint}` -> same entry shape (survives external account swap)
    this.generations = new Map()       // route -> monotonically increasing cooldown generation
    this.history = new Map()           // route -> { lastExhaustedAt, consecutiveExhaustions }
    this.sessionRoutes = new Map()     // sessionId -> { requestedRoute, activeRoute, fromRoute, switchedAt, cooldownUntil }
  }

  markExhausted(route, { error, quotaView = null, reason, accountFingerprint = null } = {}) {
    if (typeof route !== 'string' || route === '') return null
    const nowMs = this.now()
    const fp = normalizeFingerprint(accountFingerprint)
    const current = this.currentAccounts.get(route)
    const stale = current !== undefined && fp !== null && fingerprintsComparable(current, fp) && current !== fp
    const prev = stale ? this.accountCooldowns.get(accountCooldownKey(route, fp)) : this.history.get(route)
    const consecutiveExhaustions = (prev?.consecutiveExhaustions ?? 0) + 1
    const { cooldownMs, cooldownUntil, resetsAtKnown } = parseQuotaCooldownMs(error, {
      now: nowMs,
      quotaView: stale ? null : quotaView,
      consecutiveExhaustions,
    })
    const entry = {
      route,
      baseRoute: baseRouteOf(route),
      accountFingerprint: fp,
      exhaustedAt: nowMs,
      cooldownUntil,
      remainingMs: cooldownMs,
      resetsAtKnown,
      consecutiveExhaustions,
      reason: typeof reason === 'string' && reason.trim() !== ''
        ? reason.trim()
        : (typeof error?.message === 'string' && error.message.trim() !== '' ? error.message.trim().slice(0, 240) : 'quota-exhausted'),
      source: 'runtime',
    }
    if (fp !== null) this.accountCooldowns.set(accountCooldownKey(route, fp), entry)
    if (stale) return { ...entry, archived: true }
    const existing = this.cooldowns.get(route)
    if (fp === null && existing?.accountFingerprint != null) {
      this.accountCooldowns.delete(accountCooldownKey(route, existing.accountFingerprint))
    }
    this.cooldowns.set(route, entry)
    this.history.set(route, { lastExhaustedAt: nowMs, consecutiveExhaustions })
    // Every fresh exhaustion bumps the generation so a success report from a request
    // that STARTED before this evidence landed can no longer erase it.
    this.generations.set(route, (this.generations.get(route) ?? 0) + 1)
    return { ...entry }
  }

  // Re-evaluates `route` against the active CLI account's stable fingerprint.
  // - Unknown fingerprint (`null`): fail closed (preserves existing cooldown).
  // - Same fingerprint: preserves unexpired cooldown; prunes expired cooldown.
  // - Different fingerprint (external account swap A -> B): archives A's cooldown
  //   under `accountCooldowns` and clears `route` unless B itself has an unexpired
  //   cooldown, in which case B's cooldown is restored.
  // - Swap back (B -> A while A is still cooling): restores A's original `cooldownUntil`.
  syncAccount(route, currentFingerprint, { prune = true } = {}) {
    if (typeof route !== 'string' || route === '') {
      return { changed: false, switched: false, restored: false, expired: false, previousFingerprint: null, accountFingerprint: null, activeCooldown: null }
    }
    const nowMs = this.now()
    const fp = normalizeFingerprint(currentFingerprint)
    let expired = false

    if (prune) {
      for (const [key, saved] of this.accountCooldowns) {
        if (nowMs >= saved.cooldownUntil) this.accountCooldowns.delete(key)
      }
    }
    let active = this.cooldowns.get(route)
    if (prune && active !== undefined && nowMs >= active.cooldownUntil) {
      this.cooldowns.delete(route)
      if (active.accountFingerprint !== null) this.accountCooldowns.delete(accountCooldownKey(route, active.accountFingerprint))
      active = undefined
      expired = true
    }

    if (fp === null) {
      return {
        changed: expired,
        switched: false,
        restored: false,
        expired,
        previousFingerprint: active?.accountFingerprint ?? null,
        accountFingerprint: null,
        activeCooldown: active ? { ...active, remainingMs: Math.max(0, active.cooldownUntil - nowMs) } : null,
      }
    }

    const previousAccount = this.currentAccounts.get(route)
    // Different key IDs (e.g. missing/replaced quota-fingerprint.key) cannot prove
    // an account switch: fail closed and keep existing cooldowns and owner intact.
    if (active !== undefined && active.accountFingerprint !== null && !fingerprintsComparable(active.accountFingerprint, fp)) {
      // Fail closed on the cooldown, but advance currentAccounts so a real swap
      // under the new keyId is comparable once the cooldown expires.
      this.currentAccounts.set(route, fp)
      return {
        changed: expired,
        switched: false,
        restored: false,
        expired,
        keyMismatch: true,
        previousFingerprint: active.accountFingerprint,
        accountFingerprint: null,
        activeCooldown: { ...active, remainingMs: Math.max(0, active.cooldownUntil - nowMs) },
      }
    }
    if (previousAccount !== undefined && !fingerprintsComparable(previousAccount, fp)) {
      this.currentAccounts.set(route, fp)
      return {
        changed: expired,
        switched: false,
        restored: false,
        expired,
        keyMismatch: true,
        previousFingerprint: previousAccount,
        accountFingerprint: null,
        activeCooldown: active ? { ...active, remainingMs: Math.max(0, active.cooldownUntil - nowMs) } : null,
      }
    }
    this.currentAccounts.set(route, fp)
    const accountChanged = previousAccount !== undefined && previousAccount !== fp
    const invalidateWarmRoute = () => {
      this.history.delete(route)
      this.generations.set(route, this.generationOf(route) + 1)
      for (const [id, info] of this.sessionRoutes) {
        if (info.activeRoute === route || info.requestedRoute === route) this.sessionRoutes.delete(id)
      }
    }

    // Active cooldown has unknown owner -> fail closed until it expires or live quota proves healthy.
    if (active !== undefined && active.accountFingerprint === null) {
      if (accountChanged) invalidateWarmRoute()
      return {
        changed: expired || accountChanged,
        switched: accountChanged,
        restored: accountChanged,
        expired,
        previousFingerprint: accountChanged ? previousAccount : null,
        accountFingerprint: fp,
        activeCooldown: { ...active, remainingMs: Math.max(0, active.cooldownUntil - nowMs) },
      }
    }

    // Same exhausted account -> keep existing cooldown intact, while still recycling
    // a warm route when this host previously ran a different account.
    if (active !== undefined && active.accountFingerprint === fp) {
      this.accountCooldowns.set(accountCooldownKey(route, fp), active)
      if (accountChanged) {
        invalidateWarmRoute()
        this.history.set(route, { lastExhaustedAt: active.exhaustedAt, consecutiveExhaustions: active.consecutiveExhaustions })
      }
      return {
        changed: expired || accountChanged,
        switched: accountChanged,
        restored: accountChanged,
        expired,
        previousFingerprint: accountChanged ? previousAccount : fp,
        accountFingerprint: fp,
        activeCooldown: { ...active, remainingMs: Math.max(0, active.cooldownUntil - nowMs) },
      }
    }

    // A switch invalidates the warm route even if its last turn was healthy.
    // Never move the old account's deadline onto the selected account.
    const previousFingerprint = active?.accountFingerprint ?? previousAccount ?? null
    if (active !== undefined) {
      this.accountCooldowns.set(accountCooldownKey(route, previousFingerprint), active)
      this.cooldowns.delete(route)
    }
    const saved = this.accountCooldowns.get(accountCooldownKey(route, fp))
    const switched = (previousFingerprint !== null && previousFingerprint !== fp) || (saved !== undefined && previousAccount !== fp)
    if (switched) {
      this.history.delete(route)
      this.generations.set(route, this.generationOf(route) + 1)
      for (const [id, info] of this.sessionRoutes) {
        if (info.activeRoute === route || info.requestedRoute === route) this.sessionRoutes.delete(id)
      }
    }
    if (saved !== undefined) {
      this.cooldowns.set(route, saved)
      this.history.set(route, { lastExhaustedAt: saved.exhaustedAt, consecutiveExhaustions: saved.consecutiveExhaustions })
    }
    return {
      changed: expired || switched,
      switched,
      restored: saved !== undefined,
      expired,
      previousFingerprint,
      accountFingerprint: fp,
      activeCooldown: saved ? { ...saved, remainingMs: saved.cooldownUntil - nowMs } : null,
    }
  }

  // Serializes only sanitized metadata (route, hashed fingerprint, timestamps, counts) —
  // never raw CLI error messages, tokens, or emails.
  exportState() {
    const nowMs = this.now()
    const serialize = (entry) => ({
      route: entry.route,
      accountFingerprint: entry.accountFingerprint ?? null,
      exhaustedAt: entry.exhaustedAt,
      cooldownUntil: entry.cooldownUntil,
      resetsAtKnown: entry.resetsAtKnown === true,
      consecutiveExhaustions: entry.consecutiveExhaustions ?? 1,
    })
    const byRoute = {}
    for (const [route, entry] of this.cooldowns) {
      if (nowMs >= entry.cooldownUntil) {
        this.cooldowns.delete(route)
        continue
      }
      byRoute[route] = serialize(entry)
    }
    const byAccount = {}
    for (const [key, entry] of this.accountCooldowns) {
      if (nowMs >= entry.cooldownUntil) {
        this.accountCooldowns.delete(key)
        continue
      }
      byAccount[key] = serialize(entry)
    }
    const currentAccounts = {}
    for (const [route, fp] of this.currentAccounts) {
      const clean = normalizeFingerprint(fp)
      if (typeof route === 'string' && route !== '' && clean !== null) currentAccounts[route] = clean
    }
    return { byRoute, byAccount, currentAccounts }
  }

  importState(saved, { replaceCurrentAccounts = false } = {}) {
    if (saved === null || typeof saved !== 'object' || Array.isArray(saved)) return
    const nowMs = this.now()
    const parseEntry = (raw, forcedRoute) => {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
      const route = typeof forcedRoute === 'string' && forcedRoute !== ''
        ? forcedRoute
        : (typeof raw.route === 'string' && raw.route !== '' ? raw.route : '')
      if (route === '') return null
      const cooldownUntil = raw.cooldownUntil
      if (typeof cooldownUntil !== 'number' || !Number.isFinite(cooldownUntil) || cooldownUntil <= nowMs) return null
      const exhaustedAt = typeof raw.exhaustedAt === 'number' && Number.isFinite(raw.exhaustedAt) ? raw.exhaustedAt : nowMs
      const fp = normalizeFingerprint(raw.accountFingerprint)
      const consecutiveExhaustions = Number.isInteger(raw.consecutiveExhaustions) && raw.consecutiveExhaustions > 0
        ? raw.consecutiveExhaustions
        : 1
      return {
        route,
        baseRoute: baseRouteOf(route),
        accountFingerprint: fp,
        exhaustedAt,
        cooldownUntil,
        remainingMs: Math.max(0, cooldownUntil - nowMs),
        resetsAtKnown: raw.resetsAtKnown === true,
        consecutiveExhaustions,
        reason: 'quota-exhausted',
        source: 'runtime',
      }
    }
    const prevCooldowns = new Map(this.cooldowns)
    const prevCurrentAccounts = new Map(this.currentAccounts)
    this.cooldowns.clear()
    this.accountCooldowns.clear()
    this.history.clear()
    if (saved.byAccount !== null && typeof saved.byAccount === 'object' && !Array.isArray(saved.byAccount)) {
      for (const raw of Object.values(saved.byAccount)) {
        const entry = parseEntry(raw)
        if (entry !== null && entry.accountFingerprint !== null) {
          this.accountCooldowns.set(accountCooldownKey(entry.route, entry.accountFingerprint), entry)
        }
      }
    }
    if (saved.byRoute !== null && typeof saved.byRoute === 'object' && !Array.isArray(saved.byRoute)) {
      for (const [route, raw] of Object.entries(saved.byRoute)) {
        const entry = parseEntry(raw, route)
        if (entry === null) continue
        this.cooldowns.set(route, entry)
        this.history.set(route, { lastExhaustedAt: entry.exhaustedAt, consecutiveExhaustions: entry.consecutiveExhaustions })
        if (entry.accountFingerprint !== null) {
          this.accountCooldowns.set(accountCooldownKey(route, entry.accountFingerprint), entry)
        }
      }
    }
    // Restore persisted last-seen account fingerprints. Cold start keeps any
    // in-memory entry already populated; adoption overwrites per route when the
    // adopted file explicitly carries that route's fingerprint while preserving
    // local warm-worker tracking for routes absent from saved.currentAccounts.
    if (saved.currentAccounts !== null && typeof saved.currentAccounts === 'object' && !Array.isArray(saved.currentAccounts)) {
      for (const [route, raw] of Object.entries(saved.currentAccounts)) {
        const fp = normalizeFingerprint(raw)
        if (typeof route === 'string' && route !== '' && fp !== null && (replaceCurrentAccounts || !this.currentAccounts.has(route))) {
          this.currentAccounts.set(route, fp)
        }
      }
    }
    // Advance generations for any route whose active cooldown or tracked account
    // changed during import/adoption so in-flight turns started earlier cannot
    // clear freshly adopted cooldown state on completion.
    const touchedRoutes = new Set([
      ...prevCooldowns.keys(),
      ...this.cooldowns.keys(),
      ...prevCurrentAccounts.keys(),
      ...this.currentAccounts.keys(),
    ])
    for (const route of touchedRoutes) {
      const prev = prevCooldowns.get(route)
      const next = this.cooldowns.get(route)
      const cooldownChanged = (prev === undefined) !== (next === undefined)
        || (prev !== undefined && next !== undefined && (
          prev.exhaustedAt !== next.exhaustedAt
          || prev.cooldownUntil !== next.cooldownUntil
          || prev.accountFingerprint !== next.accountFingerprint
        ))
      const accountChanged = prevCurrentAccounts.get(route) !== this.currentAccounts.get(route)
      if (cooldownChanged || accountChanged) {
        this.generations.set(route, this.generationOf(route) + 1)
      }
    }
  }

  // The current cooldown generation of a route. A request that notes this value when
  // it starts can later tell whether fresher exhaustion evidence arrived meanwhile:
  // a newer generation means its own success says nothing about the current cooldown.
  generationOf(route) {
    if (typeof route !== 'string' || route === '') return 0
    return this.generations.get(route) ?? 0
  }

  markHealthy(route, { generation, accountFingerprint = null } = {}) {
    if (typeof route !== 'string' || route === '') return false
    // Generation-guarded clear: a concurrent request pair on one route can finish out
    // of order — A starts healthy, B hits quota and writes a cooldown, A's long-running
    // turn ends successfully afterwards. A's success only proves the account served
    // requests started BEFORE B's evidence landed; it must not wipe B's cooldown.
    // Reports that pass no generation (live telemetry via observeQuota, admin resets)
    // always clear — they speak about the present, not about an earlier point in time.
    if (generation !== undefined && this.generationOf(route) !== generation) return false
    const existing = this.cooldowns.get(route)
    const fp = normalizeFingerprint(accountFingerprint) ?? existing?.accountFingerprint ?? null
    const currentOrExisting = this.currentAccounts.get(route) ?? existing?.accountFingerprint ?? fp
    if (existing?.accountFingerprint != null && fp !== null && (!fingerprintsComparable(existing.accountFingerprint, fp) || existing.accountFingerprint !== fp)) {
      return false
    }
    if (fp !== null && (!fingerprintsComparable(currentOrExisting, fp) || currentOrExisting !== fp)) return false
    const hadRoute = this.cooldowns.delete(route)
    const accountFpToDrop = fp ?? existing?.accountFingerprint ?? null
    const hadAccount = accountFpToDrop !== null ? this.accountCooldowns.delete(accountCooldownKey(route, accountFpToDrop)) : false
    this.history.delete(route)
    return hadRoute || hadAccount
  }

  // Called when fresh quota telemetry arrives from a live stream or probe.
  observeQuota(route, quotaView) {
    if (typeof route !== 'string' || route === '') return false
    const existing = this.cooldowns.get(route)
    if (existing !== undefined && quotaViewProvesHealthy(quotaView, existing.exhaustedAt)) {
      return this.markHealthy(route, { accountFingerprint: existing.accountFingerprint })
    }
    return false
  }

  snapshotRoute(route) {
    if (typeof route !== 'string' || route === '') return null
    const prefix = `${route}::`
    const accountCooldowns = []
    for (const [key, entry] of this.accountCooldowns) {
      if (key.startsWith(prefix)) accountCooldowns.push([key, { ...entry }])
    }
    const sessionRoutes = []
    for (const [sessionId, info] of this.sessionRoutes) {
      if (info.activeRoute === route || info.requestedRoute === route) {
        sessionRoutes.push([sessionId, { ...info }])
      }
    }
    return {
      hasCooldown: this.cooldowns.has(route),
      cooldown: this.cooldowns.has(route) ? { ...this.cooldowns.get(route) } : undefined,
      hasHistory: this.history.has(route),
      history: this.history.has(route) ? { ...this.history.get(route) } : undefined,
      hasCurrentAccount: this.currentAccounts.has(route),
      currentAccount: this.currentAccounts.get(route),
      hasGeneration: this.generations.has(route),
      generation: this.generations.get(route),
      accountCooldowns,
      sessionRoutes,
    }
  }

  restoreRoute(route, snapshot) {
    if (typeof route !== 'string' || route === '' || !snapshot) return
    if (snapshot.hasCooldown) this.cooldowns.set(route, { ...snapshot.cooldown })
    else this.cooldowns.delete(route)
    if (snapshot.hasHistory) this.history.set(route, { ...snapshot.history })
    else this.history.delete(route)
    if (snapshot.hasCurrentAccount) this.currentAccounts.set(route, snapshot.currentAccount)
    else this.currentAccounts.delete(route)
    if (snapshot.hasGeneration) this.generations.set(route, snapshot.generation)
    else this.generations.delete(route)
    const prefix = `${route}::`
    for (const key of this.accountCooldowns.keys()) {
      if (key.startsWith(prefix)) this.accountCooldowns.delete(key)
    }
    for (const [key, entry] of snapshot.accountCooldowns) {
      this.accountCooldowns.set(key, { ...entry })
    }
    for (const [sessionId, info] of this.sessionRoutes) {
      if (info.activeRoute === route || info.requestedRoute === route) this.sessionRoutes.delete(sessionId)
    }
    for (const [sessionId, info] of snapshot.sessionRoutes) {
      this.sessionRoutes.set(sessionId, { ...info })
    }
  }

  clear(route, { dropAccountHistory = true } = {}) {
    if (typeof route !== 'string' || route === '') return
    this.cooldowns.delete(route)
    this.history.delete(route)
    if (dropAccountHistory) {
      this.currentAccounts.delete(route)
      const prefix = `${route}::`
      for (const key of this.accountCooldowns.keys()) {
        if (key.startsWith(prefix)) this.accountCooldowns.delete(key)
      }
    }
    for (const [sessionId, info] of this.sessionRoutes) {
      if (info.activeRoute === route || info.requestedRoute === route) {
        this.sessionRoutes.delete(sessionId)
      }
    }
  }

  clearAll() {
    this.currentAccounts.clear()
    this.cooldowns.clear()
    this.accountCooldowns.clear()
    this.history.clear()
    this.sessionRoutes.clear()
  }

  cooldownOf(route, { quotaView = null, prune = true } = {}) {
    if (typeof route !== 'string' || route === '') return null
    const nowMs = this.now()
    const entry = this.cooldowns.get(route)
    if (entry !== undefined) {
      if (nowMs >= entry.cooldownUntil) {
        if (prune) this.cooldowns.delete(route)
      } else {
        return {
          ...entry,
          remainingMs: Math.max(0, entry.cooldownUntil - nowMs),
        }
      }
    }
    const passive = passiveQuotaCooldown(quotaView, nowMs)
    return passive === null ? null : { route, baseRoute: baseRouteOf(route), ...passive }
  }

  isCoolingDown(route, options) {
    return this.cooldownOf(route, options) !== null
  }

  statusOf(route, { quotaView = null, prune = true } = {}) {
    const active = this.cooldownOf(route, { quotaView, prune })
    if (active === null) return null
    return {
      coolingDown: true,
      exhaustedAt: active.exhaustedAt,
      cooldownUntil: active.cooldownUntil,
      remainingMs: active.remainingMs,
      remainingLabel: formatCooldownRemaining(active.remainingMs),
      resetsAtKnown: active.resetsAtKnown === true,
      source: active.source ?? 'runtime',
    }
  }

  recordSessionFailover(sessionId, info) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    if (info === null || info === undefined) {
      this.sessionRoutes.delete(sessionId)
      return
    }
    this.sessionRoutes.set(sessionId, {
      requestedRoute: info.requestedRoute,
      activeRoute: info.activeRoute,
      fromRoute: info.fromRoute,
      switchedAt: this.now(),
      cooldownUntil: info.cooldownUntil ?? null,
    })
  }

  sessionFailoverOf(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return null
    return this.sessionRoutes.get(sessionId) ?? null
  }

  clearSessionFailover(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    this.sessionRoutes.delete(sessionId)
  }

  // Resolves the execution route for `requestedRoute` within its same-engine account pool.
  // Never crosses engine boundaries, never picks gated or explicitly signed-out routes,
  // and keeps warm sticky affinity while `requestedRoute` cools down.
  selectRoute(requestedRoute, {
    sessionId,
    candidates = [],
    exclude,
    warmRoute,
    hasRouteGate = () => false,
    signInState = () => null,
    peekQuota = () => null,
  } = {}) {
    const requestedBase = baseRouteOf(requestedRoute)
    const excluded = exclude instanceof Set ? exclude : new Set(exclude ?? [])
    // Custom ACP routes or unknown routes do not participate in multi-account pooling.
    if (requestedBase === null) {
      return {
        route: excluded.has(requestedRoute) ? null : requestedRoute,
        switched: false,
        allExhausted: excluded.has(requestedRoute),
        poolSize: 1,
        earliestResetAt: null,
        fromCooldown: null,
      }
    }

    const unique = []
    const seen = new Set()
    for (const candidate of candidates) {
      if (typeof candidate !== 'string' || candidate === '' || seen.has(candidate)) continue
      if (baseRouteOf(candidate) !== requestedBase) continue
      seen.add(candidate)
      unique.push(candidate)
    }
    if (!seen.has(requestedRoute) && baseRouteOf(requestedRoute) === requestedBase) {
      unique.unshift(requestedRoute)
      seen.add(requestedRoute)
    }

    const poolEntries = unique.map((route, order) => {
      const quotaView = peekQuota(route)
      const signedIn = signInState(route)
      const gated = hasRouteGate(route) === true
      const cooldown = this.cooldownOf(route, { quotaView })
      return {
        route,
        order,
        signedIn,
        gated,
        excluded: excluded.has(route),
        cooldown,
        minRemaining: minRemainingFractionOf(quotaView),
        lastExhaustedAt: this.history.get(route)?.lastExhaustedAt ?? 0,
      }
    })

    const eligible = poolEntries.filter(entry => !entry.excluded && !entry.gated && entry.signedIn !== false)
    const healthy = eligible.filter(entry => entry.cooldown === null)
    const requestedEntry = poolEntries.find(entry => entry.route === requestedRoute)

    if (healthy.length === 0) {
      let earliestResetAt = null
      for (const entry of poolEntries) {
        if (entry.cooldown?.cooldownUntil !== undefined && entry.cooldown.cooldownUntil !== null) {
          if (earliestResetAt === null || entry.cooldown.cooldownUntil < earliestResetAt) {
            earliestResetAt = entry.cooldown.cooldownUntil
          }
        }
      }
      // Signed-in members of the same-engine pool only: an account that was never
      // signed in is not a usable pool member and must not inflate the pool count
      // in the error the caller shows.
      const signedInPool = poolEntries.filter(entry => entry.signedIn !== false).map(entry => entry.route)
      return {
        route: null,
        switched: false,
        allExhausted: true,
        poolSize: unique.length,
        signedInPool,
        earliestResetAt,
        fromCooldown: requestedEntry?.cooldown ?? null,
      }
    }

    // Preferred route is healthy: use it directly unless the session already holds a
    // live warm failover session on another healthy sibling (avoids churning context
    // mid-conversation; cold/new turns immediately recover to the preferred account).
    const requestedHealthy = healthy.find(entry => entry.route === requestedRoute)
    if (requestedHealthy !== undefined) {
      if (typeof warmRoute === 'string' && warmRoute !== requestedRoute) {
        const warmHealthy = healthy.find(entry => entry.route === warmRoute)
        if (warmHealthy !== undefined) {
          return {
            route: warmHealthy.route,
            switched: true,
            sticky: true,
            allExhausted: false,
            poolSize: unique.length,
            earliestResetAt: null,
            fromCooldown: null,
          }
        }
      }
      if (typeof sessionId === 'string' && sessionId !== '') this.sessionRoutes.delete(sessionId)
      return {
        route: requestedRoute,
        switched: false,
        allExhausted: false,
        poolSize: unique.length,
        earliestResetAt: null,
        fromCooldown: null,
      }
    }

    // Requested route is cooling down or excluded. Keep sticky affinity on an active
    // healthy failover sibling if one exists.
    const stickyRoute = typeof warmRoute === 'string' && warmRoute !== requestedRoute
      ? warmRoute
      : (typeof sessionId === 'string' ? this.sessionRoutes.get(sessionId)?.activeRoute : undefined)
    if (stickyRoute !== undefined && stickyRoute !== requestedRoute) {
      const stickyEntry = healthy.find(entry => entry.route === stickyRoute)
      if (stickyEntry !== undefined) {
        return {
          route: stickyEntry.route,
          switched: true,
          sticky: true,
          allExhausted: false,
          poolSize: unique.length,
          earliestResetAt: null,
          fromCooldown: requestedEntry?.cooldown ?? null,
        }
      }
    }

    // Rank healthy siblings deterministically:
    // 1. Confirmed signed-in before unknown sign-in state
    // 2. Higher known remaining quota fraction (when metered)
    // 3. Least-recently exhausted (never-exhausted first)
    // 4. Stable account order
    healthy.sort((a, b) => {
      const aSigned = a.signedIn === true ? 1 : 0
      const bSigned = b.signedIn === true ? 1 : 0
      if (aSigned !== bSigned) return bSigned - aSigned
      const aRem = a.minRemaining ?? -1
      const bRem = b.minRemaining ?? -1
      if (aRem !== bRem) return bRem - aRem
      if (a.lastExhaustedAt !== b.lastExhaustedAt) return a.lastExhaustedAt - b.lastExhaustedAt
      return a.order - b.order
    })

    const picked = healthy[0]
    return {
      route: picked.route,
      switched: picked.route !== requestedRoute,
      sticky: false,
      allExhausted: false,
      poolSize: unique.length,
      earliestResetAt: null,
      fromCooldown: requestedEntry?.cooldown ?? null,
    }
  }

  formatAllExhaustedMessage({ engineName, triedNames = [], earliestResetAt = null, lastMessage = '' } = {}) {
    const nowMs = this.now()
    const count = triedNames.length
    const accountsPart = count > 1
      ? `All ${count} ${engineName ?? 'local agent'} accounts (${triedNames.join(', ')}) are out of quota`
      : `${engineName ?? 'The local agent'} is out of quota`
    const resetPart = typeof earliestResetAt === 'number' && earliestResetAt > nowMs
      ? `; earliest cooldown ends in ${formatCooldownRemaining(earliestResetAt - nowMs)}`
      : ''
    const detail = typeof lastMessage === 'string' && lastMessage.trim() !== '' ? ` (${lastMessage.trim()})` : ''
    return `${accountsPart}${resetPart}.${detail}`
  }
}
