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
const MODEL_KEY_SEP = '\u0000'
const normalizeModel = model => (typeof model === 'string' && model.trim() !== '' ? model.trim() : null)
const cooldownKey = (route, model) => {
  const norm = normalizeModel(model)
  return norm === null ? route : `${route}${MODEL_KEY_SEP}${norm}`
}
const routeOfKey = (key) => {
  const sep = key.indexOf(MODEL_KEY_SEP)
  return sep === -1 ? key : key.slice(0, sep)
}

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
    this.currentAccounts = new Map()
    this.accountCooldowns = new Map()
    this.cooldowns = new Map()            // route or route\0model -> { route, model?, baseRoute, exhaustedAt, cooldownUntil, resetsAtKnown, consecutiveExhaustions, reason }
    this.generations = new Map()          // route or route\0model -> monotonically increasing cooldown generation
    this.routeAnyGenerations = new Map()  // route -> monotonically increasing counter bumped on any route or model exhaustion
    this.history = new Map()              // route or route\0model -> { lastExhaustedAt, consecutiveExhaustions }
    this.sessionRoutes = new Map()        // sessionId -> { requestedRoute, activeRoute, fromRoute, model, switchedAt, cooldownUntil }
  }

  markExhausted(route, { model, accountFingerprint = null, error, quotaView = null, reason } = {}) {
    if (typeof route !== 'string' || route === '') return null
    const nowMs = this.now()
    const normModel = normalizeModel(model)
    const key = cooldownKey(route, normModel)
    const fp = normalizeFingerprint(accountFingerprint)
    const current = this.currentAccounts.get(route)
    const stale = current !== undefined && fp !== null && fingerprintsComparable(current, fp) && current !== fp
    const prev = stale ? this.accountCooldowns.get(accountCooldownKey(key, fp)) : this.history.get(key)
    const consecutiveExhaustions = (prev?.consecutiveExhaustions ?? 0) + 1
    const { cooldownMs, cooldownUntil, resetsAtKnown } = parseQuotaCooldownMs(error, {
      now: nowMs,
      quotaView: stale ? null : quotaView,
      consecutiveExhaustions,
    })
    const entry = {
      route,
      ...(normModel === null ? {} : { model: normModel }),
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
    if (fp !== null) this.accountCooldowns.set(accountCooldownKey(key, fp), entry)
    if (stale) return { ...entry, archived: true }
    const existing = this.cooldowns.get(key)
    if (fp === null && existing?.accountFingerprint != null) {
      this.accountCooldowns.delete(accountCooldownKey(key, existing.accountFingerprint))
    }
    this.cooldowns.set(key, entry)
    this.history.set(key, { lastExhaustedAt: nowMs, consecutiveExhaustions })
    // Every fresh exhaustion bumps both the specific key's generation and the per-route
    // aggregate counter so an in-flight request that STARTED before this evidence landed
    // (modeled or un-modeled) can never erase it.
    this.bumpGeneration(key)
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
    const previousAccount = this.currentAccounts.get(route)
    const active = []
    for (const [key, entry] of this.cooldowns) {
      if (entry.route !== route) continue
      if (prune && nowMs >= entry.cooldownUntil) {
        this.cooldowns.delete(key)
        expired = true
      } else {
        active.push(entry)
      }
    }
    const owner = active.find(entry => entry.accountFingerprint !== null)?.accountFingerprint
    const previousFingerprint = owner ?? previousAccount ?? null
    const keyMismatch = fp !== null && [owner, previousAccount].some(value =>
      value !== undefined && !fingerprintsComparable(value, fp))
    const saved = [...this.accountCooldowns.values()].filter(entry =>
      entry.route === route && fp !== null && entry.accountFingerprint === fp)
    const switched = fp !== null && !keyMismatch && (
      (previousAccount !== undefined && previousAccount !== fp)
      || (owner !== undefined && owner !== fp)
      || (saved.length > 0 && previousAccount !== fp && owner !== fp)
    )
    if (fp !== null) this.currentAccounts.set(route, fp)
    if (switched) {
      for (const key of this.history.keys()) {
        if (routeOfKey(key) === route) this.history.delete(key)
      }
      this.bumpGeneration(route)
      for (const [id, info] of this.sessionRoutes) {
        if (info.activeRoute === route || info.requestedRoute === route) this.sessionRoutes.delete(id)
      }
    }
    if (fp !== null && !keyMismatch) {
      for (const entry of active) {
        if (entry.accountFingerprint === null) continue
        const key = cooldownKey(route, entry.model)
        this.accountCooldowns.set(accountCooldownKey(key, entry.accountFingerprint), entry)
        if (entry.accountFingerprint !== fp) this.cooldowns.delete(key)
      }
      for (const entry of saved) {
        const key = cooldownKey(route, entry.model)
        if (this.cooldowns.get(key)?.accountFingerprint === null) continue
        this.cooldowns.set(key, entry)
        this.history.set(key, { lastExhaustedAt: entry.exhaustedAt, consecutiveExhaustions: entry.consecutiveExhaustions })
      }
    }
    const current = [...this.cooldowns.values()].find(entry => entry.route === route)
    return {
      changed: expired || switched,
      switched,
      restored: switched && current !== undefined,
      expired,
      ...(keyMismatch ? { keyMismatch } : {}),
      previousFingerprint: switched ? previousAccount ?? previousFingerprint : previousFingerprint,
      accountFingerprint: keyMismatch ? null : fp,
      activeCooldown: current ? { ...current, remainingMs: Math.max(0, current.cooldownUntil - nowMs) } : null,
    }
  }

  bumpGeneration(key) {
    const route = routeOfKey(key)
    this.generations.set(key, (this.generations.get(key) ?? 0) + 1)
    this.routeAnyGenerations.set(route, (this.routeAnyGenerations.get(route) ?? 0) + 1)
  }

  // Serializes only sanitized metadata (route, hashed fingerprint, timestamps, counts) —
  // never raw CLI error messages, tokens, or emails.
  exportState() {
    const nowMs = this.now()
    const serialize = (entry) => ({
      route: entry.route,
      ...(entry.model ? { model: entry.model } : {}),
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
        ? routeOfKey(forcedRoute)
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
        ...(normalizeModel(raw.model) ? { model: normalizeModel(raw.model) } : {}),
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
          this.accountCooldowns.set(accountCooldownKey(cooldownKey(entry.route, entry.model), entry.accountFingerprint), entry)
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
        this.bumpGeneration(route)
      }
    }
  }

  // The current cooldown generation of a route (or route+model pair). A request that
  // notes this value when it starts can later tell whether fresher exhaustion evidence
  // arrived meanwhile: a newer generation means its own success says nothing about the
  // current cooldown.
  generationOf(route, { model } = {}) {
    if (typeof route !== 'string' || route === '') return 0
    const normModel = normalizeModel(model)
    if (normModel === null) return this.routeAnyGenerations.get(route) ?? 0
    const routeGen = this.generations.get(route) ?? 0
    const modelGen = this.generations.get(cooldownKey(route, normModel)) ?? 0
    return `${routeGen}:${modelGen}`
  }

  markHealthy(route, { model, generation, accountFingerprint } = {}) {
    if (typeof route !== 'string' || route === '') return false
    if (generation !== undefined && this.generationOf(route, { model }) !== generation) return false
    const key = cooldownKey(route, model)
    const allModels = key === route && generation === undefined
    let cleared = false
    for (const [candidate, entry] of this.cooldowns) {
      if (entry.route !== route || (!allModels && candidate !== key && candidate !== route)) continue
      cleared = this.clearHealthyEntry(candidate, entry, accountFingerprint) || cleared
    }
    if (!this.cooldowns.has(key)) this.history.delete(key)
    return cleared
  }

  clearHealthyEntry(key, entry, accountFingerprint) {
    const fp = normalizeFingerprint(accountFingerprint) ?? entry.accountFingerprint
    if (entry.accountFingerprint !== null && entry.accountFingerprint !== fp) return false
    const current = this.currentAccounts.get(entry.route)
    if (current !== undefined && fp !== null && current !== fp) return false
    this.cooldowns.delete(key)
    this.history.delete(key)
    if (fp !== null) this.accountCooldowns.delete(accountCooldownKey(key, fp))
    return true
  }

  observeQuota(route, quotaView) {
    let cleared = false
    for (const [key, entry] of this.cooldowns) {
      if (entry.route !== route || !quotaViewProvesHealthy(quotaView, entry.exhaustedAt)) continue
      cleared = this.clearHealthyEntry(key, entry, entry.accountFingerprint) || cleared
    }
    return cleared
  }

  snapshotRoute(route) {
    if (typeof route !== 'string' || route === '') return null
    const accountCooldowns = []
    for (const [key, entry] of this.accountCooldowns) {
      if (entry.route === route) accountCooldowns.push([key, { ...entry }])
    }
    const sessionRoutes = []
    for (const [sessionId, info] of this.sessionRoutes) {
      if (info.activeRoute === route || info.requestedRoute === route) {
        sessionRoutes.push([sessionId, { ...info }])
      }
    }
    return {
      cooldowns: [...this.cooldowns].filter(([key]) => routeOfKey(key) === route),
      history: [...this.history].filter(([key]) => routeOfKey(key) === route),
      anyGeneration: this.routeAnyGenerations.get(route),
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
    this.clear(route)
    for (const [key, entry] of snapshot.cooldowns) this.cooldowns.set(key, entry)
    for (const [key, entry] of snapshot.history) this.history.set(key, entry)
    if (snapshot.anyGeneration !== undefined) this.routeAnyGenerations.set(route, snapshot.anyGeneration)
    else this.routeAnyGenerations.delete(route)
    if (snapshot.hasCurrentAccount) this.currentAccounts.set(route, snapshot.currentAccount)
    else this.currentAccounts.delete(route)
    if (snapshot.hasGeneration) this.generations.set(route, snapshot.generation)
    else this.generations.delete(route)
    for (const [key, entry] of this.accountCooldowns) {
      if (entry.route === route) this.accountCooldowns.delete(key)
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
    for (const key of this.cooldowns.keys()) {
      if (routeOfKey(key) === route) this.cooldowns.delete(key)
    }
    for (const key of this.history.keys()) {
      if (routeOfKey(key) === route) this.history.delete(key)
    }
    if (dropAccountHistory) {
      this.currentAccounts.delete(route)
      for (const [key, entry] of this.accountCooldowns) {
        if (entry.route === route) this.accountCooldowns.delete(key)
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

  readActiveCooldown(key, nowMs, prune = true) {
    const entry = this.cooldowns.get(key)
    if (entry === undefined) return null
    if (nowMs >= entry.cooldownUntil) {
      if (prune) this.cooldowns.delete(key)
      return null
    }
    return {
      ...entry,
      remainingMs: Math.max(0, entry.cooldownUntil - nowMs),
    }
  }

  cooldownOf(route, { model, quotaView = null, prune = true } = {}) {
    if (typeof route !== 'string' || route === '') return null
    const nowMs = this.now()
    const routeEntry = this.readActiveCooldown(route, nowMs, prune)
    const normModel = normalizeModel(model)
    if (normModel !== null) {
      const modelEntry = this.readActiveCooldown(cooldownKey(route, normModel), nowMs, prune)
      if (routeEntry !== null && modelEntry !== null) {
        return modelEntry.cooldownUntil >= routeEntry.cooldownUntil ? modelEntry : routeEntry
      }
      if (routeEntry !== null) return routeEntry
      if (modelEntry !== null) return modelEntry
    } else {
      if (routeEntry !== null) return routeEntry
      let earliest = null
      for (const key of this.cooldowns.keys()) {
        if (routeOfKey(key) !== route) continue
        const active = this.readActiveCooldown(key, nowMs, prune)
        if (active === null) continue
        if (earliest === null || active.cooldownUntil < earliest.cooldownUntil) earliest = active
      }
      if (earliest !== null) return earliest
    }
    const passive = passiveQuotaCooldown(quotaView, nowMs)
    return passive === null ? null : { route, baseRoute: baseRouteOf(route), ...passive }
  }

  isCoolingDown(route, options) {
    return this.cooldownOf(route, options) !== null
  }

  statusOf(route, { model, quotaView = null, prune = true } = {}) {
    const active = this.cooldownOf(route, { model, quotaView, prune })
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
      model: normalizeModel(info.model),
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
  // and keeps warm sticky affinity while `requestedRoute` cools down for the same model.
  selectRoute(requestedRoute, {
    model,
    sessionId,
    candidates = [],
    exclude,
    warmRoute,
    warmBusy = false,
    preserveSessionBinding = false,
    hasRouteGate = () => false,
    signInState = () => null,
    peekQuota = () => null,
  } = {}) {
    const requestedBase = baseRouteOf(requestedRoute)
    const normModel = normalizeModel(model)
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
      const cooldown = this.cooldownOf(route, { model: normModel, quotaView })
      const historyEntry = (normModel !== null ? this.history.get(cooldownKey(route, normModel)) : undefined)
        ?? this.history.get(route)
      return {
        route,
        order,
        signedIn,
        gated,
        excluded: excluded.has(route),
        cooldown,
        minRemaining: minRemainingFractionOf(quotaView),
        lastExhaustedAt: historyEntry?.lastExhaustedAt ?? 0,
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

    // Preferred route is healthy: return to it immediately between turns so a
    // recovered primary account is never starved by a warm failover sibling.
    // Only stay on another healthy sibling while it is actively mid-turn (`warmBusy`).
    const recordedFailover = typeof sessionId === 'string' ? this.sessionRoutes.get(sessionId) : undefined
    const requestedHealthy = healthy.find(entry => entry.route === requestedRoute)
    if (requestedHealthy !== undefined) {
      if (warmBusy === true && typeof warmRoute === 'string' && warmRoute !== requestedRoute) {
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
      if (!preserveSessionBinding && typeof sessionId === 'string' && sessionId !== '') this.sessionRoutes.delete(sessionId)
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
    // healthy failover sibling if one exists for the same model.
    const recordedSticky = recordedFailover !== undefined
      && (normModel === null || recordedFailover.model === null || recordedFailover.model === normModel)
      ? recordedFailover.activeRoute
      : undefined
    const stickyRoute = typeof warmRoute === 'string' && warmRoute !== requestedRoute
      ? warmRoute
      : recordedSticky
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
