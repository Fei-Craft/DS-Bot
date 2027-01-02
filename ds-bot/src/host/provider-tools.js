import { defineTool } from '@deepseek-ai/dsh-tools'
import { isSecretRef } from './secret-refs.js'
import { isHiddenAddableProvider } from './provider-presets.js'
import { isLocalEndpoint, keyRefFor, MAX_MODELS, ROUTE_ID } from './providers.js'

const providerParam = { type: 'string', required: true, description: 'Exact provider id from manage_gateway.' }
const modelsParam = { type: 'array', items: { type: 'string' }, description: 'Model IDs without provider prefix. Omit on gateway add for discovery or provider defaults.' }
const secretParam = { type: 'string', description: 'One-time handle from the exact request_secret arguments returned by this tool. Never pass a key value.' }
const inUse = 'A model is still assigned. Migrate it in Settings before removing access.'

function affectsAssignments(rt, provider, keep = []) {
  const { state } = rt
  const prefs = state?.prefs
  const workers = prefs?.workerConfig
  const refs = [
    ...Object.values(state?.bots ?? {}).flatMap(bot => [
      bot.model,
      bot.appliedModel,
      bot.workerModel,
      ...(Array.isArray(bot.fallbackModels) ? bot.fallbackModels : []),
    ]),
    prefs?.defaultBotModel,
    prefs?.auxiliaryModel,
    prefs?.memoryReviewModel,
    prefs?.approvalModel,
    workers?.defaultModel,
    ...(workers?.profiles ?? []).map(profile => profile.model),
    ...([...(rt.workerOwners?.values?.() ?? [])].map(worker => worker?.model)),
  ]
  const prefix = `${provider}/`
  return refs.some(ref => typeof ref === 'string' && ref.startsWith(prefix) && !keep.includes(ref.slice(prefix.length)))
}

function effectiveEndpoint(rt, provider, baseURL) {
  if (typeof baseURL?.value === 'string' && baseURL.value.trim() !== '') return baseURL.value.trim()
  const env = rt.ctx?.get?.('launchEnvironment')
  const envNames = [...(baseURL?.env ?? []), ...(provider === 'deepseek-official' ? ['DEEPSEEK_BASE_URL'] : [])]
  for (const name of envNames) {
    const value = env?.get?.(name)?.value
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return typeof baseURL?.placeholder === 'string' ? baseURL.placeholder.trim() : ''
}

function keyRequest(action, provider, endpoint, { allowPrivateHttp = false } = {}) {
  if (endpoint && !safeEndpoint(endpoint, { allowPrivateHttp })) throw new Error('Use Settings for this endpoint')
  const target = endpoint ? new URL(endpoint).href : 'adapter default'
  const purpose = `Provider key: ${action} ${provider} at ${target}`
  if (purpose.length > 300) throw new Error('Endpoint too long for the secure card')
  return { name: 'DS_BOT_PROVIDER_KEY', purpose, delivery: 'ref' }
}
const denied = 'Only a Main Bot in its own active private chat can manage model providers.'
const keyConflict = 'This credential is shared or already in use. Check provider settings.'
const validIds = ids => Array.isArray(ids) && ids.length > 0 && ids.every(id => typeof id === 'string' && id.trim() !== '')
const modelIds = rows => rows.map(row => typeof row === 'string' ? row : row.id)

function stripViewFields(row) {
  if (!row || typeof row !== 'object') return undefined
  const { ref: _ref, reasoningLevels: _reasoningLevels, ...rest } = row
  return rest
}

function safeEndpoint(value, { allowPrivateHttp = false } = {}) {
  if (typeof value !== 'string' || !URL.canParse(value)) return false
  const url = new URL(value)
  if (url.username || url.password || url.search || url.hash) return false
  if (url.protocol === 'https:') return true
  if (url.protocol !== 'http:') return false
  if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return true
  return allowPrivateHttp && isLocalEndpoint(value)
}

const isUserSecretCallback = info => info?.role === 'secret' && !info.roomId && !info.senderSessionId && !info.work

function isUserOriginatedTurn(rt, id, botId, { requireActive = false } = {}) {
  if (rt.forDuty?.(id) === true || rt.startedItself?.(id) === true || rt.askedByOwn?.(id) === true) return false
  const entry = rt.live?.get?.(id)
  if (entry?.info !== undefined) {
    if (rt.isHiddenBotWorkTurn?.(botId, entry.info) === true) return false
    if (entry.userInput !== true && entry.info.byUser !== true && !isUserSecretCallback(entry.info)) return false
  }
  if (entry?.turn !== undefined) {
    if (entry.userInput === true || entry.info?.byUser === true || isUserSecretCallback(entry.info)) return true
    if (typeof rt.userSaidIn === 'function') return rt.userSaidIn(id) === true
    return entry.info === undefined
  }
  if (requireActive && typeof rt.userSaidIn === 'function') return rt.userSaidIn(id) === true
  return true
}

// chatOwners also indexes background tasks, including forks that preserve the parent prompt.
export function providerAdminAvailable(rt, id, botId = rt.chatOwners?.get(id), options) {
  return Boolean(
    id && botId
    && rt.chatOwners.get(id) === botId
    && rt.chatOf?.(botId) === id
    && rt.isMain?.(botId)
    && typeof rt.readOnly === 'function'
    && rt.readOnly() === undefined
    && isUserOriginatedTurn(rt, id, botId, options)
  )
}

export function providerTools(rt, output) {
  const run = handler => async (args, exec) => {
    await rt.load()
    const id = exec.agent?.id
    const botId = rt.chatOwners.get(id)
    const allowed = () => providerAdminAvailable(rt, id, botId, { requireActive: true })
    if (!allowed()) return denied
    try {
      const consume = async request => {
        if (!allowed() || !isSecretRef(args.secret_ref)) throw new Error('Invalid secret reference')
        return rt.secrets.consumeRef(args.secret_ref, { botId, providerTarget: request.purpose })
      }
      const result = await handler(args, allowed, consume)
      if (!allowed()) return denied
      return typeof result === 'string' ? result : JSON.stringify(result)
    } catch (error) {
      // Upstream errors may contain endpoint URLs, headers or credential fragments.
      return error?.code === 'bot/stale' ? 'Provider settings changed. Read them again before retrying.'
        : 'Provider operation failed. Check settings and current state before retrying. For a key write, request a fresh secret reference.'
    }
  }
  const shared = (provider, ref) => [...rt.keyRefs()].some(([other, value]) => other !== provider && value === ref)
  const detailFor = async provider => {
    const detail = await rt.providerDetail(provider)
    if (detail.isNew || detail.id !== provider) throw new Error('Unknown provider')
    return detail
  }
  return [
    defineTool({
      name: 'manage_gateway',
      description: 'Main Bot private chat only. List, inspect, add, rename, test or remove model gateways on user request. Removal also deletes an unshared managed key. Use a new id to change endpoints.',
      parameters: {
        action: { type: 'string', required: true, enum: ['list', 'get', 'add', 'rename', 'test', 'remove'] },
        provider: { type: 'string', description: 'Required except for list. Use a new lowercase id for custom add.' },
        name: { type: 'string', description: 'Display name for rename or a new custom gateway.' },
        with_key: { type: 'boolean', description: 'For add with an API key, set true first, call request_secret with the returned arguments, then repeat add with secret_ref.' },
        base_url: { type: 'string', description: 'For custom add only. User-provided HTTPS or loopback HTTP endpoint. Omit for a catalog provider.' },
        api: { type: 'string', description: 'Custom gateway protocol from list. Defaults to openai-completions.' },
        models: modelsParam,
        model: { type: 'string', description: 'Optional model ID to test with the saved route.' },
        secret_ref: secretParam,
      },
      output,
      execute: run(async ({ action, provider, name, base_url: baseURL, api, models, model, secret_ref: ref, with_key: withKey }, allowed, consume) => {
        if (action === 'list') {
          const { providers, addable, protocols } = await rt.providersView()
          const oauthOnly = new Set(
            (rt.ctx?.llm?.listConfigurableProviders?.() ?? [])
              .filter(entry => entry?.nativeAuth?.oauth && entry.nativeAuth.env?.length === 0)
              .map(entry => entry.provider)
          )
          return {
            providers: providers.map(({ id, removable, custom, key, refreshable }) => ({ id, removable, custom, configured: key?.configured, refreshable })),
            addable: addable.filter(row => !row.auth && !oauthOnly.has(row.id)).map(row => ({ id: row.id, requiresKey: Boolean(row.preset) })),
            protocols,
          }
        }
        if (!provider || provider.trim() !== provider) return 'Supply an exact provider id.'
        if (action === 'add') {
          const custom = baseURL !== undefined
          if (custom && !safeEndpoint(baseURL)) return 'Provide a credential-free HTTPS or loopback HTTP URL.'
          let trimmedModels
          if (models !== undefined) {
            if (!validIds(models)) return 'Supply nonempty model IDs or omit models.'
            trimmedModels = models.map(id => id.trim())
            if (new Set(trimmedModels).size !== trimmedModels.length) return 'Supply unique model IDs.'
            if (trimmedModels.length > MAX_MODELS) return `Supply at most ${MAX_MODELS} model IDs.`
          }
          if (!custom && (name || api)) return 'Catalog providers use their own name and protocol.'
          const { addable, providers, protocols } = await rt.providersView()
          if (providers.some(row => row.id === provider)) return 'Already connected. Use manage_models or manage_provider_key.'
          const listed = addable.find(row => row.id === provider)
          if (custom && (listed || isHiddenAddableProvider(provider) || !ROUTE_ID.test(provider))) return 'Choose an unused lowercase provider id.'
          if (custom && api && !protocols.includes(api)) return 'Choose a protocol from manage_gateway list.'
          if (!custom && (!listed || listed.auth)) return 'Choose a listed API provider or supply a custom base_url.'
          const derived = keyRefFor(provider)
          if (shared(provider, derived) || (await rt.ctx.get('credentials').describe(derived)).configured) return keyConflict
          const catalog = custom ? undefined : await rt.providerDetail(provider)
          if (catalog && (!catalog.isNew || catalog.auth || catalog.key === null)) return 'Choose an addable API provider.'
          let key
          if (withKey || ref !== undefined || catalog?.preset) {
            const request = keyRequest('add', provider, baseURL ?? effectiveEndpoint(rt, provider, catalog.baseURL))
            if (ref === undefined) return { request_secret: request }
            key = await consume(request)
          }
          if (!allowed()) return denied
          const protocol = api ?? 'openai-completions'
          let selected = trimmedModels?.map(id => ({ id }))
          if (custom && !selected) {
            // Probe the draft directly. Supplying a provider id here could resolve a saved route instead.
            try {
              selected = await rt.discoverModels({ baseURL, api: protocol, key, source: 'remote' })
            } catch { selected = [] }
            if (!selected.length) return 'No models discovered. Retry add with explicit model IDs and a fresh key card if needed.'
          }
          if (!allowed()) return denied
          const config = custom ? { baseURL, name, api: protocol, models: selected } : selected ? { config: { models: selected } } : {}
          const view = await rt.addProvider({ provider, custom, requireFreshKey: true, key, ...config })
          const row = view.providers.find(item => item.id === provider)
          return { added: provider, models: modelIds(row?.models ?? selected ?? []) }
        }
        const detail = await detailFor(provider)
        if (!allowed()) return denied
        if (action === 'get') return { id: detail.id, name: detail.name, api: detail.api.value, removable: detail.removable, writable: detail.writable, configured: detail.key?.configured }
        if (action === 'test') {
          const { ok, latencyMs, count } = await rt.testProvider({ provider, model })
          return { ok, latencyMs, count }
        }
        if (action === 'rename' && name?.trim()) {
          if (!detail.fields?.includes('displayName')) return 'This gateway cannot be renamed.'
          await rt.saveProvider({ provider, revision: detail.revision, patch: { displayName: name } })
          return 'Gateway renamed.'
        }
        if (action === 'remove' && detail.removable) {
          if (affectsAssignments(rt, provider)) return inUse
          await rt.removeProvider(provider)
          return 'Gateway removed.'
        }
        return 'Unsupported operation for this gateway.'
      }),
    }),
    defineTool({
      name: 'manage_models',
      description: 'Main private chat. List or discover models, add/remove IDs, replace the full list, or refresh by appending newly discovered models. Use update_bot for selection.',
      parameters: {
        action: { type: 'string', required: true, enum: ['list', 'discover', 'add', 'remove', 'replace', 'refresh'] },
        provider: providerParam,
        models: modelsParam,
        from_discovery: { type: 'boolean', description: 'For replace after discover, set true to fetch capabilities for newly selected IDs.' },
      },
      output,
      execute: run(async ({ action, provider, models, from_discovery: discover }, allowed) => {
        const detail = await detailFor(provider)
        if (!allowed()) return denied
        const { user, inherited, served, installed, overrides } = detail.models
        const current = user?.length ? user : inherited.length ? inherited : served.length ? served : installed
        const existing = modelIds(current)
        if (action === 'list') return { models: existing }
        if (action === 'discover') return { models: modelIds(await rt.discoverModels({ provider, source: 'remote' })) }
        if (!detail.writable || !detail.fields.includes('models')) return 'This model list is read-only.'
        if (action !== 'refresh' && !validIds(models)) return 'Provide at least one model ID.'
        const found = action === 'refresh' || discover ? await rt.discoverModels({ provider, source: 'remote' }) : []
        const requested = action === 'refresh' ? modelIds(found) : [...new Set(models.map(id => id.trim()))]
        const ids = action === 'replace' ? requested : action === 'remove'
          ? existing.filter(id => !requested.includes(id)) : [...new Set([...existing, ...requested])]
        if (!ids.length) return 'Keep at least one model.'
        if (ids.length > (detail.models.maxModels ?? MAX_MODELS)) return `Supply at most ${detail.models.maxModels ?? MAX_MODELS} model IDs.`
        if (ids.length === existing.length && ids.every((id, i) => id === existing[i])) return { unchanged: true, models: ids }
        if (!allowed()) return denied
        if (affectsAssignments(rt, provider, ids)) return inUse
        const byId = new Map(found.map(row => [row.id, row]))
        const catalogById = new Map([
          ...(served ?? []).map(row => [typeof row === 'string' ? row : row.id, stripViewFields(row)]),
          ...(installed ?? []).map(row => [typeof row === 'string' ? row : row.id, stripViewFields(row)]),
          ...(inherited ?? []).map(row => [typeof row === 'string' ? row : row.id, stripViewFields(row)]),
        ])
        const savedSource = user?.length ? user : inherited.length ? inherited : installed.length ? installed : served
        const saved = new Map((savedSource ?? []).map(row => [typeof row === 'string' ? row : row.id, stripViewFields(row)]))
        const selected = ids.map(id => {
          const old = saved.get(id)
          const row = old ?? byId.get(id) ?? catalogById.get(id)
          return { ...row, ...(Object.hasOwn(overrides ?? {}, id) ? overrides[id] : undefined), id }
        })
        // The settings editor also supports official adapters without a user-defined URL.
        await rt.saveProvider({ provider, revision: detail.revision, patch: { models: selected } })
        return { updated: provider, models: ids }
      }),
    }),
    defineTool({
      name: 'manage_provider_key',
      description: 'Main Bot private chat only. Check, set, rotate (set again) or clear a provider API key on user request. Call set without secret_ref first, use the returned request_secret arguments exactly, then repeat set with the handle. Never ask for plaintext in chat.',
      parameters: {
        action: { type: 'string', required: true, enum: ['status', 'set', 'clear'] },
        provider: providerParam,
        secret_ref: secretParam,
      },
      output,
      execute: run(async ({ action, provider, secret_ref: ref }, allowed, consume) => {
        const { key, revision, baseURL } = await detailFor(provider)
        if (!key) return 'This provider does not take an API key.'
        const conflict = shared(provider, key.ref)
        if (action === 'status') return { configured: key.configured, writable: key.writable && !conflict, shared: conflict }
        if (!key.writable || !['set', 'clear'].includes(action)) return 'This operation is unavailable for this key.'
        if (conflict || (!rt.keyRefs().has(provider) && (await rt.ctx.get('credentials').describe(key.ref)).configured)) return keyConflict
        let value = null
        if (action === 'set') {
          const request = keyRequest('set', provider, effectiveEndpoint(rt, provider, baseURL), { allowPrivateHttp: true })
          if (ref === undefined) return { request_secret: request }
          value = await consume(request)
        } else if (affectsAssignments(rt, provider)) return inUse
        if (!allowed()) return denied
        await rt.saveProvider({ provider, revision, key: value })
        return action === 'clear' ? 'Provider key cleared.' : 'Provider key saved.'
      }),
    }),
  ]
}
