import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ENGINES } from '../src/host/local-agents/engines.js'
import { DEFAULT_COOLDOWN_MS, QuotaFailoverPool, parseQuotaCooldownMs, quotaViewProvesHealthy } from '../src/host/local-agents/failover.js'
import { install as installLocalAgents } from '../src/host/local-agents/index.js'
import { QUOTA_TTL_MS, QuotaProbes, parseClaudeRateLimitEvent, parseClaudeUsageResponse, parseCodexRateLimits } from '../src/host/local-agents/quota.js'

const ROUTE = 'local-codex-cli'
const BASE_NOW_MS = Date.parse('2026-12-12T06:00:00.000Z')
const FUTURE_RESET_EPOCH_S = Math.floor((BASE_NOW_MS + 3 * 3_600_000) / 1_000)

function codexPayload({
  usedPercent = 100,
  resetsAtSec = FUTURE_RESET_EPOCH_S,
  secondary = null,
  planType = 'plus',
  credits,
  spendControlReached,
} = {}) {
  const snapshot = {
    limitId: 'codex',
    planType,
    primary: { usedPercent, windowDurationMins: 300, resetsAt: resetsAtSec },
    secondary,
    ...(credits !== undefined ? { credits } : {}),
    ...(spendControlReached !== undefined ? { spendControlReached } : {}),
  }
  return {
    rateLimits: snapshot,
    rateLimitsByLimitId: { codex: snapshot },
  }
}

test('positive Codex credits prevent passive quota-meter cooldown without leaking raw balance', async () => {
  let clock = BASE_NOW_MS
  const probes = new QuotaProbes(() => clock)
  const pool = new QuotaFailoverPool({ now: () => clock })

  const stringPayload = codexPayload({
    credits: { hasCredits: true, unlimited: false, balance: '12.50' },
    spendControlReached: false,
  })
  const parsed = parseCodexRateLimits(stringPayload, { source: 'rpc' })
  assert.equal(parsed.status, 'ok')
  assert.equal(parsed.creditsAvailable, true)
  assert.equal(Object.hasOwn(parsed, 'credits'), false)
  assert.equal(Object.hasOwn(parsed, 'balance'), false)

  const view = await probes.read(ROUTE, { probe: async () => parsed })
  assert.equal(view.status, 'ok')
  assert.equal(view.creditsAvailable, true)
  assert.equal(Object.hasOwn(view, 'credits'), false)
  assert.equal(Object.hasOwn(view, 'balance'), false)
  assert.equal(JSON.stringify(view).includes('12.50'), false)

  assert.equal(pool.cooldownOf(ROUTE, { quotaView: view }), null)
  const decision = pool.selectRoute(ROUTE, {
    candidates: [ROUTE],
    signInState: () => true,
    peekQuota: () => probes.peek(ROUTE),
  })
  assert.equal(decision.route, ROUTE)
  assert.equal(decision.allExhausted, false)
  assert.equal(decision.switched, false)

  // Numeric positive balance is accepted identically without exposing raw balance.
  const numericParsed = parseCodexRateLimits(
    codexPayload({
      credits: { hasCredits: true, unlimited: false, balance: 12.5 },
      spendControlReached: false,
    }),
    { source: 'rpc' },
  )
  assert.equal(numericParsed.creditsAvailable, true)
  assert.equal(JSON.stringify(numericParsed).includes('12.5'), false)
})

test('unlimited Codex credits bypass passive quota cooldown even when balance is null or zero', async () => {
  let clock = BASE_NOW_MS
  const probes = new QuotaProbes(() => clock)
  const pool = new QuotaFailoverPool({ now: () => clock })

  for (const balance of [null, '0']) {
    const parsed = parseCodexRateLimits(
      codexPayload({
        credits: { hasCredits: true, unlimited: true, balance },
        spendControlReached: false,
      }),
      { source: 'rpc' },
    )
    assert.equal(parsed.creditsAvailable, true)
    const view = await probes.read(ROUTE, { refresh: true, probe: async () => parsed })
    assert.equal(view.creditsAvailable, true)
    assert.equal(pool.cooldownOf(ROUTE, { quotaView: view }), null)
    const decision = pool.selectRoute(ROUTE, {
      candidates: [ROUTE],
      signInState: () => true,
      peekQuota: () => probes.peek(ROUTE),
    })
    assert.equal(decision.route, ROUTE)
    assert.equal(decision.allExhausted, false)
    clock += 1_000
  }
})

test('unavailable, depleted, invalid, or spend-capped credits keep passive cooldown, while absent credits omit the field', async () => {
  let clock = BASE_NOW_MS
  const probes = new QuotaProbes(() => clock)
  const pool = new QuotaFailoverPool({ now: () => clock })

  const blockedPayloads = [
    codexPayload({ spendControlReached: false }),
    codexPayload({ credits: 'invalid' }),
    codexPayload({ credits: { hasCredits: false, unlimited: false, balance: '12.50' }, spendControlReached: false }),
    codexPayload({ credits: { hasCredits: true, unlimited: false, balance: '0' }, spendControlReached: false }),
    codexPayload({ credits: { hasCredits: true, unlimited: false, balance: 0 }, spendControlReached: false }),
    codexPayload({ credits: { hasCredits: true, unlimited: false, balance: '-1' }, spendControlReached: false }),
    codexPayload({ credits: { hasCredits: true, unlimited: false, balance: '' }, spendControlReached: false }),
    codexPayload({ credits: { hasCredits: true, unlimited: false, balance: null }, spendControlReached: false }),
    codexPayload({ credits: { hasCredits: true, unlimited: false, balance: 'invalid' }, spendControlReached: false }),
    codexPayload({ credits: { hasCredits: true, unlimited: false, balance: 'NaN' }, spendControlReached: false }),
    codexPayload({ credits: { hasCredits: true, unlimited: false, balance: 'Infinity' }, spendControlReached: false }),
    codexPayload({ credits: null, spendControlReached: false }),
    codexPayload({ credits: { hasCredits: true, unlimited: true, balance: '12.50' }, spendControlReached: true }),
    codexPayload({ credits: { hasCredits: true, unlimited: true, balance: '12.50', spendControlReached: true } }),
  ]

  for (const payload of blockedPayloads) {
    const parsed = parseCodexRateLimits(payload, { source: 'rpc' })
    assert.equal(parsed.creditsAvailable, false)
    const view = await probes.read(ROUTE, { refresh: true, probe: async () => parsed })
    assert.equal(view.creditsAvailable, false)
    const cooldown = pool.cooldownOf(ROUTE, { quotaView: view })
    assert.equal(cooldown?.reason, 'quota-meter-exhausted')
    assert.equal(cooldown?.source, 'quota-probe')
    const decision = pool.selectRoute(ROUTE, {
      candidates: [ROUTE],
      signInState: () => true,
      peekQuota: () => probes.peek(ROUTE),
    })
    assert.equal(decision.route, null)
    assert.equal(decision.allExhausted, true)
    clock += 1_000
  }

  // Legacy Codex snapshots without credits or spendControlReached omit creditsAvailable.
  const legacyParsed = parseCodexRateLimits(codexPayload(), { source: 'rpc' })
  assert.equal(Object.hasOwn(legacyParsed, 'creditsAvailable'), false)
  const legacyView = await probes.read(ROUTE, { refresh: true, probe: async () => legacyParsed })
  assert.equal(Object.hasOwn(legacyView, 'creditsAvailable'), false)
  assert.equal(pool.cooldownOf(ROUTE, { quotaView: legacyView })?.reason, 'quota-meter-exhausted')
})

test('live Codex account/rateLimits/updated and ingestLive propagate creditsAvailable and downgrade immediately when depleted or capped', async (t) => {
  let clock = BASE_NOW_MS
  const probes = new QuotaProbes(() => clock)
  const pool = new QuotaFailoverPool({ now: () => clock })

  // 1. QuotaProbes read -> stale fallback -> ingestLive downgrade -> recovery -> zero-balance downgrade.
  const active = parseCodexRateLimits(
    codexPayload({ credits: { hasCredits: true, unlimited: false, balance: '12.50' }, spendControlReached: false }),
    { source: 'rpc' },
  )
  const initialView = await probes.read(ROUTE, { probe: async () => active })
  assert.equal(initialView.creditsAvailable, true)
  assert.equal(pool.cooldownOf(ROUTE, { quotaView: initialView }), null)

  clock += 1_000
  const staleView = await probes.read(ROUTE, { refresh: true, probe: async () => ({ status: 'error', error: 'probe-failed' }) })
  assert.equal(staleView.stale, true)
  assert.equal(staleView.creditsAvailable, true)

  clock += 1_000
  const capped = parseCodexRateLimits(
    codexPayload({ credits: { hasCredits: true, unlimited: false, balance: '12.50' }, spendControlReached: true }),
    { source: 'live', ignoreNonMain: true },
  )
  const cappedView = probes.ingestLive(ROUTE, capped.groups[0].windows, {
    planType: capped.planType ?? null,
    creditsAvailable: capped.creditsAvailable,
  })
  assert.equal(cappedView.creditsAvailable, false)
  assert.equal(pool.cooldownOf(ROUTE, { quotaView: cappedView })?.reason, 'quota-meter-exhausted')

  clock += 1_000
  const restoredView = probes.ingestLive(ROUTE, active.groups[0].windows, {
    planType: active.planType ?? null,
    creditsAvailable: active.creditsAvailable,
  })
  assert.equal(restoredView.creditsAvailable, true)
  assert.equal(pool.cooldownOf(ROUTE, { quotaView: restoredView }), null)

  clock += 1_000
  const depleted = parseCodexRateLimits(
    codexPayload({ credits: { hasCredits: true, unlimited: false, balance: '0' }, spendControlReached: false }),
    { source: 'live', ignoreNonMain: true },
  )
  const depletedView = probes.ingestLive(ROUTE, depleted.groups[0].windows, {
    planType: depleted.planType ?? null,
    creditsAvailable: depleted.creditsAvailable,
  })
  assert.equal(depletedView.creditsAvailable, false)
  assert.equal(pool.cooldownOf(ROUTE, { quotaView: depletedView })?.reason, 'quota-meter-exhausted')

  // 2. End-to-end through installLocalAgents() -> CodexEngine.onNotice('account/rateLimits/updated') -> index.js onQuotaUpdate.
  const home = mkdtempSync(join(tmpdir(), 'dsbot-codex-credits-'))
  const effects = []
  let registeredAdapter
  const rt = {
    home,
    ctx: {
      get: name => (name === 'llm'
        ? {
            listProviders: () => [],
            registerAdapter: (_routes, adapter) => {
              registeredAdapter = adapter
              return Object.assign(() => {}, { replace: () => {} })
            },
          }
        : undefined),
      effect: fn => effects.push(fn()),
    },
    state: {
      bots: {},
      localAgents: { custom: [], profiles: [], retiredProfiles: [], sessions: {}, windows: {} },
    },
    teamTools: [],
    save: async () => {},
    load: async () => {},
    warn() {},
    releaseKickoff: async () => {},
  }
  t.after(async () => {
    for (const dispose of effects) await dispose?.()
    rmSync(home, { recursive: true, force: true })
  })

  installLocalAgents(rt, {
    findExecutable: cmd => (cmd === 'codex' ? '/usr/local/bin/codex' : undefined),
    probeVersion: async () => ({ ok: true, version: 'codex-cli 0.120.0' }),
    probeSignIn: async () => true,
    refreshSearchDirs: async () => {},
    now: () => clock,
  })

  await rt.localAgentsEndpoint('local-agents', {})
  assert.ok(registeredAdapter !== undefined, 'local-agents adapter should be registered')
  const engine = registeredAdapter.deps.spawnEngine('codex', ROUTE, ENGINES[ROUTE])

  // Live update with active credits allows route selection and clears passive cooldown in Settings view.
  engine.onNotice(
    'account/rateLimits/updated',
    codexPayload({ credits: { hasCredits: true, unlimited: false, balance: '12.50' }, spendControlReached: false }),
  )
  const afterLiveActive = await rt.localAgentsEndpoint('local-agents', {})
  const activeEntry = afterLiveActive.detected.find(entry => entry.route === ROUTE)
  assert.equal(activeEntry?.quota?.creditsAvailable, true)
  assert.equal(activeEntry?.cooldown, null)
  const liveDecision = registeredAdapter.deps.resolveQuotaRoute(ROUTE)
  assert.equal(liveDecision.route, ROUTE)
  assert.equal(liveDecision.allExhausted, false)

  // Subsequent live update with spendControlReached: true immediately revokes exemption.
  clock += 1_000
  engine.onNotice(
    'account/rateLimits/updated',
    codexPayload({ credits: { hasCredits: true, unlimited: false, balance: '12.50' }, spendControlReached: true }),
  )
  const afterLiveCapped = await rt.localAgentsEndpoint('local-agents', {})
  const cappedEntry = afterLiveCapped.detected.find(entry => entry.route === ROUTE)
  assert.equal(cappedEntry?.quota?.creditsAvailable, false)
  assert.equal(cappedEntry?.cooldown?.coolingDown, true)
  const cappedDecision = registeredAdapter.deps.resolveQuotaRoute(ROUTE)
  assert.equal(cappedDecision.route, null)
  assert.equal(cappedDecision.allExhausted, true)
})

test('explicit runtime cooldown is never cleared by a depleted snapshot with creditsAvailable: true', async () => {
  let clock = BASE_NOW_MS
  const probes = new QuotaProbes(() => clock)
  const pool = new QuotaFailoverPool({ now: () => clock })

  const exhausted = pool.markExhausted(ROUTE, {
    error: { message: 'Usage limit reached. Resets in 30 minutes.' },
  })
  assert.equal(exhausted?.source, 'runtime')

  clock += 5_000
  const parsed = parseCodexRateLimits(
    codexPayload({ credits: { hasCredits: true, unlimited: false, balance: '12.50' }, spendControlReached: false }),
    { source: 'rpc' },
  )
  const view = await probes.read(ROUTE, { probe: async () => parsed })
  assert.equal(view.creditsAvailable, true)

  assert.equal(quotaViewProvesHealthy(view, exhausted.exhaustedAt), false)
  assert.equal(pool.observeQuota(ROUTE, view), false)

  const activeCooldown = pool.cooldownOf(ROUTE, { quotaView: view })
  assert.equal(activeCooldown?.source, 'runtime')
  assert.equal(activeCooldown?.cooldownUntil, exhausted.cooldownUntil)

  const decision = pool.selectRoute(ROUTE, {
    candidates: [ROUTE],
    signInState: () => true,
    peekQuota: () => probes.peek(ROUTE),
  })
  assert.equal(decision.route, null)
  assert.equal(decision.allExhausted, true)
})

test('transient 429 without explicit reset falls back to 5m backoff when creditsAvailable or stale, while explicit reset and post-depletion passive cooldown still hold', async () => {
  let clock = BASE_NOW_MS
  const probes = new QuotaProbes(() => clock)
  const pool = new QuotaFailoverPool({ now: () => clock })
  const weeklyResetEpochS = Math.floor((BASE_NOW_MS + 7 * 24 * 3_600_000) / 1_000)

  const weeklyPayload = {
    rateLimits: {
      limitId: 'codex',
      planType: 'plus',
      primary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: weeklyResetEpochS },
      secondary: null,
      credits: { hasCredits: true, unlimited: false, balance: '15.00' },
      spendControlReached: false,
    },
  }
  const activeView = await probes.read(ROUTE, { probe: async () => parseCodexRateLimits(weeklyPayload, { source: 'rpc' }) })
  assert.equal(activeView.creditsAvailable, true)

  // 1. Transient 429 without explicit duration must NOT borrow the bypassed 7-day subscription resetAt.
  const parsedTransient = parseQuotaCooldownMs({ message: 'Rate limit reached' }, { now: clock, quotaView: activeView })
  assert.equal(parsedTransient.cooldownMs, DEFAULT_COOLDOWN_MS)
  assert.equal(parsedTransient.resetsAtKnown, false)

  const runtimeEntry = pool.markExhausted(ROUTE, { error: { message: 'Too many tokens per minute' }, quotaView: activeView })
  assert.equal(runtimeEntry?.source, 'runtime')
  assert.equal(runtimeEntry?.resetsAtKnown, false)
  assert.equal(runtimeEntry?.cooldownUntil, clock + DEFAULT_COOLDOWN_MS)

  // 2. Stale quota snapshot must also fall back to 5m backoff even when creditsAvailable is false.
  const staleDepletedView = { ...activeView, creditsAvailable: false, stale: true, staleError: 'probe-failed' }
  const parsedStale = parseQuotaCooldownMs({ message: 'Rate limit reached' }, { now: clock, quotaView: staleDepletedView })
  assert.equal(parsedStale.cooldownMs, DEFAULT_COOLDOWN_MS)
  assert.equal(parsedStale.resetsAtKnown, false)

  // 3. Explicit duration in error text still wins over fallback.
  const parsedExplicit = parseQuotaCooldownMs({ message: 'Rate limit reached, try again in 12 minutes' }, { now: clock, quotaView: activeView })
  assert.equal(parsedExplicit.cooldownMs, 12 * 60_000)
  assert.equal(parsedExplicit.resetsAtKnown, true)

  // 4. Once credits are actually depleted and the 5m runtime cooldown expires, cooldownOf() seamlessly
  //    falls through to passiveQuotaCooldown() for the remaining 7-day subscription window.
  clock += 1_000
  const depletedView = await probes.read(ROUTE, {
    refresh: true,
    probe: async () => parseCodexRateLimits({
      rateLimits: {
        ...weeklyPayload.rateLimits,
        credits: { hasCredits: true, unlimited: false, balance: '0' },
      },
    }, { source: 'rpc' }),
  })
  assert.equal(depletedView.creditsAvailable, false)

  clock = runtimeEntry.cooldownUntil + 1_000
  const passiveAfterRuntime = pool.cooldownOf(ROUTE, { quotaView: depletedView })
  assert.equal(passiveAfterRuntime?.source, 'quota-probe')
  assert.equal(passiveAfterRuntime?.reason, 'quota-meter-exhausted')
  assert.equal(passiveAfterRuntime?.cooldownUntil, weeklyResetEpochS * 1_000)
})

test('windowless live Codex rateLimits updates propagate creditsAvailable/spendControlReached without losing cached windows or fabricating empty groups', async (t) => {
  let clock = BASE_NOW_MS
  const probes = new QuotaProbes(() => clock)
  const pool = new QuotaFailoverPool({ now: () => clock })

  // 1. Cold cache: empty windows without creditsAvailable returns null; with boolean creditsAvailable keeps groups: [].
  assert.equal(probes.ingestLive(ROUTE, []), null)
  assert.equal(probes.ingestLive(ROUTE, null), null)
  const coldCreditsView = probes.ingestLive(ROUTE, [], { creditsAvailable: true })
  assert.ok(coldCreditsView !== null)
  assert.deepEqual(coldCreditsView.groups, [])
  assert.equal(coldCreditsView.creditsAvailable, true)

  // 2. Warm cache with 100% depleted windows + active credits: windowless live update flips creditsAvailable to false
  //    while preserving existing depleted windows so passive cooldown activates immediately.
  clock += 1_000
  const initialParsed = parseCodexRateLimits(
    codexPayload({ credits: { hasCredits: true, unlimited: false, balance: '10.00' }, spendControlReached: false }),
    { source: 'rpc' },
  )
  const warmView = await probes.read(ROUTE, { refresh: true, probe: async () => initialParsed })
  assert.equal(warmView.creditsAvailable, true)
  assert.equal(pool.cooldownOf(ROUTE, { quotaView: warmView }), null)

  clock += 1_000
  const windowlessDepletedPayload = {
    rateLimits: {
      limitId: 'codex',
      planType: 'plus',
      primary: null,
      secondary: null,
      credits: { hasCredits: true, unlimited: false, balance: '0' },
      spendControlReached: false,
    },
  }
  const parsedWindowless = parseCodexRateLimits(windowlessDepletedPayload, { source: 'live', ignoreNonMain: true })
  assert.equal(parsedWindowless.status, 'ok')
  assert.deepEqual(parsedWindowless.groups, [])
  assert.equal(parsedWindowless.creditsAvailable, false)

  const downgradedView = probes.ingestLive(ROUTE, [], {
    planType: parsedWindowless.planType ?? null,
    creditsAvailable: parsedWindowless.creditsAvailable,
  })
  assert.equal(downgradedView?.creditsAvailable, false)
  assert.equal(downgradedView?.groups?.[0]?.windows?.length, 1)
  assert.equal(pool.cooldownOf(ROUTE, { quotaView: downgradedView })?.reason, 'quota-meter-exhausted')

  // 3. End-to-end through installLocalAgents() onQuotaUpdate with sibling failover profile.
  const home = mkdtempSync(join(tmpdir(), 'dsbot-codex-windowless-'))
  const effects = []
  let registeredAdapter
  const rt = {
    home,
    ctx: {
      get: name => (name === 'llm'
        ? {
            listProviders: () => [],
            registerAdapter: (_routes, adapter) => {
              registeredAdapter = adapter
              return Object.assign(() => {}, { replace: () => {} })
            },
          }
        : undefined),
      effect: fn => effects.push(fn()),
    },
    state: {
      bots: {},
      localAgents: {
        custom: [],
        profiles: [{ id: 'backup', name: 'Backup', baseRoute: ROUTE }],
        retiredProfiles: [],
        sessions: {},
        windows: {},
      },
    },
    teamTools: [],
    save: async () => {},
    load: async () => {},
    warn() {},
    releaseKickoff: async () => {},
  }
  t.after(async () => {
    for (const dispose of effects) await dispose?.()
    rmSync(home, { recursive: true, force: true })
  })

  installLocalAgents(rt, {
    findExecutable: cmd => (cmd === 'codex' ? '/usr/local/bin/codex' : undefined),
    probeVersion: async () => ({ ok: true, version: 'codex-cli 0.120.0' }),
    probeSignIn: async () => true,
    refreshSearchDirs: async () => {},
    now: () => clock,
  })

  await rt.localAgentsEndpoint('local-agents', {})
  const engine = registeredAdapter.deps.spawnEngine('codex', ROUTE, ENGINES[ROUTE])

  // Seed active credits with 100% depleted subscription window on primary route.
  engine.onNotice(
    'account/rateLimits/updated',
    codexPayload({ credits: { hasCredits: true, unlimited: false, balance: '10.00' }, spendControlReached: false }),
  )
  assert.equal(registeredAdapter.deps.resolveQuotaRoute(ROUTE).route, ROUTE)

  // Non-main limitId windowless notice must remain ignored.
  clock += 1_000
  engine.onNotice('account/rateLimits/updated', {
    rateLimits: {
      limitId: 'codex_spark',
      primary: null,
      secondary: null,
      credits: { hasCredits: false, unlimited: false, balance: '0' },
      spendControlReached: true,
    },
  })
  assert.equal(registeredAdapter.deps.resolveQuotaRoute(ROUTE).route, ROUTE)

  // Windowless main-limit spendControlReached/zero-balance notice flips creditsAvailable -> false
  // and immediately fails over to the healthy sibling profile.
  clock += 1_000
  engine.onNotice('account/rateLimits/updated', windowlessDepletedPayload)
  const afterWindowlessDepleted = await rt.localAgentsEndpoint('local-agents', {})
  const primaryEntry = afterWindowlessDepleted.detected.find(entry => entry.route === ROUTE)
  assert.equal(primaryEntry?.quota?.creditsAvailable, false)
  assert.equal(primaryEntry?.quota?.groups?.[0]?.windows?.length, 1)
  assert.equal(primaryEntry?.cooldown?.coolingDown, true)

  const failoverDecision = registeredAdapter.deps.resolveQuotaRoute(ROUTE)
  assert.equal(failoverDecision.route, `${ROUTE}@backup`)
  assert.equal(failoverDecision.switched, true)
  assert.equal(failoverDecision.allExhausted, false)

  // Windowless recovery notice (credits replenished) restores primary route immediately.
  clock += 1_000
  engine.onNotice('account/rateLimits/updated', {
    rateLimits: {
      limitId: 'codex',
      planType: 'plus',
      primary: null,
      secondary: null,
      credits: { hasCredits: true, unlimited: false, balance: '25.00' },
      spendControlReached: false,
    },
  })
  assert.equal(registeredAdapter.deps.resolveQuotaRoute(ROUTE).route, ROUTE)

  // Windowless spendControlReached: true also revokes exemption immediately.
  clock += 1_000
  engine.onNotice('account/rateLimits/updated', {
    rateLimits: {
      limitId: 'codex',
      planType: 'plus',
      primary: null,
      secondary: null,
      credits: { hasCredits: true, unlimited: false, balance: '25.00' },
      spendControlReached: true,
    },
  })
  assert.equal(registeredAdapter.deps.resolveQuotaRoute(ROUTE).route, `${ROUTE}@backup`)
})

test('credits-only windowless live update preserves window fetchedAt and never clears runtime cooldown before fresh positive windows', async () => {
  let clock = BASE_NOW_MS
  const probes = new QuotaProbes(() => clock)
  const pool = new QuotaFailoverPool({ now: () => clock })

  // 1. Seed cached positive remaining window (0.8 remaining) at BASE_NOW_MS.
  const goodParsed = parseCodexRateLimits(
    codexPayload({ usedPercent: 20, credits: { hasCredits: true, unlimited: false, balance: '5.00' }, spendControlReached: false }),
    { source: 'live', ignoreNonMain: true },
  )
  const seedView = probes.ingestLive(ROUTE, goodParsed.groups[0].windows, {
    planType: goodParsed.planType ?? null,
    creditsAvailable: goodParsed.creditsAvailable,
  })
  const initialFetchedAt = seedView.fetchedAt
  assert.equal(initialFetchedAt, BASE_NOW_MS)

  // 2. Real runtime 429 at a later clock -> markExhausted + invalidate(dropLastGood: false) (index.js onQuotaExhausted sequence).
  clock += 10_000
  const exhausted = pool.markExhausted(ROUTE, { error: { message: 'Usage limit reached. Resets in 30 minutes.', status: 429 } })
  probes.invalidate(ROUTE, { dropLastGood: false })
  assert.equal(exhausted.exhaustedAt, clock)

  // 3. Credits-only windowless live notice arrives AFTER exhaustion: credits fresh, windows NOT fresh.
  clock += 5_000
  const windowless = parseCodexRateLimits({
    rateLimits: {
      limitId: 'codex',
      planType: 'plus',
      primary: null,
      secondary: null,
      credits: { hasCredits: true, unlimited: false, balance: '12.50' },
      spendControlReached: false,
    },
  }, { source: 'live', ignoreNonMain: true })
  assert.equal(windowless.status, 'ok')
  assert.deepEqual(windowless.groups, [])
  assert.equal(windowless.creditsAvailable, true)

  const view = probes.ingestLive(ROUTE, [], {
    planType: windowless.planType ?? null,
    creditsAvailable: windowless.creditsAvailable,
  })
  assert.equal(view.creditsAvailable, true)
  assert.equal(view.fetchedAt, initialFetchedAt, 'credits-only update must keep window fetchedAt at prev.fetchedAt')
  assert.equal(quotaViewProvesHealthy(view, exhausted.exhaustedAt), false, 'stale window fetchedAt must not prove post-exhaustion health')
  assert.equal(pool.observeQuota(ROUTE, view), false, 'observeQuota must not clear active runtime cooldown on credits-only notice')
  const cd = pool.cooldownOf(ROUTE, { quotaView: view })
  assert.equal(cd?.source, 'runtime')
  assert.equal(cd?.cooldownUntil, exhausted.cooldownUntil)
  assert.equal(cd?.consecutiveExhaustions, 1, 'exhaustion backoff history must stay intact')

  // Credits alone cannot postpone the window probe after invalidation.
  let attempts = 0
  const probe = () => {
    attempts++
    return { status: 'error', error: 'timeout' }
  }
  const failed = await probes.read(ROUTE, { probe })
  assert.equal(attempts, 1)
  assert.equal(failed.fetchedAt, initialFetchedAt)
  assert.equal(failed.staleError, 'timeout')
  assert.equal(await probes.read(ROUTE, { probe }), failed)
  assert.equal(attempts, 1)

  // 4. A subsequent update carrying actual fresh positive windows DOES clear runtime cooldown.
  clock += 1_000
  const freshWindows = parseCodexRateLimits(
    codexPayload({ usedPercent: 30, credits: { hasCredits: true, unlimited: false, balance: '12.50' }, spendControlReached: false }),
    { source: 'live', ignoreNonMain: true },
  )
  const freshView = probes.ingestLive(ROUTE, freshWindows.groups[0].windows, {
    planType: freshWindows.planType ?? null,
    creditsAvailable: freshWindows.creditsAvailable,
  })
  assert.equal(freshView.fetchedAt, clock)
  assert.equal(pool.observeQuota(ROUTE, freshView), true, 'genuinely fresh positive windows must clear runtime cooldown')
  assert.equal(pool.cooldownOf(ROUTE), null)
})

async function makeCodexHost(t, label, signedIn = true) {
  let clock = BASE_NOW_MS
  const home = mkdtempSync(join(tmpdir(), `dsbot-codex-unblock-${label}-`))
  const effects = []
  let registeredAdapter
  const rt = {
    home,
    ctx: {
      get: name => (name === 'llm'
        ? {
            listProviders: () => [],
            registerAdapter: (_routes, adapter) => {
              registeredAdapter = adapter
              return Object.assign(() => {}, { replace: () => {} })
            },
          }
        : undefined),
      effect: fn => effects.push(fn()),
    },
    state: {
      bots: {
        b1: { id: 'b1', name: 'Writer', model: ROUTE, blocked: { code: 'LOCAL_AGENT_QUOTA', provider: ROUTE } },
      },
      localAgents: { custom: [], profiles: [], retiredProfiles: [], sessions: {}, windows: {} },
    },
    teamTools: [],
    save: async () => {},
    load: async () => {},
    warn() {},
    releaseKickoff: async () => {},
  }
  installLocalAgents(rt, {
    findExecutable: cmd => (cmd === 'codex' ? '/usr/local/bin/codex' : undefined),
    probeVersion: async () => ({ ok: true, version: 'codex-cli 0.120.0' }),
    probeSignIn: async () => signedIn,
    refreshSearchDirs: async () => {},
    now: () => clock,
  })
  t.after(async () => {
    for (const dispose of effects) await dispose?.()
    rmSync(home, { recursive: true, force: true })
  })
  await rt.localAgentsEndpoint('local-agents', {})
  const engine = registeredAdapter.deps.spawnEngine('codex', ROUTE, ENGINES[ROUTE])
  return { rt, engine, adapter: registeredAdapter, advance: ms => { clock += ms } }
}

test('creditsAvailable: true lifts stale LOCAL_AGENT_QUOTA bot.blocked via live and readRouteQuota only when no runtime cooldown is active', async (t) => {
  // A. Live onQuotaUpdate windowless creditsAvailable:true with 100% window and no runtime cooldown lifts bot.blocked.
  const liveCase = await makeCodexHost(t, 'live')
  liveCase.engine.onNotice('account/rateLimits/updated', codexPayload({
    usedPercent: 100,
    credits: { hasCredits: false, unlimited: false, balance: '0' },
    spendControlReached: true,
  }))
  assert.equal(liveCase.rt.state.bots.b1.blocked?.code, 'LOCAL_AGENT_QUOTA', 'depleted window without credits keeps bot blocked')
  liveCase.advance(1_000)
  liveCase.engine.onNotice('account/rateLimits/updated', {
    rateLimits: {
      limitId: 'codex',
      planType: 'plus',
      primary: null,
      secondary: null,
      credits: { hasCredits: true, unlimited: false, balance: '12.50' },
      spendControlReached: false,
    },
  })
  assert.equal(liveCase.rt.state.bots.b1.blocked, undefined, 'live creditsAvailable:true with no cooldown must unblock LOCAL_AGENT_QUOTA bot')
  assert.equal(liveCase.rt.state.bots.b1.blocked?.code, undefined)

  // B. readRouteQuota path (local-agent-quota endpoint, refresh:false using cached probe view) also lifts stale bot.blocked.
  const probeCase = await makeCodexHost(t, 'probe')
  probeCase.engine.onNotice('account/rateLimits/updated', codexPayload({
    usedPercent: 100,
    credits: { hasCredits: true, unlimited: false, balance: '25.00' },
    spendControlReached: false,
  }))
  probeCase.rt.state.bots.b1.blocked = { code: 'LOCAL_AGENT_QUOTA', provider: ROUTE }
  await probeCase.rt.localAgentsEndpoint('local-agent-quota', { route: ROUTE, refresh: false })
  assert.equal(probeCase.rt.state.bots.b1.blocked, undefined, 'readRouteQuota with creditsAvailable:true and no cooldown must unblock bot')

  // C. Active runtime cooldown (real 429) must NEVER be cleared by creditsAvailable:true windowless live update, and bot stays blocked.
  const runtimeCase = await makeCodexHost(t, 'runtime-cd')
  runtimeCase.engine.onNotice('account/rateLimits/updated', codexPayload({
    usedPercent: 20,
    credits: { hasCredits: false, unlimited: false, balance: '0' },
    spendControlReached: false,
  }))
  runtimeCase.advance(10_000)
  runtimeCase.adapter.deps.onQuotaExhausted(ROUTE, { error: { message: 'Usage limit reached. Resets in 30 minutes.', status: 429 } })
  const beforeCd = await runtimeCase.rt.localAgentsEndpoint('local-agents', {})
  assert.equal(beforeCd.detected.find(e => e.route === ROUTE)?.cooldown?.source, 'runtime')
  runtimeCase.rt.state.bots.b1.blocked = { code: 'LOCAL_AGENT_QUOTA', provider: ROUTE }

  runtimeCase.advance(5_000)
  runtimeCase.engine.onNotice('account/rateLimits/updated', {
    rateLimits: {
      limitId: 'codex',
      planType: 'plus',
      primary: null,
      secondary: null,
      credits: { hasCredits: true, unlimited: false, balance: '12.50' },
      spendControlReached: false,
    },
  })
  const afterLive = await runtimeCase.rt.localAgentsEndpoint('local-agents', {})
  assert.equal(afterLive.detected.find(e => e.route === ROUTE)?.cooldown?.coolingDown, true, 'runtime cooldown must survive credits-only notice')
  assert.equal(afterLive.detected.find(e => e.route === ROUTE)?.cooldown?.source, 'runtime')
  assert.equal(runtimeCase.rt.state.bots.b1.blocked?.code, 'LOCAL_AGENT_QUOTA', 'bot.blocked must not be lifted while runtime cooldown active')
})

test('#3754 Margo 1: stale readRouteQuota with old creditsAvailable: true does not lift LOCAL_AGENT_QUOTA bot.blocked, while fresh live creditsAvailable: true still does', async (t) => {
  let clock = BASE_NOW_MS
  const home = mkdtempSync(join(tmpdir(), 'dsbot-codex-stale-unblock-'))
  const effects = []
  let registeredAdapter
  const rt = {
    home,
    ctx: {
      get: name => (name === 'llm'
        ? {
            listProviders: () => [],
            registerAdapter: (_routes, adapter) => {
              registeredAdapter = adapter
              return Object.assign(() => {}, { replace: () => {} })
            },
          }
        : undefined),
      effect: fn => effects.push(fn()),
    },
    state: {
      bots: {
        b1: { id: 'b1', name: 'Writer', model: ROUTE },
      },
      localAgents: { custom: [], profiles: [], retiredProfiles: [], sessions: {}, windows: {} },
    },
    teamTools: [],
    save: async () => {},
    load: async () => {},
    warn() {},
    releaseKickoff: async () => {},
  }
  installLocalAgents(rt, {
    findExecutable: cmd => (cmd === 'codex' ? '/usr/local/bin/codex' : undefined),
    probeVersion: async () => ({ ok: true, version: 'codex-cli 0.120.0' }),
    probeSignIn: async () => true,
    refreshSearchDirs: async () => {},
    now: () => clock,
  })
  t.after(async () => {
    for (const dispose of effects) await dispose?.()
    rmSync(home, { recursive: true, force: true })
  })
  await rt.localAgentsEndpoint('local-agents', {})
  const engine = registeredAdapter.deps.spawnEngine('codex', ROUTE, ENGINES[ROUTE])

  // Seed lastGood with creditsAvailable: true and 100% depleted subscription window.
  const origProbe = ENGINES[ROUTE].quota.probe
  ENGINES[ROUTE].quota.probe = async () => ({ status: 'error', error: 'timeout' })
  t.after(() => { ENGINES[ROUTE].quota.probe = origProbe })
  engine.onNotice('account/rateLimits/updated', codexPayload({
    usedPercent: 100,
    credits: { hasCredits: true, unlimited: false, balance: '10.00' },
    spendControlReached: false,
  }))
  // Runtime exhaustion + failing probe leaves cache stale with old creditsAvailable: true.
  clock += 10_000
  rt.state.bots.b1.blocked = { code: 'LOCAL_AGENT_QUOTA', provider: ROUTE }
  registeredAdapter.deps.onQuotaExhausted(ROUTE, { error: { message: 'Usage limit reached.', status: 429 } })
  const staleView = await rt.localAgentsEndpoint('local-agent-quota', { route: ROUTE, refresh: true })
  assert.equal(staleView.stale, true)
  assert.equal(staleView.creditsAvailable, true)
  // After the 5m runtime backoff expires, polling stale cached view must NOT clear bot.blocked.
  clock += 10 * 60_000
  const polled = await rt.localAgentsEndpoint('local-agent-quota', { route: ROUTE, refresh: false })
  assert.equal(polled.stale, true)
  assert.equal(rt.state.bots.b1.blocked?.code, 'LOCAL_AGENT_QUOTA', 'stale creditsAvailable: true must not unblock bot')

  engine.onNotice('account/rateLimits/updated', codexPayload({ usedPercent: 100 }))
  assert.equal(rt.state.bots.b1.blocked?.code, 'LOCAL_AGENT_QUOTA', 'a window alone cannot confirm stale credits')
  const windowsOnly = await rt.localAgentsEndpoint('local-agent-quota', { route: ROUTE })
  assert.equal(windowsOnly.creditsAvailable, undefined)
  assert.equal(rt.state.bots.b1.blocked?.code, 'LOCAL_AGENT_QUOTA')

  // A genuine credit signal can still lift the block with stale, depleted windows.
  const failedAgain = await rt.localAgentsEndpoint('local-agent-quota', { route: ROUTE, refresh: true })
  assert.equal(failedAgain.stale, true)
  assert.equal(rt.state.bots.b1.blocked?.code, 'LOCAL_AGENT_QUOTA')
  engine.onNotice('account/rateLimits/updated', {
    rateLimits: {
      limitId: 'codex',
      planType: 'plus',
      primary: null,
      secondary: null,
      credits: { hasCredits: true, unlimited: false, balance: '15.00' },
      spendControlReached: false,
    },
  })
  assert.equal(rt.state.bots.b1.blocked, undefined, 'fresh live creditsAvailable: true lifts passive LOCAL_AGENT_QUOTA block')
})

test('#3754 Margo 2: windowless ingestLive preserves stale flag, staleError, source, and retryAt on reused failed-refresh windows', async () => {
  let clock = 1_000_000
  const probes = new QuotaProbes(() => clock)
  const initial = await probes.read(ROUTE, {
    probe: async () => parseCodexRateLimits(
      codexPayload({ usedPercent: 100, resetsAtSec: 4_600, credits: { hasCredits: false, unlimited: false, balance: '0' } }),
      { source: 'rpc' },
    ),
  })
  assert.equal(initial.stale, undefined)
  assert.equal(initial.source, 'rpc')
  assert.equal(initial.groups[0].windows[0].resetAt, 4_600_000)

  clock = 1_070_000
  const stale = await probes.read(ROUTE, { refresh: true, probe: async () => ({ status: 'error', error: 'timeout' }) })
  assert.equal(stale.stale, true)
  assert.equal(stale.staleError, 'timeout')

  clock = 1_071_000
  const merged = probes.ingestLive(ROUTE, [], { creditsAvailable: false })
  assert.equal(merged.stale, true, 'windowless credits update must preserve stale flag on reused windows')
  assert.equal(merged.staleError, 'timeout')
  assert.equal(merged.source, 'rpc', 'windowless update must preserve original window source')
  assert.equal(merged.fetchedAt, 1_000_000)
  assert.equal(merged.creditsAvailable, false)

  const pool = new QuotaFailoverPool({ now: () => clock })
  assert.equal(pool.cooldownOf(ROUTE, { quotaView: merged }), null, 'stale reused windows must not arm passive cooldown')

  // The failed probe set a 60s backoff. A later credit must not restart it.
  let attempts = 0
  const probe = () => {
    attempts++
    return { status: 'error', error: 'timeout' }
  }
  clock = 1_129_999
  await probes.read(ROUTE, { probe })
  assert.equal(attempts, 0)
  clock++
  await probes.read(ROUTE, { probe })
  assert.equal(attempts, 1)

  // Real windows arriving later clear stale and update source/fetchedAt.
  clock = 1_131_000
  const refreshed = probes.ingestLive(
    ROUTE,
    parseCodexRateLimits(codexPayload({ usedPercent: 100, credits: { hasCredits: false, unlimited: false, balance: '0' } }), { source: 'live' }).groups[0].windows,
    { creditsAvailable: false },
  )
  assert.equal(refreshed.stale, undefined)
  assert.equal(refreshed.source, 'live')
  assert.equal(refreshed.fetchedAt, 1_131_000)
})

test('#3754 Margo 3: credit-only live updates override RPC credits but keep the RPC window timestamp', async () => {
  let clock = 1_000_000
  const probes = new QuotaProbes(() => clock)
  const deferred = Promise.withResolvers()
  const reading = probes.read(ROUTE, { refresh: true, probe: () => deferred.promise })

  clock = 1_000_100
  const live = probes.ingestLive(ROUTE, [], { creditsAvailable: false })
  assert.equal(live.creditsAvailable, false)
  assert.equal(probes.peek(ROUTE).creditsAvailable, false)

  clock = 1_005_000
  deferred.resolve(parseCodexRateLimits(
    codexPayload({ usedPercent: 20, credits: { hasCredits: true, unlimited: false, balance: '20.00' } }),
    { source: 'rpc' },
  ))
  const resolved = await reading
  assert.equal(resolved.creditsAvailable, false, 'late probe return value must not revert newer live state')
  assert.equal(probes.peek(ROUTE).creditsAvailable, false, 'cache must keep newer live creditsAvailable: false')
  assert.equal(resolved.fetchedAt, clock)
  assert.equal(resolved.source, 'rpc')
  assert.equal(resolved.groups[0].windows[0].remainingFraction, 0.8)
  let attempts = 0
  const cached = await probes.read(ROUTE, { probe: () => { attempts++ } })
  assert.equal(attempts, 0)
  assert.equal(cached, resolved)
})

test('an exhausted window cannot restore credits from an invalidated or failed reading', async () => {
  for (const failed of [true, false]) {
    const probes = new QuotaProbes(() => BASE_NOW_MS)
    const pool = new QuotaFailoverPool({ now: () => BASE_NOW_MS })
    const windows = parseCodexRateLimits(codexPayload()).groups[0].windows
    probes.ingestLive(ROUTE, windows, { creditsAvailable: true })
    probes.invalidate(ROUTE, { dropLastGood: false })
    if (failed) await probes.read(ROUTE, { probe: () => ({ status: 'error', error: 'timeout' }) })
    const view = probes.ingestLive(ROUTE, windows)
    assert.equal(pool.cooldownOf(ROUTE, { quotaView: view })?.source, 'quota-probe')
    assert.equal(view.creditsAvailable, undefined)
  }
})

test('credit-only updates after invalidation keep old windows stale and eligible for immediate refresh', async () => {
  let clock = BASE_NOW_MS
  const probes = new QuotaProbes(() => clock)
  const initial = await probes.read(ROUTE, { probe: () => parseCodexRateLimits(codexPayload()) })
  probes.invalidate(ROUTE, { dropLastGood: false })
  clock++
  const view = probes.ingestLive(ROUTE, [], { creditsAvailable: true })
  assert.equal(view.stale, true)
  assert.equal(view.fetchedAt, initial.fetchedAt)
  const fresh = await probes.read(ROUTE, { probe: () => parseCodexRateLimits(codexPayload({ usedPercent: 40 })) })
  assert.equal(fresh.groups[0].windows[0].remainingFraction, 0.6)
  assert.equal(fresh.stale, undefined)
})

for (const recovery of ['live', 'rpc']) {
  test('a partial live window after a failed refresh preserves 429 cooldown until full ' + recovery + ' recovery', async () => {
    let clock = BASE_NOW_MS
    const probes = new QuotaProbes(() => clock)
    const pool = new QuotaFailoverPool({ now: () => clock })
    const probe = () => parseCodexRateLimits(codexPayload({
      usedPercent: 20,
      secondary: { usedPercent: 20, windowDurationMins: 10_080, resetsAt: FUTURE_RESET_EPOCH_S },
    }), { source: 'rpc' })
    const initial = await probes.read(ROUTE, { probe })
    clock += 10_000
    pool.markExhausted(ROUTE, { error: { status: 429, message: 'Rate limit reached' } })
    probes.invalidate(ROUTE, { dropLastGood: false })
    clock += 5_000
    const timeout = () => ({ status: 'error', error: 'timeout' })
    const failed = await probes.read(ROUTE, { refresh: true, probe: timeout })
    assert.equal(failed.stale, true)
    clock += 40_000
    assert.equal(pool.isCoolingDown(ROUTE), true)
    const partial = probes.ingestLive(ROUTE, parseCodexRateLimits(codexPayload({ usedPercent: 5 })).groups[0].windows)
    assert.deepEqual(partial.groups[0].windows.map(w => [w.window, w.remainingFraction]), [['5h', 0.95], ['weekly', 0.8]])
    assert.equal(partial.stale, true)
    assert.equal(partial.staleError, 'timeout')
    assert.equal(partial.fetchedAt, initial.fetchedAt)
    assert.equal(pool.observeQuota(ROUTE, partial), false)
    assert.equal(pool.isCoolingDown(ROUTE), true)

    // The original retry deadline still applies, and a second timeout doubles the backoff.
    clock += 19_999
    assert.equal(await probes.read(ROUTE, { probe }), partial)
    clock++
    const retry = await probes.read(ROUTE, { probe: timeout })
    assert.notEqual(retry, partial)
    clock += 119_999
    assert.equal(await probes.read(ROUTE, { probe }), retry)
    clock++
    const fresh = recovery === 'live'
      ? probes.ingestLive(ROUTE, probe().groups[0].windows)
      : await probes.read(ROUTE, { probe })
    assert.equal(fresh.stale, undefined)
    assert.equal(fresh.fetchedAt, clock)
    assert.equal(pool.observeQuota(ROUTE, fresh), true)
    assert.equal(pool.isCoolingDown(ROUTE), false)
  })
}

for (const outcome of ['success', 'timeout']) {
  test('a credit-only update preserves an in-flight post-429 window refresh: ' + outcome, async () => {
    let clock = BASE_NOW_MS
    const probes = new QuotaProbes(() => clock)
    await probes.read(ROUTE, { probe: () => parseCodexRateLimits(codexPayload()) })
    probes.invalidate(ROUTE, { dropLastGood: false })
    const rpc = Promise.withResolvers()
    const pending = probes.read(ROUTE, { refresh: true, probe: () => rpc.promise })
    await Promise.resolve()
    clock += 100
    probes.ingestLive(ROUTE, [], { creditsAvailable: false })
    clock += 100
    rpc.resolve(outcome === 'success'
      ? parseCodexRateLimits(codexPayload({ usedPercent: 40, credits: { hasCredits: true, unlimited: true } }))
      : { status: 'error', error: 'timeout' })
    const view = await pending
    assert.equal(view, probes.peek(ROUTE))
    assert.equal(view.creditsAvailable, false)
    if (outcome === 'success') {
      assert.equal(view.groups[0].windows[0].remainingFraction, 0.6)
      assert.equal(view.stale, undefined)
    } else {
      assert.equal(view.staleError, 'timeout')
      assert.equal(view.stale, true)
      assert.equal(view.fetchedAt, BASE_NOW_MS)
    }
  })
}

test('a partial Claude event wins only its own window while the probe fills missing meters', async () => {
  const route = 'local-claude-code'
  const probes = new QuotaProbes()
  const rpc = Promise.withResolvers()
  const pending = probes.read(route, { probe: () => rpc.promise })
  await Promise.resolve()
  probes.ingestLive(route, parseClaudeRateLimitEvent({ rateLimitType: 'five_hour', utilization: 0.75 }))
  rpc.resolve(parseClaudeUsageResponse({ rate_limits: {
    five_hour: { utilization: 10 }, seven_day: { utilization: 50 }, seven_day_opus: { utilization: 25 },
  } }))
  const view = await pending
  assert.equal(view, probes.peek(route))
  assert.deepEqual(view.groups[0].windows.map(w => [w.window, w.label, w.remainingFraction]), [
    ['5h', undefined, 0.25], ['weekly', undefined, 0.5], ['weekly', 'Opus', 0.75],
  ])
})

test('an aborted probe returns the newer live view without marking it stale', async () => {
  const probes = new QuotaProbes()
  const rpc = Promise.withResolvers()
  const pending = probes.read(ROUTE, { probe: () => rpc.promise })
  await Promise.resolve()
  probes.invalidate(ROUTE)
  const live = probes.ingestLive(ROUTE, parseCodexRateLimits(codexPayload()).groups[0].windows, { creditsAvailable: false })
  rpc.resolve({ status: 'error', error: 'timeout' })
  assert.deepEqual(await pending, live)
  assert.equal(probes.peek(ROUTE), live)
})

test('a stale non-credit meter keeps the upstream runtime reset fallback', () => {
  const view = parseClaudeUsageResponse({ rate_limits: {
    five_hour: { utilization: 100, resets_at: FUTURE_RESET_EPOCH_S },
  } })
  const result = parseQuotaCooldownMs({ status: 429 }, { now: BASE_NOW_MS, quotaView: { ...view, stale: true } })
  assert.equal(result.cooldownUntil, FUTURE_RESET_EPOCH_S * 1_000)
})

const claudeRoute = 'local-claude-code'
const claudeMeters = () => parseClaudeUsageResponse({ rate_limits: {
  five_hour: { utilization: 20 }, seven_day: { utilization: 50 },
} })
const liveMeter = rateLimitType => parseClaudeRateLimitEvent({ rateLimitType, utilization: 0.25 })

for (const cause of ['invalidate', 'timeout']) {
  test('separate live windows finish recovery after ' + cause, async () => {
    let clock = BASE_NOW_MS
    const probes = new QuotaProbes(() => clock)
    await probes.read(claudeRoute, { probe: claudeMeters })
    if (cause === 'invalidate') probes.invalidate(claudeRoute, { dropLastGood: false })
    else await probes.read(claudeRoute, { refresh: true, probe: () => ({ status: 'error', error: cause }) })
    for (const key of ['five_hour', 'five_hour', 'seven_day_opus']) {
      clock++
      const partial = probes.ingestLive(claudeRoute, liveMeter(key))
      assert.equal(partial.stale, true)
      assert.equal(partial.fetchedAt, BASE_NOW_MS)
    }
    clock++
    const fresh = probes.ingestLive(claudeRoute, liveMeter('seven_day'))
    assert.equal(fresh.stale, undefined)
    assert.equal(fresh.staleError, undefined)
    assert.equal(fresh.fetchedAt, clock)
    clock += 59_999
    assert.equal(await probes.read(claudeRoute, { probe: claudeMeters }), fresh)
    clock++
    assert.notEqual(await probes.read(claudeRoute, { probe: claudeMeters }), fresh)
  })
}

test('a second invalidation restarts window coverage and dropping the account forgets it', async () => {
  const probes = new QuotaProbes()
  await probes.read(claudeRoute, { probe: claudeMeters })
  probes.invalidate(claudeRoute, { dropLastGood: false })
  probes.ingestLive(claudeRoute, liveMeter('five_hour'))
  probes.invalidate(claudeRoute, { dropLastGood: false })
  assert.equal(probes.ingestLive(claudeRoute, liveMeter('seven_day')).stale, true)
  probes.invalidate(claudeRoute)
  const fresh = probes.ingestLive(claudeRoute, liveMeter('seven_day'))
  assert.equal(fresh.stale, undefined)
  assert.equal(fresh.groups[0].windows.length, 1)
})

for (const [error, delay] of [['timeout', 60_000], ['rate-limited', 120_000]]) {
  test('partial live updates preserve exponential backoff after ' + error, async () => {
    let clock = BASE_NOW_MS
    const probes = new QuotaProbes(() => clock)
    await probes.read(claudeRoute, { probe: claudeMeters })
    probes.invalidate(claudeRoute, { dropLastGood: false })
    let attempts = 0
    for (const multiplier of [1, 2]) {
      const rpc = Promise.withResolvers()
      const pending = probes.read(claudeRoute, { probe: () => { attempts++; return rpc.promise } })
      await Promise.resolve()
      assert.equal(attempts, multiplier)
      clock++
      probes.ingestLive(claudeRoute, liveMeter('five_hour'), { creditsAvailable: false })
      clock++
      rpc.resolve({ status: 'error', error })
      const failed = await pending
      assert.equal(failed.staleError, error)
      assert.equal(failed.stale, true)
      assert.equal(failed.creditsAvailable, false)
      assert.equal(failed.groups[0].windows[0].remainingFraction, 0.75)
      clock += multiplier * delay - 1
      assert.equal(await probes.read(claudeRoute, { probe: claudeMeters }), failed)
      clock++
    }
    const recovered = probes.ingestLive(claudeRoute, liveMeter('seven_day'))
    assert.equal(recovered.stale, undefined)
    assert.equal(recovered.fetchedAt, clock)
  })
}

for (const unsupportedReason of ['not-signed-in', 'version', 'api-key']) {
  test('partial live windows respect unsupported probe policy for ' + unsupportedReason, async () => {
    let clock = BASE_NOW_MS
    const probes = new QuotaProbes(() => clock)
    await probes.read(claudeRoute, { probe: claudeMeters })
    probes.invalidate(claudeRoute, { dropLastGood: false })
    const pending = probes.read(claudeRoute, { probe: () => ({ status: 'unsupported', unsupportedReason }) })
    probes.ingestLive(claudeRoute, liveMeter('five_hour'))
    const view = await pending
    if (unsupportedReason === 'api-key') {
      assert.equal(view.stale, true)
      assert.equal(view.groups[0].windows[0].remainingFraction, 0.75)
    } else {
      assert.equal(view.status, 'unsupported')
      assert.equal(view.unsupportedReason, unsupportedReason)
      assert.deepEqual(view.groups, [])
    }
    clock += (unsupportedReason === 'not-signed-in' ? 60_000 : 300_000) - 1
    assert.equal(await probes.read(claudeRoute, { probe: claudeMeters }), view)
    const next = probes.ingestLive(claudeRoute, liveMeter('seven_day'))
    assert.equal(next.stale, undefined)
    assert.equal(next.groups[0].windows.length, unsupportedReason === 'api-key' ? 2 : 1)
  })
}

test('cold credits allow an immediate window read without losing the credit signal', async () => {
  const probes = new QuotaProbes(() => BASE_NOW_MS)
  const credits = probes.ingestLive(ROUTE, [], { creditsAvailable: true })
  assert.equal(credits.creditsAvailable, true)
  let attempts = 0
  const fresh = await probes.read(ROUTE, { probe: () => {
    attempts++
    return parseCodexRateLimits(codexPayload({ usedPercent: 40 }), { source: 'rpc' })
  } })
  assert.equal(attempts, 1)
  assert.equal(fresh.groups[0].windows[0].remainingFraction, 0.6)
  assert.equal(fresh.creditsAvailable, true)
})

test('a failure after live recovery makes every meter stale again', async () => {
  const probes = new QuotaProbes()
  probes.ingestLive(claudeRoute, claudeMeters().groups[0].windows)
  await probes.read(claudeRoute, { refresh: true, probe: () => ({ status: 'error', error: 'timeout' }) })
  const partial = probes.ingestLive(claudeRoute, liveMeter('five_hour'))
  assert.equal(partial.stale, true)
  assert.equal(partial.staleError, 'timeout')
  assert.equal(probes.ingestLive(claudeRoute, liveMeter('seven_day')).stale, undefined)
})

test('a complete live update supersedes a transient failure but not sign-out', async () => {
  const probes = new QuotaProbes()
  const pending = probes.read(claudeRoute, { probe: () => ({ status: 'error', error: 'timeout' }) })
  const live = probes.ingestLive(claudeRoute, liveMeter('five_hour'))
  assert.equal(await pending, live)
  const signOut = probes.read(claudeRoute, {
    refresh: true,
    probe: () => ({ status: 'unsupported', unsupportedReason: 'not-signed-in' }),
  })
  probes.ingestLive(claudeRoute, liveMeter('five_hour'))
  assert.equal((await signOut).unsupportedReason, 'not-signed-in')
})

test('a newer spend cap or an expired credit notice cannot grant credit on the first window read', async () => {
  for (const capped of [true, false]) {
    let clock = BASE_NOW_MS
    const probes = new QuotaProbes(() => clock)
    probes.ingestLive(ROUTE, [], { creditsAvailable: true })
    if (!capped) clock += 60_000
    const view = await probes.read(ROUTE, {
      probe: () => parseCodexRateLimits(codexPayload({ spendControlReached: capped ? true : undefined })),
    })
    assert.equal(view.creditsAvailable, capped ? false : undefined)
    assert.equal(view.groups.length, 1)
  }
})

const creditNotice = () => codexPayload({ credits: { hasCredits: true, balance: '10' } })
const quotaBlock = (provider = ROUTE) => ({ provider, code: 'LOCAL_AGENT_QUOTA' })

async function mixedCodexHost(t, globalCustom = false) {
  const root = mkdtempSync(join(tmpdir(), 'codex-credit-pools-'))
  const project = join(root, 'project')
  const proxy = join(root, 'proxy')
  const custom = 'model_provider = "custom"\n[model_providers.custom]\nname = "Custom"\nbase_url = "https://example.invalid/v1"\n'
  const official = 'model_provider = "openai"\n'
  mkdirSync(join(project, '.git'), { recursive: true })
  mkdirSync(join(project, '.codex'))
  mkdirSync(proxy)
  writeFileSync(join(proxy, 'config.toml'), custom)
  writeFileSync(join(project, '.codex', 'config.toml'), globalCustom ? official : custom)
  writeFileSync(join(root, 'config.toml'), (globalCustom ? custom : official) +
    '[projects.' + JSON.stringify(project) + ']\ntrust_level = "trusted"\n')
  const oldHome = process.env.CODEX_HOME
  process.env.CODEX_HOME = root
  t.after(() => {
    if (oldHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = oldHome
    rmSync(root, { recursive: true, force: true })
  })
  const { rt, adapter, engine } = await makeCodexHost(t, 'mixed')
  rt.state.localAgents.profiles.push({ id: 'proxy', baseRoute: ROUTE, name: 'Proxy', configDir: proxy })
  await rt.localAgentsEndpoint('local-agents', {})
  const bots = rt.state.bots
  bots.proxy = { id: 'proxy', blocked: quotaBlock(ROUTE + '@proxy') }
  bots.project = { id: 'project', workDir: project, blocked: quotaBlock() }
  const calls = []
  rt.save = async () => { calls.push('save') }
  rt.releaseKickoff = async bot => { calls.push(bot.id) }
  return { rt, adapter, engine, bots, project, calls }
}

for (const path of ['live', 'poll']) {
  test('official credits leave custom profiles and project overrides blocked via ' + path, async t => {
    const { rt, engine, bots, calls } = await mixedCodexHost(t)
    const notify = () => engine.onNotice('account/rateLimits/updated', creditNotice())
    if (path === 'poll') {
      notify()
      for (const bot of Object.values(bots)) bot.blocked = quotaBlock(bot.id === 'proxy' ? ROUTE + '@proxy' : ROUTE)
      calls.length = 0
    }
    for (let i = 0; i < 2; i++) {
      if (path === 'live') notify()
      else await rt.localAgentsEndpoint('local-agent-quota', { route: ROUTE })
    }
    assert.equal(bots.b1.blocked, undefined)
    assert.deepEqual(calls, ['save', 'b1'])
    assert.deepEqual(bots.proxy.blocked, quotaBlock(ROUTE + '@proxy'))
    assert.deepEqual(bots.project.blocked, quotaBlock())
  })
}

test('project official credits cannot release the global custom backend', async t => {
  const { engine, bots, project, calls } = await mixedCodexHost(t, true)
  engine.onQuotaUpdate(ROUTE, creditNotice(), { customProvider: false, cwd: project })
  assert.equal(bots.project.blocked, undefined)
  assert.deepEqual(bots.b1.blocked, quotaBlock())
  assert.deepEqual(calls, ['save', 'project'])
})

for (const reason of ['gate', 'signed-out']) {
  test('unavailable official route cannot unblock a sibling via credits: ' + reason, async t => {
    const { rt, engine, adapter } = await makeCodexHost(t, reason, reason !== 'signed-out')
    rt.state.localAgents.profiles.push({ id: 'work', baseRoute: ROUTE, name: 'Work' })
    await rt.localAgentsEndpoint('local-agents', {})
    const bot = rt.state.bots.b1
    bot.blocked = quotaBlock(ROUTE + '@work')
    const release = reason === 'gate' ? adapter.gateRoute(ROUTE) : undefined
    try {
      engine.onNotice('account/rateLimits/updated', creditNotice())
      assert.deepEqual(bot.blocked, quotaBlock(ROUTE + '@work'))
      await rt.localAgentsEndpoint('local-agent-quota', { route: ROUTE })
      assert.deepEqual(bot.blocked, quotaBlock(ROUTE + '@work'))
    } finally {
      release?.()
    }
    if (reason === 'gate') {
      await rt.localAgentsEndpoint('local-agent-quota', { route: ROUTE })
      assert.equal(bot.blocked, undefined)
    }
  })
}

for (const offset of [QUOTA_TTL_MS - 1, QUOTA_TTL_MS]) {
  test('credit-only notice keeps the original window deadline at offset ' + offset, async () => {
    let clock = BASE_NOW_MS
    const probes = new QuotaProbes(() => clock)
    let calls = 0
    const probe = () => {
      calls++
      return parseCodexRateLimits(creditNotice())
    }
    await probes.read(ROUTE, { probe })
    clock += offset
    const view = probes.ingestLive(ROUTE, [], { creditsAvailable: false })
    assert.equal(view.stale === true, offset === QUOTA_TTL_MS)
    assert.equal(view.fetchedAt, BASE_NOW_MS)
    clock = BASE_NOW_MS + QUOTA_TTL_MS
    await probes.read(ROUTE, { probe })
    assert.equal(calls, 2)
  })
}

test('window-only refreshes cannot renew an expired credit signal', async () => {
  let clock = BASE_NOW_MS
  const probes = new QuotaProbes(() => clock)
  const initial = await probes.read(ROUTE, { probe: () => parseCodexRateLimits(creditNotice()) })
  const windows = initial.groups[0].windows
  clock += QUOTA_TTL_MS - 1
  assert.equal(probes.ingestLive(ROUTE, windows).creditsAvailable, true)
  clock++
  assert.equal(probes.peek(ROUTE).creditsAvailable, undefined)
  const cached = await probes.read(ROUTE, { probe: () => parseCodexRateLimits(creditNotice()) })
  assert.equal(cached.creditsAvailable, undefined)
  const view = probes.ingestLive(ROUTE, windows)
  assert.equal(view.creditsAvailable, undefined)
  assert.equal(new QuotaFailoverPool({ now: () => clock }).cooldownOf(ROUTE, { quotaView: view })?.source, 'quota-probe')
})

test('fresh credits received after invalidation survive the later window notice', () => {
  const probes = new QuotaProbes(() => BASE_NOW_MS)
  const windows = parseCodexRateLimits(codexPayload()).groups[0].windows
  probes.ingestLive(ROUTE, windows, { creditsAvailable: false })
  probes.invalidate(ROUTE, { dropLastGood: false })
  assert.equal(probes.ingestLive(ROUTE, [], { creditsAvailable: true }).stale, true)
  const fresh = probes.ingestLive(ROUTE, windows)
  assert.equal(fresh.stale, undefined)
  assert.equal(fresh.creditsAvailable, true)
})

test('a second Codex 429 after a partial refresh cannot borrow the stale weekly reset', async () => {
  let clock = BASE_NOW_MS
  const probes = new QuotaProbes(() => clock)
  const pool = new QuotaFailoverPool({ now: () => clock })
  const route = ROUTE + '@work'
  const windows = parseCodexRateLimits(codexPayload({
    secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: FUTURE_RESET_EPOCH_S },
  })).groups[0].windows
  const good = probes.ingestLive(route, windows, { creditsAvailable: true })
  const error = { status: 429 }
  pool.markExhausted(route, { error, quotaView: good })
  probes.invalidate(route, { dropLastGood: false })
  await probes.read(route, { probe: () => ({ status: 'error', error: 'timeout' }) })
  const partial = probes.ingestLive(route, windows.slice(0, 1))
  assert.equal(partial.stale, true)
  assert.equal(partial.creditsAvailable, undefined)
  clock += DEFAULT_COOLDOWN_MS
  const next = pool.markExhausted(route, { error, quotaView: partial })
  assert.equal(next.resetsAtKnown, false)
  assert.equal(next.remainingMs, 15 * 60_000)
  assert.equal(pool.markExhausted(route, { error: { retryAfterMs: 90_000 }, quotaView: partial }).remainingMs, 90_000)
})

test('api-key live recovery retires missing optional meters after one unsupported interval', async () => {
  let clock = BASE_NOW_MS
  const probes = new QuotaProbes(() => clock)
  const probe = () => ({ status: 'unsupported', unsupportedReason: 'api-key' })
  const pool = new QuotaFailoverPool({ now: () => clock })
  pool.markExhausted(claudeRoute, { error: { retryAfterMs: 30 * 60_000 } })
  probes.ingestLive(claudeRoute, [...liveMeter('five_hour'), ...liveMeter('seven_day'), ...liveMeter('seven_day_opus')])
  probes.invalidate(claudeRoute, { dropLastGood: false })
  probes.ingestLive(claudeRoute, liveMeter('five_hour'))
  await probes.read(claudeRoute, { probe })
  clock += 299_999
  assert.equal(probes.ingestLive(claudeRoute, liveMeter('five_hour')).groups[0].windows.length, 3)
  clock++
  await probes.read(claudeRoute, { probe })
  assert.equal(probes.ingestLive(claudeRoute, liveMeter('five_hour')).stale, true)
  const fresh = probes.ingestLive(claudeRoute, liveMeter('seven_day'))
  assert.equal(fresh.stale, undefined)
  assert.equal(fresh.groups[0].windows.length, 2)
  assert.equal(pool.observeQuota(claudeRoute, fresh), true)
  assert.equal(probes.ingestLive(claudeRoute, liveMeter('seven_day_opus')).groups[0].windows.length, 3)
})
