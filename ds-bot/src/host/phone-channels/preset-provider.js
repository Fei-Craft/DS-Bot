// Host-owned pure-data compiler for Registry Schema v1 `kind: 'channel-preset'`
// (`execution: 'data'`, `capabilities: []`). Turns a validated declarative preset into
// a standard `HostChannelProvider` backed by `HostLink` with zero third-party JS execution.
import { validateWsChannelUrl } from '../../../link.js'
import { normalizeWsServerUrl } from '../phone-transports.js'
import { validateChannelPreset } from '../plugins/channel-sdk.js'
import { createRelayInstance } from './relay.js'

const PLACEHOLDER_RE = /\{\{([A-Za-z0-9][A-Za-z0-9._-]{0,63})\}\}/g

function hasControlChar(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function validatePresetFieldValue(field, rawValue) {
  const hasRaw = rawValue !== undefined && rawValue !== null && rawValue !== ''
  const value = hasRaw ? rawValue : field.default
  if (value === undefined || value === null || value === '') {
    if (field.required === true) {
      throw new Error(`${field.label} is required`)
    }
    if (field.type === 'boolean') return false
    return ''
  }

  if (field.type === 'boolean') {
    if (typeof value === 'boolean') return value
    if (value === 'true') return true
    if (value === 'false') return false
    throw new Error(`${field.label} must be true or false`)
  }
  if (field.type === 'number') {
    const num = typeof value === 'number' ? value : Number(String(value).trim())
    if (!Number.isFinite(num)) throw new Error(`${field.label} must be a valid number`)
    return num
  }
  const text = String(value).trim()
  if (text.length > 256 || hasControlChar(text)) {
    throw new Error(`${field.label} contains invalid characters`)
  }
  if (field.type === 'select') {
    const allowed = (field.options ?? []).map(([optValue]) => optValue)
    if (!allowed.includes(text)) {
      throw new Error(`${field.label} must be one of the allowed options`)
    }
  }
  return text
}

/**
 * Render and strictly validate the `ws://` / `wss://` endpoint URL for a channel preset.
 * Prevents authority/credential/path injection and blocks loopback/unspecified targets.
 */
export function renderPresetUrl(rawPreset, config = {}) {
  const preset = validateChannelPreset(rawPreset)
  if (preset.staticUrl) {
    const normalized = normalizeWsServerUrl(preset.staticUrl)
    const err = validateWsChannelUrl(normalized, { allowLoopback: false })
    if (err !== null) throw new Error(err)
    return normalized
  }

  const template = preset.urlTemplate
  const schemeEnd = template.indexOf('://') + 3
  const pathStart = template.indexOf('/', schemeEnd)
  const authorityTpl = pathStart === -1 ? template.slice(schemeEnd) : template.slice(schemeEnd, pathStart)
  const pathTpl = pathStart === -1 ? '' : template.slice(pathStart)
  const fieldsByKey = new Map(preset.fields.map(field => [field.key, field]))

  const renderedAuthority = authorityTpl.replace(PLACEHOLDER_RE, (token, key, offset) => {
    const field = fieldsByKey.get(key)
    const raw = config?.[key]
    if (raw === undefined || raw === null || raw === '') {
      throw new Error(`Missing value for "${field?.label ?? key}"`)
    }
    if (field?.type === 'number') {
      const n = Number(raw)
      if (!Number.isInteger(n) || n < 1 || n > 65535) {
        throw new Error(`${field.label} must be an integer port between 1 and 65535`)
      }
      return String(n)
    }
    const text = String(raw).trim()
    if (!text || /\s/.test(text) || hasControlChar(text) || /[@/?#\\]/.test(text)) {
      throw new Error(`${field?.label ?? key} contains characters not allowed in a host`)
    }
    // If the placeholder is embedded inside a host label (e.g. `{{sub}}.corp.example`),
    // disallow `:` so a value cannot smuggle an arbitrary port or IPv6 host override.
    const standalone = offset === 0 && token.length === authorityTpl.length
    if (!standalone && text.includes(':')) {
      throw new Error(`${field?.label ?? key} must not contain ":"`)
    }
    return text
  })

  const renderedPath = pathTpl.replace(PLACEHOLDER_RE, (_token, key) => {
    const field = fieldsByKey.get(key)
    const raw = config?.[key]
    if (raw === undefined || raw === null || raw === '') {
      throw new Error(`Missing value for "${field?.label ?? key}"`)
    }
    const text = String(raw).trim()
    if (!text || text === '.' || text === '..' || hasControlChar(text) || /[\s?#\\]/.test(text)) {
      throw new Error(`${field?.label ?? key} is not a valid URL path segment`)
    }
    return encodeURIComponent(text)
  })

  const scheme = template.slice(0, schemeEnd).toLowerCase()
  const rendered = `${scheme}${renderedAuthority}${renderedPath}`
  const normalized = normalizeWsServerUrl(rendered)
  const err = validateWsChannelUrl(normalized, { allowLoopback: false })
  if (err !== null) throw new Error(err)
  return normalized
}

/**
 * Compile a pure-data `channel-preset` into a host-owned `HostChannelProvider`.
 * Zero third-party code is evaluated; connections run through the host's own `HostLink`
 * relay engine attached to the shared `HostLinkHub`.
 */
export function createPresetChannelProvider(rawPreset, deps = {}) {
  const preset = validateChannelPreset(rawPreset)
  const displayName = (typeof deps.name === 'string' && deps.name.trim() !== '' ? deps.name.trim() : null)
    ?? preset.name
    ?? preset.type
  const displayDescription = (typeof deps.description === 'string' && deps.description.trim() !== '' ? deps.description.trim() : null)
    ?? preset.description

  return {
    type: preset.type,
    name: displayName,
    ...(displayDescription ? { description: displayDescription } : {}),
    defaultScope: preset.defaultScope,
    defaultPriority: preset.defaultPriority ?? 45,
    supportsWebRemote: preset.supportsWebRemote === true,
    usesCloudAuth: preset.usesCloudAuth === true,
    multiInstance: preset.multiInstance === true,
    fields: preset.fields.map(field => ({ ...field })),

    validateConfig(raw = {}) {
      const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
      const clean = {}
      for (const field of preset.fields) {
        // Secret fields are managed separately in DS Bot's Secret Vault by phone.js.
        if (field.secret === true || field.type === 'secret') continue
        clean[field.key] = validatePresetFieldValue(field, source[field.key])
      }
      // Verify the rendered URL at validation time so invalid host/loopback configs fail immediately.
      renderPresetUrl(preset, clean)
      return clean
    },

    create(ctx, config) {
      const targetServer = renderPresetUrl(preset, config)
      return createRelayInstance({
        ...deps,
        ctx,
        targetServer,
        official: false,
        allowCloudAuth: preset.usesCloudAuth === true,
        endpointLabel: displayName,
        endpointScope: preset.defaultScope,
        requiresVpnInterface: preset.requiresVpnInterface === true,
        ...(preset.timeoutMs !== undefined ? { timeoutMs: preset.timeoutMs } : {}),
      })
    },
  }
}
