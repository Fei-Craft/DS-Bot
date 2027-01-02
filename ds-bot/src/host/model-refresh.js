// Scheduled automatic refresh of the model lists of refreshable gateway routes.
// Only model ids and capabilities (context window, output cap, input modalities,
// reasoning levels) are ever written back; a Bot's configured model, the default
// models and `modelOverrides` are never touched here. Whatever the gateway answers,
// a failure keeps the existing list exactly as it is.
//
// The merge rules: the first successful refresh only builds a baseline (models beyond
// the saved list count as not chosen, so a previously removed model does not come
// back), later rounds append genuinely new ids at the end, and a field follows the
// gateway only while it still matches the last synced baseline — a value the user
// (or the original add flow) set differently is a customization and stays.

import { createHash } from 'node:crypto'
import { catalogProtocol, isPlanRoute, MODALITIES, modelWindowMap, normalizeReasoningEfforts, resolveStoredKey } from './providers.js'
import { maxTokensFitsWindow, sanitizeMaxTokens } from './provider-schema.js'

export const REFRESH_INTERVAL_MS = 30 * 60 * 1000
const FIRST_DELAY_MS = 60 * 1000
const MAX_SYNC_MODELS = 500

// The capability fields the merge may follow; everything else on a stored model
// (compat switches, advanced parameters, unknown fields) is preserved as is.
export const SYNCED_FIELDS = ['name', 'contextWindow', 'maxTokens', 'input', 'reasoningEfforts']

const sameValue = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const ownProp = (obj, key) => (obj != null && typeof obj === 'object' && Object.hasOwn(obj, key) ? obj[key] : undefined)

// The persisted per-route sync record. `identity` binds the record to one exact
// route shape so an endpoint/protocol change or a rebuild cannot inherit it.
// `baseline` records the bounded live discovery window (up to MAX_SYNC_MODELS).
// `savedBaseline` tracks the last accepted gateway values for saved models separately
// so a temporarily absent saved model never loses capability sync under 500-model load.
// `excluded` holds ids the user removed by
// hand: an automatic round never adds them back.
const emptyRecord = () => ({ identity: '', baseline: {}, savedBaseline: {}, excluded: [], added: [] })

// The protocol a route really speaks: the explicit one when the user layer names it,
// the catalog provider's own protocol for a built-in route (whose user layer normally
// carries no `api` at all), and the pi-ai default for a hand-declared route. Both the
// route identity and the discovery request must use this same answer, or the baseline
// binds to a protocol the endpoint never sees.
export function effectiveApi(entry, profile) {
  if (typeof profile?.api === 'string' && profile.api !== '') return profile.api
  if (entry?.declared === false) return catalogProtocol(entry.provider)
  return 'openai-completions'
}

// What binds a sync record to one route: the answers discovery makes depend on all
// of these, so a change of any of them invalidates the baseline.
// The user layer is only the overlay. Fields the user did not set (baseURL, api)
// stay on the effective profile; user keys win where both name them.
export function effectiveRouteLayer(profile, user) {
  if (profile == null && user == null) return undefined
  return { ...(profile ?? {}), ...(user ?? {}) }
}

// What binds a sync record to one route. The key reference names a slot, not the
// account behind it: rotating the key under the same `apiKeyEnv` switches account, so the
// fingerprint of the resolved key belongs in the identity as well. Only the digest is
// ever stored or compared — the key itself never leaves the request.
export function routeIdentity(entry, profile, headerFingerprint, keyFingerprint) {
  return JSON.stringify({
    provider: entry.provider,
    baseURL: typeof profile?.baseURL === 'string' ? profile.baseURL : '',
    api: effectiveApi(entry, profile),
    declared: entry.declared === true,
    apiKeyEnv: profile?.apiKeyEnv,
    headerFingerprint,
    keyFingerprint,
  })
}

function keyFingerprintOf(apiKey) {
  return apiKey === undefined ? undefined : createHash('sha256').update(apiKey).digest('hex')
}

function discoveryHeaderVersion(entry, profile) {
  // Only named-route discovery uses profile headers. Keep the exact snapshot in memory.
  if (entry.declared !== true) return undefined
  const headers = Object.entries(profile?.headers ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  return headers.length === 0 ? undefined : JSON.stringify(headers)
}

// A route joins automatic refresh when DSH's pi-ai discovery can list its endpoint
// live and its user layer is writable: a custom gateway, a saved preset, or a built-in
// provider pointed at a custom endpoint. Plan routes, DeepSeek's own routes and
// read-only or base-only routes never join.
export function refreshableRoute(entry, profile, userLayer) {
  if (entry?.settingsNs !== 'llm-pi-ai') return false
  // A subscription plan route points at its own local relay and lists what the plan
  // signed in for: its sign-in flow owns that list, and the relay forwards the upstream
  // listing unfiltered, so a generic endpoint round must never join it.
  if (isPlanRoute(entry)) return false
  if (profile === undefined || userLayer === undefined) return false
  if (typeof profile.baseURL !== 'string' || profile.baseURL === '') return false
  return LISTABLE.has(effectiveApi(entry, profile))
}
const LISTABLE = new Set(['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'])

// A route whose models list is not materialized in the user layer (a catalog route
// serving its bundled list) or one carrying `modelOverrides` is left alone: writing
// an explicit list would replace the catalog wholesale and is refused beside
// overrides, so these routes are never auto-materialized.
export function materializedList(userLayer) {
  return Array.isArray(userLayer?.models) && !(userLayer?.modelOverrides && typeof userLayer.modelOverrides === 'object' && Object.keys(userLayer.modelOverrides).length > 0)
}

// The fields discovery returned for one model, as the sync baseline records them.
// Only values the gateway itself gave count; enrichment from presets or catalog
// lookups (mapDiscovered) is indistinguishable here, so the caller passes the raw
// discovered rows where it can. pi-ai's discovery currently transmits only id, name,
// contextWindow and maxTokens; the merge supports input modalities and reasoning
// levels for when upstream passes them through.
function discoveredBaseline(model, id) {
  const out = {}
  // Match cleanModel's normalization in providers.js: trim, cap at 120 chars,
  // and omit name when empty or equal to id so manual saves and refreshes agree.
  const name = typeof model.name === 'string' ? model.name.trim().slice(0, 120) : ''
  if (name !== '' && name !== id) out.name = name
  if (Number.isInteger(model.contextWindow) && model.contextWindow > 0) out.contextWindow = model.contextWindow
  if (Number.isInteger(model.maxTokens) && model.maxTokens > 0) out.maxTokens = model.maxTokens
  const input = Array.isArray(model.inputModalities) ? MODALITIES.filter(kind => model.inputModalities.includes(kind)) : []
  if (input.length > 0) out.input = input
  const reasoningEfforts = normalizeReasoningEfforts(model.reasoningEfforts)
  if (reasoningEfforts !== undefined) out.reasoningEfforts = reasoningEfforts
  return out
}

// Merge one round of discovered rows into the route's stored list.
// Returns `{ models, baseline, added }` or undefined when nothing changed.
// - `stored`: the route's current user-layer models (pi-ai field names: `input`).
// - `discovered`: raw rows from ctx.llm.discoverModels (pi-ai field names: `inputModalities`).
// - `record`: the route's persisted sync record; mutated in place by the caller afterwards.
// - `firstSync`: no baseline exists yet — build it without adding or changing anything.
// Ids that would collide with Object.prototype on the plain-object baseline maps
// and on provider settings keys; matching providers.js's cleanModel rules is not enough.
const UNSAFE_MODEL_IDS = new Set(['__proto__', 'constructor', 'prototype'])

function pruneBaseline(baseline, merged, candidateRows, liveIds) {
  const keys = Object.keys(baseline)
  if (keys.length <= MAX_SYNC_MODELS) return baseline
  const pruned = {}
  let count = 0
  const keep = (id) => {
    if (count >= MAX_SYNC_MODELS || Object.hasOwn(pruned, id) || !Object.hasOwn(baseline, id)) return
    pruned[id] = baseline[id]
    count += 1
  }
  // Under capacity pressure, prioritize live saved models and live discovery
  // candidates over absent saved models so a retired saved id never evicts a
  // live candidate out of the baseline; retain absent saved entries when space permits.
  for (const model of merged) if (liveIds.has(model.id)) keep(model.id)
  for (const row of candidateRows) keep(row.id)
  for (const model of merged) if (!liveIds.has(model.id)) keep(model.id)
  for (let i = keys.length - 1; i >= 0 && count < MAX_SYNC_MODELS; i -= 1) keep(keys[i])
  return pruned
}

export function mergeDiscovered(stored, discovered, record, { firstSync = false, defaultContextWindow, contextWindowFor } = {}) {
  const rows = []
  const rowsById = new Map()
  for (const model of discovered) {
    const id = typeof model?.id === 'string' ? model.id.trim() : ''
    if (id === '' || rowsById.has(id) || UNSAFE_MODEL_IDS.has(id)) continue
    const row = { id, fields: discoveredBaseline(model, id) }
    rows.push(row)
    rowsById.set(id, row)
  }
  const baseline = { ...record?.baseline }
  const prevSavedBaseline = { ...record?.savedBaseline }
  const excluded = new Set(record?.excluded ?? [])
  const addedIds = new Set(record?.added ?? [])
  const storedIds = new Set(stored.map(model => model.id))
  // Reserve discovery slots only for saved models present in the live gateway
  // response so a retired saved model never shrinks the live candidate window
  // and blocks a new arrival at rank MAX_SYNC_MODELS, while a live saved model
  // ranked past MAX_SYNC_MODELS still shares the exact same bounded window across
  // firstSync, append, and pruneBaseline.
  let storedLiveCount = 0
  const seenStoredLive = new Set()
  for (const model of stored) {
    if (storedLiveCount >= MAX_SYNC_MODELS) break
    if (seenStoredLive.has(model.id)) continue
    if (rowsById.has(model.id)) {
      seenStoredLive.add(model.id)
      storedLiveCount += 1
    }
  }
  const nonStoredBudget = Math.max(0, MAX_SYNC_MODELS - storedLiveCount)
  const candidateRows = []
  for (const row of rows) {
    if (candidateRows.length >= nonStoredBudget) break
    if (!storedIds.has(row.id)) candidateRows.push(row)
  }
  const effectiveWindowOf = (modelId, explicitWindow) => (
    Number.isInteger(explicitWindow) && explicitWindow > 0
      ? explicitWindow
      : (contextWindowFor?.(modelId) ?? defaultContextWindow)
  )

  const sanitizeBaselineFields = (id, fields, effectiveContextWindow) => {
    if (fields.maxTokens === undefined) return fields
    const cleanMax = sanitizeMaxTokens(effectiveContextWindow, fields.maxTokens)
    if (cleanMax === fields.maxTokens) return fields
    const copy = { ...fields }
    if (cleanMax === undefined) delete copy.maxTokens
    else copy.maxTokens = cleanMax
    return copy
  }

  if (firstSync) {
    // No reliable record of what the user once chose: the baseline covers stored models
    // plus discovered non-stored candidates up to MAX_SYNC_MODELS, and the stored list
    // stays as is.
    const firstBaseline = {}
    const firstSavedBaseline = {}
    let count = 0
    for (const model of stored) {
      if (count >= MAX_SYNC_MODELS) break
      const row = rowsById.get(model.id)
      if (row !== undefined && !Object.hasOwn(firstBaseline, row.id)) {
        const sanitized = sanitizeBaselineFields(row.id, row.fields, effectiveWindowOf(row.id, model.contextWindow))
        firstBaseline[row.id] = sanitized
        firstSavedBaseline[row.id] = sanitized
        count += 1
      }
    }
    for (const row of candidateRows) {
      if (count >= MAX_SYNC_MODELS) break
      if (!Object.hasOwn(firstBaseline, row.id)) {
        firstBaseline[row.id] = sanitizeBaselineFields(row.id, row.fields, effectiveWindowOf(row.id, row.fields.contextWindow))
        count += 1
      }
    }
    return { models: undefined, baseline: firstBaseline, savedBaseline: firstSavedBaseline, added: [] }
  }

  const savedBaseline = {}
  const next = stored.map((model) => {
    const copy = { ...model }
    const id = copy.id
    const prevSaved = ownProp(prevSavedBaseline, id) ?? ownProp(baseline, id)
    const row = rowsById.get(id)
    if (row === undefined) {
      // Keep the saved model's last accepted sync values even while absent from the
      // gateway so returning models continue receiving capability updates without
      // occupying a live discovery slot in `baseline`.
      if (prevSaved !== undefined) savedBaseline[id] = prevSaved
      return copy // the gateway no longer serves it: kept, never inferred
    }
    const base = prevSaved ?? {}
    const accepted = { ...base }
    for (const field of SYNCED_FIELDS) {
      const remote = field === 'input' ? row.fields.input : row.fields[field]
      const hasRemote = field === 'input'
        ? Object.hasOwn(row.fields, 'input')
        : Object.hasOwn(row.fields, field)
      // pi-ai's discovery omits what the gateway did not say; an omitted field keeps
      // the local value, never a guessed default. An explicit `reasoningEfforts: false`
      // is a real capability change and does sync.
      if (!hasRemote) continue
      const local = copy[field]
      const baseHad = Object.hasOwn(base, field)
      const baseValue = base[field]
      // A local value that already differs from the last synced baseline is a user
      // customization (or the add flow's explicit choice): the gateway never overwrites it.
      const customized = baseHad ? !sameValue(local, baseValue) : local !== undefined
      if (customized) continue
      // `reasoningEfforts: false` is a schema-valid explicit non-reasoning capability,
      // synced as the value itself; any other false/null only ever means the field is gone.
      if (remote === false && field === 'reasoningEfforts') {
        if (local !== false) copy.reasoningEfforts = false
      } else if (remote === false || remote === null) {
        delete copy[field]
      } else if (sameValue(local, remote)) {
        // already in sync
      } else {
        copy[field] = field === 'reasoningEfforts' && remote && typeof remote === 'object' ? { ...remote } : Array.isArray(remote) ? [...remote] : remote
      }
      if (copy[field] === undefined) delete accepted[field]
      else accepted[field] = copy[field]
    }
    for (const field of ['maxTokens', 'contextWindow']) {
      if (copy.maxTokens === undefined || maxTokensFitsWindow(effectiveWindowOf(id, copy.contextWindow), copy.maxTokens)) break
      if (Object.hasOwn(model, field)) copy[field] = model[field]
      else delete copy[field]
      if (Object.hasOwn(base, field)) accepted[field] = base[field]
      else delete accepted[field]
    }
    baseline[id] = accepted
    savedBaseline[id] = accepted
    return copy
  })

  // Genuinely new ids append at the end, unless the user excluded them or they were
  // already covered before. Capacity stays at MAX_SYNC_MODELS, user models first.
  const appended = []
  for (const row of candidateRows) {
    if (storedIds.has(row.id) || excluded.has(row.id) || ownProp(baseline, row.id) !== undefined) continue
    if (stored.length + appended.length >= MAX_SYNC_MODELS) continue
    const model = { id: row.id }
    if (row.fields.name !== undefined) model.name = row.fields.name
    if (row.fields.contextWindow !== undefined) model.contextWindow = row.fields.contextWindow
    const maxTokens = sanitizeMaxTokens(effectiveWindowOf(row.id, model.contextWindow), row.fields.maxTokens)
    if (maxTokens !== undefined) model.maxTokens = maxTokens
    if (row.fields.input !== undefined) model.input = [...row.fields.input]
    if (row.fields.reasoningEfforts !== undefined) {
      model.reasoningEfforts = row.fields.reasoningEfforts === false ? false : { ...row.fields.reasoningEfforts }
    }
    appended.push(model)
    addedIds.add(row.id)
    const { id, ...accepted } = model
    baseline[id] = accepted
    savedBaseline[id] = accepted
  }

  const merged = [...next, ...appended]
  const changed = appended.length > 0 || merged.some((model, index) => !sameValue(model, stored[index]))
  return {
    models: changed ? merged : undefined,
    baseline: pruneBaseline(baseline, merged, candidateRows, rowsById),
    savedBaseline,
    added: [...addedIds],
  }
}

// Manual edits the user makes on the provider pages keep the sync record honest:
// - a hand-saved model list turns removals into exclusions and re-adds lift them;
// - an endpoint or protocol change, or the route being rebuilt, invalidates the baseline.
export function recordManualModels(record, keptIds, previousIds, { resetIdentity = false } = {}) {
  const kept = new Set(keptIds)
  const hasPrevious = Array.isArray(previousIds)
  const previous = new Set(hasPrevious ? previousIds : [])
  if (resetIdentity) {
    // A key-changing save moves the route to a new account: do not inherit
    // the previous account's identity, baseline, or unrelated exclusions, but
    // keep the models explicitly removed in this save excluded for the new account.
    const excluded = [...new Set([...previous].filter(id => !kept.has(id)))]
    return { ...emptyRecord(), excluded }
  }
  const baseline = { ...record?.baseline }
  const savedBaseline = { ...record?.savedBaseline }
  const excluded = new Set(record?.excluded ?? [])
  const added = new Set(record?.added ?? [])
  // Only models that were in the route's previously stored list and explicitly dropped
  // become exclusions; untouched non-stored discovery candidates stay in the bounded
  // `baseline` so `excluded` never grows unboundedly on an ordinary field edit.
  const removedCandidates = hasPrevious
    ? previous
    : new Set([...Object.keys(baseline), ...Object.keys(savedBaseline)])
  for (const id of removedCandidates) {
    if (!kept.has(id)) {
      excluded.add(id)
      added.delete(id)
      delete baseline[id]
      delete savedBaseline[id]
    }
  }
  // An id the user keeps by hand is never excluded, whether or not the baseline
  // remembers it: a re-added model the gateway once served and the record forgot
  // must sync again.
  for (const id of kept) excluded.delete(id)
  return {
    ...(record ?? emptyRecord()),
    baseline,
    savedBaseline,
    excluded: [...excluded],
    added: [...added].filter(id => kept.has(id)),
  }
}

export function install(rt) {
  const { ctx, state } = rt

  // The store's adopt() rebuilds the state object from its captured EMPTY shape plus
  // the file on disk: a key this module added at install time is wiped with every
  // adopt until a save has persisted it there once. Every entry point therefore
  // re-establishes the field instead of trusting the install-time initialization.
  state.providerSync ??= {}
  const syncTable = () => (state.providerSync ??= {})
  const dirtyProviders = new Set()
  const providerVersions = new Map()
  let timer
  let running = false
  let stopped = false
  const inFlight = new Set()

  const prefs = () => state.prefs ?? {}
  const enabled = () => prefs().autoRefreshModels !== false
  const writable = () => rt.readOnly?.() === undefined && rt.hasLoaded?.() === true
  /** @type {Set<AbortController>} */
  const activeControllers = new Set()

  // `config.modelRefresh` tests can inject seams: a clock, an interval, or a discoverer.
  const config = () => rt.config?.modelRefresh ?? {}
  const intervalMs = () => config().intervalMs ?? REFRESH_INTERVAL_MS
  const firstDelayMs = () => config().firstDelayMs ?? FIRST_DELAY_MS

  function schedule(delay) {
    if (stopped) return
    clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      void round()
    }, delay)
    timer.unref?.()
  }

  async function round() {
    if (stopped || running) return
    if (!enabled() || !writable()) {
      schedule(intervalMs())
      return
    }
    running = true
    try {
      await refreshAll()
    } catch (error) {
      rt.warn?.('ds-bot: automatic model refresh failed: %s', error?.message ?? error)
    } finally {
      running = false
      schedule(intervalMs())
    }
  }

  const sections = settings => new Map(settings.describe({ redactSecrets: true }).map(section => [section.ns, section]))
  const profileOf = (entry, map, layer = 'value') => entry.settingsPath.reduce((value, key) => value?.[key], map.get(entry.settingsNs)?.[layer])

  // One round over every refreshable route, serially: shared discovery namespaces
  // must not overlap, and one slow gateway never delays the others beyond its timeout.
  async function refreshAll() {
    const settings = ctx.get?.('settings')
    if (settings === undefined || settings.writable === false) return
    if (typeof ctx.llm?.listConfigurableProviders !== 'function') return
    const targets = []
    const map = sections(settings)
    for (const entry of ctx.llm.listConfigurableProviders()) {
      if (entry.settingsNs !== 'llm-pi-ai') continue
      const profile = profileOf(entry, map)
      const user = profileOf(entry, map, 'user')
      if (!refreshableRoute(entry, profile, user)) continue
      // A route with an inherited or override-driven catalog is never materialized
      // by the background refresh; only a list already explicit in the user layer moves.
      if (!materializedList(user)) continue
      targets.push(entry)
    }
    const attemptedInRound = new Set()
    for (const entry of targets) {
      if (stopped || !writable() || !enabled()) return
      await refreshOne(entry, attemptedInRound).catch((error) => {
        // A failure of any kind — offline, auth refused, malformed answer — keeps the
        // stored list exactly as it is. Only the provider id and the error class are
        // logged; never the endpoint, key material or the response.
        rt.warn?.('ds-bot: automatic model refresh of %s skipped: %s', entry.provider, error?.code ?? error?.name ?? 'error')
      })
    }
    // Retry any pending sync-record saves that previously failed (for example after a
    // transient lock loss or manual exclusion/invalidation) and were not already attempted
    // in this round now that this host can write.
    const remainingDirty = [...dirtyProviders].filter(p => !attemptedInRound.has(p))
    if (remainingDirty.length > 0 && !stopped && writable()) {
      const pending = remainingDirty.map(p => [p, providerVersions.get(p), ownProp(syncTable(), p)])
      const lease = rt.teamWriteLease?.()
      try {
        await rt.save?.({ lease, required: true })
        for (const [p, ver, expected] of pending) {
          if (providerVersions.get(p) === ver && ownProp(syncTable(), p) === expected) {
            dirtyProviders.delete(p)
          }
        }
      } catch (error) {
        rt.warn?.('ds-bot: pending model sync records could not be saved: %s', error?.code ?? error?.message ?? error)
      }
    }
  }

  async function refreshOne(entry, attemptedInRound) {
    const provider = entry.provider
    if (inFlight.has(provider)) return
    inFlight.add(provider)
    try {
      const settings = ctx.get?.('settings')
      const lease = rt.teamWriteLease?.()
      if (settings === undefined) return

      const before = sections(settings)
      const beforeProfile = profileOf(entry, before)
      const beforeUser = profileOf(entry, before, 'user')
      const beforeBase = profileOf(entry, before, 'base')
      if (!refreshableRoute(entry, beforeProfile, beforeUser) || !materializedList(beforeUser)) return
      const beforeEffective = effectiveRouteLayer(beforeProfile, beforeUser)
      const headerVersion = discoveryHeaderVersion(entry, beforeProfile)
      const headerFingerprint = headerVersion === undefined ? undefined : createHash('sha256').update(headerVersion).digest('hex')
      const defaultContextWindow = beforeProfile.defaultContextWindow ?? beforeUser.defaultContextWindow ?? beforeBase?.defaultContextWindow
      const baseWindows = modelWindowMap(beforeBase?.models)
      const stored = beforeUser.models.map(model => typeof model === 'string' ? { id: model.trim() } : model)
      if (stored.length === 0 || stored.some(model => typeof model?.id !== 'string' || model.id === '')) return
      const readKey = profile => resolveStoredKey(entry, profile, ctx.get?.('credentials'))
      // The key decides which account answers, so the identity is only known once it is
      // resolved. A different key under the same reference is a different route.
      const apiKey = await readKey(beforeProfile)
      const keyFingerprint = keyFingerprintOf(apiKey)
      const identity = routeIdentity(entry, beforeEffective, headerFingerprint, keyFingerprint)

      const controller = new AbortController()
      const timeoutMs = rt.config?.providerTestTimeoutMs ?? 20_000
      const timeout = setTimeout(() => controller.abort(), timeoutMs)
      timeout.unref?.()
      activeControllers.add(controller)
      let discovered
      try {
        // The same request shape as the page's own refresh (providers.js discoverModels):
        // a custom route goes with provider + endpoint + protocol so pi-ai resolves its
        // stored key; a catalog route (declared === false) pointed at a custom endpoint
        // must omit `provider` — naming it returns the bundled catalog instead of asking
        // the live endpoint — and its stored key resolves through the same references
        // the page's manual refresh uses (derived ref and native auth hints alike).
        const baseURL = typeof beforeEffective?.baseURL === 'string' ? beforeEffective.baseURL : ''
        const api = effectiveApi(entry, beforeEffective)
        let request
        if (entry.declared === true) {
          request = { provider, ...(baseURL ? { baseURL } : {}), api }
        } else {
          request = {
            baseURL,
            api,
            ...(apiKey !== undefined ? { apiKey } : {}),
          }
        }
        const discover = config().discover ?? ((req, signal) => ctx.llm.discoverModels('llm-pi-ai', req, signal))
        discovered = await discover(request, controller.signal)
      } finally {
        clearTimeout(timeout)
        activeControllers.delete(controller)
      }
      if (stopped || !enabled()) return
      if (!Array.isArray(discovered) || discovered.length === 0) return
      // Rows without a usable id are as useless as an empty answer: persisting their empty
      // baseline would end the first sync, and the next round would append everything the
      // gateway serves over the list the user chose.
      if (!discovered.some(model => typeof model?.id === 'string' && model.id.trim() !== '')) return

      // The network answered; everything the write depends on is re-read now. A manual
      // save, removal, key change or endpoint edit that landed meanwhile wins: this
      // round is dropped rather than written over it.
      const settingsNow = ctx.get?.('settings')
      if (settingsNow === undefined || settingsNow.writable === false) return
      const currentSection = async () => {
        if (await readKey(beforeProfile) !== apiKey || stopped || !enabled() || !writable() || settingsNow.writable === false) return
        const map = sections(settingsNow)
        const profile = profileOf(entry, map)
        const user = profileOf(entry, map, 'user')
        if (!refreshableRoute(entry, profile, user) || !materializedList(user)) return
        if (discoveryHeaderVersion(entry, profile) !== headerVersion) return
        const currentDefaultWindow = profile.defaultContextWindow ?? user.defaultContextWindow ?? profileOf(entry, map, 'base')?.defaultContextWindow
        if (routeIdentity(entry, effectiveRouteLayer(profile, user), headerFingerprint, keyFingerprint) !== identity || currentDefaultWindow !== defaultContextWindow) return
        if (!sameValue(user.models, beforeUser.models)) return
        rt.assertTeamWriteLease?.(lease, 'automatic model refresh')
        return map.get('llm-pi-ai')
      }
      let section = await currentSection()
      if (section === undefined) return

      let installedWindows
      if (entry.declared === false && typeof ctx.llm?.discoverModels === 'function') {
        const needsInstalled = stored.some(model => Number.isInteger(model?.maxTokens) && model.maxTokens > 0 && !(Number.isInteger(model?.contextWindow) && model.contextWindow > 0))
          || discovered.some(model => Number.isInteger(model?.maxTokens) && model.maxTokens > 0 && !(Number.isInteger(model?.contextWindow) && model.contextWindow > 0))
        if (needsInstalled) {
          const installed = await ctx.llm.discoverModels('llm-pi-ai', { provider }).catch(() => [])
          installedWindows = modelWindowMap(installed)
          // Re-verify auto-refresh preference, route state, and write lease after the
          // async catalog lookup before mutating settings or persisting sync state.
          section = await currentSection()
          if (section === undefined) return
        }
      }
      // Match `repairStoredRoutes()` in providers.js so auto-refresh never writes a
      // `maxTokens` value that startup repair would strip and lock as customized.
      const contextWindowFor = modelId => installedWindows?.get(modelId) ?? baseWindows.get(modelId) ?? defaultContextWindow

      const syncVersion = providerVersions.get(provider) ?? 0
      const record = ownProp(syncTable(), provider)
      const sameRoute = record?.identity === identity
      const firstSync = !sameRoute || record?.baseline === undefined
      const merged = mergeDiscovered(
        stored,
        discovered,
        { ...(record ?? emptyRecord()), baseline: { ...record?.baseline }, savedBaseline: { ...record?.savedBaseline } },
        { firstSync, defaultContextWindow, contextWindowFor },
      )
      const nextRecord = {
        identity,
        baseline: merged.baseline,
        savedBaseline: merged.savedBaseline,
        // The exclusion list binds to the endpoint it was curated against: a rebuilt or
        // retargeted route starts without it, so the old gateway's removals never press
        // down on a same-named model of the new one. A record no round has bound to a
        // route shape yet (a hand save before the first refresh) keeps its removals.
        excluded: sameRoute || !record?.identity ? [...(record?.excluded ?? [])] : [],
        added: merged.added,
      }

      if (merged.models === undefined) {
        attemptedInRound?.add(provider)
        await persistSyncRecord(provider, nextRecord, lease, syncVersion)
        return
      }

      let wrote = false
      for (let attempt = 0; attempt < 2 && !wrote; attempt += 1) {
        try {
          await settingsNow.mutate('llm-pi-ai', [{ op: 'set', path: [...entry.settingsPath, 'models'], value: merged.models }], section.revision)
          wrote = true
        } catch (error) {
          if (error?.code !== 'SETTINGS_CONFLICT' && error?.code !== 'settings/conflict') throw error
          if (attempt > 0) return
          // A conflict means a write landed in between. When it touched this very
          // route — a manual save, an endpoint edit — it wins and this round is over.
          // Only a sibling's move earns the merge one re-read and retry, never a
          // blind write of the stale result.
          if ((providerVersions.get(provider) ?? 0) !== syncVersion) return
          section = await currentSection()
          if (section === undefined || (providerVersions.get(provider) ?? 0) !== syncVersion) return
        }
      }
      if (!wrote) return
      // Re-verify that no concurrent key rotation or manual invalidation landed while
      // settingsNow.mutate awaited before writing the sync record back to state.
      const syncStillValid = (providerVersions.get(provider) ?? 0) === syncVersion
        && await readKey(beforeProfile) === apiKey
        && (providerVersions.get(provider) ?? 0) === syncVersion
        && !stopped
      if (syncStillValid) {
        attemptedInRound?.add(provider)
        await persistSyncRecord(provider, nextRecord, lease, syncVersion)
      }
      rt.dropCatalog?.()
      rt.contextRuntime?.clearWindowCache?.()
      rt.contextRuntime?.clearLearnedCeiling?.(provider)
      // A capabilities-only rewrite leaves the served refs as they were; the version
      // mark carries the change into the models key the windows compare.
      rt.modelSyncVersion = (rt.modelSyncVersion ?? 0) + 1
      rt.notifyLive?.()
    } finally {
      inFlight.delete(provider)
    }
  }

  // The sync record rides the team state file: it is private to DS Bot, carries no
  // secrets or raw responses, and its write joins the same lock and revision discipline
  // as every other team mutation. Failed or skipped saves keep `provider` in
  // `dirtyProviders` so later rounds or manual saves retry persistence instead of
  // short-circuiting on `sameValue`.
  async function persistSyncRecord(provider, record, lease, expectedVersion) {
    if (expectedVersion !== undefined && (providerVersions.get(provider) ?? 0) !== expectedVersion) return
    const table = syncTable()
    const before = ownProp(table, provider)
    if (sameValue(before, record) && !dirtyProviders.has(provider)) return
    table[provider] = record
    const version = (providerVersions.get(provider) ?? 0) + 1
    providerVersions.set(provider, version)
    dirtyProviders.add(provider)
    try {
      await rt.save?.({ lease, required: true })
      if (providerVersions.get(provider) === version && ownProp(syncTable(), provider) === record) {
        dirtyProviders.delete(provider)
      }
    } catch (error) {
      // Keep `provider` marked dirty so subsequent rounds retry saving the record;
      // the model list write itself must never be rolled back because of it.
      rt.warn?.('ds-bot: the model sync record of %s could not be saved: %s', provider, error?.code ?? error?.message ?? error)
    }
  }

  // Manual provider edits keep the record honest. `saveProviderModels` calls this with
  // the ids the user kept; `saveProvider` with an endpoint/protocol change and
  // `removeProvider` invalidate the whole record. The manual edit itself queues a
  // settings save, but that write does not carry the team state file — without a save
  // of its own the exclusion would vanish on a restart and the next round would readmit
  // a model the user removed. So a real change on a writable host is persisted here,
  // and failed writes stay marked dirty for retry on the next round or manual edit.
  const persistManual = (provider) => {
    const version = (providerVersions.get(provider) ?? 0) + 1
    providerVersions.set(provider, version)
    dirtyProviders.add(provider)
    if (!writable()) return
    const lease = rt.teamWriteLease?.()
    const expected = ownProp(syncTable(), provider)
    void Promise.resolve(rt.save?.({ lease, required: true })).then(
      () => {
        if (providerVersions.get(provider) === version && ownProp(syncTable(), provider) === expected) {
          dirtyProviders.delete(provider)
        }
      },
      (error) => {
        rt.warn?.('ds-bot: the model sync record could not be saved: %s', error?.code ?? error?.message ?? error)
      },
    )
  }
  rt.modelSyncRecordManual = (provider, keptIds, previousIds, options = {}) => {
    const table = syncTable()
    const current = ownProp(table, provider)
    const next = recordManualModels(current, keptIds, previousIds, options)
    // A route no round has touched yet gets a record only when this save dropped
    // something: an empty one would say nothing and cost a team file write.
    if (options.resetIdentity && next.excluded.length === 0) {
      if (current === undefined && !dirtyProviders.has(provider)) return
      if (current !== undefined) delete table[provider]
      persistManual(provider)
      return
    }
    if (current === undefined && next.excluded.length === 0) return
    if (sameValue(next, current) && !dirtyProviders.has(provider)) return
    table[provider] = next
    persistManual(provider)
  }
  rt.modelSyncInvalidate = (provider) => {
    // Always advance the per-provider version so any in-flight refreshOne suspended in
    // settings.mutate detects a concurrent key rotation even before a first record exists.
    providerVersions.set(provider, (providerVersions.get(provider) ?? 0) + 1)
    const existed = Boolean(state.providerSync && Object.hasOwn(state.providerSync, provider))
    if (!existed && !dirtyProviders.has(provider)) return
    if (existed) delete state.providerSync[provider]
    persistManual(provider)
  }
  rt.modelSyncDropBaselineField = (provider, modelIds, field) => {
    const record = ownProp(state.providerSync, provider)
    if (!record || typeof record !== 'object') return
    let changed = false
    for (const map of [record.baseline, record.savedBaseline]) {
      if (!map || typeof map !== 'object') continue
      for (const modelId of modelIds ?? []) {
        const base = ownProp(map, modelId)
        if (base && typeof base === 'object' && Object.hasOwn(base, field)) {
          delete base[field]
          changed = true
        }
      }
    }
    if (changed) persistManual(provider)
  }

  // A running round is cancelled with the host; a late answer is dropped by the
  // guards above rather than committed. The same fence covers the switch being
  // turned off mid-flight and the team lock going away.
  ctx.effect(() => () => {
    stopped = true
    clearTimeout(timer)
    for (const controller of activeControllers) controller.abort()
    activeControllers.clear()
  }, 'ds-bot: automatic model refresh')

  // The first round starts shortly after the host is up, whether or not a settings
  // window is open; later rounds chain off the end of the previous one. A host still
  // loading is retried until the team file is readable.
  const boot = () => {
    if (stopped) return
    if (rt.hasLoaded === undefined || rt.hasLoaded() === true) {
      schedule(firstDelayMs())
      return
    }
    // The retry rides the same timer slot so the effect cleanup clears it too.
    clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      boot()
    }, 5_000)
    timer.unref?.()
  }
  boot()

  Object.assign(rt, {
    modelRefreshRound: round,
    modelRefreshEnabled: enabled,
  })
}
