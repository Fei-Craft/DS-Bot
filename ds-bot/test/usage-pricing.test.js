import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_MODEL_PRICING,
  isLocalBaseUrl,
  isLocalProvider,
  matchDefaultPricing,
  resolveModelPricing,
  calculateTokenCost,
  formatUsd,
  normalizeUsagePricingEntry,
  mergeUsagePricing,
  normalizeUsageBudget,
} from '../src/shared/usage-pricing.js'
import { RANGES, summarize } from '../src/shared/usage-data.js'

test('isLocalProvider identifies local providers and rejects cloud providers', () => {
  assert.equal(isLocalProvider('ollama'), true)
  assert.equal(isLocalProvider('lmstudio'), true)
  assert.equal(isLocalProvider('vllm'), true)
  assert.equal(isLocalProvider('llama.cpp'), true)
  assert.equal(isLocalProvider('ollama:local'), true)
  assert.equal(isLocalProvider('anthropic'), false)
  assert.equal(isLocalProvider('openai'), false)
  assert.equal(isLocalProvider('deepseek'), false)
  assert.equal(isLocalProvider(''), false)
})

test('matchDefaultPricing matches exact, versioned, and provider-prefixed model names', () => {
  const sonnet = DEFAULT_MODEL_PRICING.find(entry => entry.id === 'anthropic/claude-3.7-sonnet')
  assert.ok(sonnet)

  const exact = matchDefaultPricing('claude-sonnet-4')
  assert.ok(exact)
  assert.equal(exact.rates.input, sonnet.rates.input)

  const versioned = matchDefaultPricing('claude-sonnet-4-20250514')
  assert.ok(versioned)
  assert.equal(versioned.rates.input, sonnet.rates.input)

  const prefixed = matchDefaultPricing('openai/gpt-4o-mini')
  assert.ok(prefixed)
  assert.equal(prefixed.id, 'openai/gpt-4o-mini')

  assert.equal(matchDefaultPricing('totally-custom-model-v99'), null)
})

test('resolveModelPricing distinguishes default, overridden, local, and explicitly unpriced models', () => {
  const priced = resolveModelPricing('anthropic/claude-sonnet-4', {})
  assert.equal(priced.local, false)
  assert.equal(priced.priced, true)
  assert.equal(priced.source, 'default')
  assert.equal(priced.rates.input, 3)

  // Unknown cloud model MUST be marked unpriced rather than silently $0.00
  const unpriced = resolveModelPricing('acme/acme-secret-1', {})
  assert.equal(unpriced.local, false)
  assert.equal(unpriced.priced, false)
  assert.equal(unpriced.source, 'unpriced')
  assert.equal(unpriced.rates, null)

  // Local provider defaults to local=true and priced=true ($0 cloud)
  const local = resolveModelPricing('ollama/qwen3:32b', {})
  assert.equal(local.local, true)
  assert.equal(local.priced, true)
  assert.equal(local.referenceModel, null)

  // Local provider with referenceModel resolves reference rates for avoided cost
  const localWithRef = resolveModelPricing('ollama/qwen3:32b', {
    'ollama/qwen3:32b': { local: true, referenceModel: 'anthropic/claude-3.7-sonnet' },
  })
  assert.equal(localWithRef.local, true)
  assert.equal(localWithRef.referenceModel, 'anthropic/claude-3.7-sonnet')
  assert.equal(localWithRef.referenceRates.input, 3)

  // Custom override on previously unpriced cloud model
  const custom = resolveModelPricing('acme/acme-secret-1', {
    'acme/acme-secret-1': { input: 2.5, output: 10, cacheRead: 0.25 },
  })
  assert.equal(custom.priced, true)
  assert.equal(custom.source, 'custom')
  assert.equal(custom.rates.input, 2.5)
  assert.equal(custom.rates.output, 10)
})

test('calculateTokenCost computes cloud spend, local avoided cost, and unpriced state accurately', () => {
  // 1M input ($3), 1M cacheRead ($0.30), 1M output ($15) => $18.30
  const cloudPricing = resolveModelPricing('anthropic/claude-sonnet-4', {})
  const cloud = calculateTokenCost(
    { input: 1_000_000, cacheRead: 1_000_000, output: 1_000_000 },
    cloudPricing,
  )
  assert.equal(cloud.local, false)
  assert.equal(cloud.priced, true)
  assert.ok(Math.abs(cloud.cost - 18.3) < 1e-9)
  assert.equal(cloud.avoidedCost, 0)

  // Local model with referenceModel computes avoidedCost and 0 cloud cost
  const localPricing = resolveModelPricing('ollama/qwen3:32b', {
    'ollama/qwen3:32b': { local: true, referenceModel: 'anthropic/claude-3.7-sonnet' },
  })
  const local = calculateTokenCost(
    { input: 500_000, cacheRead: 0, output: 100_000 },
    localPricing,
  )
  assert.equal(local.local, true)
  assert.equal(local.priced, true)
  assert.equal(local.cost, 0)
  // 0.5 * 3 + 0.1 * 15 = 1.5 + 1.5 = 3.0
  assert.ok(Math.abs(local.avoidedCost - 3.0) < 1e-9)

  // Unpriced cloud model returns priced=false and cost=null
  const unpricedPricing = resolveModelPricing('custom-cloud/mystery-model', {})
  const unpriced = calculateTokenCost(
    { input: 200_000, cacheRead: 0, output: 50_000 },
    unpricedPricing,
  )
  assert.equal(unpriced.priced, false)
  assert.equal(unpriced.cost, null)
})

test('formatUsd formats sub-cent, normal, and compact amounts cleanly', () => {
  assert.equal(formatUsd(0), '$0.00')
  assert.equal(formatUsd(0.0042), '$0.0042')
  assert.equal(formatUsd(1.423), '$1.42')
  assert.equal(formatUsd(124.5), '$124.50')
  assert.equal(formatUsd(1234.5, { compact: true }), '$1.2K')
  assert.equal(formatUsd(0.002, { compact: true }), '<$0.01')
})

test('normalizeUsagePricingEntry, mergeUsagePricing, and normalizeUsageBudget validate inputs', () => {
  assert.equal(normalizeUsagePricingEntry({ input: -1 }), null)
  const norm = normalizeUsagePricingEntry({ input: 2.5, output: 10, local: false })
  assert.equal(norm.input, 2.5)
  assert.equal(norm.output, 10)
  assert.equal(norm.cacheRead, 0)
  assert.equal(norm.cacheWrite, 2.5)

  const merged = mergeUsagePricing(
    { 'a/m1': { input: 1, output: 2, cacheRead: 0, cacheWrite: 1 } },
    { 'a/m1': null, 'b/m2': { local: true, referenceModel: 'openai/gpt-4o' } },
  )
  assert.equal(merged['a/m1'], undefined)
  assert.equal(merged['b/m2'].local, true)
  assert.equal(merged['b/m2'].referenceModel, 'openai/gpt-4o')

  assert.deepEqual(normalizeUsageBudget({ enabled: true, unit: 'usd', limit: 5, warnAt: 85 }), {
    enabled: true,
    unit: 'usd',
    limit: 5,
    warnAt: 85,
  })
  assert.throws(() => normalizeUsageBudget({ enabled: true, unit: 'usd', limit: -1, warnAt: 80 }))
  assert.throws(() => normalizeUsageBudget({ enabled: true, unit: 'usd', limit: 5, warnAt: 120 }))
})

test('summarize computes cost mode totals, local avoided savings, and unpriced models without altering default token shape', () => {
  const view = {
    timeZone: 'UTC',
    now: '2026-04-18 12',
    models: [
      { key: 'anthropic/claude-sonnet-4', provider: 'anthropic', model: 'claude-sonnet-4', name: 'Claude Sonnet 4' },
      { key: 'ollama/qwen3:32b', provider: 'ollama', model: 'qwen3:32b', name: 'Qwen3 32B' },
      { key: 'acme/unpriced-model', provider: 'acme', model: 'unpriced-model', name: 'Unpriced' },
    ],
    // [hour, owner, model, kind, input, cacheRead, cacheWrite, output, calls]
    rows: [
      ['2026-04-18 11', 0, 0, 0, 500_000, 0, 0, 50_000, 1],
      ['2026-04-18 12', 0, 0, 0, 500_000, 0, 0, 50_000, 1],
      ['2026-04-18 12', 0, 1, 0, 1_000_000, 0, 0, 100_000, 2],
      ['2026-04-18 12', 0, 2, 0, 100_000, 0, 0, 20_000, 1],
    ],
  }
  const pricing = {
    'ollama/qwen3:32b': { local: true, referenceModel: 'anthropic/claude-3.7-sonnet' },
  }
  const dayRange = RANGES.find(item => item.id === '24h')
  const summary = summarize(
    view,
    dayRange,
    undefined,
    row => `m${row[2]}`,
    { pricing, metric: 'cost' },
  )
  // Claude Sonnet 4: 1M * $3 + 0.1M * $15 = $4.50
  assert.ok(Math.abs(summary.total.cost - 4.5) < 1e-9)
  // Ollama qwen3:32b referencing Claude 3.7 Sonnet: $4.50 avoided
  assert.ok(Math.abs(summary.total.avoidedCost - 4.5) < 1e-9)
  assert.equal(summary.unpricedModels.size, 1)
  assert.ok(summary.unpricedModels.has(2))
  assert.equal(summary.total.localTokens, 1_100_000)

  // Without options, summarize preserves exact legacy token shape
  const legacy = summarize(view, dayRange, undefined, row => `m${row[2]}`)
  assert.equal(legacy.total.cost, undefined)
  assert.deepEqual(Object.keys(legacy.total).sort(), ['cacheRead', 'calls', 'input', 'output', 'total'])
})

test('matchDefaultPricing never mis-matches distinct model variants via broad prefix matching', () => {
  // o3-pro ($20/$80) must NOT match o3 ($2/$8)
  const o3Pro = matchDefaultPricing('openai/o3-pro')
  assert.ok(o3Pro)
  assert.equal(o3Pro.id, 'openai/o3-pro')
  assert.equal(o3Pro.rates.input, 20)
  assert.equal(o3Pro.rates.output, 80)

  // Distilled / third-party / specialized audio & tts variants must NOT inherit base chat prices
  assert.equal(matchDefaultPricing('together/deepseek-r1-distill-llama-70b'), null)
  assert.equal(matchDefaultPricing('openai/gpt-4o-audio-preview'), null)
  assert.equal(matchDefaultPricing('openai/gpt-4o-mini-tts'), null)
  assert.equal(matchDefaultPricing('openai/gpt-4o-realtime-preview'), null)

  // Explicit date snapshots still match their base model
  const datedGpt4o = matchDefaultPricing('openai/gpt-4o-2024-11-20')
  assert.ok(datedGpt4o)
  assert.equal(datedGpt4o.id, 'openai/gpt-4o')
})

test('resolveModelPricing exempts local agent CLIs, subscription plans, and custom LAN/loopback endpoints from cloud spend', () => {
  const cli = resolveModelPricing('local-claude-code/claude-sonnet-4', {})
  assert.equal(cli.local, false)
  assert.equal(cli.localAgent, true)
  assert.equal(cli.billing, 'local-agent')
  assert.equal(cli.source, 'local-agent')
  const cliCalc = calculateTokenCost({ input: 1_000_000, output: 100_000 }, cli)
  assert.equal(cliCalc.cost, 0)
  assert.equal(cliCalc.local, false)

  const codex = resolveModelPricing('codex/gpt-5', {})
  assert.equal(codex.local, false)
  assert.equal(codex.localAgent, true)
  assert.equal(codex.source, 'local-agent')

  const chatgptPlan = resolveModelPricing('openai-chatgpt/gpt-4o', {})
  assert.equal(chatgptPlan.subscription, true)
  assert.equal(chatgptPlan.source, 'subscription')
  assert.equal(calculateTokenCost({ input: 1_000_000, output: 100_000 }, chatgptPlan).cost, 0)

  const codexPlan = resolveModelPricing('openai-codex/gpt-5', {})
  assert.equal(codexPlan.subscription, true)
  assert.equal(codexPlan.source, 'subscription')
  assert.equal(calculateTokenCost({ input: 1_000_000, output: 100_000 }, codexPlan).cost, 0)

  const xaiPlan = resolveModelPricing('xai-plan/grok-4', {})
  assert.equal(xaiPlan.subscription, true)
  assert.equal(xaiPlan.source, 'subscription')

  // Custom-named local engine providers vs. loopback/private baseURLs (including IPv4-mapped IPv6)
  assert.equal(isLocalProvider('home-ollama'), true)
  assert.equal(isLocalProvider('my-mac', { local: true }), true)
  assert.equal(isLocalProvider('my-mac', { baseURL: 'http://192.168.1.42:11434/v1' }), false)
  assert.equal(isLocalProvider('my-mac', { baseURL: 'http://127.0.0.1:8080/v1' }), false)
  assert.equal(isLocalBaseUrl('http://192.168.1.42:11434/v1'), true)
  assert.equal(isLocalBaseUrl('http://127.0.0.1:8080/v1'), true)
  assert.equal(isLocalBaseUrl('http://[::ffff:127.0.0.1]:8686/v1'), true)
  assert.equal(isLocalBaseUrl('http://[::ffff:192.168.1.5]:11434/v1'), true)
  assert.equal(isLocalBaseUrl('http://[::ffff:8.8.8.8]/v1'), false)
  assert.equal(isLocalBaseUrl('https://api.example.com/v1'), false)

  // Custom gateway on a subscription preset must not be silently billed as $0.00 subscription,
  // even if metadata also carries billing: 'subscription' or 'token-plan'.
  const customSub = resolveModelPricing('stepfun-plan/step-3.5-flash', {}, { customRoute: true })
  assert.notEqual(customSub.source, 'subscription')
  const customSubWithBilling = resolveModelPricing('stepfun-plan/step-3.5-flash', {}, { billing: 'subscription', customRoute: true })
  assert.notEqual(customSubWithBilling.source, 'subscription')
  const customTokenPlanWithBilling = resolveModelPricing('stepfun-plan/step-3.5-flash', {}, { billing: 'token-plan', customRoute: true })
  assert.notEqual(customTokenPlanWithBilling.source, 'subscription')

  // resolveReferenceRates must ignore inherited prototype properties on customTable
  const protoTable = Object.assign(
    Object.create({ 'custom/proto-ref': { input: 99, output: 199 } }),
    { 'ollama/local-proto-check': { local: true, referenceModel: 'custom/proto-ref' } },
  )
  const localWithProtoRef = resolveModelPricing('ollama/local-proto-check', protoTable)
  assert.equal(localWithProtoRef.local, true)
  assert.equal(localWithProtoRef.referenceRates, null)
  const localWithToStringRef = resolveModelPricing('ollama/local-tostring', {
    'ollama/local-tostring': { local: true, referenceModel: 'toString' },
  })
  assert.equal(localWithToStringRef.referenceRates, null)

  // Unknown provider ID with loopback/private baseURL calling an unlisted model must stay unpriced
  // (not silently $0 local) unless explicitly marked local or matching a local engine name.
  const customProxyUnlisted = resolveModelPricing('litellm/claude-opus-4-6', {}, { baseURL: 'http://127.0.0.1:4000/v1' })
  assert.equal(customProxyUnlisted.priced, false)
  assert.equal(customProxyUnlisted.local, false)
  assert.equal(customProxyUnlisted.source, 'unpriced')

  const lanUnmarked = resolveModelPricing('my-mac/qwen3-32b', {}, { baseURL: 'http://192.168.1.42:11434/v1' })
  assert.equal(lanUnmarked.priced, false)
  assert.equal(lanUnmarked.local, false)
  assert.equal(lanUnmarked.source, 'unpriced')

  const lanExplicitLocal = resolveModelPricing('my-mac/qwen3-32b', { 'my-mac/qwen3-32b': { local: true } }, { baseURL: 'http://192.168.1.42:11434/v1' })
  assert.equal(lanExplicitLocal.priced, true)
  assert.equal(lanExplicitLocal.local, true)
  assert.equal(lanExplicitLocal.source, 'custom')

  // Loopback/private proxy calling a known default cloud model keeps cloud list pricing.
  const loopbackCloudProxy = resolveModelPricing('litellm/gpt-4o', {}, { baseURL: 'http://127.0.0.1:4000/v1' })
  assert.equal(loopbackCloudProxy.local, false)
  assert.equal(loopbackCloudProxy.source, 'default')
  assert.equal(loopbackCloudProxy.rates.input, 2.5)

  // Budget timezone validation & tiny-limit rounding rejection
  const budgetWithTz = normalizeUsageBudget({ enabled: true, unit: 'usd', limit: 10, warnAt: 80, timeZone: 'Asia/Shanghai' })
  assert.equal(budgetWithTz.timeZone, 'Asia/Shanghai')
  const budgetBadTz = normalizeUsageBudget({ enabled: true, unit: 'usd', limit: 10, warnAt: 80, timeZone: 'Not/A_Zone' })
  assert.equal(budgetBadTz.timeZone, undefined)
  assert.throws(() => normalizeUsageBudget({ enabled: true, unit: 'usd', limit: 0.00001, warnAt: 80 }), /greater than zero/)
  assert.throws(() => normalizeUsageBudget({ enabled: true, unit: 'tokens', limit: 0.1, warnAt: 80 }), /greater than zero/)
})

test('matchDefaultPricing separates Claude Haiku 4.5 / 4 from Claude 3.5 Haiku', () => {
  const haiku45 = matchDefaultPricing('anthropic/claude-haiku-4-5')
  assert.ok(haiku45)
  assert.equal(haiku45.id, 'anthropic/claude-haiku-4.5')
  assert.deepEqual(haiku45.rates, { input: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 5 })

  const haiku45Dated = matchDefaultPricing('anthropic/claude-haiku-4-5-20251001')
  assert.ok(haiku45Dated)
  assert.equal(haiku45Dated.id, 'anthropic/claude-haiku-4.5')

  const haiku4 = matchDefaultPricing('anthropic/claude-haiku-4')
  assert.ok(haiku4)
  assert.equal(haiku4.id, 'anthropic/claude-haiku-4.5')

  const haiku35 = matchDefaultPricing('anthropic/claude-3-5-haiku')
  assert.ok(haiku35)
  assert.equal(haiku35.id, 'anthropic/claude-3.5-haiku')
  assert.deepEqual(haiku35.rates, { input: 0.8, cacheRead: 0.08, cacheWrite: 1, output: 4 })

  const cost45 = calculateTokenCost({ input: 1_000_000, output: 1_000_000 }, resolveModelPricing('anthropic/claude-haiku-4-5', {}))
  const cost35 = calculateTokenCost({ input: 1_000_000, output: 1_000_000 }, resolveModelPricing('anthropic/claude-3-5-haiku', {}))
  assert.equal(cost45.cost, 6)
  assert.equal(cost35.cost, 4.8)
})

test('normalizeUsagePricingEntry validates updatedAt as a YYYY-MM-DD ISO calendar date', () => {
  const today = new Date().toISOString().slice(0, 10)
  const valid = normalizeUsagePricingEntry({ input: 1, output: 2, updatedAt: '2026-08-15' })
  assert.equal(valid.updatedAt, '2026-08-15')

  for (const bad of ['zzz', '2026/08/15', '2026-02-31', '9999-99-99', '']) {
    const cleaned = normalizeUsagePricingEntry({ input: 1, output: 2, updatedAt: bad })
    assert.equal(cleaned.updatedAt, today, `invalid updatedAt "${bad}" should fall back to today`)
  }
})
