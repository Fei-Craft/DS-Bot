import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { DEFAULT_COOLDOWN_MS, QuotaCooldownTracker } from '../src/host/local-agents/cooldown.js'
import { install } from '../src/host/local-agents/index.js'
import { parseCodexRateLimits, QUOTA_TTL_MS, QuotaProbes } from '../src/host/local-agents/quota.js'
import { fakeContext } from './fake-ctx.js'

const route = 'local-codex-cli'
const start = 1_800_000_000_000
const paid = { hasCredits: true, unlimited: false, balance: '7.125' }
const primary = { usedPercent: 100, windowDurationMins: 300, resetsAt: start / 1000 + 18000 }
const secondary = { ...primary, windowDurationMins: 10080, resetsAt: start / 1000 + 604800 }
const exhausted = { primary, secondary }
const parse = fields => parseCodexRateLimits({ rateLimits: fields })

test('#3752 exhausted subscription meters do not block turns with spendable credits', async () => {
  const tracker = new QuotaCooldownTracker({ now: () => start })
  for (const meters of [{ primary }, { secondary }, exhausted]) {
    for (const credits of [paid, { ...paid, balance: 0.01 }, { hasCredits: true, unlimited: true }]) {
      const probes = new QuotaProbes(() => start)
      const view = await probes.read(route, { probe: () => parse({ ...meters, credits }) })
      assert.equal(tracker.cooldownOf(route, { quotaView: view }), null)
      assert.equal(view.creditsAvailable, true)
      assert.doesNotMatch(JSON.stringify(view), /balance|7\.125/)
      assert.ok(view.groups[0].windows.every(w => w.remainingFraction === 0))
    }
  }
})

test('missing, exhausted or capped credits still respect the subscription reset', () => {
  const tracker = new QuotaCooldownTracker({ now: () => start })
  for (const fields of [{}, { credits: null }, { credits: paid, spendControlReached: true },
    ...[{ balance: '0' }, { balance: -1 }, { balance: 'Infinity' }, { balance: true },
      { hasCredits: false }, { unlimited: true, spendControlReached: true }]
      .map(overrides => ({ credits: { ...paid, ...overrides } }))]) {
    const view = parse({ ...exhausted, ...fields })
    assert.equal(tracker.cooldownOf(route, { quotaView: view }).cooldownUntil, primary.resetsAt * 1000)
  }
  assert.equal(parseCodexRateLimits({ limitId: 'other', credits: paid }, { ignoreNonMain: true }), null)
})

test('a real 429 keeps its own retry hint or backoff even with available credits', () => {
  const quotaView = parse({ ...exhausted, credits: paid })
  for (const retryAfterMs of [undefined, 90_000]) {
    const tracker = new QuotaCooldownTracker({ now: () => start })
    const entry = tracker.markExhausted(route, { quotaView, error: { status: 429, retryAfterMs } })
    assert.equal(entry.remainingMs, retryAfterMs ?? DEFAULT_COOLDOWN_MS)
    assert.equal(tracker.observeQuota(route, { ...quotaView, fetchedAt: start + 1 }), false)
    assert.equal(tracker.cooldownOf(route).source, 'runtime')
  }
})

test('an old Codex snapshot cannot stretch a real 429 to the weekly reset', () => {
  const tracker = new QuotaCooldownTracker({ now: () => start })
  const quotaView = { ...parse({ secondary }), stale: true }
  assert.equal(tracker.markExhausted(route, { quotaView }).remainingMs, DEFAULT_COOLDOWN_MS)
  assert.equal(tracker.markExhausted('local-claude-code', { quotaView }).cooldownUntil, secondary.resetsAt * 1000)
})

test('credit-only updates preserve the time of older healthy windows across a 429', () => {
  let time = start
  const probes = new QuotaProbes(() => time)
  const tracker = new QuotaCooldownTracker({ now: () => time })
  probes.ingestLive(route, [{ window: '5h', remainingFraction: 0.5 }])
  time += 10
  tracker.markExhausted(route)
  time += 10
  const view = probes.ingestLive(route, [], { creditsAvailable: true })
  assert.equal(view?.fetchedAt, start)
  assert.equal(view.creditsAvailable, true)
  assert.equal(tracker.observeQuota(route, view), false)
  assert.equal(tracker.cooldownOf(route).source, 'runtime')
})

test('window events cannot renew credits beyond TTL or revive passive exhaustion on idle peek', async () => {
  let time = start
  const probes = new QuotaProbes(() => time)
  const tracker = new QuotaCooldownTracker({ now: () => time })
  const snapshot = parse({ ...exhausted, credits: paid })
  await probes.read(route, { probe: () => snapshot })
  time += QUOTA_TTL_MS - 1
  probes.ingestLive(route, snapshot.groups[0].windows)
  assert.equal(probes.peek(route).creditsAvailable, true)
  time++
  const quotaView = probes.peek(route)
  assert.equal(quotaView.stale, true)
  assert.equal(tracker.cooldownOf(route, { quotaView }), null)
  const fresh = await probes.read(route, { probe: () => parse({ ...exhausted, credits: null }) })
  assert.equal(tracker.cooldownOf(route, { quotaView: fresh }).source, 'quota-probe')
})

test('window-only live update at the credits TTL keeps exhausted credits stale and re-probes', async () => {
  let time = start
  let calls = 0
  const probes = new QuotaProbes(() => time)
  const tracker = new QuotaCooldownTracker({ now: () => time })
  const snapshot = parse({ ...exhausted, credits: paid })
  await probes.read(route, { probe: () => snapshot })
  time += QUOTA_TTL_MS
  const live = probes.ingestLive(route, snapshot.groups[0].windows)
  assert.equal(live.creditsAvailable, true)
  assert.equal(live.stale, true)
  assert.equal(probes.peek(route).stale, true)
  assert.equal(tracker.cooldownOf(route, { quotaView: live }), null)
  const runtimeTracker = new QuotaCooldownTracker({ now: () => time })
  assert.equal(runtimeTracker.markExhausted(route, { quotaView: live }).remainingMs, DEFAULT_COOLDOWN_MS)
  const fresh = await probes.read(route, { probe: () => { calls++; return parse({ ...exhausted, credits: null }) } })
  assert.equal(calls, 1)
  assert.equal(tracker.cooldownOf(route, { quotaView: fresh }).source, 'quota-probe')
})

test('window-only live update past the credits TTL drops credits when windows prove healthy', () => {
  let time = start
  const probes = new QuotaProbes(() => time)
  probes.ingestLive(route, parse(exhausted).groups[0].windows, { creditsAvailable: true })
  time += QUOTA_TTL_MS
  const view = probes.ingestLive(route, [
    { window: '5h', remainingFraction: 0.5 },
    { window: 'weekly', remainingFraction: 0.5 },
  ])
  assert.equal(view.creditsAvailable, undefined)
  assert.notEqual(view.stale, true)
  assert.equal(view.groups[0].windows.find(w => w.window === '5h').remainingFraction, 0.5)
})

test('R4 partial window recovery past the credits TTL keeps credits stale and does not stretch 429s', async () => {
  for (const partial of [
    [{ window: '5h', remainingFraction: 0 }, { window: 'weekly', remainingFraction: 0.5 }],
    [{ window: '5h', remainingFraction: 0.5 }, { window: 'weekly', remainingFraction: 0 }],
  ]) {
    let time = start
    let calls = 0
    const probes = new QuotaProbes(() => time)
    probes.ingestLive(route, parse(exhausted).groups[0].windows, { creditsAvailable: true })
    time += QUOTA_TTL_MS
    const view = probes.ingestLive(route, partial)
    assert.equal(view.creditsAvailable, true)
    assert.equal(view.stale, true)
    assert.equal(probes.peek(route).stale, true)
    const tracker = new QuotaCooldownTracker({ now: () => time })
    assert.equal(tracker.markExhausted(route, { quotaView: view }).remainingMs, DEFAULT_COOLDOWN_MS)
    await probes.read(route, { probe: () => { calls++; return parse({ ...exhausted, credits: null }) } })
    assert.equal(calls, 1)
  }
})

test('live credits expire even if an API-key probe falls back to the live reading', async () => {
  let time = start
  const probes = new QuotaProbes(() => time)
  probes.ingestLive(route, parse(exhausted).groups[0].windows, { creditsAvailable: true })
  const fallback = await probes.read(route, { refresh: true, probe: () => ({ status: 'unsupported', unsupportedReason: 'api-key' }) })
  assert.equal(fallback.creditsAvailable, true)
  time += QUOTA_TTL_MS
  assert.equal(probes.peek(route).stale, true)
  const failed = await probes.read(route, { probe: () => ({ status: 'error', error: 'probe-failed' }) })
  assert.equal(failed.stale, true)
})

test('Claude live updates stay fresh when the optional Opus meter stops reporting', () => {
  let time = start
  const probes = new QuotaProbes(() => time)
  const main = { window: '5h', remainingFraction: 0.8 }
  const claude = 'local-claude-code'
  probes.ingestLive(claude, [main, { window: '7d', label: 'Opus', remainingFraction: 0.6 }])
  for (const remainingFraction of [0.5, 0.3]) {
    time += QUOTA_TTL_MS + 1
    probes.ingestLive(claude, [{ ...main, remainingFraction }])
    const view = probes.peek(claude)
    assert.notEqual(view.stale, true)
    assert.equal(view.groups[0].windows[0].remainingFraction, remainingFraction)
  }
})

async function host(t, now) {
  const home = mkdtempSync(join(tmpdir(), 'codex-credits-'))
  const proxy = join(home, 'proxy')
  mkdirSync(join(proxy, '.git'), { recursive: true })
  mkdirSync(join(proxy, '.codex'))
  writeFileSync(join(home, 'config.toml'), 'model_provider = "openai"\n[projects.' + JSON.stringify(proxy) + ']\ntrust_level = "trusted"\n')
  writeFileSync(join(proxy, '.codex/config.toml'), 'model_provider = "custom"\n[model_providers.custom]\nname = "Custom"\nbase_url = "https://example.invalid/v1"\n')
  const owner = new Context()
  const llm = new LlmRuntime(owner)
  const ctx = fakeContext({ services: { llm } })
  let adapter
  const register = llm.registerAdapter.bind(llm)
  llm.registerAdapter = (routes, a, opts) => {
    adapter = a
    return register(routes, a, opts)
  }
  const env = { CODEX_HOME: process.env.CODEX_HOME, OPENAI_BASE_URL: process.env.OPENAI_BASE_URL }
  process.env.CODEX_HOME = home
  delete process.env.OPENAI_BASE_URL
  t.after(async () => {
    await ctx.dispose()
    await owner.fiber.dispose()
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(home, { recursive: true, force: true })
  })
  const bots = {}
  const rt = {
    ctx, home, state: { bots, rooms: {}, agents: {}, localAgents: { custom: [], profiles: [], retiredProfiles: [], sessions: {} } },
    save: async () => {}, catalog: async () => [], teamTools: [], selfOf: () => undefined,
    botOf: id => bots[id], roomOf: () => undefined, groupOwners: new Map(),
    permissionCatalog: () => ({ defaultPreset: 'workspace-write' }), teamFolder: () => home,
  }
  install(rt, {
    now, findExecutable: name => name === 'codex' ? process.execPath : null,
    probeSignIn: async () => true, probeVersion: async () => ({ ok: true, version: 'codex-cli 0.128.0' }),
  })
  await rt.localAgentsEndpoint('local-agents', {})
  const engine = adapter.engine(route)
  const update = fields => engine.onQuotaUpdate(route, { rateLimits: fields })
  const read = () => rt.localAgentsEndpoint('local-agent-quota', { route, refresh: true })
  return { bots, proxy, engine, update, read, deps: adapter.deps, rt }
}

const block = (at, workDir, code = 'LOCAL_AGENT_QUOTA') => ({ workDir, blocked: { provider: route, code, at } })

test('a top-up releases a recently blocked official Bot but leaves proxy, sign-in and later blocks alone', async t => {
  let time = start
  const { bots, proxy, update, deps } = await host(t, () => time)
  update(exhausted)
  assert.equal(deps.checkQuotaCooldown(route)?.source, 'quota-probe')
  assert.equal(deps.checkQuotaCooldown(route, { cwd: proxy }), null)
  bots.main = block(start + 1)
  bots.proxy = block(start + 1, proxy)
  bots.signIn = block(start + 1, undefined, 'LOCAL_AGENT_SIGNIN')
  bots.later = block(start + 3)
  time += 2
  update({ credits: paid })
  assert.equal(bots.main.blocked, undefined)
  assert.ok(bots.proxy.blocked && bots.signIn.blocked && bots.later.blocked)
  assert.equal(deps.checkQuotaCooldown(route), null)
  update({ credits: { ...paid, balance: 0 } })
  assert.equal(deps.checkQuotaCooldown(route)?.source, 'quota-probe')
})

test('an official credit-only probe can release a Bot, but never clear a runtime cooldown', async t => {
  let time = start
  const { bots, proxy, engine, read, update, deps } = await host(t, () => time)
  bots.main = block(time - 1)
  bots.proxy = block(time - 1, proxy)
  engine.readRateLimits = async () => ({ rateLimitsByLimitId: { codex: { credits: paid } } })
  const view = await read()
  assert.equal(view.status, 'ok')
  assert.equal(bots.main.blocked, undefined)
  assert.ok(bots.proxy.blocked)
  deps.onQuotaExhausted(route, { error: { status: 429 } })
  bots.main = block(time)
  time++
  await read()
  update({ credits: paid })
  assert.ok(bots.main.blocked)
  assert.equal(deps.checkQuotaCooldown(route).source, 'runtime')
})

test('api-key fallback stays cached for its TTL after live credits expire', async () => {
  let time = start
  let calls = 0
  const probes = new QuotaProbes(() => time)
  const apiKeyProbe = () => {
    calls++
    return { status: 'unsupported', unsupportedReason: 'api-key' }
  }
  probes.ingestLive(route, parse(exhausted).groups[0].windows, { creditsAvailable: true })
  time += 10_000
  const fresh = await probes.read(route, { refresh: true, probe: apiKeyProbe })
  assert.equal(fresh.stale, undefined)
  assert.equal(calls, 1)
  time += QUOTA_TTL_MS - 10_001
  await probes.read(route, { probe: apiKeyProbe })
  assert.equal(calls, 1)
  time += 1
  const expired = await probes.read(route, { probe: apiKeyProbe })
  assert.equal(expired.stale, true)
  assert.equal(calls, 2)
  time += QUOTA_TTL_MS
  const cached = await probes.read(route, { probe: apiKeyProbe })
  assert.equal(cached.stale, true)
  assert.equal(calls, 2)
  time += 4 * QUOTA_TTL_MS
  const retried = await probes.read(route, { probe: apiKeyProbe })
  assert.equal(retried.stale, true)
  assert.equal(calls, 3)
})

test('zero or capped credits stay non-stale past 60s and keep passive and 429 cooldowns', async () => {
  for (const fields of [{ credits: { ...paid, hasCredits: false } }, { credits: paid, spendControlReached: true }]) {
    let time = start
    const probes = new QuotaProbes(() => time)
    const tracker = new QuotaCooldownTracker({ now: () => time })
    await probes.read(route, { probe: () => parse({ ...exhausted, ...fields }) })
    assert.equal(probes.creditsAt(route), undefined)
    time += QUOTA_TTL_MS + 1
    const view = probes.peek(route)
    assert.notEqual(view.stale, true)
    assert.equal(view.creditsAvailable, false)
    assert.equal(tracker.cooldownOf(route, { quotaView: view })?.cooldownUntil, primary.resetsAt * 1000)
    assert.equal(tracker.markExhausted(route, { quotaView: view }).cooldownUntil, primary.resetsAt * 1000)
  }

  let time = start
  const probes = new QuotaProbes(() => time)
  const tracker = new QuotaCooldownTracker({ now: () => time })
  probes.ingestLive(route, parse(exhausted).groups[0].windows, { creditsAvailable: true })
  assert.equal(probes.creditsAt(route), start)
  time += 1_000
  probes.ingestLive(route, [], { creditsAvailable: false })
  assert.equal(probes.creditsAt(route), undefined)
  time += QUOTA_TTL_MS + 1
  const view = probes.peek(route)
  assert.notEqual(view.stale, true)
  assert.equal(view.creditsAvailable, false)
  assert.equal(tracker.cooldownOf(route, { quotaView: view })?.cooldownUntil, primary.resetsAt * 1000)
  assert.equal(tracker.markExhausted(route, { quotaView: view }).cooldownUntil, primary.resetsAt * 1000)
})


// R5: findings from the 02:30 Auto-Review.

test('R5: spendControlReached false without a credits field is not read as reported zero credits', () => {
  const view = parse({ ...exhausted, spendControlReached: false })
  assert.equal(Object.hasOwn(view, 'creditsAvailable'), false)
})

test('R5: readRouteQuota falls back to view.fetchedAt when creditsAt is invalidated across the await', async t => {
  let time = start
  const { bots, engine, read } = await host(t, () => time)
  engine.readRateLimits = async () => ({ rateLimitsByLimitId: { codex: { primary, secondary, credits: paid } } })
  bots.main = block(time + 5)
  const originalRead = QuotaProbes.prototype.read
  t.mock.method(QuotaProbes.prototype, 'read', async function (...args) {
    const view = await originalRead.apply(this, args)
    this.invalidate(args[0], { dropLastGood: true })
    return view
  })
  const view = await read()
  assert.equal(view.creditsAvailable, true)
  assert.ok(bots.main.blocked, 'a Bot blocked after the probe must stay blocked when creditsAt was cleared')
})

test('R5: a healthy credit-only update releases Bots blocked after the older meter snapshot', async t => {
  let time = start
  const { bots, engine, update, rt } = await host(t, () => time)
  engine.readRateLimits = async () => ({
    rateLimitsByLimitId: {
      codex: {
        primary: { ...primary, usedPercent: 10 },
        secondary: { ...secondary, usedPercent: 10 },
        credits: paid,
      },
    },
  })
  const first = await rt.localAgentsEndpoint('local-agent-quota', { route, refresh: true })
  assert.equal(first.creditsAvailable, true)
  assert.equal(first.stale, undefined)
  time += 1000
  update({ credits: paid })
  bots.main = block(first.fetchedAt + 500)
  const view = await rt.localAgentsEndpoint('local-agent-quota', { route, refresh: false })
  assert.equal(view.creditsAvailable, true)
  assert.equal(bots.main.blocked, undefined, 'a Bot blocked before the newer credit-only reading must be released')
})
