import { randomUUID } from 'node:crypto'
import { serviceOf, unwrapService } from './services.js'
import { isIssuedCacheKey, stableCacheKey } from './cache-key.js'
import { isPrefixReusableCompaction } from './cache-prefix.js'
import { isProviderGateRewritten, providerGateOriginalOf } from './provider-gate.js'

export const CHATGPT_PROVIDER = 'openai-chatgpt'
const KEY_REF = 'OPENAI_CHATGPT_API_KEY'
const MAX_DROPPED_OFF_MODELS = 256
const PI_AI_SETTINGS_NS = 'llm-pi-ai'
const PI_AI_PLUGIN_NAMES = new Set(['@deepseek-ai/dsh-llm-pi-ai', 'llm-pi-ai'])
const unsupported = () => ({ state: 'unsupported' })
const unavailable = () => Object.assign(new Error('The desktop ChatGPT connection did not respond.'), { code: 'bot/refused' })

const nonEmptyString = value => (typeof value === 'string' && value !== '' ? value : undefined)
const PROBE_IMAGE = Object.freeze({
  attachmentId: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
  mediaType: 'image/png',
  bytes: 1,
  width: 1,
  height: 1,
})

// Verify that `dsh-llm-pi-ai`'s `PiAiAdapter` — not a conflicting third-party
// adapter that won a `DUPLICATE_ADAPTER` race with an identical display name —
// actually owns `provider` in `LlmRuntime`, using only the documented
// synchronous public `llm.imageRequestTarget()` API. `dsh-llm-pi-ai` forbids
// empty model IDs, so probing `''` against a live `PiAiAdapter` synchronously
// throws its `UNKNOWN_MODEL` (or route-level `INVALID_CONFIG`) diagnostic with
// no I/O, credential lookup, or logging, whereas base `LlmAdapter` returns the
// target unchanged and other adapters (such as `dsh-llm-deepseek`) raise their
// own adapter-specific error. Fails closed when `imageRequestTarget` is
// unavailable so conflicting third-party adapters are never misclassified.
function verifyPiAiAdapterOwnership(llm, provider) {
  if (typeof llm?.imageRequestTarget !== 'function') return false
  try {
    llm.imageRequestTarget(provider, '', PROBE_IMAGE)
    return false
  } catch (error) {
    const code = error?.code
    const message = typeof error?.message === 'string' ? error.message : ''
    if (code === 'UNKNOWN_MODEL') {
      return message === `pi-ai provider "${provider}" has no configured model ""`
    }
    if (code === 'INVALID_CONFIG') {
      return message.startsWith(`llm-pi-ai: provider "${provider}" `)
    }
    return false
  }
}

function resolvePiAiNamespaces(ctx) {
  const namespaces = new Set([PI_AI_SETTINGS_NS])
  let cacheable = true
  const collectEntries = entries => {
    if (!entries || typeof entries[Symbol.iterator] !== 'function') return
    for (const entry of entries) {
      const pluginName = entry?.options?.name
      const runtimeName = entry?.fiber?.runtime?.name
      const id = entry?.options?.id
      if (typeof id === 'string' && id !== '' && (PI_AI_PLUGIN_NAMES.has(pluginName) || runtimeName === PI_AI_SETTINGS_NS)) {
        namespaces.add(id)
      }
    }
  }
  try {
    const editor = serviceOf(ctx, 'configEditor')
    if (typeof editor?.entries === 'function') collectEntries(editor.entries())
  } catch { cacheable = false }
  try {
    const loader = serviceOf(ctx, 'loader')
    if (typeof loader?.entries === 'function') collectEntries(loader.entries())
  } catch { cacheable = false }
  return { namespaces, cacheable }
}

function computePiAiProvidersForContext(ctx) {
  const llm = serviceOf(ctx, 'llm')
  if (typeof llm?.listConfigurableProviders !== 'function' || typeof llm?.imageRequestTarget !== 'function') {
    return { providers: new Set(), cacheable: true }
  }
  let entries
  try { entries = llm.listConfigurableProviders() } catch { return { providers: new Set(), cacheable: false } }
  if (!Array.isArray(entries) || entries.length === 0) return { providers: new Set(), cacheable: true }
  const { namespaces, cacheable: namespacesCacheable } = resolvePiAiNamespaces(ctx)
  let cacheable = namespacesCacheable
  const candidatesByNs = new Map()
  for (const entry of entries) {
    if (typeof entry?.provider !== 'string' || entry.provider === '') continue
    if (!namespaces.has(entry.settingsNs)) continue
    if (!Array.isArray(entry.settingsPath) || entry.settingsPath[0] !== 'providers' || entry.settingsPath[1] !== entry.provider) continue
    let list = candidatesByNs.get(entry.settingsNs)
    if (list === undefined) {
      list = []
      candidatesByNs.set(entry.settingsNs, list)
    }
    list.push(entry)
  }
  if (candidatesByNs.size === 0) return { providers: new Set(), cacheable }
  const settings = serviceOf(ctx, 'settings')
  let described
  if (typeof settings?.describe === 'function') {
    try { described = settings.describe({ redactSecrets: true }) }
    catch {
      described = undefined
      cacheable = false
    }
  }
  const sectionsByNs = new Map()
  if (Array.isArray(described)) {
    for (const sec of described) {
      if (typeof sec?.ns === 'string') sectionsByNs.set(sec.ns, sec)
    }
  }
  let registeredProviders
  if (typeof llm.listProviders === 'function') {
    try {
      const listed = llm.listProviders()
      if (Array.isArray(listed)) {
        registeredProviders = new Map()
        for (const item of listed) {
          if (typeof item?.id === 'string') {
            registeredProviders.set(item.id, nonEmptyString(item.name))
          }
        }
      }
    } catch {
      registeredProviders = undefined
      cacheable = false
    }
  }
  const matchesRegisteredProvider = (entry, profileDisplayName) => {
    const entryDisplayName = nonEmptyString(entry.displayName)
    if (profileDisplayName !== undefined && entryDisplayName !== undefined && entryDisplayName !== profileDisplayName) {
      return false
    }
    if (registeredProviders !== undefined) {
      if (!registeredProviders.has(entry.provider)) return false
      const registeredName = registeredProviders.get(entry.provider)
      const expectedName = profileDisplayName ?? entryDisplayName ?? entry.provider
      if (registeredName !== undefined && registeredName !== expectedName) return false
    }
    return verifyPiAiAdapterOwnership(llm, entry.provider)
  }
  const active = new Set()
  for (const [ns, list] of candidatesByNs) {
    const sec = sectionsByNs.get(ns)
    if (sec !== undefined) {
      // `value.providers` is the exact set of routes `dsh-llm-pi-ai` actively
      // registers; dormant catalog entries stay excluded so a third-party
      // adapter claiming a catalog name is never rewritten. Both display-name
      // consistency and the public `imageRequestTarget` ownership probe stay
      // fail-closed when another adapter won a `DUPLICATE_ADAPTER` race.
      const providersMap = sec.value?.providers
      if (providersMap !== null && typeof providersMap === 'object') {
        for (const entry of list) {
          if (!Object.hasOwn(providersMap, entry.provider)) continue
          const profile = providersMap[entry.provider]
          if (profile === null || typeof profile !== 'object') continue
          if (!matchesRegisteredProvider(entry, nonEmptyString(profile.displayName))) continue
          active.add(entry.provider)
        }
      }
    } else {
      // Without a readable settings section (startup/reload window or headless
      // DSH without settings), `matchesRegisteredProvider` enforces fail-closed
      // `imageRequestTarget` ownership verification, which affirmatively
      // distinguishes active `PiAiAdapter` declared and catalog routes from
      // dormant catalog entries or third-party adapters.
      for (const entry of list) {
        if (!matchesRegisteredProvider(entry, undefined)) continue
        active.add(entry.provider)
      }
    }
  }
  return { providers: active, cacheable }
}

export function isPiAiProviderForContext(ctx, provider) {
  if (typeof provider !== 'string' || provider === '') return false
  return computePiAiProvidersForContext(ctx).providers.has(provider)
}

export function appChatGPTRequest(method, body, ipc = process) {
  if (typeof ipc.send !== 'function') return Promise.reject(unavailable())
  const id = randomUUID()
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { ipc.off('message', receive); reject(unavailable()) }, method === 'chatgpt:sign-in' ? 310_000 : 120_000)
    const receive = message => {
      if (message?.type !== 'ds-bot:chatgpt-response' || message.id !== id) return
      clearTimeout(timeout)
      ipc.off('message', receive)
      if (message.error) reject(Object.assign(new Error('ChatGPT request could not complete. Check the connection status.'), { code: 'bot/refused', state: message.error.state }))
      else resolve(message.result)
    }
    ipc.on('message', receive)
    try { ipc.send({ type: 'ds-bot:chatgpt', id, method, body }, error => { if (error) receive({ type: 'ds-bot:chatgpt-response', id, error: true }) }) }
    catch { receive({ type: 'ds-bot:chatgpt-response', id, error: true }) }
  })
}

export function install(rt, { env = process.env, request = appChatGPTRequest, ipc = process } = {}) {
  const enabled = env.DS_BOT_APP === '1'
  const call = (method, body) => enabled ? request(method, body) : Promise.resolve(unsupported())
  let pending = Promise.resolve()
  // 400 / unsupported-effort convergence is tracked per model slug so a finished stream
  // only waits for convergence affecting its own model and never for unrelated models or
  // catalog refreshes that may be slow or stuck.
  const effortPendingByModel = new Map()
  // Settings mutations from either chain still run one at a time.
  let writes = Promise.resolve()
  const withWrites = (work) => {
    const result = writes.then(work)
    writes = result.catch(() => {})
    return result
  }
  const droppedOffModels = new Set()
  const learnedOffSlugs = new Set()
  const resetEffortsPending = new Set()
  let accountEpoch = 0
  let lastAccountKey
  const rememberBoundedSlug = (set, slug) => {
    if (!slug || set.has(slug)) return false
    if (set.size >= MAX_DROPPED_OFF_MODELS) {
      const oldest = set.values().next().value
      if (oldest !== undefined) set.delete(oldest)
    }
    set.add(slug)
    return true
  }
  const clearDroppedOff = () => {
    accountEpoch += 1
    for (const slug of droppedOffModels) rememberBoundedSlug(resetEffortsPending, slug)
    for (const slug of learnedOffSlugs) rememberBoundedSlug(resetEffortsPending, slug)
    learnedOffSlugs.clear()
    droppedOffModels.clear()
  }
  const stripResetEffortsFromModels = (models, slugs) => {
    if (!Array.isArray(models) || models.length === 0 || slugs.size === 0) return { models, changed: false }
    let changed = false
    const next = models.map((entry) => {
      const item = typeof entry === 'string' ? { id: entry } : entry
      const slug = typeof item?.id === 'string' ? item.id.trim().toLowerCase() : ''
      if (!slug || !slugs.has(slug) || !Object.prototype.hasOwnProperty.call(item, 'reasoningEfforts')) return item
      changed = true
      const { reasoningEfforts: _reasoningEfforts, ...rest } = item
      return rest
    })
    return { models: changed ? next : models, changed }
  }
  const clearStoredLearnedEfforts = () => withWrites(async () => {
    if (resetEffortsPending.size === 0) return
    const slugs = new Set(resetEffortsPending)
    const settings = serviceOf(rt.ctx, 'settings')
    if (!settings) return
    const latestSection = section(settings)
    const stored = latestSection?.user?.providers?.[CHATGPT_PROVIDER]
    const currentModels = latestSection?.value?.providers?.[CHATGPT_PROVIDER]?.models
    if (!stored || typeof stored !== 'object' || !Array.isArray(currentModels) || currentModels.length === 0) {
      for (const slug of slugs) resetEffortsPending.delete(slug)
      return
    }
    const { models: nextModels, changed } = stripResetEffortsFromModels(currentModels, slugs)
    if (changed) {
      const profile = { ...stored, models: nextModels }
      await settings.mutate('llm-pi-ai', [{ op: 'set', path: ['providers', CHATGPT_PROVIDER], value: profile }], latestSection?.revision)
      rt.dropCatalog()
    }
    for (const slug of slugs) resetEffortsPending.delete(slug)
  })
  const accountKeyOf = (status) => {
    const email = typeof status?.account?.email === 'string' ? status.account.email.trim().toLowerCase() : ''
    const name = typeof status?.account?.name === 'string' ? status.account.name.trim().toLowerCase() : ''
    return email || name ? `${email}\0${name}` : undefined
  }
  const trackAccount = (status) => {
    if (!status || typeof status !== 'object') return false
    const nextKey = accountKeyOf(status)
    let resetStored = false
    if (status.state === 'signed-out' || status.state === 'needs-sign-in') {
      resetStored = true
      clearDroppedOff()
      if (status.state === 'signed-out') lastAccountKey = undefined
    } else if (status.state === 'signing-in') {
      accountEpoch += 1 // Invalidate pending writes without forgetting the current account on cancellation.
    } else if (lastAccountKey !== undefined && nextKey !== undefined && nextKey !== lastAccountKey) {
      resetStored = true
      clearDroppedOff()
    }
    if (nextKey !== undefined) lastAccountKey = nextKey
    return resetStored
  }
  const recordDroppedOff = (model) => {
    const slug = typeof model === 'string' ? model.trim().toLowerCase() : ''
    if (!slug) return false
    rememberBoundedSlug(learnedOffSlugs, slug)
    return rememberBoundedSlug(droppedOffModels, slug)
  }
  const stripDroppedOffFromModels = (models, savedList = []) => {
    if (droppedOffModels.size === 0 || !Array.isArray(models) || models.length === 0) return models
    const savedById = new Map(
      (Array.isArray(savedList) ? savedList : []).map((entry) => {
        const item = typeof entry === 'string' ? { id: entry } : entry
        const id = typeof item?.id === 'string' ? item.id.trim().toLowerCase() : ''
        return [id, item]
      }).filter(([id]) => id !== ''),
    )
    return models.map((entry) => {
      const item = typeof entry === 'string' ? { id: entry } : entry
      const slug = typeof item?.id === 'string' ? item.id.trim().toLowerCase() : ''
      if (!slug || !droppedOffModels.has(slug)) return item
      const sourceEfforts = item.reasoningEfforts !== undefined
        ? item.reasoningEfforts
        : savedById.get(slug)?.reasoningEfforts
      if (!sourceEfforts || typeof sourceEfforts !== 'object' || Array.isArray(sourceEfforts)
        || !Object.prototype.hasOwnProperty.call(sourceEfforts, 'off')) {
        return item
      }
      const { off: _off, ...rest } = sourceEfforts
      return { ...item, reasoningEfforts: rest }
    })
  }
  const section = settings => settings.describe({ redactSecrets: true }).find(item => item.ns === 'llm-pi-ai')
  const dropOffLocally = (modelSlug) => {
    const expectedEpoch = accountEpoch
    const work = async () => {
      if (expectedEpoch !== accountEpoch) return
      const settings = serviceOf(rt.ctx, 'settings')
      if (!settings) return
      const current = section(settings)
      const stored = current?.value?.providers?.[CHATGPT_PROVIDER]
      const list = Array.isArray(stored?.models) ? stored.models : []
      if (list.length === 0) return
      let changed = false
      const nextModels = list.map((entry) => {
        const item = typeof entry === 'string' ? { id: entry } : entry
        const id = typeof item?.id === 'string' ? item.id.trim().toLowerCase() : ''
        if (id !== modelSlug) return item
        const efforts = item?.reasoningEfforts
        if (!efforts || typeof efforts !== 'object' || Array.isArray(efforts)
          || !Object.prototype.hasOwnProperty.call(efforts, 'off')) {
          return item
        }
        changed = true
        const { off: _off, ...rest } = efforts
        return { ...item, reasoningEfforts: rest }
      })
      if (changed) {
        rememberBoundedSlug(learnedOffSlugs, modelSlug)
        await rt.saveProviderModels({ provider: CHATGPT_PROVIDER, models: nextModels })
      } else {
        rt.dropCatalog()
      }
      if (expectedEpoch === accountEpoch) await rt.syncModels?.()
    }
    const prev = effortPendingByModel.get(modelSlug) ?? Promise.resolve()
    const result = prev.then(() => withWrites(work))
    const settled = result.catch(() => {})
    effortPendingByModel.set(modelSlug, settled)
    void settled.finally(() => {
      if (effortPendingByModel.get(modelSlug) === settled) effortPendingByModel.delete(modelSlug)
    })
    return result
  }
  const synchronize = (status, refreshModels = false) => {
    trackAccount(status)
    const syncEpoch = accountEpoch
    const writeIfCurrent = fn => withWrites(() => syncEpoch === accountEpoch ? fn() : undefined)
    const work = async () => {
      if (syncEpoch !== accountEpoch) return []
      const settings = serviceOf(rt.ctx, 'settings')
      const credentials = serviceOf(rt.ctx, 'credentials')
      if (!settings || !credentials) throw unavailable()
      const current = section(settings)
      const previous = current?.value?.providers?.[CHATGPT_PROVIDER]
      if (status.state === 'signed-out' && !status.account) {
        if (current?.user?.providers?.[CHATGPT_PROVIDER]) {
          await writeIfCurrent(async () => {
            resetEffortsPending.clear()
            const latest = section(settings)
            await settings.mutate('llm-pi-ai', [{ op: 'unset', path: ['providers', CHATGPT_PROVIDER] }], latest?.revision)
            await credentials.unset(KEY_REF)
            invalidatePiAiProviders()
            rt.dropCatalog()
          })
        }
        return []
      }
      if (!previous && status.state !== 'connected' && !refreshModels) return []
      let models = previous?.models ?? []
      const route = await call('chatgpt:route')
      if (syncEpoch !== accountEpoch) return []
      await credentials.set(KEY_REF, route.secret)
      const write = list => writeIfCurrent(async () => {
        // The sync owns the route's connection and models; what the provider page set
        // beside them (its retry policy) stays. Always re-read live models inside the
        // write lock so a concurrent dropOffLocally is never overwritten by an old snapshot.
        const latestSection = section(settings)
        const stored = latestSection?.user?.providers?.[CHATGPT_PROVIDER]
        const { displayName: _name, api: _api, baseURL: _url, apiKeyEnv: _ref, models: _models, compat: _compat, ...kept } = stored && typeof stored === 'object' ? stored : {}
        const latestStored = Array.isArray(latestSection?.value?.providers?.[CHATGPT_PROVIDER]?.models)
          ? latestSection.value.providers[CHATGPT_PROVIDER].models
          : []
        const resetSlugs = resetEffortsPending.size > 0 ? new Set(resetEffortsPending) : undefined
        const baseStored = resetSlugs !== undefined
          ? stripResetEffortsFromModels(latestStored, resetSlugs).models
          : latestStored
        const latestModels = list !== undefined
          ? stripDroppedOffFromModels(list, baseStored)
          : stripDroppedOffFromModels(baseStored)
        const profile = { ...kept, displayName: 'ChatGPT Plan', api: 'openai-responses', baseURL: route.baseURL,
          apiKeyEnv: KEY_REF, models: latestModels, compat: { supportsDeveloperRole: true },
        }
        await settings.mutate('llm-pi-ai', [{ op: 'set', path: ['providers', CHATGPT_PROVIDER], value: profile }], latestSection?.revision)
        if (resetSlugs !== undefined) {
          for (const slug of resetSlugs) resetEffortsPending.delete(slug)
        }
        invalidatePiAiProviders()
        rt.dropCatalog()
      })
      if (previous) await write(undefined)
      const shouldFetchModels = refreshModels || status.state === 'connected'
      if (syncEpoch !== accountEpoch) return []
      if (shouldFetchModels) models = await call('chatgpt:models')
      if (syncEpoch !== accountEpoch) return []
      let hydratedAny = false
      if (shouldFetchModels && Array.isArray(models)) {
        for (const item of models) {
          if (item?.unsupportedOff === true && typeof item?.id === 'string') {
            if (recordDroppedOff(item.id)) hydratedAny = true
          }
        }
      }
      const cleanModels = shouldFetchModels && Array.isArray(models)
        ? models.map((item) => {
          if (!item || typeof item !== 'object' || !Object.prototype.hasOwnProperty.call(item, 'unsupportedOff')) return item
          const { unsupportedOff: _unsupportedOff, ...rest } = item
          return rest
        })
        : []
      // Seed the route with bare ids/names so saveProviderModels writes the normalized
      // pi-ai fields (input, contextWindow, reasoningEfforts) without leaving extra keys.
      if (!previous && cleanModels.length) {
        await write(cleanModels.map(({ id, name }) => ({ id, ...(typeof name === 'string' && name.trim() !== '' ? { name: name.trim() } : {}) })))
      }
      // Only persist fetched model catalogs here: when chatgpt:models was skipped
      // (non-connected sync without refreshModels), write(undefined) already re-read
      // and persisted the live models under withWrites, so saving the pre-lock snapshot
      // could restore a stale `off` entry stripped by a concurrent dropOffLocally.
      if (shouldFetchModels && cleanModels.length) {
        let strippedOff = false
        await writeIfCurrent(() => {
          const latestModels = section(settings)?.value?.providers?.[CHATGPT_PROVIDER]?.models
          const sanitized = stripDroppedOffFromModels(cleanModels, latestModels)
          if (Array.isArray(latestModels) && latestModels.some((entry) => {
            const id = typeof entry?.id === 'string' ? entry.id.trim().toLowerCase() : ''
            return id && droppedOffModels.has(id) && entry?.reasoningEfforts && Object.prototype.hasOwnProperty.call(entry.reasoningEfforts, 'off')
          })) strippedOff = true
          return rt.saveProviderModels({ provider: CHATGPT_PROVIDER, models: sanitized })
        })
        if (syncEpoch !== accountEpoch) return []
        if (hydratedAny || strippedOff) await rt.syncModels?.()
      }
      return cleanModels
    }
    const result = pending.then(work)
    pending = result.catch(() => {})
    return result
  }
  const chatgpt = () => call('chatgpt:status')
  const chatgptSignIn = async body => {
    const status = await call('chatgpt:sign-in', { consent: body?.consent === true })
    if (enabled) await synchronize(status)
    return status
  }
  const chatgptModels = async () => {
    if (!enabled) return unsupported()
    return synchronize(await chatgpt(), true)
  }
  // Identify active routes owned by DSH's `llm-pi-ai` adapter. Only `llm-pi-ai`
  // forwards `options.sessionId` purely as wire prompt-cache / affinity metadata;
  // every other `LlmAdapter` (third-party adapters such as `dsh-neartoken` or
  // `dsh-oh-my-claude`, direct adapters, and `dsh-llm-deepseek-*` with its
  // session-log / package-inventory extensions) relies on `options.sessionId`
  // being the genuine DSH SessionId per `@deepseek-ai/dsh-llm`'s contract.
  let piAiProvidersCache
  let piAiProvidersSettings
  let piAiProvidersLlm
  let piAiProvidersConfigEditor
  let piAiProvidersLoader
  const invalidatePiAiProviders = () => { piAiProvidersCache = undefined }
  rt.ctx.on?.('llm/adapters-updated', invalidatePiAiProviders)
  rt.ctx.on?.('settings/document-updated', invalidatePiAiProviders)
  rt.ctx.on?.('loader/volatile-update', invalidatePiAiProviders)
  const isPiAiProvider = provider => {
    if (typeof provider !== 'string' || provider === '') return false
    if (rt.isLocalAgentRoute?.(provider) === true) return false
    // Unwrap Cordis traceable service proxies so memoization hits across calls.
    const settings = unwrapService(serviceOf(rt.ctx, 'settings'))
    const llm = unwrapService(serviceOf(rt.ctx, 'llm'))
    const configEditor = unwrapService(serviceOf(rt.ctx, 'configEditor'))
    const loader = unwrapService(serviceOf(rt.ctx, 'loader'))
    if (
      piAiProvidersCache === undefined
      || piAiProvidersSettings !== settings
      || piAiProvidersLlm !== llm
      || piAiProvidersConfigEditor !== configEditor
      || piAiProvidersLoader !== loader
    ) {
      const computed = computePiAiProvidersForContext(rt.ctx)
      if (!computed.cacheable) return computed.providers.has(provider)
      piAiProvidersSettings = settings
      piAiProvidersLlm = llm
      piAiProvidersConfigEditor = configEditor
      piAiProvidersLoader = loader
      piAiProvidersCache = computed.providers
    }
    return piAiProvidersCache.has(provider)
  }
  // Route forked sessions onto their parent cache affinity root so providers that
  // partition prompt KV caches by session/cache key (such as OpenAI Responses /
  // ChatGPT plan) hit the parent's warm cache on step 1 instead of cold-starting.
  // Installed right before `usage` so all earlier hooks (tool scoping, images,
  // secrets) observe the real child sessionId first, while `usage` stays the last
  // `llm/stream` listener and still journals the real child via `originalSessionId`.
  const affinityOriginal = new WeakMap()
  const isCacheAffinityRewritten = (options) => {
    if (options === null || typeof options !== 'object') return false
    if (affinityOriginal.has(options)) return true
    const unwrapped = providerGateOriginalOf(options)
    return unwrapped !== undefined && affinityOriginal.has(unwrapped)
  }
  const originalSessionId = (options) => {
    if (options === null || typeof options !== 'object') return undefined
    const direct = affinityOriginal.get(options)
    if (direct !== undefined) return direct
    const unwrapped = providerGateOriginalOf(options)
    return unwrapped !== undefined ? affinityOriginal.get(unwrapped) : undefined
  }
  // Cordis waterfall listeners cannot pass a replacement request to `next()`, while
  // dsh-agent-loop freezes the request it built. A frozen request therefore re-enters
  // `llm/stream` through DSH's official public re-entry pattern, exactly like the tool
  // scoping, image, built-in pack, and secrets hooks: the rewritten copy is already
  // registered in `affinityOriginal`, so this listener passes it straight through while
  // every earlier DS Bot hook skips on `isCacheAffinityRewritten`, and `usage` (the
  // last listener) still journals the real child session via `originalSessionId`.
  // A finished ChatGPT stream waits only for its own 400 / unsupported-effort local
  // convergence; an unrelated startup sync or "Refresh models" (up to 30s) never holds
  // the turn open.
  const waitEffortPending = (modelSlug, signal) => {
    if (!modelSlug || signal?.aborted) return Promise.resolve()
    const pendingForModel = effortPendingByModel.get(modelSlug)
    if (!pendingForModel) return Promise.resolve()
    if (!signal) return pendingForModel.catch(() => {})
    return new Promise((resolve) => {
      const onAbort = () => resolve()
      signal.addEventListener('abort', onAbort, { once: true })
      void pendingForModel.catch(() => {}).finally(() => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      })
    })
  }
  const wrapChatGPTStream = (options, stream, originalEffort = options?.reasoningEffort) => {
    if (!enabled || options?.provider !== CHATGPT_PROVIDER || !stream || typeof stream[Symbol.asyncIterator] !== 'function') return stream
    const modelSlug = typeof options?.model === 'string' ? options.model.trim().toLowerCase() : ''
    const initialPending = modelSlug ? effortPendingByModel.get(modelSlug) : undefined
    return (async function* () {
      try {
        yield* stream
      } finally {
        if (originalEffort === 'off' || originalEffort === undefined) {
          const currentPending = modelSlug ? effortPendingByModel.get(modelSlug) : undefined
          if (currentPending !== undefined && currentPending !== initialPending) {
            await waitEffortPending(modelSlug, options.signal)
          }
        }
      }
    })()
  }
  rt.ctx.on?.('llm/stream', function cacheAffinitySession(options, next) {
    if (affinityOriginal.has(options) || isProviderGateRewritten(options)) return next()
    const incomingEffort = options?.reasoningEffort
    const stripOff = enabled
      && options?.provider === CHATGPT_PROVIDER
      && incomingEffort === 'off'
      && typeof options?.model === 'string'
      && droppedOffModels.has(options.model.trim().toLowerCase())
    let cacheSessionId
    if (typeof options.sessionId === 'string' && options.sessionId !== ''
      && !(rt.ownRequest?.(options) && !['aside', 'compaction', 'handoff', 'steward'].includes(options.purpose))
      && isPiAiProvider(options.provider)) {
      const affinity = rt.cacheAffinityOf?.(options.sessionId) ?? options.sessionId
      if (options.purpose === 'session-title') {
        cacheSessionId = stableCacheKey('title', options.sessionId)
      } else if (options.purpose === 'aside' || (['compaction', 'handoff'].includes(options.purpose) && isPrefixReusableCompaction(options))) {
        // A compaction checkpoint or handoff note written on the conversation's exact
        // byte prefix shares the live session's cache key; every other checkpoint,
        // handoff retry, or steward decision stays inside the isolated compact namespace.
        cacheSessionId = stableCacheKey('session', affinity)
      } else if (['compaction', 'handoff', 'steward'].includes(options.purpose)) {
        cacheSessionId = stableCacheKey('compact', options.sessionId)
      } else if (options.purpose === undefined) {
        cacheSessionId = stableCacheKey('session', affinity)
      }
    }
    const rewriteSession = cacheSessionId !== undefined && cacheSessionId !== options.sessionId
    if (!rewriteSession && !stripOff) return wrapChatGPTStream(options, next(), incomingEffort)
    if (!Object.isFrozen(options)) {
      if (rewriteSession) {
        affinityOriginal.set(options, options.sessionId)
        options.sessionId = cacheSessionId
      }
      if (stripOff) delete options.reasoningEffort
      return wrapChatGPTStream(options, next(), incomingEffort)
    }
    const { reasoningEffort: _droppedEffort, ...baseOptions } = options
    const nextOptions = stripOff ? baseOptions : { ...options }
    if (rewriteSession) nextOptions.sessionId = cacheSessionId
    const rewritten = Object.freeze(nextOptions)
    affinityOriginal.set(rewritten, options.sessionId)
    return wrapChatGPTStream(options, rt.ctx.llm.stream(rewritten), incomingEffort)
  })
  // Contribute standard session-affinity routing headers (`x-session-affinity`,
  // `x-session-id`) through DSH's official `llm-pi-ai/request-headers` waterfall
  // so multi-replica OpenAI-compatible clusters and gateways pin consecutive turns
  // to the same KV-cache replica. Only reuses digests genuinely minted in-process
  // by `stableCacheKey` (raw lookalike IDs are still hashed) and preserves any
  // user-configured header overrides.
  rt.ctx.on?.('llm-pi-ai/request-headers', function sessionAffinityHeaders(request, headers, next) {
    const raw = typeof request?.sessionId === 'string' ? request.sessionId : ''
    if (raw !== '' && typeof headers?.has === 'function' && typeof headers?.set === 'function') {
      const affinity = isIssuedCacheKey(raw) ? raw : stableCacheKey('session', raw)
      if (affinity !== undefined) {
        if (!headers.has('x-session-affinity')) headers.set('x-session-affinity', affinity)
        if (!headers.has('x-session-id')) headers.set('x-session-id', affinity)
      }
    }
    return next()
  })
  Object.assign(rt, { chatgpt, chatgptSignIn, chatgptModels, isPiAiProvider, isCacheAffinityRewritten, originalSessionId,
    chatgptCancel: () => call('chatgpt:cancel'),
    chatgptSignOut: async () => {
      const status = await call('chatgpt:sign-out')
      if (enabled) await synchronize(status)
      return status
    },
  })
  if (enabled) rt.ctx.effect(() => {
    const changed = message => {
      if (message?.type !== 'chatgpt:changed') return
      const status = message.status
      if (trackAccount(status) && resetEffortsPending.size > 0) {
        void clearStoredLearnedEfforts().catch(() => rt.warn?.('ds-bot: ChatGPT models could not be refreshed.'))
      }
      if (status && typeof status === 'object' && ('unsupportedEffort' in status || 'modelsChanged' in status)) {
        const { unsupportedEffort, modelsChanged, ...publicStatus } = status
        rt.chatgptStatus = publicStatus
        if (publicStatus.state === 'connected') {
          if (unsupportedEffort && typeof unsupportedEffort === 'object'
            && typeof unsupportedEffort.model === 'string'
            && typeof unsupportedEffort.effort === 'string'
            && unsupportedEffort.effort.trim().toLowerCase() === 'none') {
            const slug = unsupportedEffort.model.trim().toLowerCase()
            if (slug) {
              recordDroppedOff(slug)
              void dropOffLocally(slug).catch(() => rt.warn?.('ds-bot: ChatGPT models could not be refreshed.'))
            }
          } else if (modelsChanged === true) {
            void synchronize(publicStatus, true).catch(() => rt.warn?.('ds-bot: ChatGPT models could not be refreshed.'))
          }
        }
        return
      }
      rt.chatgptStatus = status
    }
    ipc.on('message', changed)
    void chatgpt().then(status => synchronize(status)).catch(() => rt.warn?.('ds-bot: ChatGPT route could not be refreshed.'))
    return () => ipc.off('message', changed)
  }, 'ds-bot: ChatGPT connection')
}
