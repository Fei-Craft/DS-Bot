// Contract validation and pure-JSON metadata for external secret provider drivers.
// A driver is a plain object:
//   { kind, label?, referencePrefix?, referenceHint?, configFields?,
//     isReference(value), validateConfig?(config), readBatch(config, refs, signal),
//     isTransientReference?(reference), status?(config, options),
//     unlock?(config, secret, options), lock?(config, options),
//     clearSession?(), reset?(), dispose?() }
// `host.registerSecretProvider(driver)` accepts a driver that passes validation here.

export const SECRET_PROVIDER_KIND_RE = /^[a-z][a-z0-9._-]{0,63}$/
export const SECRET_PROVIDER_CONFIG_FIELD_TYPES = Object.freeze(['text', 'https-url', 'enum'])
const CONFIG_FIELD_TYPES = new Set(SECRET_PROVIDER_CONFIG_FIELD_TYPES)
const CONFIG_FIELD_KEY_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/
const MAX_CONFIG_FIELDS = 32
const MAX_CONFIG_OPTIONS = 64
const MAX_SHORT_TEXT = 200
const MAX_HINT_TEXT = 300
const MAX_PREFIX_LENGTH = 64
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
// The settings and request cards use 'value' as the sentinel for a directly typed key, so
// no driver kind may claim it. Config field keys keep RESERVED_KEYS, where 'value' is legal.
const RESERVED_KINDS = new Set(['value'])

function fail(message) {
  throw new TypeError(message)
}

function optionalString(value, name, max) {
  if (value === undefined) return undefined
  if (typeof value !== 'string') fail(`Secret provider ${name} must be a string.`)
  if (value.length > max) fail(`Secret provider ${name} is too long.`)
  return value
}

function hasControlChar(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 32 || code === 127) return true
  }
  return false
}

function normalizeConfigField(field, index) {
  if (!field || typeof field !== 'object' || Array.isArray(field)) {
    fail(`Secret provider configFields[${index}] must be an object.`)
  }
  const key = typeof field.key === 'string' ? field.key.trim() : ''
  if (RESERVED_KEYS.has(key)) {
    fail(`Secret provider configFields[${index}].key "${key}" is reserved.`)
  }
  if (!CONFIG_FIELD_KEY_RE.test(key)) {
    fail(`Secret provider configFields[${index}].key must start with a letter and use letters, digits, "_" or "-".`)
  }
  if (typeof field.label !== 'string' || field.label.trim() === '') {
    fail(`Secret provider configFields[${index}].label is required.`)
  }
  if (!CONFIG_FIELD_TYPES.has(field.type)) {
    fail(`Secret provider configFields[${index}].type must be one of ${SECRET_PROVIDER_CONFIG_FIELD_TYPES.join(', ')}.`)
  }
  const out = { key, label: field.label.trim().slice(0, MAX_SHORT_TEXT), type: field.type }
  const placeholder = optionalString(field.placeholder, 'config field placeholder', MAX_SHORT_TEXT)
  if (placeholder !== undefined) out.placeholder = placeholder
  const hint = optionalString(field.hint, 'config field hint', MAX_HINT_TEXT)
  if (hint !== undefined) out.hint = hint
  if (field.required !== undefined) {
    if (typeof field.required !== 'boolean') fail(`Secret provider configFields[${index}].required must be a boolean.`)
    if (field.required) out.required = true
  }
  const fallback = optionalString(field.default, 'config field default', MAX_SHORT_TEXT)
  if (fallback !== undefined) out.default = fallback
  if (field.type === 'enum') {
    if (!Array.isArray(field.options) || field.options.length === 0 || field.options.length > MAX_CONFIG_OPTIONS) {
      fail(`Secret provider configFields[${index}].options must list the enum choices.`)
    }
    const seen = new Set()
    out.options = field.options.map((option, optionIndex) => {
      let value
      let label
      if (typeof option === 'string') {
        value = option
        label = option
      } else if (option && typeof option === 'object' && !Array.isArray(option)) {
        value = typeof option.value === 'string' ? option.value : ''
        label = typeof option.label === 'string' && option.label.trim() !== '' ? option.label.trim() : value
      } else {
        fail(`Secret provider configFields[${index}].options[${optionIndex}] is invalid.`)
      }
      if (value === '' || value.length > MAX_SHORT_TEXT) {
        fail(`Secret provider configFields[${index}].options[${optionIndex}].value is required.`)
      }
      if (seen.has(value)) fail(`Secret provider configFields[${index}].options has duplicate value "${value}".`)
      seen.add(value)
      return { value, label: label.slice(0, MAX_SHORT_TEXT) }
    })
  } else if (field.options !== undefined) {
    fail(`Secret provider configFields[${index}].options is only valid for enum fields.`)
  }
  if (out.default !== undefined) {
    if (out.default.includes('\0')) {
      fail(`Secret provider configFields[${index}].default cannot contain null bytes.`)
    }
    if (out.default !== '') {
      let validated
      try {
        validated = validateSecretProviderConfig('provider', [{ ...out, required: true }], { [out.key]: out.default })
      } catch (error) {
        fail(`Secret provider configFields[${index}].default is invalid: ${error.message}`)
      }
      out.default = validated[out.key]
    }
  }
  return out
}

export function normalizeSecretProviderConfigFields(fields) {
  if (fields === undefined) return []
  if (!Array.isArray(fields)) fail('Secret provider configFields must be an array.')
  if (fields.length > MAX_CONFIG_FIELDS) {
    fail(`Secret provider configFields supports at most ${MAX_CONFIG_FIELDS} fields.`)
  }
  const seen = new Set()
  return fields.map((field, index) => {
    const normalized = normalizeConfigField(field, index)
    if (seen.has(normalized.key)) fail(`Secret provider configFields has duplicate key "${normalized.key}".`)
    seen.add(normalized.key)
    return normalized
  })
}

export function validateSecretProviderDriver(driver) {
  if (!driver || typeof driver !== 'object' || Array.isArray(driver)) {
    fail('Secret provider driver must be an object.')
  }
  if (typeof driver.kind !== 'string') {
    fail('Secret provider driver kind must start with a lowercase letter and use lowercase letters, digits, ".", "_" or "-".')
  }
  if (RESERVED_KEYS.has(driver.kind) || RESERVED_KINDS.has(driver.kind)) {
    fail(`Secret provider driver kind "${driver.kind}" is reserved.`)
  }
  if (!SECRET_PROVIDER_KIND_RE.test(driver.kind)) {
    fail('Secret provider driver kind must start with a lowercase letter and use lowercase letters, digits, ".", "_" or "-".')
  }
  if (typeof driver.isReference !== 'function' || typeof driver.readBatch !== 'function') {
    fail(`Secret provider driver "${driver.kind}" must implement isReference() and readBatch().`)
  }
  if (driver.label !== undefined && (typeof driver.label !== 'string' || driver.label.trim() === '')) {
    fail(`Secret provider driver "${driver.kind}" label must be a non-empty string.`)
  }
  if (driver.referencePrefix !== undefined) {
    if (typeof driver.referencePrefix !== 'string' || driver.referencePrefix === '' || driver.referencePrefix.length > MAX_PREFIX_LENGTH) {
      fail(`Secret provider driver "${driver.kind}" referencePrefix must be a non-empty string.`)
    }
    if (/[\s\u0000-\u001f\u007f]/.test(driver.referencePrefix)) {
      fail(`Secret provider driver "${driver.kind}" referencePrefix cannot contain whitespace or control characters.`)
    }
  }
  if (driver.referenceHint !== undefined) {
    if (typeof driver.referenceHint !== 'string' || driver.referenceHint.length > MAX_HINT_TEXT) {
      fail(`Secret provider driver "${driver.kind}" referenceHint must be a string of at most ${MAX_HINT_TEXT} characters.`)
    }
  }
  normalizeSecretProviderConfigFields(driver.configFields)
  for (const method of ['validateConfig', 'isTransientReference', 'status', 'unlock', 'lock', 'clearSession', 'reset', 'dispose']) {
    if (driver[method] !== undefined && typeof driver[method] !== 'function') {
      fail(`Secret provider driver "${driver.kind}" ${method} must be a function.`)
    }
  }
  if ((driver.unlock !== undefined || driver.lock !== undefined) && typeof driver.clearSession !== 'function') {
    fail(`Secret provider driver "${driver.kind}" with unlock() or lock() must implement synchronous clearSession().`)
  }
  return driver
}

export function secretProviderMetadataOf(driver, { builtin = false } = {}) {
  return {
    kind: driver.kind,
    label: typeof driver.label === 'string' && driver.label.trim() !== '' ? driver.label.trim() : driver.kind,
    referencePrefix: typeof driver.referencePrefix === 'string' ? driver.referencePrefix : '',
    referenceHint: typeof driver.referenceHint === 'string' ? driver.referenceHint : '',
    configFields: normalizeSecretProviderConfigFields(driver.configFields),
    supportsUnlock: typeof driver.unlock === 'function',
    supportsLock: typeof driver.lock === 'function',
    supportsStatus: typeof driver.status === 'function',
    supportsTransient: typeof driver.isTransientReference === 'function',
    builtin: builtin === true,
  }
}

export function validateSecretProviderConfig(kind, configFields, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Secret provider "${kind}" configuration must be an object.`)
  }
  const fields = Array.isArray(configFields) ? configFields : []
  const fieldsByKey = new Map(fields.map(field => [field.key, field]))
  for (const key of Object.keys(raw)) {
    if (RESERVED_KEYS.has(key)) {
      throw new Error('Invalid secret provider configuration key.')
    }
    if (!fieldsByKey.has(key)) {
      throw new Error(`Unknown configuration field "${key}" for secret provider "${kind}".`)
    }
  }
  const normalized = {}
  for (const field of fields) {
    const hasKey = Object.prototype.hasOwnProperty.call(raw, field.key) && raw[field.key] !== undefined
    if (!hasKey) {
      if (field.required === true) {
        throw new Error(`Configuration field "${field.key}" for secret provider "${kind}" is required.`)
      }
      continue
    }
    const rawValue = raw[field.key]
    if (typeof rawValue !== 'string') {
      throw new Error(`Configuration field "${field.key}" for secret provider "${kind}" must be a string.`)
    }
    if (rawValue.includes('\0')) {
      throw new Error(`Configuration field "${field.key}" for secret provider "${kind}" cannot contain null bytes.`)
    }
    if (field.type === 'enum') {
      if (rawValue === '') {
        if (field.required === true) {
          throw new Error(`Configuration field "${field.key}" for secret provider "${kind}" is required.`)
        }
        continue
      }
      const allowed = new Set((field.options ?? []).map(option => (typeof option === 'string' ? option : option.value)))
      if (!allowed.has(rawValue)) {
        throw new Error(`Invalid value for configuration field "${field.key}" on secret provider "${kind}".`)
      }
      normalized[field.key] = rawValue
      continue
    }
    const trimmed = rawValue.trim()
    if (trimmed === '') {
      if (field.required === true) {
        throw new Error(`Configuration field "${field.key}" for secret provider "${kind}" is required.`)
      }
      continue
    }
    if (field.type === 'https-url') {
      if (hasControlChar(trimmed)) {
        throw new Error(`Configuration field "${field.key}" for secret provider "${kind}" must be a valid https URL.`)
      }
      let url
      try {
        url = new URL(trimmed)
      } catch {
        throw new Error(`Configuration field "${field.key}" for secret provider "${kind}" must be a valid https URL.`)
      }
      if (url.protocol !== 'https:' || url.hostname === '') {
        throw new Error(`Configuration field "${field.key}" for secret provider "${kind}" must use https.`)
      }
      if (url.username !== '' || url.password !== '') {
        throw new Error(`Configuration field "${field.key}" for secret provider "${kind}" cannot include credentials.`)
      }
    }
    normalized[field.key] = trimmed
  }
  return normalized
}

export function resolveSecretProviderConfig(configFields, saved) {
  const out = saved && typeof saved === 'object' && !Array.isArray(saved) ? { ...saved } : {}
  const fields = Array.isArray(configFields) ? configFields : []
  for (const field of fields) {
    if (Object.prototype.hasOwnProperty.call(out, field.key) && out[field.key] !== undefined && out[field.key] !== '') {
      continue
    }
    if (typeof field.default === 'string' && field.default !== '') {
      out[field.key] = field.default
    } else if (field.type === 'enum' && field.required === true && Array.isArray(field.options) && field.options.length > 0) {
      const first = field.options[0]
      const firstVal = typeof first === 'string' ? first : first?.value
      if (typeof firstVal === 'string' && firstVal !== '') out[field.key] = firstVal
    }
  }
  return out
}
