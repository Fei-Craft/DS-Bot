// Authoritative HostChannelRegistry: manages built-in and plugin HostChannelProviders
// and projects raw HostChannelEndpointTargets into sanitized ChannelEndpointDescriptors.
import {
  CHANNEL_ID_RE,
  MAX_HOST_CHANNELS,
  isChannelNetworkScope,
  sanitizeChannelDescriptor,
} from '../../../link.js'

const PROVIDER_TYPE_RE = /^[a-z0-9][a-z0-9:._-]{0,63}$/
const TARGET_SUFFIX_RE = /^[a-z0-9_-]{1,16}$/
function hasControlChar(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function isValidProvider(provider) {
  return provider !== null
    && typeof provider === 'object'
    && typeof provider.type === 'string'
    && PROVIDER_TYPE_RE.test(provider.type)
    && typeof provider.name === 'string'
    && provider.name.trim().length > 0
    && !hasControlChar(provider.name)
    && isChannelNetworkScope(provider.defaultScope)
    && Array.isArray(provider.fields)
    && typeof provider.validateConfig === 'function'
    && typeof provider.create === 'function'
}

function cloneField(field) {
  if (!field || typeof field !== 'object') return null
  const out = {
    key: String(field.key ?? ''),
    label: String(field.label ?? ''),
    type: String(field.type ?? 'text'),
  }
  if (field.secret === true) out.secret = true
  if (field.required === true) out.required = true
  if (field.default !== undefined) out.default = field.default
  if (Array.isArray(field.options)) out.options = field.options.map(opt => (Array.isArray(opt) ? [String(opt[0]), String(opt[1])] : [String(opt), String(opt)]))
  if (typeof field.placeholder === 'string') out.placeholder = field.placeholder
  if (typeof field.hint === 'string') out.hint = field.hint
  if (field.advanced === true) out.advanced = true
  return out
}

export function describeProvider(provider, { builtin, pluginId } = {}) {
  return {
    type: provider.type,
    name: provider.name.trim(),
    ...(typeof provider.description === 'string' && provider.description.trim() !== '' ? { description: provider.description.trim() } : {}),
    defaultScope: provider.defaultScope,
    ...(Number.isInteger(provider.defaultPriority) ? { defaultPriority: provider.defaultPriority } : {}),
    fields: provider.fields.map(cloneField).filter(Boolean),
    supportsWebRemote: provider.supportsWebRemote === true,
    usesCloudAuth: provider.usesCloudAuth === true,
    multiInstance: provider.multiInstance === true,
    builtin: typeof builtin === 'boolean' ? builtin : provider.type.startsWith('builtin:'),
    ...(typeof pluginId === 'string' && pluginId.trim() !== '' ? { pluginId: pluginId.trim() } : {}),
  }
}

export class HostChannelRegistry {
  constructor() {
    this.providers = new Map()
    this.builtinTypes = new Set()
    this.pluginIds = new Map()
    this.listeners = new Set()
  }

  onChange(listener) {
    if (typeof listener !== 'function') return () => {}
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  notify() {
    for (const listener of Array.from(this.listeners)) {
      try { listener() } catch {}
    }
  }

  isBuiltin(type) {
    return typeof type === 'string' && this.builtinTypes.has(type)
  }

  pluginIdOf(type) {
    return typeof type === 'string' ? (this.pluginIds.get(type) ?? null) : null
  }

  registerProvider(provider, { builtin = false, pluginId = null } = {}) {
    if (!isValidProvider(provider)) {
      throw new TypeError(`Invalid HostChannelProvider: ${String(provider?.type ?? 'unknown')}`)
    }
    const lowerType = provider.type.toLowerCase()
    const usesBuiltinNamespace = lowerType.startsWith('builtin:')
    const usesPluginNamespace = lowerType.startsWith('plugin:')
    const usesPresetNamespace = lowerType.startsWith('preset:')
    if (builtin !== true && usesBuiltinNamespace) {
      throw new Error(`Channel provider type "${provider.type}" uses reserved "builtin:" namespace`)
    }
    if (builtin !== true && !usesPluginNamespace && !usesPresetNamespace) {
      throw new Error(`Channel provider type "${provider.type}" must start with "plugin:" or "preset:"`)
    }
    if (builtin === true && !usesBuiltinNamespace) {
      throw new Error(`Built-in channel provider type "${provider.type}" must start with "builtin:"`)
    }
    if (this.providers.has(provider.type)) {
      throw new Error(`Channel provider "${provider.type}" is already registered`)
    }
    this.providers.set(provider.type, provider)
    if (builtin === true) this.builtinTypes.add(provider.type)
    if (typeof pluginId === 'string' && pluginId.trim() !== '') {
      this.pluginIds.set(provider.type, pluginId.trim())
    }
    this.notify()
    return () => {
      if (this.providers.get(provider.type) === provider) {
        this.providers.delete(provider.type)
        this.builtinTypes.delete(provider.type)
        this.pluginIds.delete(provider.type)
        this.notify()
      }
    }
  }

  unregisterProvider(type, { allowBuiltin = false } = {}) {
    if (allowBuiltin !== true && this.builtinTypes.has(type)) {
      throw new Error(`Built-in channel provider "${type}" cannot be unregistered`)
    }
    const removed = this.providers.delete(type)
    if (removed) {
      this.builtinTypes.delete(type)
      this.pluginIds.delete(type)
      this.notify()
    }
    return removed
  }

  getProvider(type) {
    return typeof type === 'string' ? this.providers.get(type) : undefined
  }

  listProviders() {
    return [...this.providers.values()]
  }

  /**
   * Projects raw `HostChannelEndpointTarget[]` returned by a channel instance into
   * sanitized `ChannelEndpointDescriptor[]`.
   *
   * Security boundary: `id`, `type`, `priority`, `enabled`, `capabilities.webRemote`,
   * `capabilities.cloudAuth`, and `hostOnline` are ALWAYS authoritatively stamped from
   * `channelEntry` and the registered `HostChannelProvider` — never trusted from the
   * raw target. Non-builtin providers are strictly blocked from emitting loopback targets.
   */
  projectEndpoints(channelEntry, rawTargets, hostOnline = false) {
    if (!channelEntry || typeof channelEntry !== 'object') return []
    if (typeof channelEntry.id !== 'string' || !CHANNEL_ID_RE.test(channelEntry.id)) return []
    const provider = this.getProvider(channelEntry.type)
    if (provider === undefined) return []
    if (!Array.isArray(rawTargets) || rawTargets.length === 0) return []

    const isBuiltin = this.builtinTypes.has(channelEntry.type)
    const fromHostPlugin = !isBuiltin
    const priority = Number.isFinite(channelEntry.priority) ? Math.trunc(channelEntry.priority) : 0
    const enabled = channelEntry.enabled === true
    const entryLabel = typeof channelEntry.label === 'string' ? channelEntry.label.trim() : ''
    const authoritativeWebRemote = provider.supportsWebRemote === true
    const authoritativeCloudAuth = provider.usesCloudAuth === true

    const projected = []
    const seenIds = new Set()
    for (let i = 0; i < rawTargets.length; i += 1) {
      if (projected.length >= MAX_HOST_CHANNELS) break
      const target = rawTargets[i]
      if (!target || typeof target !== 'object' || Array.isArray(target)) continue

      let id = channelEntry.id
      if (target.suffix !== undefined) {
        if (typeof target.suffix !== 'string' || !TARGET_SUFFIX_RE.test(target.suffix)) continue
        id = `${channelEntry.id}.${target.suffix}`
      } else if (rawTargets.length > 1) {
        id = `${channelEntry.id}.${i + 1}`
      }
      if (!CHANNEL_ID_RE.test(id) || seenIds.has(id)) continue

      const targetLabel = typeof target.label === 'string' && !hasControlChar(target.label)
        ? target.label.trim()
        : ''
      const label = rawTargets.length > 1
        ? (targetLabel || entryLabel || provider.name)
        : (entryLabel || targetLabel || provider.name)

      const capabilities = {
        webRemote: authoritativeWebRemote,
        ...(typeof target.capabilities?.binary === 'boolean' ? { binary: target.capabilities.binary } : {}),
        ...(authoritativeCloudAuth ? { cloudAuth: true } : {}),
      }

      const candidate = {
        id,
        type: channelEntry.type,
        label,
        priority,
        enabled,
        driver: target.driver,
        scope: target.scope,
        dial: target.dial,
        capabilities,
        hostOnline: hostOnline === true,
        ...(target.timeoutMs !== undefined ? { timeoutMs: target.timeoutMs } : {}),
      }

      const cleaned = sanitizeChannelDescriptor(candidate, {
        fromHostPlugin,
        allowLoopback: isBuiltin,
      })
      if (cleaned === null) continue
      seenIds.add(cleaned.id)
      projected.push(cleaned)
    }
    return projected
  }

  /**
   * Projects all configured channels in `phone.json` order, assigning authoritative order-based
   * priorities, deduplicating descriptor IDs, and enforcing the global `MAX_HOST_CHANNELS` (12) cap.
   */
  projectAll(channelEntries, getRuntime) {
    const out = []
    const seenIds = new Set()
    for (let index = 0; index < channelEntries.length; index += 1) {
      if (out.length >= MAX_HOST_CHANNELS) break
      const entry = channelEntries[index]
      if (!entry || entry.enabled !== true) continue
      const runtime = getRuntime(entry.id)
      const rawTargets = runtime?.rawEndpoints ?? []
      const hostOnline = runtime?.status === 'online'
      const orderedEntry = {
        ...entry,
        priority: Number.isFinite(entry.priority) ? Math.trunc(entry.priority) : (index + 1) * 10,
      }
      const items = this.projectEndpoints(orderedEntry, rawTargets, hostOnline)
      for (const item of items) {
        if (out.length >= MAX_HOST_CHANNELS) break
        if (seenIds.has(item.id)) continue
        seenIds.add(item.id)
        out.push(item)
      }
    }
    return out
  }
}
