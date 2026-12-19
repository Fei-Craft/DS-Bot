// Shared model pricing table, cost calculator, and daily budget validation.
// Kept pure and dependency-free so both host (Node) and client (browser/Electron)
// compute identical estimated cloud spend, local token share, and avoided local cost.

export const DEFAULT_PRICING_UPDATED_AT = '2026-06-01'
export const MAX_USAGE_PRICING_ENTRIES = 200
export const DEFAULT_BUDGET_WARN_AT = 80

export const ZERO_RATES = Object.freeze({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0 })

// Public list prices in USD per 1M tokens. Ordered from more specific patterns to
// broader ones so e.g. `gpt-4o-mini` matches before `gpt-4o`.
export const DEFAULT_MODEL_PRICING = Object.freeze([
  // DeepSeek
  { id: 'deepseek/deepseek-reasoner', label: 'DeepSeek R1', match: ['deepseek-reasoner', 'deepseek-r1'], rates: { input: 0.55, cacheRead: 0.14, cacheWrite: 0.55, output: 2.19 } },
  { id: 'deepseek/deepseek-chat', label: 'DeepSeek V3', match: ['deepseek-chat', 'deepseek-v3'], rates: { input: 0.27, cacheRead: 0.07, cacheWrite: 0.27, output: 1.1 } },
  // Anthropic
  { id: 'anthropic/claude-opus-4', label: 'Claude Opus 4', match: ['claude-opus-4', 'claude-4-opus', 'claude-3-opus', 'claude-3.5-opus'], rates: { input: 15, cacheRead: 1.5, cacheWrite: 18.75, output: 75 } },
  { id: 'anthropic/claude-3.7-sonnet', label: 'Claude 3.7 Sonnet', match: ['claude-sonnet-4', 'claude-4-sonnet', 'claude-3-7-sonnet', 'claude-3.7-sonnet', 'claude-3-5-sonnet', 'claude-3.5-sonnet'], rates: { input: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15 } },
  { id: 'anthropic/claude-3.5-haiku', label: 'Claude 3.5 Haiku', match: ['claude-haiku-4', 'claude-4-haiku', 'claude-3-5-haiku', 'claude-3.5-haiku'], rates: { input: 0.8, cacheRead: 0.08, cacheWrite: 1, output: 4 } },
  { id: 'anthropic/claude-3-haiku', label: 'Claude 3 Haiku', match: ['claude-3-haiku'], rates: { input: 0.25, cacheRead: 0.03, cacheWrite: 0.3, output: 1.25 } },
  // OpenAI
  { id: 'openai/gpt-4.1-nano', label: 'GPT-4.1 nano', match: ['gpt-4.1-nano'], rates: { input: 0.1, cacheRead: 0.025, cacheWrite: 0.1, output: 0.4 } },
  { id: 'openai/gpt-4.1-mini', label: 'GPT-4.1 mini', match: ['gpt-4.1-mini'], rates: { input: 0.4, cacheRead: 0.1, cacheWrite: 0.4, output: 1.6 } },
  { id: 'openai/gpt-4.1', label: 'GPT-4.1', match: ['gpt-4.1'], rates: { input: 2, cacheRead: 0.5, cacheWrite: 2, output: 8 } },
  { id: 'openai/gpt-4o-mini', label: 'GPT-4o mini', match: ['gpt-4o-mini'], rates: { input: 0.15, cacheRead: 0.075, cacheWrite: 0.15, output: 0.6 } },
  { id: 'openai/gpt-4o', label: 'GPT-4o', match: ['gpt-4o'], rates: { input: 2.5, cacheRead: 1.25, cacheWrite: 2.5, output: 10 } },
  { id: 'openai/o4-mini', label: 'o4-mini', match: ['o4-mini', 'o3-mini'], rates: { input: 1.1, cacheRead: 0.275, cacheWrite: 1.1, output: 4.4 } },
  { id: 'openai/o3', label: 'o3', match: ['o3'], rates: { input: 2, cacheRead: 0.5, cacheWrite: 2, output: 8 } },
  { id: 'openai/o1-mini', label: 'o1-mini', match: ['o1-mini'], rates: { input: 1.1, cacheRead: 0.55, cacheWrite: 1.1, output: 4.4 } },
  { id: 'openai/o1', label: 'o1', match: ['o1'], rates: { input: 15, cacheRead: 7.5, cacheWrite: 15, output: 60 } },
  // Google
  { id: 'google/gemini-2.5-pro', label: 'Gemini 2.5 Pro', match: ['gemini-2.5-pro'], rates: { input: 1.25, cacheRead: 0.31, cacheWrite: 1.25, output: 10 } },
  { id: 'google/gemini-2.5-flash', label: 'Gemini 2.5 Flash', match: ['gemini-2.5-flash'], rates: { input: 0.15, cacheRead: 0.0375, cacheWrite: 0.15, output: 0.6 } },
  { id: 'google/gemini-2.0-flash', label: 'Gemini 2.0 Flash', match: ['gemini-2.0-flash'], rates: { input: 0.1, cacheRead: 0.025, cacheWrite: 0.1, output: 0.4 } },
])

export const CLOUD_REFERENCE_MODELS = Object.freeze(
  DEFAULT_MODEL_PRICING.map(entry => Object.freeze({ id: entry.id, label: entry.label, rates: entry.rates })),
)

const LOCAL_PROVIDERS = new Set([
  'ollama',
  'lmstudio',
  'lm-studio',
  'llamacpp',
  'llama.cpp',
  'llamafile',
  'vllm',
  'local',
  'local-llm',
  'mlx',
  'jan',
  'koboldcpp',
  'sglang',
  'exo',
])

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

const finiteRate = (value) => {
  const num = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN
  return Number.isFinite(num) && num >= 0 && num <= 100_000 ? num : null
}

export function isLocalProvider(provider) {
  if (typeof provider !== 'string' || provider.trim() === '') return false
  const clean = provider.trim().toLowerCase()
  if (LOCAL_PROVIDERS.has(clean)) return true
  for (const token of LOCAL_PROVIDERS) {
    if (clean.startsWith(`${token}:`) || clean.startsWith(`${token}-`) || clean.startsWith(`${token}/`)) return true
  }
  return false
}

function normalizeModelName(modelKey, meta = {}) {
  const raw = typeof meta?.model === 'string' && meta.model.trim() !== ''
    ? meta.model
    : typeof modelKey === 'string'
      ? (modelKey.includes('/') ? modelKey.slice(modelKey.indexOf('/') + 1) : modelKey)
      : ''
  return raw.trim().toLowerCase()
}

function providerOfKey(modelKey, meta = {}) {
  if (typeof meta?.provider === 'string' && meta.provider.trim() !== '') return meta.provider.trim()
  if (typeof modelKey === 'string' && modelKey.includes('/')) return modelKey.slice(0, modelKey.indexOf('/')).trim()
  return ''
}

export function matchDefaultPricing(modelKey, meta = {}) {
  const normalized = normalizeModelName(modelKey, meta)
  if (normalized === '') return null
  for (const entry of DEFAULT_MODEL_PRICING) {
    if (entry.id === modelKey) return entry
    for (const pattern of entry.match) {
      if (normalized === pattern || normalized.startsWith(`${pattern}-`) || normalized.startsWith(`${pattern}@`) || normalized.includes(`/${pattern}`)) {
        return entry
      }
    }
  }
  return null
}

function sanitizeRates(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const input = finiteRate(raw.input)
  const cacheRead = finiteRate(raw.cacheRead ?? 0)
  const cacheWrite = finiteRate(raw.cacheWrite ?? raw.input ?? 0)
  const output = finiteRate(raw.output)
  if (input === null || cacheRead === null || cacheWrite === null || output === null) return null
  return { input, cacheRead, cacheWrite, output }
}

function resolveReferenceRates(entry, customTable) {
  const direct = sanitizeRates(entry?.reference)
  if (direct) return direct
  const refId = typeof entry?.referenceModel === 'string' ? entry.referenceModel.trim() : ''
  if (refId === '') return null
  const customRef = customTable && typeof customTable === 'object' ? customTable[refId] : null
  if (customRef && customRef.local !== true) {
    const customRates = sanitizeRates(customRef)
    if (customRates) return customRates
  }
  const matched = matchDefaultPricing(refId)
  return matched ? matched.rates : null
}

export function resolveModelPricing(modelKey, customTable = null, meta = {}) {
  const key = typeof modelKey === 'string' ? modelKey : ''
  const custom = customTable && typeof customTable === 'object' && !Array.isArray(customTable) && Object.hasOwn(customTable, key)
    ? customTable[key]
    : null
  if (custom && typeof custom === 'object' && !Array.isArray(custom)) {
    const updatedAt = typeof custom.updatedAt === 'string' && custom.updatedAt !== '' ? custom.updatedAt : null
    if (custom.local === true) {
      return {
        priced: true,
        local: true,
        source: 'custom',
        rates: ZERO_RATES,
        referenceModel: typeof custom.referenceModel === 'string' && custom.referenceModel.trim() !== '' ? custom.referenceModel.trim() : null,
        referenceRates: resolveReferenceRates(custom, customTable),
        updatedAt,
      }
    }
    const rates = sanitizeRates(custom)
    if (rates) {
      return {
        priced: true,
        local: false,
        source: 'custom',
        rates,
        referenceModel: null,
        referenceRates: null,
        updatedAt,
      }
    }
  }
  const provider = providerOfKey(key, meta)
  if (isLocalProvider(provider)) {
    return {
      priced: true,
      local: true,
      source: 'local',
      rates: ZERO_RATES,
      referenceModel: null,
      referenceRates: null,
      updatedAt: null,
    }
  }
  const matched = matchDefaultPricing(key, meta)
  if (matched) {
    return {
      priced: true,
      local: false,
      source: 'default',
      rates: matched.rates,
      referenceModel: null,
      referenceRates: null,
      updatedAt: DEFAULT_PRICING_UPDATED_AT,
    }
  }
  return {
    priced: false,
    local: false,
    source: 'unpriced',
    rates: null,
    referenceModel: null,
    referenceRates: null,
    updatedAt: null,
  }
}

function dotPerMillion(tokens, rates) {
  const input = Number(tokens?.input) || 0
  const cacheRead = Number(tokens?.cacheRead) || 0
  const cacheWrite = Number(tokens?.cacheWrite) || 0
  const output = Number(tokens?.output) || 0
  return (input * rates.input + cacheRead * rates.cacheRead + cacheWrite * rates.cacheWrite + output * rates.output) / 1_000_000
}

export function calculateTokenCost(tokens, pricing) {
  if (!pricing) return { cost: null, avoidedCost: 0, priced: false, local: false }
  if (pricing.local) {
    const avoidedCost = pricing.referenceRates ? dotPerMillion(tokens, pricing.referenceRates) : 0
    return { cost: 0, avoidedCost, priced: true, local: true }
  }
  if (!pricing.priced || !pricing.rates) {
    return { cost: null, avoidedCost: 0, priced: false, local: false }
  }
  return { cost: dotPerMillion(tokens, pricing.rates), avoidedCost: 0, priced: true, local: false }
}

export function formatUsd(amount, { compact = false } = {}) {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) return '—'
  const value = Math.max(0, amount)
  if (value === 0) return '$0.00'
  if (compact) {
    if (value >= 1000) return `$${(value / 1000).toFixed(value >= 10000 ? 0 : 1).replace(/\.0$/, '')}K`
    if (value >= 100) return `$${value.toFixed(0)}`
    if (value >= 10) return `$${value.toFixed(1).replace(/\.0$/, '')}`
    if (value >= 0.01) return `$${value.toFixed(2)}`
    return '<$0.01'
  }
  if (value >= 100) return `$${value.toFixed(2)}`
  if (value >= 0.01) return `$${value.toFixed(2)}`
  if (value >= 0.0001) return `$${value.toFixed(4).replace(/0+$/, '').replace(/\.$/, '')}`
  return '<$0.0001'
}

export function normalizeUsagePricingEntry(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const local = raw.local === true
  const updatedAt = typeof raw.updatedAt === 'string' && raw.updatedAt.trim().length <= 32
    ? raw.updatedAt.trim()
    : new Date().toISOString().slice(0, 10)
  if (local) {
    const referenceModel = typeof raw.referenceModel === 'string' && raw.referenceModel.trim() !== '' && raw.referenceModel.trim().length <= 256
      ? raw.referenceModel.trim()
      : undefined
    const reference = raw.reference !== undefined ? sanitizeRates(raw.reference) : null
    if (raw.reference !== undefined && raw.reference !== null && reference === null) return null
    return {
      input: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
      local: true,
      ...(referenceModel ? { referenceModel } : {}),
      ...(reference ? { reference } : {}),
      updatedAt,
    }
  }
  const rates = sanitizeRates(raw)
  if (rates === null) return null
  return {
    ...rates,
    local: false,
    updatedAt,
  }
}

export function mergeUsagePricing(existing, patch) {
  if (patch === null) return null
  if (typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('Model pricing must be an object')
  }
  const next = Object.create(null)
  if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
    for (const [k, v] of Object.entries(existing)) {
      if (k && k.length <= 256 && !FORBIDDEN_KEYS.has(k)) next[k] = v
    }
  }
  for (const [key, value] of Object.entries(patch)) {
    if (!key || key.length > 256 || FORBIDDEN_KEYS.has(key)) {
      throw new Error('Invalid model pricing key')
    }
    if (value === null) {
      delete next[key]
      continue
    }
    const clean = normalizeUsagePricingEntry(value)
    if (clean === null) {
      throw new Error('Model pricing rates must be non-negative numbers')
    }
    next[key] = clean
  }
  const entries = Object.entries(next)
  if (entries.length > MAX_USAGE_PRICING_ENTRIES) {
    throw new Error(`At most ${MAX_USAGE_PRICING_ENTRIES} custom model pricing entries can be saved`)
  }
  return entries.length === 0 ? null : Object.fromEntries(entries)
}

export function normalizeUsageBudget(raw) {
  if (raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Daily budget must be an object')
  }
  const enabled = raw.enabled === true
  const unit = raw.unit === 'tokens' ? 'tokens' : raw.unit === 'usd' ? 'usd' : null
  if (unit === null) throw new Error('Daily budget unit must be usd or tokens')
  const limitNum = Number(raw.limit)
  if (!Number.isFinite(limitNum) || limitNum < 0 || limitNum > 1e12) {
    throw new Error('Daily budget limit must be a valid non-negative number')
  }
  if (enabled && !(limitNum > 0)) {
    throw new Error('Daily budget limit must be greater than zero when enabled')
  }
  const warnRaw = raw.warnAt === undefined ? DEFAULT_BUDGET_WARN_AT : Number(raw.warnAt)
  const warnAt = Number.isFinite(warnRaw) ? Math.round(warnRaw) : NaN
  if (!Number.isInteger(warnAt) || warnAt < 1 || warnAt > 100) {
    throw new Error('Daily budget warning threshold must be between 1 and 100')
  }
  return {
    enabled,
    unit,
    limit: unit === 'tokens' ? Math.round(limitNum) : Math.round(limitNum * 10000) / 10000,
    warnAt,
  }
}
