// Shared model pricing table, cost calculator, and daily budget validation.
// Kept pure and dependency-free so both host (Node) and client (browser/Electron)
// compute identical estimated cloud spend, local token share, and avoided local cost.

export const DEFAULT_PRICING_UPDATED_AT = '2026-12-01'
export const MAX_USAGE_PRICING_ENTRIES = 200
export const DEFAULT_BUDGET_WARN_AT = 80

export const ZERO_RATES = Object.freeze({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0 })

// Public list prices in USD per 1M tokens. Ordered from more specific patterns to
// broader ones. Only exact model IDs or explicit date/version snapshots match so
// distinct variants (e.g. o3-pro vs o3, deepseek-r1-distill-* vs deepseek-r1,
// gpt-4o-audio-preview vs gpt-4o) never silently inherit another model's rate.
export const DEFAULT_MODEL_PRICING = Object.freeze([
  // DeepSeek
  { id: 'deepseek/deepseek-reasoner', label: 'DeepSeek R1', match: ['deepseek-reasoner', 'deepseek-r1'], rates: { input: 0.55, cacheRead: 0.14, cacheWrite: 0.55, output: 2.19 } },
  { id: 'deepseek/deepseek-chat', label: 'DeepSeek V3', match: ['deepseek-chat', 'deepseek-v3'], rates: { input: 0.27, cacheRead: 0.07, cacheWrite: 0.27, output: 1.1 } },
  // Anthropic
  { id: 'anthropic/claude-opus-4', label: 'Claude Opus 4', match: ['claude-opus-4-1', 'claude-opus-4.1', 'claude-opus-4', 'claude-4-opus', 'claude-3-opus'], rates: { input: 15, cacheRead: 1.5, cacheWrite: 18.75, output: 75 } },
  { id: 'anthropic/claude-sonnet-4', label: 'Claude Sonnet 4', match: ['claude-sonnet-4-5', 'claude-sonnet-4.5', 'claude-sonnet-4', 'claude-4-sonnet'], rates: { input: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15 } },
  { id: 'anthropic/claude-3.7-sonnet', label: 'Claude 3.7 Sonnet', match: ['claude-3-7-sonnet', 'claude-3.7-sonnet', 'claude-3-5-sonnet', 'claude-3.5-sonnet'], rates: { input: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15 } },
  { id: 'anthropic/claude-haiku-4.5', label: 'Claude Haiku 4.5', match: ['claude-haiku-4-5', 'claude-haiku-4.5', 'claude-haiku-4', 'claude-4-haiku'], rates: { input: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 5 } },
  { id: 'anthropic/claude-3.5-haiku', label: 'Claude 3.5 Haiku', match: ['claude-3-5-haiku', 'claude-3.5-haiku'], rates: { input: 0.8, cacheRead: 0.08, cacheWrite: 1, output: 4 } },
  { id: 'anthropic/claude-3-haiku', label: 'Claude 3 Haiku', match: ['claude-3-haiku'], rates: { input: 0.25, cacheRead: 0.03, cacheWrite: 0.3, output: 1.25 } },
  // OpenAI
  { id: 'openai/o3-pro', label: 'o3-pro', match: ['o3-pro'], rates: { input: 20, cacheRead: 5, cacheWrite: 20, output: 80 } },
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

const LOCAL_ENGINE_TOKEN_RE = /(?:^|[-_.:/])(ollama|lmstudio|lm-studio|llamacpp|llama\.cpp|llamafile|vllm|mlx|koboldcpp|sglang|exo)(?:$|[-_.:/])/i

const LOCAL_AGENT_PROVIDERS = new Set([
  'claude-code',
  'codex-cli',
  'codex',
  'cursor-cli',
  'copilot-cli',
  'gemini-cli',
  'antigravity',
  'agy',
  'devin-cli',
])

const SUBSCRIPTION_PROVIDERS = new Set([
  'openai-chatgpt',
  'openai-codex',
  'chatgpt',
  'xai-plan',
  'github-copilot',
  'opencode-go',
  'stepfun-plan',
  'stepfun-plan-cn',
  'xiaomi-token-plan-cn',
  'xiaomi-token-plan-sgp',
  'xiaomi-token-plan-ams',
  'minimax-token-plan',
  'minimax-token-plan-cn',
  'kimi-coding',
  'kimi-coding-global',
  'zai',
  'zai-coding-cn',
  'qwen-token-plan',
  'qwen-token-plan-cn',
  'qwen-token-plan-individual',
  'qwen-token-plan-individual-cn',
  'volcengine-coding-cn',
  'byteplus-coding',
])

// Only date/version snapshot suffixes (e.g. -2024-11-20, -20241022, -001, -latest, -v1:0)
// inherit the base model's default price. Variant suffixes (-pro, -distill-*, -audio-preview,
// -tts, -realtime-preview, -mini, -nano) are intentionally excluded.
const SNAPSHOT_DASH_SUFFIX_RE = /^(?:\d{3,4}(?:-?\d{2}){0,2}|latest|v\d+(?:\.\d+)?(?::\d+)?)$/
const SNAPSHOT_AT_SUFFIX_RE = /^\d{6,8}$/

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

const finiteRate = (value) => {
  const num = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN
  return Number.isFinite(num) && num >= 0 && num <= 100_000 ? num : null
}

function isPrivateIpv4(host) {
  const parts = host.split('.')
  if (parts.length !== 4) return false
  const nums = parts.map(p => (/^\d{1,3}$/.test(p) ? Number(p) : -1))
  if (nums.some(n => n < 0 || n > 255)) return false
  const [a, b] = nums
  if (a === 127 || a === 10 || a === 0) return true
  if (a === 192 && b === 168) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  return false
}

function extractIpv4Mapped(host) {
  const hexMatch = /^(?:(?:0{1,4}:){5}|::)ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(host)
  if (hexMatch) {
    const hi = parseInt(hexMatch[1], 16)
    const lo = parseInt(hexMatch[2], 16)
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
  }
  const dottedMatch = /^(?:(?:0{1,4}:){5}|::)ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i.exec(host)
  return dottedMatch ? dottedMatch[1] : null
}

export function isLocalBaseUrl(baseUrl) {
  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') return false
  let url
  try { url = new URL(baseUrl) } catch { return false }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true
  if (isPrivateIpv4(host)) return true
  const mappedV4 = extractIpv4Mapped(host)
  if (mappedV4 !== null && isPrivateIpv4(mappedV4)) return true
  if (host === '::1' || host === '0:0:0:0:0:0:0:1' || host === '::' || host === '0:0:0:0:0:0:0:0') return true
  if (/^(?:fc|fd)[0-9a-f]{2}:/i.test(host) || /^fe[89ab][0-9a-f]:/i.test(host)) return true
  return false
}

export function isLocalAgentProvider(provider, meta = {}) {
  if (meta?.isLocalAgent === true) return true
  if (typeof provider !== 'string' || provider.trim() === '') return false
  const clean = provider.trim().toLowerCase()
  const base = clean.includes('@') ? clean.slice(0, clean.indexOf('@')) : clean
  if (base.startsWith('local-') && base !== 'local-llm') return true
  return LOCAL_AGENT_PROVIDERS.has(base)
}

export function isSubscriptionProvider(provider, meta = {}) {
  if (meta?.customRoute === true) return false
  if (meta?.billing === 'subscription' || meta?.billing === 'token-plan') return true
  if (typeof provider !== 'string' || provider.trim() === '') return false
  const clean = provider.trim().toLowerCase()
  const base = clean.includes('@') ? clean.slice(0, clean.indexOf('@')) : clean
  return SUBSCRIPTION_PROVIDERS.has(base)
}

export function isLocalProvider(provider, meta = {}) {
  if (meta?.local === true) return true
  if (meta?.localBaseUrl === true || isLocalBaseUrl(meta?.baseUrl ?? meta?.baseURL)) return true
  if (typeof provider !== 'string' || provider.trim() === '') return false
  const clean = provider.trim().toLowerCase()
  if (LOCAL_PROVIDERS.has(clean)) return true
  for (const token of LOCAL_PROVIDERS) {
    if (clean.startsWith(`${token}:`) || clean.startsWith(`${token}-`) || clean.startsWith(`${token}/`)) return true
  }
  return LOCAL_ENGINE_TOKEN_RE.test(clean)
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

function matchesPattern(candidate, pattern) {
  if (candidate === pattern) return true
  if (candidate.startsWith(`${pattern}-`)) {
    return SNAPSHOT_DASH_SUFFIX_RE.test(candidate.slice(pattern.length + 1))
  }
  if (candidate.startsWith(`${pattern}@`)) {
    return SNAPSHOT_AT_SUFFIX_RE.test(candidate.slice(pattern.length + 1))
  }
  return false
}

export function matchDefaultPricing(modelKey, meta = {}) {
  const normalized = normalizeModelName(modelKey, meta)
  if (normalized === '') return null
  const slash = normalized.lastIndexOf('/')
  const bare = slash >= 0 ? normalized.slice(slash + 1) : normalized
  for (const entry of DEFAULT_MODEL_PRICING) {
    if (entry.id === modelKey) return entry
    for (const pattern of entry.match) {
      if (matchesPattern(normalized, pattern) || (bare !== normalized && matchesPattern(bare, pattern))) {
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
  const customRef = customTable && typeof customTable === 'object' && !Array.isArray(customTable) && Object.hasOwn(customTable, refId)
    ? customTable[refId]
    : null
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
        billing: 'local',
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
        billing: 'api',
        source: 'custom',
        rates,
        referenceModel: null,
        referenceRates: null,
        updatedAt,
      }
    }
  }
  const provider = providerOfKey(key, meta)
  if (isLocalAgentProvider(provider, meta)) {
    return {
      priced: true,
      local: false,
      localAgent: true,
      billing: 'local-agent',
      source: 'local-agent',
      rates: ZERO_RATES,
      referenceModel: null,
      referenceRates: null,
      updatedAt: null,
    }
  }
  if (isSubscriptionProvider(provider, meta)) {
    return {
      priced: true,
      local: false,
      subscription: true,
      billing: 'subscription',
      source: 'subscription',
      rates: ZERO_RATES,
      referenceModel: null,
      referenceRates: null,
      updatedAt: null,
    }
  }
  const hasExplicitOrNamedLocal = meta?.local === true || isLocalProvider(provider, { local: false })
  if (hasExplicitOrNamedLocal) {
    return {
      priced: true,
      local: true,
      billing: 'local',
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
      billing: 'api',
      source: 'default',
      rates: matched.rates,
      referenceModel: null,
      referenceRates: null,
      updatedAt: DEFAULT_PRICING_UPDATED_AT,
    }
  }
  if (meta?.localBaseUrl === true || isLocalBaseUrl(meta?.baseUrl ?? meta?.baseURL)) {
    return {
      priced: true,
      local: true,
      billing: 'local',
      source: 'local',
      rates: ZERO_RATES,
      referenceModel: null,
      referenceRates: null,
      updatedAt: null,
    }
  }
  return {
    priced: false,
    local: false,
    billing: 'api',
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

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const isValidIsoDate = (value) => {
  if (!ISO_DATE_RE.test(value)) return false
  const ms = Date.parse(`${value}T00:00:00Z`)
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value
}

export function normalizeUsagePricingEntry(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const local = raw.local === true
  const rawUpdatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt.trim() : ''
  const updatedAt = isValidIsoDate(rawUpdatedAt)
    ? rawUpdatedAt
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
  const normalizedLimit = unit === 'tokens' ? Math.round(limitNum) : Math.round(limitNum * 10000) / 10000
  if (enabled && !(normalizedLimit > 0)) {
    throw new Error('Daily budget limit must be greater than zero when enabled')
  }
  const warnRaw = raw.warnAt === undefined ? DEFAULT_BUDGET_WARN_AT : Number(raw.warnAt)
  const warnAt = Number.isFinite(warnRaw) ? Math.round(warnRaw) : NaN
  if (!Number.isInteger(warnAt) || warnAt < 1 || warnAt > 100) {
    throw new Error('Daily budget warning threshold must be between 1 and 100')
  }
  let timeZone
  if (typeof raw.timeZone === 'string' && raw.timeZone.trim() !== '') {
    const candidate = raw.timeZone.trim()
    if (candidate.length <= 64) {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: candidate })
        timeZone = candidate
      } catch { /* ignore invalid IANA zone */ }
    }
  }
  return {
    enabled,
    unit,
    limit: normalizedLimit,
    warnAt,
    ...(timeZone ? { timeZone } : {}),
  }
}
