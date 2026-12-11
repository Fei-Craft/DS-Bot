import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ENGINES } from '../src/host/local-agents/engines.js'
import { QuotaFailoverPool, quotaViewProvesHealthy } from '../src/host/local-agents/failover.js'
import { install as installLocalAgents } from '../src/host/local-agents/index.js'
import { QuotaProbes, parseCodexRateLimits } from '../src/host/local-agents/quota.js'

const ROUTE = 'local-codex-cli'
const BASE_NOW_MS = Date.parse('2026-12-12T06:00:00.000Z')
const FUTURE_RESET_EPOCH_S = Math.floor((BASE_NOW_MS + 3 * 3_600_000) / 1_000)

function codexPayload({
  usedPercent = 100,
  secondary = null,
  planType = 'plus',
  credits,
  spendControlReached,
} = {}) {
  const snapshot = {
    limitId: 'codex',
    planType,
    primary: { usedPercent, windowDurationMins: 300, resetsAt: FUTURE_RESET_EPOCH_S },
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
