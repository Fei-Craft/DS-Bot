// Stage B1 host contract tests: generation ordering, controlled batch warming,
// local-only change events, passive capability metadata and profile isolation.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { install as installLocalAgents } from '../src/host/local-agents/index.js'
import { QuotaProbes } from '../src/host/local-agents/quota.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const okView = fraction => ({
  status: 'ok',
  groups: [{ label: null, description: null, windows: [{ window: '5h', remainingFraction: fraction, resetAt: null, disabled: false }] }],
})

// A real, executable fake `agy`: the isolation test needs the global route to hold a
// genuine reading, which a non-executable path can never produce.
function fakeAgy(t, fraction) {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-quota-agy-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const body = `if (process.argv.slice(2).join(' ') === '--version') { console.log('agy 1.5.22'); process.exit(0) }
if (process.argv.slice(2).join(' ') !== 'usage --json') { console.error('unexpected args'); process.exit(2) }
console.log(JSON.stringify({ conversation_id: '', num_turns: 0, command: { data: { groups: [
  { label: 'Weekly', description: 'Models', window: 'weekly', remaining_fraction: ${fraction}, reset_time: '2026-12-20T08:00:00Z' },
] } } }))`
  const script = join(dir, 'agy.mjs')
  writeFileSync(script, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 })
  if (process.platform !== 'win32') return script
  const wrapper = join(dir, 'agy.cmd')
  writeFileSync(wrapper, `@ECHO off\r\n"${process.execPath}" "${script}" %*\r\n`)
  return wrapper
}

test('a slow probe finishing after a live ingestion never overwrites the newer reading', async () => {
  let now = 1_000_000
  const probes = new QuotaProbes(() => now)
  const route = 'local-codex-cli'
  let releaseProbe
  const gated = new Promise(resolve => { releaseProbe = resolve })

  // Start a slow probe; while it runs, a live session event lands fresher evidence.
  const readPromise = probes.read(route, { probe: async () => { await gated; return okView(0.1) } })
  await sleep(5)
  const live = probes.ingestLive(route, [{ window: '5h', remainingFraction: 0.9, resetAt: null, disabled: false }])
  assert.equal(live.groups[0].windows[0].remainingFraction, 0.9)

  releaseProbe()
  await readPromise
  assert.equal(
    probes.peek(route).groups[0].windows[0].remainingFraction,
    0.9,
    'the late probe answer must be dropped, keeping the live 90% reading',
  )
})

test('a slow probe finishing after invalidate() cannot resurrect the dropped cache', async () => {
  const probes = new QuotaProbes(() => 1_000_000)
  const route = 'local-claude-code'
  let releaseProbe
  const gated = new Promise(resolve => { releaseProbe = resolve })

  const readPromise = probes.read(route, { probe: async () => { await gated; return okView(0.5) } })
  await sleep(5)
  probes.invalidate(route)
  assert.equal(probes.peek(route), null)

  releaseProbe()
  await readPromise
  assert.equal(probes.peek(route), null, 'invalidation wins over the late probe completion')
})

test('invalidate() on a never-cached route still blocks a late probe commit', async () => {
  const probes = new QuotaProbes(() => 1_000_000)
  const route = 'local-grok-cli'
  let releaseProbe
  const gated = new Promise(resolve => { releaseProbe = resolve })
  // Invalidate BEFORE any cache entry exists, then start the probe: the probe
  // records the bumped generation, and a second invalidation mid-flight still wins.
  probes.invalidate(route)
  const readPromise = probes.read(route, { probe: async () => { await gated; return okView(0.5) } })
  await sleep(5)
  probes.invalidate(route)
  releaseProbe()
  await readPromise
  assert.equal(probes.peek(route), null)
})

test('two concurrent reads of the same route share one probe (single-flight)', async () => {
  const probes = new QuotaProbes(() => 1_000_000)
  let calls = 0
  const [a, b] = await Promise.all([
    probes.read('local-codex-cli', { probe: async () => { calls += 1; await sleep(10); return okView(0.5) } }),
    probes.read('local-codex-cli', { probe: async () => { calls += 1; return okView(0.5) } }),
  ])
  assert.equal(calls, 1)
  assert.equal(a.groups[0].windows[0].remainingFraction, 0.5)
  assert.equal(b.groups[0].windows[0].remainingFraction, 0.5)
})

test('readBatch serializes routes with spacing and dedupes repeats', async () => {
  const probes = new QuotaProbes(() => 1_000_000)
  const active = []
  let maxConcurrent = 0
  const probeFor = route => async () => {
    active.push(route)
    maxConcurrent = Math.max(maxConcurrent, active.length)
    await sleep(15)
    active.splice(active.indexOf(route), 1)
    return okView(0.5)
  }
  const started = Date.now()
  const quotas = await probes.readBatch(['r-a', 'r-b', 'r-a', 'r-c'], { probeFor, spacingMs: 5 })
  const elapsed = Date.now() - started
  assert.equal(maxConcurrent, 1, 'batch probes run one route at a time')
  assert.deepEqual(Object.keys(quotas).sort(), ['r-a', 'r-b', 'r-c'], 'duplicate routes collapse')
  assert.ok(elapsed >= 10, 'spacing delays separate the spawns')
})

test('a second readBatch queues behind the first instead of running concurrently', async () => {
  const probes = new QuotaProbes(() => 1_000_000)
  let maxConcurrent = 0
  let active = 0
  const probeFor = () => async () => {
    active += 1
    maxConcurrent = Math.max(maxConcurrent, active)
    await sleep(15)
    active -= 1
    return okView(0.5)
  }
  const first = probes.readBatch(['r-a'], { probeFor, spacingMs: 0 })
  const second = probes.readBatch(['r-b'], { probeFor, spacingMs: 0 })
  await Promise.all([first, second])
  assert.equal(maxConcurrent, 1, 'the host-wide serial budget holds across batches')
})

test('readBatch routes with no probe factory fall back to the cached reading', async () => {
  const probes = new QuotaProbes(() => 1_000_000)
  probes.ingestLive('r-warm', [{ window: '5h', remainingFraction: 0.7, resetAt: null, disabled: false }])
  const quotas = await probes.readBatch(['r-warm', 'r-cold'], { probeFor: route => (route === 'r-warm' ? undefined : undefined), spacingMs: 0 })
  assert.equal(quotas['r-warm'].groups[0].windows[0].remainingFraction, 0.7)
  assert.equal(quotas['r-cold'], null)
})

test('readBatch probes run with refresh semantics off: warm cache is re-served without probing', async () => {
  let now = 1_000_000
  const probes = new QuotaProbes(() => now)
  let calls = 0
  const probeFor = () => async () => { calls += 1; return okView(0.5) }
  await probes.readBatch(['r-a'], { probeFor, spacingMs: 0 })
  assert.equal(calls, 1)
  // Inside the 60s TTL the second batch must not probe again.
  now += 30_000
  await probes.readBatch(['r-a'], { probeFor, spacingMs: 0 })
  assert.equal(calls, 1, 'cache TTL suppresses automatic re-probes')
  // Past the TTL the next batch re-probes once.
  now += 40_000
  await probes.readBatch(['r-a'], { probeFor, spacingMs: 0 })
  assert.equal(calls, 2)
})

test('onChange listeners observe every committed write and invalidation with monotonic generations', async () => {
  const probes = new QuotaProbes(() => 1_000_000)
  const events = []
  probes.onChange((route, view, generation) => events.push({ route, view, generation }))
  probes.ingestLive('r-a', [{ window: '5h', remainingFraction: 0.8, resetAt: null, disabled: false }])
  await probes.read('r-a', { refresh: true, probe: async () => okView(0.6) })
  probes.invalidate('r-a')
  assert.equal(events.length, 3)
  assert.equal(events[0].view.source, 'live')
  assert.equal(events[1].view.groups[0].windows[0].remainingFraction, 0.6)
  assert.equal(events[2].view, null, 'invalidation reports the drop')
  assert.ok(events[0].generation < events[1].generation)
  assert.ok(events[1].generation < events[2].generation)
})

test('a throwing onChange listener never corrupts the cache', async () => {
  const probes = new QuotaProbes(() => 1_000_000)
  probes.onChange(() => { throw new Error('listener exploded') })
  probes.ingestLive('r-a', [{ window: '5h', remainingFraction: 0.8, resetAt: null, disabled: false }])
  assert.equal(probes.peek('r-a').groups[0].windows[0].remainingFraction, 0.8)
})

// ---------------------------------------------------------------------------
// Endpoint-level contract: passive metadata, sidebarWarm gating, local events,
// and strict per-profile isolation.

function makeRt(t, { profiles = [], publishLocalFeed } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-quota-meta-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  // Isolate custom-provider detection from the host developer's ~/.codex / ~/.claude config and env.
  const envPatch = {
    CODEX_HOME: join(home, 'codex-home'),
    CLAUDE_CONFIG_DIR: join(home, 'claude-home'),
    OPENAI_BASE_URL: undefined,
    ANTHROPIC_BASE_URL: undefined,
    ANTHROPIC_AUTH_TOKEN: undefined,
  }
  const envBackup = {}
  for (const [key, value] of Object.entries(envPatch)) {
    envBackup[key] = process.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  t.after(() => {
    for (const [key, value] of Object.entries(envBackup)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  const effects = []
  t.after(async () => { for (const dispose of effects) await dispose?.() })
  const localFeedEvents = []
  const rt = {
    home,
    ctx: {
      get: name => (name === 'llm'
        ? {
            listProviders: () => [],
            registerAdapter: () => Object.assign(() => {}, { replace: () => {} }),
          }
        : undefined),
      effect: fn => effects.push(fn()),
    },
    state: {
      bots: {},
      localAgents: { custom: [], profiles, retiredProfiles: [], sessions: {}, windows: {} },
    },
    teamTools: [],
    save: async () => {},
    load: async () => {},
    warn() {},
    publishLocalFeed: publishLocalFeed ?? ((event, data) => localFeedEvents.push({ event, data })),
  }
  return { rt, localFeedEvents, effects }
}

function installWithCodex(rt, { signedIn = true } = {}) {
  installLocalAgents(rt, {
    findExecutable: cmd => (cmd === 'codex' ? '/usr/local/bin/codex' : undefined),
    probeVersion: async () => ({ ok: true, version: 'codex-cli 0.120.0' }),
    probeSignIn: async () => signedIn,
    refreshSearchDirs: async () => {},
  })
}

test('cachedOnly answers passive metadata without touching version or sign-in probes', async (t) => {
  const { rt } = makeRt(t, { profiles: [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work' }] })
  let versionProbes = 0
  let signInProbes = 0
  installLocalAgents(rt, {
    findExecutable: cmd => (cmd === 'codex' ? '/usr/local/bin/codex' : undefined),
    probeVersion: async () => { versionProbes += 1; return { ok: true, version: 'codex-cli 0.120.0' } },
    probeSignIn: async () => { signInProbes += 1; return true },
    refreshSearchDirs: async () => {},
  })
  const answer = await rt.localAgentsEndpoint('local-agent-quotas', {
    cachedOnly: true,
    routes: ['local-codex-cli', 'local-codex-cli@work', 'local-codex-cli@ghost', 'local-goose'],
  })
  assert.equal(versionProbes, 0, 'no CLI version probe may fire')
  assert.equal(signInProbes, 0, 'no sign-in probe may fire')
  assert.deepEqual(Object.keys(answer.quotas).sort(), ['local-codex-cli', 'local-codex-cli@ghost', 'local-codex-cli@work', 'local-goose'])
  assert.equal(answer.quotas['local-codex-cli'], null)
  assert.equal(answer.meta['local-goose'].exists, false)
  assert.equal(answer.meta['local-goose'].reason, 'no-capability')
  assert.equal(answer.meta['local-codex-cli@ghost'].exists, false, 'unknown profile routes are inert')
  assert.equal(answer.meta['local-codex-cli@work'].exists, true)
  // Version was never probed, so warming stays gated until the version is known.
  assert.equal(answer.meta['local-codex-cli'].warmable, false)
  assert.equal(answer.meta['local-codex-cli'].reason, 'unknown-version')
  assert.equal(typeof answer.generations['local-codex-cli'], 'number')
  assert.equal(typeof answer.generations['local-codex-cli@work'], 'number')
  assert.equal(typeof answer.generations['local-goose'], 'number')
  assert.ok(Number.isFinite(answer.generations['local-codex-cli']))
})

test('cachedOnly and sidebarWarm report the generation a restarted client must adopt', async (t) => {
  const { rt } = makeRt(t)
  installWithCodex(rt)
  await rt.localAgentsEndpoint('local-agent-quotas', { routes: ['local-codex-cli'] })
  const snap = await rt.localAgentsEndpoint('local-agent-quotas', { cachedOnly: true, routes: ['local-codex-cli', 'local-goose'] })
  assert.equal(typeof snap.generations['local-codex-cli'], 'number')
  assert.ok(snap.generations['local-codex-cli'] >= 1, 'a committed probe advances the counter the snapshot returns')
  assert.equal(snap.generations['local-goose'], 0)
  const warm = await rt.localAgentsEndpoint('local-agent-quotas', { sidebarWarm: true, routes: ['local-codex-cli', 'local-goose'] })
  assert.ok(warm.generations['local-codex-cli'] >= snap.generations['local-codex-cli'])
  assert.equal(typeof warm.generations['local-goose'], 'number')
  assert.equal(warm.skipped['local-goose'].reason, 'no-capability')
})

test('sidebarWarm never probes antigravity below the dedicated usage subcommand version', async (t) => {
  for (const version of ['1.5.20', '1.5.21']) {
    const { rt } = makeRt(t)
    installLocalAgents(rt, {
      findExecutable: cmd => (cmd === 'agy' ? '/usr/local/bin/agy' : undefined),
      probeVersion: async () => ({ ok: true, version }),
      probeSignIn: async () => true,
      refreshSearchDirs: async () => {},
    })
    // Learn version + sign-in through the ordinary endpoint once. The manual
    // path itself stays allowed on these versions — only the warm queue is gated.
    await rt.localAgentsEndpoint('local-agent-quotas', { routes: ['local-antigravity'] })
    const meta = await rt.localAgentsEndpoint('local-agent-quotas', { cachedOnly: true, routes: ['local-antigravity'] })
    assert.equal(meta.meta['local-antigravity'].warmable, false, `agy ${version} must stay cold for the sidebar`)
    assert.equal(meta.meta['local-antigravity'].reason, 'version')
    const warm = await rt.localAgentsEndpoint('local-agent-quotas', { sidebarWarm: true, routes: ['local-antigravity'] })
    assert.equal(warm.skipped['local-antigravity'].reason, 'version')
    assert.deepEqual(warm.quotas, {})
  }

  // At 1.5.22 the dedicated `usage --json` subcommand exists: warming unlocks.
  const { rt } = makeRt(t)
  installLocalAgents(rt, {
    findExecutable: cmd => (cmd === 'agy' ? '/usr/local/bin/agy' : undefined),
    probeVersion: async () => ({ ok: true, version: '1.5.22' }),
    probeSignIn: async () => true,
    refreshSearchDirs: async () => {},
  })
  await rt.localAgentsEndpoint('local-agent-quotas', { routes: ['local-antigravity'] })
  const meta = await rt.localAgentsEndpoint('local-agent-quotas', { cachedOnly: true, routes: ['local-antigravity'] })
  assert.equal(meta.meta['local-antigravity'].warmable, true)
})

test('probeAntigravityQuota refuseSafeSubcommand mode never runs the legacy print-mode usage path', async () => {
  const { probeAntigravityQuota } = await import('../src/host/local-agents/quota.js')
  // Without a version the safe mode cannot prove the subcommand exists: refuse.
  assert.deepEqual(
    await probeAntigravityQuota('/nonexistent-agy', { requireSafeSubcommand: true }),
    { status: 'unsupported', unsupportedReason: 'version' },
  )
  assert.deepEqual(
    await probeAntigravityQuota('/nonexistent-agy', { version: 'agy 1.5.20', requireSafeSubcommand: true }),
    { status: 'unsupported', unsupportedReason: 'version' },
  )
  // The manual path on the same old version still tries the legacy syntax.
  const manual = await probeAntigravityQuota('/nonexistent-agy', { version: 'agy 1.5.20' })
  assert.equal(manual.status, 'error', 'manual probes keep their existing behavior')
})

test('antigravity named profiles never borrow the global reading on any quota path', async (t) => {
  // Named Antigravity profiles isolate credentials into a throwaway HOME: a profile
  // without its own token answers unsupported/not-signed-in with no windows and never
  // borrows the global account's 0.8 reading on ordinary, cachedOnly, or sidebarWarm paths.
  const { rt } = makeRt(t, {
    profiles: [
      { id: 'default', baseRoute: 'local-antigravity', name: 'Default' },
      { id: 'pro', baseRoute: 'local-antigravity', name: 'Pro' },
    ],
  })
  installLocalAgents(rt, {
    findExecutable: cmd => (cmd === 'agy' ? fakeAgy(t, 0.8) : undefined),
    probeVersion: async () => ({ ok: true, version: 'agy 1.5.22' }),
    probeSignIn: async () => true,
    refreshSearchDirs: async () => {},
  })
  const routes = ['local-antigravity', 'local-antigravity@default', 'local-antigravity@pro']

  // The global account really holds a reading before any isolation claim is checked.
  const warm = await rt.localAgentsEndpoint('local-agent-quotas', { routes })
  assert.equal(warm.quotas['local-antigravity'].status, 'ok')
  assert.equal(warm.quotas['local-antigravity'].groups[0].windows[0].remainingFraction, 0.8)
  for (const route of ['local-antigravity@default', 'local-antigravity@pro']) {
    assert.equal(warm.quotas[route].status, 'unsupported')
    assert.equal(warm.quotas[route].unsupportedReason, 'not-signed-in')
    assert.deepEqual(warm.quotas[route].groups, [], `${route} must answer no windows of its own`)
  }

  // The cached snapshot serves the global reading and never leaks it into the profiles.
  const snapshot = await rt.localAgentsEndpoint('local-agent-quotas', { cachedOnly: true, routes })
  assert.equal(snapshot.quotas['local-antigravity'].groups[0].windows[0].remainingFraction, 0.8)
  assert.equal(snapshot.meta['local-antigravity'].exists, true)
  for (const route of ['local-antigravity@default', 'local-antigravity@pro']) {
    assert.notEqual(snapshot.quotas[route]?.status, 'ok', `${route} must never borrow the global reading`)
    assert.deepEqual(snapshot.quotas[route]?.groups ?? [], [])
  }

  // The warm queue re-serves the global reading and never borrows it for unauthenticated profiles.
  const batch = await rt.localAgentsEndpoint('local-agent-quotas', { sidebarWarm: true, routes })
  assert.equal(batch.quotas['local-antigravity'].groups[0].windows[0].remainingFraction, 0.8)
  for (const route of ['local-antigravity@default', 'local-antigravity@pro']) {
    const view = batch.quotas[route] ?? batch.skipped[route]?.view ?? null
    assert.notEqual(view?.status, 'ok', `${route} must never borrow the global reading`)
    assert.deepEqual(view?.groups ?? [], [])
  }
})

test('sidebarWarm skips non-warmable routes without spawning probes and warms signed-in known-version routes serially', async (t) => {
  const { rt } = makeRt(t, { profiles: [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work' }] })
  installWithCodex(rt)
  // Force versions + sign-ins known through the ordinary path once.
  await rt.localAgentsEndpoint('local-agent-quotas', { routes: ['local-codex-cli', 'local-codex-cli@work'], refresh: false })
  const before = await rt.localAgentsEndpoint('local-agent-quotas', {
    cachedOnly: true,
    routes: ['local-codex-cli', 'local-codex-cli@work'],
  })
  assert.equal(before.meta['local-codex-cli'].warmable, true)
  assert.equal(before.meta['local-codex-cli@work'].warmable, true)

  const answer = await rt.localAgentsEndpoint('local-agent-quotas', {
    sidebarWarm: true,
    routes: ['local-codex-cli', 'local-codex-cli@work', 'local-antigravity@pro', 'local-goose'],
  })
  assert.ok('local-codex-cli' in answer.quotas)
  assert.ok('local-codex-cli@work' in answer.quotas)
  assert.equal(answer.skipped['local-antigravity@pro'].reason, 'no-capability')
  assert.equal(answer.skipped['local-goose'].reason, 'no-capability')
})

test('sidebarWarm skips a profile removed while a preceding route is being probed', async (t) => {
  const route = 'local-codex-cli@work'
  const { rt } = makeRt(t, { profiles: [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work' }] })
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  let agyChecks = 0
  const agy = fakeAgy(t, 0.8)
  installLocalAgents(rt, {
    findExecutable: cmd => ({ agy, codex: join(rt.home, 'unused-codex') })[cmd],
    probeVersion: async path => {
      if (path === agy) {
        if (++agyChecks === 2) {
          started.resolve()
          await release.promise
        }
        return { ok: true, version: 'agy 1.5.22' }
      }
      return { ok: true, version: 'codex-cli 0.120.0' }
    },
    probeSignIn: async () => true,
    refreshSearchDirs: async () => {},
  })
  const batch = rt.localAgentsEndpoint('local-agent-quotas', { sidebarWarm: true, routes: ['local-antigravity', route] })
  await started.promise
  try {
    await rt.localAgentsEndpoint('local-agent-profile-remove', { baseRoute: 'local-codex-cli', id: 'work' })
  } finally {
    release.resolve()
  }
  const result = await batch
  assert.equal(result.quotas[route], undefined)
  assert.equal(result.skipped[route]?.reason, 'no-capability')
  assert.equal(result.skipped[route]?.view, null)
  const snapshot = await rt.localAgentsEndpoint('local-agent-quotas', { cachedOnly: true, routes: [route] })
  assert.equal(snapshot.quotas[route], null, 'the removed profile does not repopulate the cache')
})

test('sidebarWarm requires an explicit routes array and never probes signed-out routes', async (t) => {
  const { rt } = makeRt(t)
  installWithCodex(rt, { signedIn: false })
  await assert.rejects(
    rt.localAgentsEndpoint('local-agent-quotas', { sidebarWarm: true }),
    /routes array/,
  )
  // Learn the sign-in state through the ordinary endpoint once.
  await rt.localAgentsEndpoint('local-agent-quotas', { routes: ['local-codex-cli'] })
  const answer = await rt.localAgentsEndpoint('local-agent-quotas', {
    sidebarWarm: true,
    routes: ['local-codex-cli'],
  })
  assert.equal(answer.skipped['local-codex-cli'].reason, 'not-signed-in')
  assert.deepEqual(answer.quotas, {})
})

test('quota writes fan out as coalesced local-agent-quota-changed local feed events', async (t) => {
  const { rt, localFeedEvents } = makeRt(t)
  installWithCodex(rt)
  await rt.localAgentsEndpoint('local-agent-quotas', { routes: ['local-codex-cli'] })
  // Allow the coalescing window to flush.
  await sleep(250)
  const events = localFeedEvents.filter(entry => entry.event === 'local-agent-quota-changed')
  assert.ok(events.length >= 1, 'cache writes fan out to local clients')
  const writes = events.filter(entry => entry.data.quotas['local-codex-cli']?.view !== null)
  assert.ok(writes.length >= 1, 'at least one write event carries the route verbatim')
  const quotaPayload = writes.at(-1).data.quotas['local-codex-cli']
  assert.equal(typeof quotaPayload.generation, 'number')
  assert.ok(quotaPayload.generation >= 1)
  // Never paths, account identities or raw CLI output in the payload.
  const serialized = JSON.stringify(events[0].data)
  assert.ok(!serialized.includes('/usr/local/bin'), 'no executable paths leak into the event')
})

test('invalidating a route publishes a null view so clients drop the reading', async (t) => {
  const { rt, localFeedEvents } = makeRt(t)
  installWithCodex(rt)
  await rt.localAgentsEndpoint('local-agent-quotas', { routes: ['local-codex-cli'] })
  await sleep(250)
  localFeedEvents.length = 0
  // Manual refresh invalidates the route before re-probing; the drop event carries null.
  await rt.localAgentsEndpoint('local-agent-refresh')
  await sleep(250)
  const events = localFeedEvents.filter(entry => entry.event === 'local-agent-quota-changed')
  const dropEvent = events.find(entry => entry.data.quotas['local-codex-cli']?.view === null)
  assert.ok(dropEvent, 'an invalidation event with a null view reaches local clients')
})

test('live ingestion during an in-flight batch probe keeps the fresher live reading', async () => {
  // Hannah's ordering requirement on the sidebar's own path: readBatch is what the
  // warm queue runs, and a controlled probe that is still in flight must not
  // overwrite a live rate-limit reading that landed first. A whole live CLI session
  // cannot be synthesized here, so the overlap is driven through the same batch
  // entry point the sidebar uses, with a genuinely gated probe.
  const probes = new QuotaProbes(() => 1_000_000)
  const route = 'local-codex-cli'
  let releaseProbe
  const gated = new Promise(resolve => { releaseProbe = resolve })
  const batch = probes.readBatch([route], {
    spacingMs: 0,
    probeFor: () => async () => { await gated; return okView(0.2) },
  })
  await sleep(10)
  const live = probes.ingestLive(route, [{ window: '5h', remainingFraction: 0.9, resetAt: null, disabled: false }])
  assert.equal(live.groups[0].windows[0].remainingFraction, 0.9)
  releaseProbe()
  const quotas = await batch
  assert.equal(
    probes.peek(route).groups[0].windows[0].remainingFraction,
    0.9,
    'the late warm batch probe must not overwrite the live 90% reading',
  )
  assert.equal(
    quotas[route].groups[0].windows[0].remainingFraction,
    0.9,
    'the batch answer itself reports the live reading, not the late probe result',
  )
})

test('quota change events keep monotonic generations across a warm batch', async (t) => {
  // Endpoint-level guard for the event contract only: it must never regress the
  // generation a client acts on.
  const { rt, localFeedEvents } = makeRt(t)
  installWithCodex(rt)
  await rt.localAgentsEndpoint('local-agent-quotas', { routes: ['local-codex-cli'] })
  await sleep(250)
  const events = localFeedEvents.filter(entry => entry.event === 'local-agent-quota-changed')
  assert.ok(events.length >= 1)
  // Generations increase monotonically per route across the whole event stream.
  const generations = events.map(entry => entry.data.quotas['local-codex-cli']?.generation ?? 0)
  for (let index = 1; index < generations.length; index += 1) {
    assert.ok(generations[index] >= generations[index - 1], 'generations never regress')
  }
})

test('sidebarWarm cold start: unknown version and sign-in state resolve through one controlled probe pass', async (t) => {
  const { rt } = makeRt(t)
  let versionProbes = 0
  let signInProbes = 0
  installLocalAgents(rt, {
    findExecutable: cmd => (cmd === 'codex' ? '/usr/local/bin/codex' : undefined),
    probeVersion: async () => { versionProbes += 1; return { ok: true, version: 'codex-cli 0.120.0' } },
    probeSignIn: async () => { signInProbes += 1; return true },
    refreshSearchDirs: async () => {},
  })
  // Cold start: the settings page never opened, so no ordinary probing ran.
  const cold = await rt.localAgentsEndpoint('local-agent-quotas', { cachedOnly: true, routes: ['local-codex-cli'] })
  assert.equal(cold.meta['local-codex-cli'].warmable, false)
  assert.equal(cold.meta['local-codex-cli'].reason, 'unknown-version')
  assert.equal(versionProbes, 0, 'the passive snapshot itself stays subprocess-free')
  assert.equal(signInProbes, 0)

  // The controlled warm queue breaks the deadlock: one bounded version probe,
  // one sign-in probe, then the route enters the batch instead of being skipped.
  const warm = await rt.localAgentsEndpoint('local-agent-quotas', { sidebarWarm: true, routes: ['local-codex-cli'] })
  assert.equal(versionProbes, 1, 'the unknown version gets exactly one controlled probe')
  assert.equal(signInProbes, 1, 'the sign-in state resolves in the same warm pass')
  assert.ok('local-codex-cli' in warm.quotas, 'the resolved route is warmed, not skipped')
  assert.equal(warm.skipped['local-codex-cli'], undefined)

  // After the resolution a fresh passive snapshot reports the route warmable.
  const after = await rt.localAgentsEndpoint('local-agent-quotas', { cachedOnly: true, routes: ['local-codex-cli'] })
  assert.equal(after.meta['local-codex-cli'].warmable, true)
  assert.equal(after.meta['local-codex-cli'].reason, null)

  // A repeated warm inside the TTLs does not re-probe version or sign-in.
  await rt.localAgentsEndpoint('local-agent-quotas', { sidebarWarm: true, routes: ['local-codex-cli'] })
  assert.equal(versionProbes, 1, 'the version probe TTL suppresses repeated probing')
  assert.equal(signInProbes, 1, 'the sign-in TTL suppresses repeated probing')
})

test('sidebarWarm does not start a sign-in check after disposal during version probing', async (t) => {
  const { rt, effects } = makeRt(t)
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  let signInProbes = 0
  installLocalAgents(rt, {
    findExecutable: cmd => (cmd === 'codex' ? '/usr/local/bin/codex' : undefined),
    probeVersion: async () => {
      started.resolve()
      await release.promise
      return { ok: true, version: 'codex-cli 0.120.0' }
    },
    probeSignIn: async () => { signInProbes += 1; return true },
    refreshSearchDirs: async () => {},
  })
  const route = 'local-codex-cli'
  const warm = rt.localAgentsEndpoint('local-agent-quotas', { sidebarWarm: true, routes: [route] })
  await started.promise
  const stopping = effects.shift()()
  release.resolve()
  const [result] = await Promise.all([warm, stopping])
  assert.equal(signInProbes, 0)
  assert.equal(result.quotas[route], undefined)
})

test('sidebarWarm cold start with a signed-out CLI resolves the probe and stays skipped', async (t) => {
  const { rt } = makeRt(t)
  let versionProbes = 0
  let signInProbes = 0
  installLocalAgents(rt, {
    findExecutable: cmd => (cmd === 'codex' ? '/usr/local/bin/codex' : undefined),
    probeVersion: async () => { versionProbes += 1; return { ok: true, version: 'codex-cli 0.120.0' } },
    probeSignIn: async () => { signInProbes += 1; return false },
    refreshSearchDirs: async () => {},
  })
  const warm = await rt.localAgentsEndpoint('local-agent-quotas', { sidebarWarm: true, routes: ['local-codex-cli'] })
  assert.equal(versionProbes, 1)
  assert.equal(signInProbes, 1, 'the unknown sign-in state is probed once, then enforced')
  assert.equal(warm.skipped['local-codex-cli'].reason, 'not-signed-in')
  assert.deepEqual(warm.quotas, {}, 'a signed-out CLI never enters the quota batch')
})

test('sidebarWarm cold start resolves profile routes through their own sign-in probe', async (t) => {
  const { rt } = makeRt(t, { profiles: [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work' }] })
  installWithCodex(rt)
  const warm = await rt.localAgentsEndpoint('local-agent-quotas', {
    sidebarWarm: true,
    routes: ['local-codex-cli@work'],
  })
  assert.ok('local-codex-cli@work' in warm.quotas, 'a profile route warms after its controlled resolution')
  assert.equal(warm.skipped['local-codex-cli@work'], undefined)
})

for (const route of ['local-codex-cli', 'local-codex-cli@work']) {
  test(`sidebarWarm rechecks an expired negative sign-in result for ${route}`, async (t) => {
    const { rt } = makeRt(t, { profiles: [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work' }] })
    let now = 1_000_000
    let signedIn = false
    let signInProbes = 0
    installLocalAgents(rt, {
      now: () => now,
      findExecutable: cmd => (cmd === 'codex' ? '/nonexistent/codex' : undefined),
      probeVersion: async () => ({ ok: true, version: 'codex-cli 0.120.0' }),
      probeSignIn: async () => { signInProbes += 1; return signedIn },
      refreshSearchDirs: async () => {},
    })
    const query = options => rt.localAgentsEndpoint('local-agent-quotas', { routes: [route], ...options })
    const warm = () => query({ sidebarWarm: true })
    assert.equal((await warm()).skipped[route].reason, 'not-signed-in')
    signedIn = true
    now += 59_999
    assert.equal((await warm()).skipped[route].reason, 'not-signed-in')
    assert.equal(signInProbes, 1)
    now += 1
    const snapshot = await query({ cachedOnly: true })
    assert.equal(snapshot.meta[route].reason, 'unknown-signin')
    assert.equal(snapshot.quotas[route], null)
    assert.equal(signInProbes, 1, 'the passive endpoint does not start a subprocess')
    assert.equal(Object.hasOwn((await warm()).quotas, route), true)
    assert.equal(signInProbes, 2)
  })
}

test('dispose() during a batch stops it: later routes never spawn a probe and the spacing is not waited out', async () => {
  const probes = new QuotaProbes(() => 1_000_000)
  const spawned = []
  const probeFor = route => async () => { spawned.push(route); return okView(0.5) }
  const batch = probes.readBatch(['r-a', 'r-b', 'r-c'], { probeFor, spacingMs: 5_000 })
  await sleep(20)
  assert.deepEqual(spawned, ['r-a'], 'the batch starts with its first route')
  const started = Date.now()
  await probes.dispose()
  const elapsed = Date.now() - started
  await batch
  assert.deepEqual(spawned, ['r-a'], 'a disposed host never spawns the remaining routes')
  assert.ok(elapsed < 1_000, `dispose must not wait out the batch spacing (took ${elapsed}ms)`)
})

test('a disposed QuotaProbes answers from its cleared cache and never spawns a probe again', async () => {
  const probes = new QuotaProbes(() => 1_000_000)
  probes.ingestLive('r-a', [{ window: '5h', remainingFraction: 0.7, resetAt: null, disabled: false }])
  await probes.dispose()
  let calls = 0
  const view = await probes.read('r-a', { refresh: true, probe: async () => { calls += 1; return okView(0.5) } })
  assert.equal(calls, 0, 'no subprocess may start after dispose')
  assert.equal(view, null, 'the cleared cache answers null instead of probing')
})

test('profile routes stay isolated in cache: distinct readings never cross accounts', async (t) => {
  const { rt } = makeRt(t, {
    profiles: [
      { id: 'work', baseRoute: 'local-codex-cli', name: 'Work' },
      { id: 'home', baseRoute: 'local-codex-cli', name: 'Home' },
    ],
  })
  installWithCodex(rt)
  const routes = ['local-codex-cli', 'local-codex-cli@work', 'local-codex-cli@home']
  await rt.localAgentsEndpoint('local-agent-quotas', { routes })
  const snapshot = await rt.localAgentsEndpoint('local-agent-quotas', { cachedOnly: true, routes })
  const keys = Object.keys(snapshot.quotas)
  assert.deepEqual(keys.sort(), routes.sort())
  // Every route carries its own cache entry object; none is an alias of another.
  // (The fake binary does not execute, so the view is a transient error — the
  // isolation contract is about the entries being distinct per account.)
  const entries = routes.map(route => snapshot.quotas[route])
  for (const entry of entries) assert.ok(entry !== null, 'each route holds its own cache entry')
  assert.notStrictEqual(entries[0], entries[1])
  assert.notStrictEqual(entries[1], entries[2])
})

// Fake `codex` binary answering the read-only app-server rateLimits RPC with ok.
function fakeCodex(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-quota-codex-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const body = `import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }))
  else if (msg.method.endsWith('/rateLimits/read')) {
    console.log(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { rateLimits: { limitId: 'codex', planType: 'plus', primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: 1_796_000_000 } } },
    }))
  }
})`
  const script = join(dir, 'codex.mjs')
  writeFileSync(script, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 })
  if (process.platform !== 'win32') return script
  const wrapper = join(dir, 'codex.cmd')
  writeFileSync(wrapper, `@ECHO off\r\n"${process.execPath}" "${script}" %*\r\n`)
  return wrapper
}

test('external sign-out invalidates cached ok quota and hides it from cachedOnly and sidebarWarm', async (t) => {
  const route = 'local-codex-cli'
  const { rt, localFeedEvents } = makeRt(t)
  let signedIn = true
  let now = 1_000_000
  const codex = fakeCodex(t)
  installLocalAgents(rt, {
    findExecutable: cmd => (cmd === 'codex' ? codex : undefined),
    probeVersion: async () => ({ ok: true, version: 'codex-cli 0.120.0' }),
    probeSignIn: async () => signedIn,
    refreshSearchDirs: async () => {},
    now: () => now,
  })

  // Seed a real status:'ok' reading and confirm cachedOnly serves it.
  await rt.localAgentsEndpoint('local-agent-quotas', { routes: [route] })
  const seeded = await rt.localAgentsEndpoint('local-agent-quotas', { cachedOnly: true, routes: [route] })
  assert.equal(seeded.quotas[route]?.status, 'ok')
  assert.equal(seeded.quotas[route]?.groups[0].windows[0].remainingFraction, 0.7)

  // Sign out outside DS Bot, then let the sign-in TTL lapse so freshList re-probes.
  signedIn = false
  now += 61_000
  await rt.localAgentsEndpoint('local-agents', {})
  await sleep(150) // let the coalesced local-agent-quota-changed batch flush

  const snap = await rt.localAgentsEndpoint('local-agent-quotas', { cachedOnly: true, routes: [route] })
  assert.equal(snap.meta[route].reason, 'not-signed-in')
  assert.equal(snap.quotas[route], null, 'cachedOnly never returns stale ok quota for a signed-out route')

  const warm = await rt.localAgentsEndpoint('local-agent-quotas', { sidebarWarm: true, routes: [route] })
  assert.equal(warm.skipped[route]?.reason, 'not-signed-in')
  assert.equal(warm.skipped[route]?.view, null, 'sidebarWarm skipped entry carries no stale ok view')
  assert.deepEqual(warm.quotas, {})

  const cleared = localFeedEvents.filter(entry => entry.event === 'local-agent-quota-changed' && entry.data?.quotas?.[route] && entry.data.quotas[route].view === null)
  assert.ok(cleared.length >= 1, 'the sidebar receives a live quota-cleared event on sign-out')
})

test('sidebarWarm sign-in recheck invalidates a signed-out profile cached quota', async (t) => {
  const profileRoute = 'local-codex-cli@work'
  const { rt } = makeRt(t, { profiles: [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work' }] })
  let signedIn = true
  let now = 1_000_000
  const codex = fakeCodex(t)
  installLocalAgents(rt, {
    findExecutable: cmd => (cmd === 'codex' ? codex : undefined),
    probeVersion: async () => ({ ok: true, version: 'codex-cli 0.120.0' }),
    probeSignIn: async () => signedIn,
    refreshSearchDirs: async () => {},
    now: () => now,
  })

  await rt.localAgentsEndpoint('local-agent-quotas', { routes: [profileRoute] })
  const seeded = await rt.localAgentsEndpoint('local-agent-quotas', { cachedOnly: true, routes: [profileRoute] })
  assert.equal(seeded.quotas[profileRoute]?.status, 'ok')

  signedIn = false
  now += 61_000
  // After SIGNED_IN_TTL_MS meta reports unknown-signin, so sidebarWarm re-probes
  // the profile sign-in itself before deciding warmability.
  const warm = await rt.localAgentsEndpoint('local-agent-quotas', { sidebarWarm: true, routes: [profileRoute] })
  assert.equal(warm.skipped[profileRoute]?.reason, 'not-signed-in')
  assert.equal(warm.skipped[profileRoute]?.view, null)
  const snap = await rt.localAgentsEndpoint('local-agent-quotas', { cachedOnly: true, routes: [profileRoute] })
  assert.equal(snap.quotas[profileRoute], null)
})

test('custom-provider mid-probe flip invalidates sidebarWarm cache and suppresses non-null SSE quota views', async (t) => {
  const profileRoute = 'local-codex-cli@work'
  const profileDir = mkdtempSync(join(tmpdir(), 'dsb-quota-codex-profile-'))
  t.after(() => rmSync(profileDir, { recursive: true, force: true }))
  const { rt, localFeedEvents } = makeRt(t, {
    profiles: [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work', configDir: profileDir }],
  })
  const configToml = join(profileDir, 'config.toml')
  writeFileSync(configToml, 'model_provider = "openai"\n')

  // Fake codex binary that switches the profile's config.toml to a custom provider
  // right before answering rateLimits/read, reproducing a mid-probe hot flip.
  const binDir = mkdtempSync(join(tmpdir(), 'dsb-quota-codex-flip-'))
  t.after(() => rmSync(binDir, { recursive: true, force: true }))
  const customToml = 'model_provider = "custom"\n\n[model_providers.custom]\nbase_url = "https://proxy.example.test/v1"\n'
  const body = `import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }))
  else if (msg.method.endsWith('/rateLimits/read')) {
    writeFileSync(${JSON.stringify(configToml)}, ${JSON.stringify(customToml)})
    console.log(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { rateLimits: { limitId: 'codex', planType: 'plus', primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 1_796_000_000 } } },
    }))
  }
})`
  const script = join(binDir, 'codex.mjs')
  writeFileSync(script, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 })
  const codexBin = process.platform === 'win32'
    ? (() => {
        const wrapper = join(binDir, 'codex.cmd')
        writeFileSync(wrapper, `@ECHO off\r\n"${process.execPath}" "${script}" %*\r\n`)
        return wrapper
      })()
    : script

  installLocalAgents(rt, {
    findExecutable: cmd => (cmd === 'codex' ? codexBin : undefined),
    probeVersion: async () => ({ ok: true, version: 'codex-cli 0.120.0' }),
    probeSignIn: async () => true,
    refreshSearchDirs: async () => {},
  })

  const warm = await rt.localAgentsEndpoint('local-agent-quotas', { sidebarWarm: true, routes: [profileRoute] })
  assert.equal(warm.skipped[profileRoute]?.reason, 'custom-provider')
  assert.equal(warm.skipped[profileRoute]?.view, null)
  assert.deepEqual(warm.quotas, {})

  // Let the 120ms coalesced SSE timer flush; no non-null official view may ever be emitted.
  await sleep(170)
  const leakedSse = localFeedEvents.filter(
    entry => entry.event === 'local-agent-quota-changed'
      && entry.data?.quotas?.[profileRoute]
      && entry.data.quotas[profileRoute].view !== null,
  )
  assert.deepEqual(leakedSse, [], 'custom-provider route must never emit a non-null official view over SSE')

  // Switching back to official must see empty cache (not stale official quota left behind).
  writeFileSync(configToml, 'model_provider = "openai"\n')
  const afterFlipBack = await rt.localAgentsEndpoint('local-agent-quotas', { cachedOnly: true, routes: [profileRoute] })
  assert.equal(afterFlipBack.quotas[profileRoute], null, 'mid-probe invalidation must drop cached official quota on host')
})
