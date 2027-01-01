import { defineTool } from '@deepseek-ai/dsh-tools'
import { isSecretRef } from './secret-refs.js'
import { keyRefFor } from './providers.js'

const providerParam = { type: 'string', required: true, description: 'Exact provider id from manage_gateway.' }
const modelsParam = { type: 'array', items: { type: 'string' }, description: 'Complete nonempty list of model IDs, without the provider prefix.' }
const secretParam = { type: 'string', description: 'One-time handle from the exact request_secret arguments returned by this tool. Never pass a key value.' }
const inUse = 'A model is still assigned. Migrate it in Settings before removing access.'

function affectsAssignments({ state }, provider, keep = []) {
  const workers = state.prefs?.workerConfig
  const refs = [
    ...Object.values(state.bots).flatMap(bot => [bot.model, bot.appliedModel, bot.workerModel]),
    workers?.defaultModel, ...(workers?.profiles ?? []).map(profile => profile.model),
  ]
  const prefix = `${provider}/`
  return refs.some(ref => typeof ref === 'string' && ref.startsWith(prefix) && !keep.includes(ref.slice(prefix.length)))
}

function keyRequest(action, provider, endpoint) {
  if (endpoint && !safeEndpoint(endpoint)) throw new Error('Use Settings for this endpoint')
  const target = endpoint ? new URL(endpoint).href : 'adapter default'
  const purpose = `Provider key: ${action} ${provider} at ${target}`
  if (purpose.length > 300) throw new Error('Endpoint too long for the secure card')
  return { name: 'DS_BOT_PROVIDER_KEY', purpose, delivery: 'ref' }
}
const denied = 'Only a Main Bot in its own active private chat can manage model providers.'
const keyConflict = 'This credential is shared or already in use. Check provider settings.'
const validIds = ids => Array.isArray(ids) && ids.length > 0 && ids.every(id => typeof id === 'string' && id.trim() !== '')
const modelIds = rows => rows.map(row => typeof row === 'string' ? row : row.id)

function safeEndpoint(value) {
  if (typeof value !== 'string' || !URL.canParse(value)) return false
  const url = new URL(value)
  return !url.username && !url.password && !url.search && !url.hash &&
    (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
}

// chatOwners also indexes background tasks, including forks that preserve the parent prompt.
export function providerAdminAvailable(rt, id, botId = rt.chatOwners?.get(id)) {
  return Boolean(id && botId && rt.chatOwners.get(id) === botId && rt.chatOf?.(botId) === id && rt.isMain?.(botId) && typeof rt.readOnly === 'function' && rt.readOnly() === undefined)
}

export function providerTools(rt, output) {
  const run = handler => async (args, exec) => {
    await rt.load()
    const id = exec.agent?.id
    const botId = rt.chatOwners.get(id)
    const allowed = () => providerAdminAvailable(rt, id, botId)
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
          return {
            providers: providers.map(({ id, removable, custom, key, refreshable }) => ({ id, removable, custom, configured: key?.configured, refreshable })),
            addable: addable.filter(row => !row.auth).map(row => ({ id: row.id, requiresKey: Boolean(row.preset) })),
            protocols,
          }
        }
        if (!provider || provider.trim() !== provider) return 'Supply an exact provider id.'
        if (action === 'add') {
          const custom = baseURL !== undefined
          if (custom && (!safeEndpoint(baseURL) || !validIds(models))) return 'Provide a credential-free HTTPS or loopback HTTP URL and at least one model ID.'
          if (!custom && (models || name || api)) return 'For catalog add supply only the provider id and optional secret_ref.'
          const derived = keyRefFor(provider)
          if (shared(provider, derived) || (await rt.ctx.get('credentials').describe(derived)).configured) return keyConflict
          const catalog = custom ? undefined : await rt.providerDetail(provider)
          if (catalog && (!catalog.isNew || catalog.auth)) return 'Choose an addable API provider.'
          let key
          if (withKey || ref !== undefined || catalog?.preset) {
            const request = keyRequest('add', provider, baseURL ?? (catalog.baseURL.value || catalog.baseURL.placeholder))
            if (ref === undefined) return { request_secret: request }
            key = await consume(request)
          }
          if (!allowed()) return denied
          await rt.addProvider({ provider, custom, requireFreshKey: true, key, ...(custom ? { baseURL, name, api: api ?? 'openai-completions', models } : {}) })
          return 'Provider added.'
        }
        const detail = await detailFor(provider)
        if (!allowed()) return denied
        if (action === 'get') return { id: detail.id, name: detail.name, api: detail.api.value, removable: detail.removable, writable: detail.writable, configured: detail.key?.configured }
        if (action === 'test') {
          const { ok, latencyMs, count } = await rt.testProvider({ provider, model })
          return { ok, latencyMs, count }
        }
        if (action === 'rename' && name?.trim()) {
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
      description: 'Main Bot private chat only. List saved models, discover live models, or replace the complete gateway model list on user request. Keep all IDs still needed. Use update_bot separately for model selection.',
      parameters: {
        action: { type: 'string', required: true, enum: ['list', 'discover', 'replace'] },
        provider: providerParam,
        models: modelsParam,
        from_discovery: { type: 'boolean', description: 'For replace after discover, set true to fetch capabilities for newly selected IDs.' },
      },
      output,
      execute: run(async ({ action, provider, models, from_discovery: discover }, allowed) => {
        const detail = await detailFor(provider)
        if (!allowed()) return denied
        if (action === 'list') return { models: modelIds(detail.models.user ?? detail.models.served) }
        if (action === 'discover') return { models: modelIds(await rt.discoverModels({ provider, source: 'remote' })) }
        if (action !== 'replace' || !validIds(models)) return 'Provide the complete nonempty model list.'
        if (!detail.models.listable || !detail.baseURL.value || detail.family !== 'pi-ai') return 'Only refreshable gateways support replace.'
        const ids = models.map(id => id.trim())
        const saved = new Set(modelIds(detail.models.user ?? []))
        const found = discover ? await rt.discoverModels({ provider, source: 'remote' }) : []
        const byId = new Map(found.map(row => [row.id, row]))
        const selected = ids.map(id => saved.has(id) ? id : byId.get(id) ?? id)
        if (!allowed()) return denied
        if (affectsAssignments(rt, provider, ids)) return inUse
        await rt.saveProviderModels({ provider, models: selected, revision: detail.revision })
        return 'Gateway models replaced.'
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
          const request = keyRequest('set', provider, baseURL.value || baseURL.placeholder)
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
