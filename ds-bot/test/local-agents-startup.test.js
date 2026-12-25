import assert from 'node:assert/strict'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, LlmRuntime } from '@deepseek-ai/dsh-llm'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { CodexEngine } from '../src/host/local-agents/codex.js'
import { install } from '../src/host/local-agents/index.js'
import { ENGINES } from '../src/host/local-agents/engines.js'
import { probeSignIn as realProbeSignIn, refreshSearchDirs } from '../src/host/local-agents/discover.js'
import { fakeContext } from './fake-ctx.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { install as modelsInstall } from '../src/host/models.js'

const fixture = name => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))
const makeEngine = (kind, args = []) => new (kind === 'acp' ? AcpEngine : CodexEngine)(
  'local-test', { name: 'Test CLI', command: process.execPath, args: [fixture('fake-local-startup.mjs'), ...args] },
  { findExecutable: path => path },
)

async function localHost(t) {
  await refreshSearchDirs()
  for (const [route, spec] of Object.entries(ENGINES)) {
    ENGINES[route] = { ...spec, command: process.execPath, commands: [process.execPath] }
    t.after(() => { ENGINES[route] = spec })
  }
  const owner = new Context()
  const llm = new LlmRuntime(owner)
  const ctx = fakeContext({ services: { llm } })
  const warnings = []
  const rt = { ctx, state: { bots: {}, localAgents: { custom: [], sessions: {} } }, warn: (...args) => warnings.push(args), save: async () => {} }
  t.after(async () => { await ctx.dispose(); await owner.fiber.dispose() })
  return { llm, rt, warnings }
}

test('startup skips a taken CLI route and registers the other routes (#1390)', async (t) => {
  const { llm, rt, warnings } = await localHost(t)
  const other = new LlmAdapter()
  other.providerInfo = id => ({ id, name: 'Other adapter' })
  llm.registerAdapter(['local-opencode'], other)
  assert.doesNotThrow(() => install(rt))
  await setImmediate()
  assert.equal(llm.listProviders().find(p => p.id === 'local-opencode').name, 'Other adapter')
  assert.ok(llm.listProviders().some(p => p.id === 'local-codex-cli'))
  assert.ok(warnings.some(args => args.join(' ').includes('local-opencode')))
})

test('OpenCode provider and detected local OpenCode CLI coexist (#1390)', async (t) => {
  const { llm, rt } = await localHost(t)
  llm.registerAdapter(['opencode'], new LlmAdapter())
  install(rt)
  await setImmediate()
  assert.ok(llm.listProviders().some(p => p.id === 'opencode'))
  assert.ok(llm.listProviders().some(p => p.id === 'local-opencode'))
})

test('local agent quota is manual, cached and single-flight, even for refresh', async (t) => {
  const { rt } = await localHost(t)
  const route = 'local-antigravity'
  let calls = 0
  ENGINES[route].quota = {
    ...ENGINES[route].quota,
    async probe() {
      calls += 1
      await delay(10)
      return { status: 'ok', groups: [] }
    },
  }
  let now = 10_000
  install(rt, {
    probeVersion: async () => ({ ok: true, version: 'agy 1.5.20' }),
    probeSignIn: async () => null,
    now: () => now,
  })
  const quota = (body = {}) => rt.localAgentsEndpoint('local-agent-quota', { route, ...body })
  const agents = await rt.localAgentsEndpoint('local-agents', {})
  assert.equal(agents.detected.find(agent => agent.route === route).supportsQuota, true)
  assert.equal(calls, 0)
  assert.equal((await quota({ route: 'local-goose' })).status, 'unsupported')
  assert.equal((await quota({ route: 'local-antigravity@work' })).status, 'unsupported')
  assert.equal(calls, 0)

  const [first, joined] = await Promise.all([quota(), quota({ refresh: true })])
  assert.deepEqual(first, { status: 'ok', fetchedAt: now, groups: [], unsupportedReason: null, error: null })
  assert.deepEqual(joined, first)
  assert.equal(calls, 1)
  now += 1000
  assert.deepEqual(await quota(), first)
  // Cached snapshot is surfaced in local-agents without spawning a probe.
  const cachedAgents = await rt.localAgentsEndpoint('local-agents', {})
  assert.deepEqual(cachedAgents.detected.find(agent => agent.route === route).quota, first)
  assert.equal(calls, 1)
  const [refresh, whileRefreshing] = await Promise.all([quota({ refresh: true }), quota()])
  assert.equal(refresh.fetchedAt, now)
  assert.deepEqual(whileRefreshing, refresh)
  assert.equal(calls, 2)
  now += 61_000
  assert.equal((await quota()).fetchedAt, now)
  assert.equal(calls, 3)

  // Batch endpoint returns cached snapshots without probing when cachedOnly is set.
  const batchCached = await rt.localAgentsEndpoint('local-agent-quotas', { routes: [route], cachedOnly: true })
  assert.equal(batchCached.quotas[route].fetchedAt, now)
  assert.equal(calls, 3)
})

test('quota skips signed-out CLIs without spawning a probe', async (t) => {
  const { rt } = await localHost(t)
  const route = 'local-antigravity'
  ENGINES[route].quota = {
    ...ENGINES[route].quota,
    probe: t.mock.fn(),
  }
  install(rt, {
    probeVersion: async () => ({ ok: true, version: 'agy 1.5.22' }),
    probeSignIn: async () => false,
  })
  await rt.localAgentsEndpoint('local-agents', {})
  const view = await rt.localAgentsEndpoint('local-agent-quota', { route })
  assert.equal(view.status, 'unsupported')
  assert.equal(view.unsupportedReason, 'not-signed-in')
  assert.equal(ENGINES[route].quota.probe.mock.callCount(), 0)
})

test('quota does not run /usage on an older CLI', async (t) => {
  const { rt } = await localHost(t)
  const route = 'local-antigravity'
  ENGINES[route].quota = {
    ...ENGINES[route].quota,
    probe: t.mock.fn(),
  }
  let version = 'agy 1.5.20'
  install(rt, {
    probeVersion: async () => ({ ok: true, version }),
    probeSignIn: async () => null,
  })
  const agents = await rt.localAgentsEndpoint('local-agents', {})
  assert.equal(agents.detected.find(agent => agent.route === route).supportsQuota, true)
  version = 'agy 1.5.19'
  const view = await rt.localAgentsEndpoint('local-agent-quota', { route })
  assert.equal(view.status, 'unsupported')
  assert.equal(view.unsupportedReason, 'version')
  assert.equal(ENGINES[route].quota.probe.mock.callCount(), 0)
})

test('replace skips a newly taken custom route and retains its own routes (#1390)', async (t) => {
  const { llm, rt } = await localHost(t)
  install(rt)
  await setImmediate()
  llm.registerAdapter(['local-acp-taken'], new LlmAdapter())
  rt.state.localAgents.custom.push({ id: 'taken', name: 'Taken', command: process.execPath, args: [] }, { id: 'remove', name: 'Remove', command: process.execPath, args: [] })
  await assert.doesNotReject(rt.localAgentsEndpoint('local-agent-remove', { id: 'remove' }))
  assert.ok(llm.listProviders().some(p => p.id === 'local-codex-cli'))
  assert.equal(llm.listProviders().find(p => p.id === 'local-acp-taken').name, 'local-acp-taken')
})

test('startup with every detected route taken leaves the other adapter intact (#1390)', async (t) => {
  const { llm, rt } = await localHost(t)
  llm.registerAdapter(Object.keys(ENGINES), new LlmAdapter())
  install(rt)
  await setImmediate()
  assert.deepEqual(llm.listProviders().map(p => p.id), Object.keys(ENGINES))
  assert.ok(llm.listProviders().every(p => p.name === p.id))
})

test('initial scan failures are logged rather than unhandled (#1390)', async (t) => {
  const { llm, rt, warnings } = await localHost(t)
  t.mock.method(llm, 'registerAdapter', () => { throw new Error('registry unavailable') })
  install(rt)
  await setImmediate()
  assert.ok(warnings.some(args => args.join(' ').includes('registry unavailable')))
})

test('synchronous route registration failures do not abort installation (#1390)', async (t) => {
  const { llm, rt, warnings } = await localHost(t)
  rt.state.bots.saved = { model: 'local-acp-saved/default' }
  t.mock.method(llm, 'registerAdapter', () => { throw new Error('registry unavailable') })
  assert.doesNotThrow(() => install(rt))
  await setImmediate()
  assert.ok(warnings.some(args => args.join(' ').includes('registry unavailable')))
  assert.equal(typeof rt.localAgentsEndpoint, 'function')
})

test('taken routes cannot be selected or probed as local agents (#1390)', async (t) => {
  const { llm, rt } = await localHost(t)
  const other = new LlmAdapter()
  other.listModels = async provider => [{ provider, id: 'other-model', name: 'Other model' }]
  llm.registerAdapter(['local-opencode', 'local-acp-taken'], other)
  rt.state.localAgents.custom.push({ id: 'taken', name: 'Taken', command: process.execPath, args: [] })
  const probes = []
  t.mock.method(LocalAgentAdapter.prototype, 'probeModels', async route => {
    probes.push(route)
    return [{ provider: route, id: 'cli-model', name: 'CLI model' }]
  })
  install(rt)
  modelsInstall(rt)
  await setImmediate()
  await t.test('model probes skip routes owned by another adapter', async () => {
    assert.deepEqual(await rt.localAgentModels('local-opencode'), [])
    assert.deepEqual(await rt.localAgentModels('local-acp-taken'), [])
    assert.deepEqual(probes, [])
    assert.equal((await rt.localAgentModels('local-codex-cli'))[0].id, 'cli-model')
  })
  await t.test('resolution rejects both the other adapter and CLI models', async () => {
    await assert.rejects(rt.resolveModel('local-opencode/other-model'), /not available/)
    await assert.rejects(rt.resolveModel('local-acp-taken/cli-model'), /not available/)
    assert.equal(await rt.resolveModel('local-codex-cli/default'), 'local-codex-cli/default')
    const catalog = await rt.catalog()
    assert.ok(!catalog.some(entry => entry.provider === 'local-opencode'))
    assert.ok(!catalog.some(entry => entry.provider === 'local-acp-taken'))
  })
  await t.test('local agent lists hide taken built-ins but retain custom agents for management', async () => {
    const list = await rt.localAgentsEndpoint('local-agents', {})
    assert.ok(!list.detected.some(entry => entry.route === 'local-opencode'))
    assert.equal(list.custom[0].id, 'taken')
    assert.equal(list.custom[0].available, false)
    assert.ok(list.detected.some(entry => entry.route === 'local-codex-cli'))
    await rt.localAgentsEndpoint('local-agent-update', { id: 'taken', name: 'Renamed' })
    assert.equal(rt.state.localAgents.custom[0].name, 'Renamed')
    await rt.localAgentsEndpoint('local-agent-remove', { id: 'taken' })
    assert.deepEqual(rt.state.localAgents.custom, [])
  })
})

for (const kind of ['acp', 'codex']) {
  test(`${kind}: concurrent opens wait for the same initialization (#1222)`, async (t) => {
    const engine = makeEngine(kind)
    t.after(() => engine.close())
    const [first, second] = await Promise.all([
      engine.open('one', { cwd: process.cwd() }),
      engine.open('two', { cwd: process.cwd() }),
    ])
    assert.notEqual(first, second)
    assert.ok(kind === 'acp' ? first.acpSessionId : first.threadId)
    assert.ok(kind === 'acp' ? second.acpSessionId : second.threadId)
  })

  test(`${kind}: rejected initialization clears the process and allows a retry (#1222)`, async (t) => {
    const engine = makeEngine(kind, ['--reject-initialize'])
    t.after(() => engine.close())
    await assert.rejects(engine.ensure(), /initialization refused/)
    assert.equal(engine.peer, undefined)
    assert.equal(engine.child, undefined)
    engine.engine.args.pop()
    await engine.ensure()
    assert.ok(engine.peer)
  })

  test(`${kind}: closing during initialization does not clear a replacement process (#1222)`, async (t) => {
    const engine = makeEngine(kind)
    t.after(() => engine.close())
    const starting = engine.ensure()
    const refused = assert.rejects(starting)
    const child = engine.child
    const exited = once(child, 'exit')
    await engine.close()
    await refused
    const peer = await engine.ensure()
    await exited
    assert.equal(engine.peer, peer)
    assert.notEqual(engine.child, child)
  })
}

test('a named Antigravity account is quota-eligible and its probe receives the profile directory', async (t) => {
  const { rt } = await localHost(t)
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const home = mkdtempSync(join(tmpdir(), 'dsbot-agy-home-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  rt.home = home

  const route = 'local-antigravity'
  const seen = []
  ENGINES[route].quota = {
    ...ENGINES[route].quota,
    async probe(path, options) {
      seen.push(options)
      return { status: 'ok', groups: [] }
    },
  }
  install(rt, {
    probeVersion: async () => ({ ok: true, version: 'agy 1.5.22' }),
    // A profile's antigravityProfileDir check reads only the filesystem, so the real
    // probe answers it; spawned CLI status checks stay mocked out of this test.
    probeSignIn: async (path, check, options) => (check?.antigravityProfileDir !== undefined ? realProbeSignIn(path, check, options) : null),
  })
  const profileRouteName = 'local-antigravity@work'
  await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: route, id: 'work', name: 'Work' })
  // Sign the profile in with the exact file schema agy writes in an isolated profile.
  const profileDir = join(home, 'cli-profiles', 'antigravity-work')
  mkdirSync(join(profileDir, 'antigravity-acp'), { recursive: true })
  writeFileSync(join(profileDir, 'antigravity-acp', 'antigravity-oauth-token'), JSON.stringify({
    token: { access_token: 'at-work', refresh_token: 'rt-work', token_type: 'Bearer' },
    auth_method: 'oauth-personal',
    id_token_email: 'work@example.invalid',
  }))
  await rt.localAgentsEndpoint('local-agent-refresh', {})

  const agents = await rt.localAgentsEndpoint('local-agents', {})
  const profile = agents.profiles.find(entry => entry.route === profileRouteName)
  assert.ok(profile, 'the profile must appear in the local agents list')
  assert.equal(profile.supportsQuota, true, 'a signed-in named Antigravity account must advertise quota support')
  assert.equal(profile.signedIn, true)

  const view = await rt.localAgentsEndpoint('local-agent-quota', { route: profileRouteName })
  assert.equal(view.status, 'ok', 'the profile quota probe must run instead of reporting unsupported')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].profileDir, profileDir, 'the probe must receive the isolated profile directory')

  // The Settings warm path (`local-agent-quotas` without explicit routes) must include
  // the named account, or the usage strip and model page would open empty again.
  const batch = await rt.localAgentsEndpoint('local-agent-quotas', {})
  assert.equal(batch.quotas[profileRouteName]?.status, 'ok', 'the batch warm must probe the named Antigravity account')
  const cached = await rt.localAgentsEndpoint('local-agent-quotas', { cachedOnly: true })
  assert.equal(cached.quotas[profileRouteName]?.status, 'ok', 'the cached batch must carry the named account too')
})

test('Antigravity >= 1.5.30 unified Keychain global account coexists with isolated named-profile quota probes (#4428)', async (t) => {
  const { rt } = await localHost(t)
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const home = mkdtempSync(join(tmpdir(), 'dsbot-agy-unified-home-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  rt.home = home

  const route = 'local-antigravity'
  const seen = []
  ENGINES[route].quota = {
    ...ENGINES[route].quota,
    async probe(path, options) {
      seen.push({ path, options })
      return { status: 'ok', groups: [] }
    },
  }
  const seenSignInChecks = []
  install(rt, {
    platform: 'darwin',
    probeVersion: async () => ({ ok: true, version: 'agy 1.6.4' }),
    probeSignIn: async (path, check, options) => {
      seenSignInChecks.push(check)
      if (check?.antigravityProfileDir !== undefined) return realProbeSignIn(path, check, options)
      if (check?.macKeychain?.account === 'antigravity-unified') return true
      return null
    },
  })
  const profileRouteName = 'local-antigravity@work'
  await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: route, id: 'work', name: 'Work' })
  const profileDir = join(home, 'cli-profiles', 'antigravity-work')
  mkdirSync(join(profileDir, 'antigravity-acp'), { recursive: true })
  writeFileSync(join(profileDir, 'antigravity-acp', 'antigravity-oauth-token'), JSON.stringify({
    token: { access_token: 'at-work', refresh_token: 'rt-work', token_type: 'Bearer' },
    auth_method: 'oauth-personal',
    id_token_email: 'work@example.invalid',
  }))
  await rt.localAgentsEndpoint('local-agent-refresh', {})

  const batch = await rt.localAgentsEndpoint('local-agent-quotas', {})
  assert.equal(batch.quotas[route]?.status, 'ok', 'global unified Keychain account must probe quota cleanly')
  assert.equal(batch.quotas[profileRouteName]?.status, 'ok', 'named file-backed profile must probe quota cleanly alongside unified global account')
  assert.ok(seenSignInChecks.some(check => check?.macKeychain?.account === 'antigravity-unified'), 'agy >= 1.5.30 global sign-in check must probe antigravity-unified first')

  const globalCall = seen.find(call => call.options.profileDir === undefined)
  const profileCall = seen.find(call => call.options.profileDir === profileDir)
  assert.ok(globalCall, 'global Antigravity account must be probed without profileDir')
  assert.equal(globalCall.options.env?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, undefined, 'global unified account must never force file token storage')
  assert.equal(globalCall.options.version, 'agy 1.6.4')
  assert.ok(profileCall, 'named Antigravity profile must be probed with its isolated profileDir')
  assert.equal(profileCall.options.env?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1', 'named Antigravity profile must force file token storage')
  assert.equal(profileCall.options.version, 'agy 1.6.4')
})

test('persisted Antigravity profile with empty or blank configDir fails closed instead of probing the global account (P2-2)', async (t) => {
  const { rt } = await localHost(t)
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const home = mkdtempSync(join(tmpdir(), 'dsbot-agy-empty-cfg-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  rt.home = home
  rt.state.localAgents.profiles = [
    { id: 'empty', baseRoute: 'local-antigravity', name: 'Empty', configDir: '' },
    { id: 'spaces', baseRoute: 'local-antigravity', name: 'Spaces', configDir: '   ' },
  ]

  const seen = []
  ENGINES['local-antigravity'].quota = {
    ...ENGINES['local-antigravity'].quota,
    async probe(path, options) {
      seen.push({ path, options })
      return { status: 'ok', groups: [] }
    },
  }
  install(rt, {
    probeVersion: async () => ({ ok: true, version: 'agy 1.6.4' }),
    probeSignIn: async () => true,
  })
  await rt.localAgentsEndpoint('local-agents', {})

  for (const route of ['local-antigravity@empty', 'local-antigravity@spaces']) {
    const view = await rt.localAgentsEndpoint('local-agent-quota', { route })
    assert.equal(view.status, 'unsupported', `${route} must fail closed`)
    assert.equal(seen.length, 0, `${route} must never probe the global Antigravity account`)
  }

  const batch = await rt.localAgentsEndpoint('local-agent-quotas', {})
  assert.equal(batch.quotas['local-antigravity@empty'], undefined, 'empty configDir profile must not be quota-eligible')
  assert.equal(batch.quotas['local-antigravity@spaces'], undefined, 'blank configDir profile must not be quota-eligible')
  assert.equal(seen.length, 1, 'only the real global route may run in the batch warm')
  assert.equal(seen[0].options.profileDir, undefined)
})

test('named Antigravity profile preserves lastGood quota on transient token read or mid-write JSON errors (P2)', async (t) => {
  const { rt } = await localHost(t)
  const { chmodSync, existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join, resolve } = await import('node:path')
  const { probeAntigravityQuota } = await import('../src/host/local-agents/quota.js')

  const home = mkdtempSync(join(tmpdir(), 'dsbot-agy-transient-home-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  rt.home = home

  const cliDir = mkdtempSync(join(tmpdir(), 'dsbot-agy-transient-cli-'))
  t.after(() => rmSync(cliDir, { recursive: true, force: true }))
  const agyScript = join(cliDir, 'agy.mjs')
  const spawnCountPath = join(cliDir, 'spawns.txt')
  const okPayload = {
    status: 'SUCCESS',
    command: { name: 'usage', data: { groups: [{ name: 'Gemini', buckets: [{ window: '5h', remaining_fraction: 0.8 }] }] } },
  }
  writeFileSync(agyScript, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(spawnCountPath)}, '1\\n')
console.log(${JSON.stringify(JSON.stringify(okPayload))})
`, { mode: 0o755 })
  let cliPath = agyScript
  if (process.platform === 'win32') {
    cliPath = `${agyScript}.cmd`
    writeFileSync(cliPath, `@ECHO off\r\n"${process.execPath}" "${agyScript}" %*\r\n`)
  }
  const spawnCount = () => (existsSync(spawnCountPath) ? readFileSync(spawnCountPath, 'utf8').trim().split('\n').filter(Boolean).length : 0)

  const route = 'local-antigravity'
  const profileRouteName = 'local-antigravity@work'
  const validToken = JSON.stringify({
    token: { access_token: 'at-work', refresh_token: 'rt-work', token_type: 'Bearer' },
    auth_method: 'oauth-personal',
    id_token_email: 'work@example.invalid',
  })

  let injectedReadError = null
  ENGINES[route] = {
    ...ENGINES[route],
    command: cliPath,
    commands: [cliPath],
    quota: {
      ...ENGINES[route].quota,
      probe: (path, options) => probeAntigravityQuota(path, {
        ...options,
        ...(injectedReadError !== null ? { readTokenFile: async () => { throw injectedReadError } } : {}),
      }),
    },
  }

  let now = 1_000_000
  install(rt, {
    now: () => now,
    probeVersion: async () => ({ ok: true, version: 'agy 1.6.4' }),
    probeSignIn: async (path, check, options) => {
      if (check?.antigravityProfileDir === undefined) return null
      return realProbeSignIn(path, check, {
        ...options,
        statFile: (target) => lstatSync(target),
        readFile: (target, enc) => {
          if (injectedReadError !== null && resolve(target) === resolve(tokenPath)) throw injectedReadError
          return readFileSync(target, enc)
        },
      })
    },
  })

  await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: route, id: 'work', name: 'Work' })
  const profileDir = join(home, 'cli-profiles', 'antigravity-work')
  const tokenPath = join(profileDir, 'antigravity-acp', 'antigravity-oauth-token')
  mkdirSync(join(profileDir, 'antigravity-acp'), { recursive: true })
  writeFileSync(tokenPath, validToken)

  // 1. Seed a good quota reading.
  const initialList = await rt.localAgentsEndpoint('local-agent-refresh', {})
  assert.equal(initialList.profiles.find(p => p.route === profileRouteName)?.signedIn, true)
  const seeded = await rt.localAgentsEndpoint('local-agent-quota', { route: profileRouteName })
  assert.equal(seeded.status, 'ok')
  assert.equal(seeded.groups[0].windows[0].remainingFraction, 0.8)
  assert.equal(spawnCount(), 1)

  // 2. Transient EBUSY/EACCES during refresh + quota read must NOT short-circuit to
  // signedIn === false or drop lastGood; it must keep lastGood stale without spawning agy.
  for (const code of ['EBUSY', 'EACCES']) {
    now += 70_000
    injectedReadError = Object.assign(new Error(`transient ${code}`), { code })
    const refreshed = await rt.localAgentsEndpoint('local-agent-refresh', {})
    assert.equal(refreshed.profiles.find(p => p.route === profileRouteName)?.signedIn, null, `${code} must report signedIn=null, not false`)
    const batch = await rt.localAgentsEndpoint('local-agent-quotas', { routes: [profileRouteName], refresh: true })
    const view = batch.quotas[profileRouteName]
    assert.equal(view.status, 'ok', `${code} must preserve lastGood instead of dropping to not-signed-in`)
    assert.equal(view.stale, true)
    assert.equal(view.staleError, 'probe-failed')
    assert.equal(view.groups[0].windows[0].remainingFraction, 0.8)
    assert.equal(spawnCount(), 1, `${code} must not spawn agy`)
  }
  injectedReadError = null

  // 3. Real filesystem chmod 0o000 EACCES on non-root POSIX also preserves lastGood.
  if (process.platform !== 'win32' && typeof process.geteuid === 'function' && process.geteuid() !== 0) {
    now += 70_000
    chmodSync(tokenPath, 0o000)
    t.after(() => { try { chmodSync(tokenPath, 0o600) } catch {} })
    const refreshed = await rt.localAgentsEndpoint('local-agent-refresh', {})
    assert.equal(refreshed.profiles.find(p => p.route === profileRouteName)?.signedIn, null)
    const view = await rt.localAgentsEndpoint('local-agent-quota', { route: profileRouteName, refresh: true })
    assert.equal(view.status, 'ok', 'real EACCES must preserve lastGood')
    assert.equal(view.stale, true)
    assert.equal(view.staleError, 'probe-failed')
    assert.equal(spawnCount(), 1)
    chmodSync(tokenPath, 0o600)
  }

  // 4. Mid-write truncated JSON during refresh reports signedIn=null (preserving lastGood);
  // once the file finishes writing, readRouteQuota probes cleanly instead of short-circuiting.
  now += 70_000
  writeFileSync(tokenPath, '{"token":')
  const midWriteRefresh = await rt.localAgentsEndpoint('local-agent-refresh', {})
  assert.equal(midWriteRefresh.profiles.find(p => p.route === profileRouteName)?.signedIn, null, 'mid-write truncated JSON must report signedIn=null')
  writeFileSync(tokenPath, validToken)
  const recovered = await rt.localAgentsEndpoint('local-agent-quota', { route: profileRouteName, refresh: true })
  assert.equal(recovered.status, 'ok')
  assert.equal(recovered.stale, undefined)
  assert.equal(recovered.groups[0].windows[0].remainingFraction, 0.8)
  assert.equal(spawnCount(), 2)

  // 5. Contrast: genuine deletion (ENOENT) still reports signedIn=false, drops lastGood,
  // and returns not-signed-in without spawning agy.
  now += 70_000
  rmSync(tokenPath)
  const signedOutRefresh = await rt.localAgentsEndpoint('local-agent-refresh', {})
  assert.equal(signedOutRefresh.profiles.find(p => p.route === profileRouteName)?.signedIn, false)
  const signedOut = await rt.localAgentsEndpoint('local-agent-quota', { route: profileRouteName, refresh: true })
  assert.equal(signedOut.status, 'unsupported')
  assert.equal(signedOut.unsupportedReason, 'not-signed-in')
  assert.equal(spawnCount(), 2, 'genuinely missing token must skip spawning agy')
})
