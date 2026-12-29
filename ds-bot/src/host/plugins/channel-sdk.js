// Pure validation, canonicalization, and authoring helpers for desktop link channel
// plugins (`HostChannelProvider`) and zero-code Registry Schema v1 channel presets
// (`kind: 'channel-preset'`, `execution: 'data'`, `capabilities: []`).
import {
  isChannelNetworkScope,
  isLoopbackOrUnspecifiedHost,
  validateWsChannelUrl,
} from '../../../link.js'
import { canonicalize } from './consent.js'
import { validateExecutionCapabilities } from './tiers.js'

const ID_RE = /^[a-z0-9][a-z0-9:._-]{0,79}$/i
const PROVIDER_TYPE_RE = /^[a-z0-9][a-z0-9:._-]{0,63}$/
const FIELD_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const SECRET_REF_EXACT_RE = /^\$DSH_SECRET_([A-Z][A-Z0-9_]*)$/
const SECRET_REF_GLOBAL_RE = /\$DSH_SECRET_([A-Z][A-Z0-9_]*)/g
const FORBIDDEN_FIELD_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const MAX_PRESET_FIELDS = 20
const MAX_URL_TEMPLATE_LEN = 512
const MIN_TIMEOUT_MS = 100
const MAX_TIMEOUT_MS = 120_000

export const CHANNEL_FIELD_TYPES = Object.freeze(['text', 'number', 'boolean', 'select', 'secret', 'url'])
export const CHANNEL_PRESET_SCOPES = Object.freeze(['lan', 'vpn', 'wan'])

function hasControlChar(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cleanStringList(list, limit = 16) {
  if (!Array.isArray(list)) return []
  return [...new Set(list.map(item => String(item ?? '').trim()).filter(Boolean))].slice(0, limit)
}

/**
 * Validate and normalize one declarative `ChannelFieldSpec`.
 */
export function validateChannelFieldSpec(raw) {
  if (!isPlainObject(raw)) throw new TypeError('Channel field specification must be an object.')
  const key = String(raw.key ?? '').trim()
  if (!FIELD_KEY_RE.test(key) || FORBIDDEN_FIELD_KEYS.has(key)) {
    throw new TypeError(`Invalid channel field key "${raw.key}".`)
  }
  const label = String(raw.label ?? '').trim()
  if (!label || label.length > 80 || hasControlChar(label)) {
    throw new TypeError(`Channel field "${key}" requires a valid label.`)
  }
  const type = String(raw.type ?? '').trim()
  if (!CHANNEL_FIELD_TYPES.includes(type)) {
    throw new TypeError(`Channel field "${key}" has unsupported type "${raw.type}"; expected one of: ${CHANNEL_FIELD_TYPES.join(', ')}.`)
  }
  const secret = raw.secret === true || (type === 'secret' && raw.secret !== false)
  if (type === 'secret' && raw.secret === false) {
    throw new TypeError(`Channel field "${key}" with type "secret" cannot set secret: false.`)
  }
  const out = { key, label, type }
  if (secret) out.secret = true
  if (raw.required === true) out.required = true
  if (raw.advanced === true) out.advanced = true

  if (raw.placeholder !== undefined) {
    if (typeof raw.placeholder !== 'string' || raw.placeholder.length > 200 || hasControlChar(raw.placeholder)) {
      throw new TypeError(`Channel field "${key}" has an invalid placeholder.`)
    }
    out.placeholder = raw.placeholder
  }
  if (raw.hint !== undefined) {
    if (typeof raw.hint !== 'string' || raw.hint.length > 200 || hasControlChar(raw.hint)) {
      throw new TypeError(`Channel field "${key}" has an invalid hint.`)
    }
    out.hint = raw.hint
  }
  if (raw.secretRef !== undefined) {
    if (typeof raw.secretRef !== 'string' || !SECRET_REF_EXACT_RE.test(raw.secretRef.trim())) {
      throw new TypeError(`Channel field "${key}" secretRef must be a $DSH_SECRET_<NAME> reference.`)
    }
    out.secretRef = raw.secretRef.trim()
  }

  if (type === 'select') {
    if (!Array.isArray(raw.options) || raw.options.length === 0 || raw.options.length > 50) {
      throw new TypeError(`Select channel field "${key}" requires a non-empty options list.`)
    }
    const seenValues = new Set()
    out.options = raw.options.map((opt) => {
      const value = Array.isArray(opt) ? String(opt[0] ?? '') : String(opt ?? '')
      const text = Array.isArray(opt) ? String(opt[1] ?? value) : value
      if (!value || value.length > 120 || hasControlChar(value) || !text || text.length > 120 || hasControlChar(text)) {
        throw new TypeError(`Select channel field "${key}" contains an invalid option.`)
      }
      if (seenValues.has(value)) {
        throw new TypeError(`Select channel field "${key}" contains duplicate option "${value}".`)
      }
      seenValues.add(value)
      return [value, text]
    })
  }

  if (raw.default !== undefined) {
    if (secret) {
      // Never allow plaintext default secrets in declarative schemas; only $DSH_SECRET_* refs belong in secretRef.
      throw new TypeError(`Secret channel field "${key}" cannot declare a plaintext default value.`)
    }
    if (type === 'number') {
      if (typeof raw.default !== 'number' || !Number.isFinite(raw.default)) {
        throw new TypeError(`Number channel field "${key}" default must be a finite number.`)
      }
      out.default = raw.default
    } else if (type === 'boolean') {
      if (typeof raw.default !== 'boolean') {
        throw new TypeError(`Boolean channel field "${key}" default must be a boolean.`)
      }
      out.default = raw.default
    } else {
      if (typeof raw.default !== 'string' || raw.default.length > 256 || hasControlChar(raw.default)) {
        throw new TypeError(`Channel field "${key}" default must be a valid string.`)
      }
      if (type === 'select' && !out.options.some(([val]) => val === raw.default)) {
        throw new TypeError(`Select channel field "${key}" default "${raw.default}" must match one of its options.`)
      }
      out.default = raw.default
    }
  }
  return out
}

/**
 * Validate a third-party `HostChannelProvider` before registration or SDK wrapping.
 * Rejects the reserved `builtin:` namespace so plugins can never impersonate built-ins.
 */
export function validateChannelProvider(provider) {
  if (!isPlainObject(provider)) {
    throw new TypeError('Channel provider must be an object.')
  }
  const rawType = typeof provider.type === 'string' ? provider.type : ''
  const lowerRawType = rawType.trim().toLowerCase()
  if (lowerRawType.startsWith('builtin:')) {
    throw new TypeError(`Channel provider type "${rawType.trim()}" cannot use the reserved "builtin:" prefix.`)
  }
  if (!PROVIDER_TYPE_RE.test(rawType)) {
    throw new TypeError(`Invalid channel provider type "${provider.type}".`)
  }
  if (!lowerRawType.startsWith('plugin:')) {
    throw new TypeError(`Channel provider type "${rawType}" must start with "plugin:".`)
  }
  const type = rawType
  const name = typeof provider.name === 'string' ? provider.name.trim() : ''
  if (!name || name.length > 80 || hasControlChar(name)) {
    throw new TypeError(`Channel provider "${type}" requires a valid name.`)
  }
  if (!isChannelNetworkScope(provider.defaultScope)) {
    throw new TypeError(`Channel provider "${type}" has invalid defaultScope "${provider.defaultScope}".`)
  }
  if (provider.defaultPriority !== undefined && (!Number.isInteger(provider.defaultPriority) || provider.defaultPriority < 0 || provider.defaultPriority > 10_000)) {
    throw new TypeError(`Channel provider "${type}" defaultPriority must be an integer between 0 and 10000.`)
  }
  if (provider.supportsWebRemote !== undefined && typeof provider.supportsWebRemote !== 'boolean') {
    throw new TypeError(`Channel provider "${type}" supportsWebRemote must be a boolean.`)
  }
  if (provider.usesCloudAuth !== undefined && typeof provider.usesCloudAuth !== 'boolean') {
    throw new TypeError(`Channel provider "${type}" usesCloudAuth must be a boolean.`)
  }
  if (provider.multiInstance !== undefined && typeof provider.multiInstance !== 'boolean') {
    throw new TypeError(`Channel provider "${type}" multiInstance must be a boolean.`)
  }
  if (!Array.isArray(provider.fields)) {
    throw new TypeError(`Channel provider "${type}" must declare a fields array.`)
  }
  const seenKeys = new Set()
  for (const field of provider.fields) {
    const clean = validateChannelFieldSpec(field)
    if (seenKeys.has(clean.key)) {
      throw new TypeError(`Channel provider "${type}" declares duplicate field "${clean.key}".`)
    }
    seenKeys.add(clean.key)
  }
  if (typeof provider.validateConfig !== 'function') {
    throw new TypeError(`Channel provider "${type}" must provide a validateConfig(raw) function.`)
  }
  if (typeof provider.create !== 'function') {
    throw new TypeError(`Channel provider "${type}" must provide a create(ctx, config) function.`)
  }
  if (provider.probe !== undefined && typeof provider.probe !== 'function') {
    throw new TypeError(`Channel provider "${type}" probe must be a function when provided.`)
  }
  return provider
}

function validateUrlTemplate(rawTemplate, fieldsByKey) {
  if (typeof rawTemplate !== 'string') {
    throw new TypeError('Channel preset urlTemplate must be a string.')
  }
  const template = rawTemplate.trim()
  if (!template || template.length > MAX_URL_TEMPLATE_LEN || hasControlChar(template) || /\s/.test(template)) {
    throw new TypeError('Channel preset urlTemplate must be a non-empty ws:// or wss:// template without whitespace or control characters.')
  }
  if (!/^wss?:\/\//i.test(template)) {
    throw new TypeError('Channel preset urlTemplate must start with ws:// or wss://.')
  }
  if (template.includes('?') || template.includes('#')) {
    throw new TypeError('Channel preset urlTemplate must not contain query parameters or fragments.')
  }

  // Ensure every brace belongs to a well-formed `{{fieldKey}}` placeholder.
  const stripped = template.replace(/\{\{([A-Za-z0-9][A-Za-z0-9._-]{0,63})\}\}/g, '')
  if (stripped.includes('{') || stripped.includes('}')) {
    throw new TypeError('Channel preset urlTemplate contains malformed placeholder syntax; use {{fieldKey}}.')
  }

  const placeholders = [...template.matchAll(/\{\{([A-Za-z0-9][A-Za-z0-9._-]{0,63})\}\}/g)]
  if (placeholders.length === 0) {
    throw new TypeError('Channel preset urlTemplate must reference at least one {{fieldKey}} placeholder (use staticUrl for fixed URLs).')
  }

  for (const [, key] of placeholders) {
    const field = fieldsByKey.get(key)
    if (!field) {
      throw new TypeError(`Channel preset urlTemplate references undeclared field "{{${key}}}".`)
    }
    // Rendered dial URLs are sent to clients in link-channels and QR codes; never interpolate Vault secrets.
    if (field.secret === true || field.type === 'secret') {
      throw new TypeError(`Channel preset urlTemplate cannot interpolate secret field "{{${key}}}".`)
    }
  }

  // Structural check with deterministic dummy values matching each field type.
  const dummy = template.replace(/\{\{([A-Za-z0-9][A-Za-z0-9._-]{0,63})\}\}/g, (_match, key) => {
    const field = fieldsByKey.get(key)
    if (field.type === 'number') return '8443'
    if (field.type === 'boolean') return 'true'
    if (field.type === 'select' && field.options?.length) return encodeURIComponent(field.options[0][0])
    return 'example'
  })
  const err = validateWsChannelUrl(dummy, { allowLoopback: false })
  if (err !== null) {
    throw new TypeError(`Channel preset urlTemplate produces an invalid URL: ${err}`)
  }
  const parsed = new URL(dummy)
  if (isLoopbackOrUnspecifiedHost(parsed.hostname)) {
    throw new TypeError('Channel preset urlTemplate cannot target loopback or unspecified hosts.')
  }
  return template
}

function validateStaticUrl(rawUrl) {
  if (typeof rawUrl !== 'string') {
    throw new TypeError('Channel preset staticUrl must be a string.')
  }
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.length > MAX_URL_TEMPLATE_LEN || hasControlChar(trimmed) || /\s/.test(trimmed)) {
    throw new TypeError('Channel preset staticUrl must be a valid ws:// or wss:// URL.')
  }
  if (trimmed.includes('{{') || trimmed.includes('}}')) {
    throw new TypeError('Channel preset staticUrl must not contain template placeholders; use urlTemplate instead.')
  }
  if (trimmed.includes('?') || trimmed.includes('#')) {
    throw new TypeError('Channel preset staticUrl must not contain query parameters or fragments.')
  }
  const err = validateWsChannelUrl(trimmed, { allowLoopback: false })
  if (err !== null) {
    throw new TypeError(`Channel preset staticUrl is invalid: ${err}`)
  }
  return trimmed
}

/**
 * Validate and normalize the pure-data `preset` payload of a `kind: 'channel-preset'` entry.
 * Enforces zero third-party executable code, `preset:`/`plugin:` namespace, non-loopback `ws-link`
 * targets, and strict field / secretRef declarations.
 */
export function validateChannelPreset(raw) {
  if (!isPlainObject(raw)) {
    throw new TypeError('Channel preset payload must be an object.')
  }
  if (raw.mount !== undefined || raw.create !== undefined || raw.validateConfig !== undefined || raw.command !== undefined) {
    throw new TypeError('Channel preset must be pure declarative data with no executable hooks or commands.')
  }
  const rawType = typeof raw.type === 'string' ? raw.type : ''
  const lowerRawType = rawType.trim().toLowerCase()
  if (lowerRawType.startsWith('builtin:')) {
    throw new TypeError(`Channel preset type "${rawType.trim()}" cannot use the reserved "builtin:" prefix.`)
  }
  if (!PROVIDER_TYPE_RE.test(rawType)) {
    throw new TypeError(`Invalid channel preset type "${raw.type}".`)
  }
  if (!lowerRawType.startsWith('preset:') && !lowerRawType.startsWith('plugin:')) {
    throw new TypeError(`Channel preset type "${rawType}" must start with "preset:" or "plugin:".`)
  }
  const type = rawType
  const defaultScope = typeof raw.defaultScope === 'string' ? raw.defaultScope.trim() : ''
  if (!CHANNEL_PRESET_SCOPES.includes(defaultScope)) {
    throw new TypeError(
      `Channel preset "${type}" defaultScope must be one of: ${CHANNEL_PRESET_SCOPES.join(', ')} (loopback and local-radio are disallowed for zero-code presets).`,
    )
  }

  let defaultPriority
  if (raw.defaultPriority !== undefined) {
    if (!Number.isInteger(raw.defaultPriority) || raw.defaultPriority < 0 || raw.defaultPriority > 10_000) {
      throw new TypeError(`Channel preset "${type}" defaultPriority must be an integer between 0 and 10000.`)
    }
    defaultPriority = raw.defaultPriority
  }

  let timeoutMs
  if (raw.timeoutMs !== undefined) {
    if (!Number.isSafeInteger(raw.timeoutMs) || raw.timeoutMs < MIN_TIMEOUT_MS || raw.timeoutMs > MAX_TIMEOUT_MS) {
      throw new TypeError(`Channel preset "${type}" timeoutMs must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}.`)
    }
    timeoutMs = raw.timeoutMs
  }

  const rawFields = raw.fields === undefined ? [] : raw.fields
  if (!Array.isArray(rawFields) || rawFields.length > MAX_PRESET_FIELDS) {
    throw new TypeError(`Channel preset "${type}" fields must be an array of at most ${MAX_PRESET_FIELDS} field specs.`)
  }
  const fields = []
  const fieldsByKey = new Map()
  for (const field of rawFields) {
    const clean = validateChannelFieldSpec(field)
    if (fieldsByKey.has(clean.key)) {
      throw new TypeError(`Channel preset "${type}" declares duplicate field "${clean.key}".`)
    }
    fieldsByKey.set(clean.key, clean)
    fields.push(clean)
  }

  const hasStatic = raw.staticUrl !== undefined && raw.staticUrl !== null && String(raw.staticUrl).trim() !== ''
  const hasTemplate = raw.urlTemplate !== undefined && raw.urlTemplate !== null && String(raw.urlTemplate).trim() !== ''
  if (hasStatic === hasTemplate) {
    throw new TypeError(`Channel preset "${type}" must specify exactly one of staticUrl or urlTemplate.`)
  }
  const staticUrl = hasStatic ? validateStaticUrl(raw.staticUrl) : undefined
  const urlTemplate = hasTemplate ? validateUrlTemplate(raw.urlTemplate, fieldsByKey) : undefined

  let secretRefs
  if (raw.secretRefs !== undefined) {
    if (!Array.isArray(raw.secretRefs)) {
      throw new TypeError(`Channel preset "${type}" secretRefs must be an array of $DSH_SECRET_* references.`)
    }
    const cleanRefs = []
    for (const ref of raw.secretRefs) {
      const trimmed = typeof ref === 'string' ? ref.trim() : ''
      if (!SECRET_REF_EXACT_RE.test(trimmed)) {
        throw new TypeError(`Channel preset "${type}" secretRefs entry "${ref}" must match $DSH_SECRET_<NAME>.`)
      }
      cleanRefs.push(trimmed)
    }
    if (cleanRefs.length > 0) secretRefs = [...new Set(cleanRefs)].sort()
  }

  const name = typeof raw.name === 'string' && raw.name.trim() !== '' ? raw.name.trim() : undefined
  if (name !== undefined && (name.length > 80 || hasControlChar(name))) {
    throw new TypeError(`Channel preset "${type}" has an invalid name.`)
  }
  const description = typeof raw.description === 'string' && raw.description.trim() !== '' ? raw.description.trim().slice(0, 600) : undefined
  if (description !== undefined && hasControlChar(description)) {
    throw new TypeError(`Channel preset "${type}" has an invalid description.`)
  }

  return {
    type,
    ...(name !== undefined ? { name } : {}),
    ...(description !== undefined ? { description } : {}),
    defaultScope,
    ...(defaultPriority !== undefined ? { defaultPriority } : {}),
    supportsWebRemote: raw.supportsWebRemote === true,
    usesCloudAuth: raw.usesCloudAuth === true,
    multiInstance: raw.multiInstance === true,
    ...(raw.requiresVpnInterface === true ? { requiresVpnInterface: true } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    fields,
    ...(staticUrl !== undefined ? { staticUrl } : {}),
    ...(urlTemplate !== undefined ? { urlTemplate } : {}),
    ...(secretRefs !== undefined ? { secretRefs } : {}),
  }
}

/**
 * Produce a canonical JSON representation of a validated channel preset for consent fingerprinting.
 * Any change to urlTemplate, staticUrl, scope, fields, supportsWebRemote, usesCloudAuth, or
 * declared secretRefs alters the digest and forces explicit re-consent.
 */
export function canonicalPresetJson(rawPreset) {
  const validated = validateChannelPreset(rawPreset)
  return canonicalize(validated)
}

/**
 * Extract sorted, deduplicated `$DSH_SECRET_*` reference identifiers (names only, never values)
 * declared by a channel preset for `consent.js` `secretRefs` binding.
 */
export function extractPresetSecretRefs(rawPreset) {
  const preset = validateChannelPreset(rawPreset)
  const refs = new Set()
  for (const ref of preset.secretRefs ?? []) {
    const match = SECRET_REF_EXACT_RE.exec(ref)
    if (match) refs.add(`preset:secretRef:${match[1]}`)
  }
  for (const field of preset.fields) {
    if (typeof field.secretRef === 'string') {
      const match = SECRET_REF_EXACT_RE.exec(field.secretRef)
      if (match) refs.add(`field:${field.key}:${match[1]}`)
    }
    if (typeof field.default === 'string') {
      for (const match of field.default.matchAll(SECRET_REF_GLOBAL_RE)) {
        refs.add(`field:${field.key}:${match[1]}`)
      }
    }
  }
  return [...refs].sort()
}

/**
 * Pure schema validator & authoring helper (NO runtime `mount()`) for Registry Schema v1
 * `kind: 'channel-preset'` entries (`execution: 'data'`, `capabilities: []`).
 */
export function defineChannelPreset(spec) {
  if (!isPlainObject(spec)) {
    throw new TypeError('Channel preset definition must be an object.')
  }
  if (spec.mount !== undefined) {
    throw new TypeError('Channel presets are pure data (execution: "data") and cannot define a mount() function.')
  }
  if (spec.kind !== undefined && spec.kind !== 'channel-preset') {
    throw new TypeError(`Channel preset kind must be "channel-preset", got "${spec.kind}".`)
  }
  if (spec.slot !== undefined && spec.slot !== null && spec.slot !== '') {
    throw new TypeError('Channel presets cannot occupy an exclusive plugin slot; slot must be null.')
  }
  const id = String(spec.id ?? '').trim()
  if (!ID_RE.test(id)) {
    throw new TypeError('Channel preset id must use letters, digits, colons, dots, underscores, or hyphens (1–80 chars).')
  }
  const name = String(spec.name ?? '').trim()
  if (!name || name.length > 120 || hasControlChar(name)) {
    throw new TypeError('Channel preset name is required.')
  }
  const version = String(spec.version ?? '').trim()
  if (!version || version.length > 40 || hasControlChar(version)) {
    throw new TypeError('Channel preset version is required.')
  }
  const execution = spec.execution === undefined || spec.execution === null || spec.execution === ''
    ? 'data'
    : String(spec.execution).trim().toLowerCase()
  const normalizedExecution = validateExecutionCapabilities({
    execution,
    capabilities: spec.capabilities ?? [],
  })
  if (normalizedExecution.execution !== 'data' || normalizedExecution.capabilities.length > 0) {
    throw new TypeError('Channel presets must declare execution: "data" with empty capabilities [].')
  }
  const preset = validateChannelPreset(spec.preset ?? spec.install?.preset)
  const description = String(spec.description ?? '').trim().slice(0, 600)
  const author = spec.author ? String(spec.author).trim().slice(0, 80) : undefined
  const homepage = spec.homepage ? String(spec.homepage).trim() : undefined
  const repository = spec.repository ? String(spec.repository).trim() : undefined
  const tags = cleanStringList(spec.tags, 12)
  const locales = isPlainObject(spec.locales) ? spec.locales : undefined

  const frozenPreset = Object.freeze({
    ...preset,
    fields: Object.freeze(preset.fields.map(f => Object.freeze({ ...f }))),
    ...(preset.secretRefs ? { secretRefs: Object.freeze([...preset.secretRefs]) } : {}),
  })

  return Object.freeze({
    id,
    name,
    description,
    version,
    ...(author ? { author } : {}),
    ...(homepage ? { homepage } : {}),
    ...(repository ? { repository } : {}),
    category: 'connect',
    slot: null,
    kind: 'channel-preset',
    execution: 'data',
    capabilities: Object.freeze([]),
    ...(tags.length > 0 ? { tags: Object.freeze(tags) } : {}),
    ...(locales ? { locales } : {}),
    install: Object.freeze({ preset: frozenPreset }),
    preset: frozenPreset,
  })
}
