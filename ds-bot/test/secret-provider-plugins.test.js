import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime, defineBotPlugin, defineSecretProvider } from '../index.js'
import { createDefaultProviderRegistry, createProviderRegistry } from '../src/host/secret-providers/registry.js'
import { createSecretResolver, secretResolutionKey } from '../src/host/secret-providers/resolver.js'
import { SECRET_PROVIDER_DRIVER_TIMEOUT_MS } from '../src/host/secret-providers/driver-timeout.js'
import { isComputerOnlyEndpoint, isTeamEndpoint } from '../src/shared/remote-endpoints.js'
import { fakeContext } from './fake-ctx.js'

const makeTeam = () => ({
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Main', instructions: '', createdAt: 1 },
  },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
})

function makeDriver(kind, options = {}) {
  const prefix = options.prefix ?? `${kind}://`
  const calls = { read: [], unlock: [], lock: [], status: 0, clearSession: 0, reset: 0, dispose: 0 }
  let session = false
  const driver = {
    kind,
    label: options.label ?? kind,
    referencePrefix: prefix,
    referenceHint: `${prefix}item/field`,
    configFields: options.configFields ?? [
      { key: 'endpoint', label: 'Endpoint', type: 'https-url', placeholder: 'https://vault.example.com' },
      { key: 'mode', label: 'Mode', type: 'enum', options: ['auto', { value: 'local', label: 'Local' }], default: 'auto' },
      { key: 'note', label: 'Note', type: 'text' },
    ],
    isReference: value => typeof value === 'string' && value.startsWith(prefix) && value.length > prefix.length,
    validateConfig: (config) => {
      if (config === undefined || config === null) return { mode: 'auto' }
      if (typeof config !== 'object' || Array.isArray(config)) throw new Error('Config must be an object.')
      if (config.mode !== undefined && !['auto', 'local'].includes(config.mode)) throw new Error('Invalid mode.')
      if (config.endpoint !== undefined && config.endpoint !== '') {
        let url
        try { url = new URL(String(config.endpoint)) } catch { throw new Error('Invalid endpoint URL.') }
        if (url.protocol !== 'https:') throw new Error('Endpoint must use https.')
      }
      return {
        mode: config.mode ?? 'auto',
        ...(config.endpoint ? { endpoint: String(config.endpoint).replace(/\/+$/, '') } : {}),
        ...(typeof config.note === 'string' && config.note !== '' ? { note: config.note } : {}),
      }
    },
    readBatch: async (config, refs, signal) => {
      calls.read.push({ config, refs: [...refs], signal })
      if (options.readBatch !== undefined) return await options.readBatch(config, refs, signal)
      return new Map(refs.map(ref => [ref, `${kind}:${ref}`]))
    },
    isTransientReference: ref => ref.endsWith('/totp'),
    status: async () => {
      calls.status += 1
      if (options.status !== undefined) return await options.status()
      return { providerId: kind, state: session ? 'ready' : 'locked', canUnlock: !session }
    },
    unlock: async (config, secret) => {
      calls.unlock.push(secret)
      if (options.unlock !== undefined) return await options.unlock(config, secret)
      if (secret !== 'good-secret') throw Object.assign(new Error('Bad unlock secret.'), { code: 'FAKE_UNLOCK_FAILED' })
      session = true
      return { providerId: kind, state: 'ready', canUnlock: false }
    },
    lock: async () => {
      calls.lock += 1
      if (options.lock !== undefined) return await options.lock()
      session = false
      return { providerId: kind, state: 'locked', canUnlock: true }
    },
    clearSession: () => {
      calls.clearSession += 1
      session = false
    },
    reset: () => { calls.reset += 1 },
    dispose: () => { calls.dispose += 1 },
  }
  return { driver, calls, sessionOf: () => session }
}

function makeRuntime(t, { state = makeTeam(), secrets, config = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-secret-provider-plugin-'))
  const home = join(dir, 'home')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  if (secrets !== undefined) writeFileSync(join(home, 'secrets.json'), JSON.stringify({ version: 1, secrets }))
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  ctx = fakeContext()
  ctx.sessionController = { resolveAgent: async () => ({ agent: { session: {}, followup: () => {} } }) }
  ctx.sessions = { flush: async () => {} }
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  ctx.llm.stream = () => (async function* () {})()
  let route
  ctx.connection.fetch.register = (options) => { route = options; return () => {} }
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false, ...config })
  const call = async (endpoint, payload, url = 'http://localhost/api/bot') => {
    const response = await route.fetch(new Request(url, { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
    return response.json()
  }
  return { dir, home, ctx, rt, call }
}

async function waitFor(predicate, timeoutMs = 5000) {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for condition')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

test('secret provider registry validates metadata and revokes only its own instance', () => {
  const registry = createProviderRegistry()
  const alpha = makeDriver('alpha').driver
  const revokeAlpha = registry.register(alpha)
  assert.equal(registry.get('alpha'), alpha)
  const metadata = registry.list()[0]
  assert.deepEqual(Object.keys(metadata).sort(), [
    'builtin', 'configFields', 'kind', 'label', 'referenceHint', 'referencePrefix',
    'supportsLock', 'supportsStatus', 'supportsTransient', 'supportsUnlock',
  ])
  assert.equal(metadata.kind, 'alpha')
  assert.equal(metadata.referencePrefix, 'alpha://')
  assert.equal(metadata.supportsUnlock, true)
  assert.equal(metadata.builtin, false)
  assert.equal(JSON.stringify(metadata).includes('function'), false)
  assert.equal(registry.findForReference('alpha://item/token')?.kind, 'alpha')
  assert.equal(registry.findForReference('beta://item/token'), undefined)

  assert.throws(() => registry.register(makeDriver('alpha').driver), /already registered/)
  assert.throws(() => registry.register(makeDriver('beta', { prefix: 'alpha://' }).driver), /referencePrefix/)
  assert.throws(() => registry.register(makeDriver('beta', { prefix: 'alpha://sub/' }).driver), /referencePrefix|overlaps/)
  assert.throws(() => registry.register(makeDriver('constructor').driver), /reserved/)
  assert.throws(() => registry.register(makeDriver('__proto__').driver), /reserved/)
  assert.throws(() => registry.register({ ...makeDriver('reserved').driver, configFields: [{ key: 'prototype', label: 'X', type: 'text' }] }), /reserved/)
  assert.throws(() => registry.register({ ...makeDriver('gamma').driver, configFields: [{ key: 'x', label: 'X', type: 'password' }] }), /type must be one of/)
  assert.throws(() => registry.register({ ...makeDriver('delta').driver, configFields: [{ key: 'x', label: 'X', type: 'enum' }] }), /options/)
  assert.throws(() => registry.register({ ...makeDriver('epsilon').driver, unlock: 'nope' }), /unlock must be a function/)
  assert.throws(() => registry.register({ ...makeDriver('zeta').driver, referencePrefix: 'bad prefix' }), /referencePrefix/)
  assert.throws(() => defineSecretProvider({ kind: 'Bad Kind', isReference: () => false, readBatch: async () => new Map() }), /kind must start/)
  const defined = makeDriver('helper').driver
  assert.equal(defineSecretProvider(defined), defined)

  const beta = makeDriver('beta').driver
  const revokeBeta = registry.register(beta)
  revokeAlpha()
  assert.equal(registry.get('alpha'), undefined)
  assert.equal(registry.get('beta'), beta)
  const alpha2 = makeDriver('alpha').driver
  registry.register(alpha2)
  revokeAlpha()
  assert.equal(registry.get('alpha'), alpha2, 'a stale revoke must not remove a newer driver')
  revokeBeta()
  assert.equal(registry.get('beta'), undefined)

  const defaults = createDefaultProviderRegistry()
  assert.throws(() => defaults.register(makeDriver('shadow', { prefix: 'op://vault/' }).driver), /referencePrefix|overlaps/)
  const onepassword = defaults.list().find(entry => entry.kind === 'onepassword')
  assert.equal(onepassword.builtin, true)
  assert.equal(onepassword.referencePrefix, 'op://')
  assert.equal(onepassword.referenceHint, 'op://vault/item/field')
  assert.deepEqual(onepassword.configFields.map(field => field.key), ['account'])
  assert.equal(defaults.findForReference('op://Vault/Item/field')?.kind, 'onepassword')
})

test('SecretResolver keeps transient references out of the cache and aborts batches on invalidate', async () => {
  let calls = 0
  let sawAbort = false
  const driver = {
    kind: 'mock',
    label: 'Mock',
    isReference: ref => ref.startsWith('mock://'),
    validateConfig: () => ({}),
    isTransientReference: ref => ref.endsWith('/totp'),
    readBatch: (config, refs, signal) => {
      calls += 1
      if (refs.some(ref => ref.includes('slow'))) {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            sawAbort = true
            reject(Object.assign(new Error('aborted'), { code: 'ABORT_ERR' }))
          }, { once: true })
        })
      }
      return Promise.resolve(new Map(refs.map(ref => [ref, `v${calls}-${ref}`])))
    },
  }
  const resolver = createSecretResolver({ registry: createProviderRegistry([driver]) })
  const normal = { providerId: 'mock', config: {}, reference: 'mock://item/username' }
  const totp = { providerId: 'mock', config: {}, reference: 'mock://item/totp' }
  const first = await resolver.resolve([normal, totp])
  const second = await resolver.resolve([normal, totp])
  assert.equal(first.get(totp.reference).value, 'v1-mock://item/totp')
  assert.equal(second.get(totp.reference).value, 'v2-mock://item/totp', 'a transient value must not be cached')
  assert.equal(resolver.getCached('mock', {}, totp.reference), undefined)
  assert.equal(resolver.getCached('mock', {}, normal.reference).value !== undefined, true)

  const slow = { providerId: 'mock', config: {}, reference: 'mock://slow/token' }
  const pending = resolver.resolve([slow])
  await new Promise(resolve => setImmediate(resolve))
  resolver.invalidate('mock')
  const after = await pending
  assert.equal(after.get(slow.reference).ok, false)
  assert.equal(sawAbort, true, 'invalidate must abort the in-flight batch signal')

  let flagCalls = 0
  const flagDriver = {
    kind: 'flag',
    label: 'Flag',
    isReference: ref => ref.startsWith('flag://'),
    validateConfig: () => ({}),
    readBatch: async (_config, refs) => {
      flagCalls += 1
      return new Map(refs.map(ref => [ref, `f${flagCalls}-${ref}`]))
    },
  }
  const flagResolver = createSecretResolver({ registry: createProviderRegistry([flagDriver]) })
  const flagged = { providerId: 'flag', config: {}, reference: 'flag://item/otp', transient: true }
  const flaggedFirst = await flagResolver.resolve([flagged])
  const flaggedSecond = await flagResolver.resolve([flagged])
  assert.equal(flaggedFirst.get(flagged.reference).value, 'f1-flag://item/otp')
  assert.equal(flaggedSecond.get(flagged.reference).value, 'f2-flag://item/otp', 'item.transient must bypass the cache')
  assert.equal(flagResolver.getCached('flag', {}, flagged.reference), undefined)

  const shared = { providerId: 'flag', config: {}, reference: 'flag://item/shared' }
  const sharedCached = await flagResolver.resolve([shared])
  assert.equal(sharedCached.get(shared.reference).value, 'f3-flag://item/shared')
  const sharedTransient = await flagResolver.resolve([{ ...shared, transient: true }])
  assert.equal(sharedTransient.get(shared.reference).value, 'f4-flag://item/shared', 'a volatile batch item must skip a cache hit filled before its job ran')

  let throwCalls = 0
  const throwingDriver = {
    kind: 'throw',
    label: 'Throw',
    referencePrefix: 'throw://',
    isReference: ref => ref.startsWith('throw://'),
    validateConfig: () => ({}),
    isTransientReference: () => { throw new Error('predicate failed') },
    readBatch: async (_config, refs) => {
      throwCalls += 1
      return new Map(refs.map(ref => [ref, `t${throwCalls}-${ref}`]))
    },
  }
  const throwingResolver = createSecretResolver({ registry: createProviderRegistry([throwingDriver]) })
  const throwingItem = { providerId: 'throw', config: {}, reference: 'throw://item/token' }
  const throwFirst = await throwingResolver.resolve([throwingItem])
  assert.equal(throwFirst.get(throwingItem.reference).value, 't1-throw://item/token')
  assert.equal(throwingResolver.getCached('throw', {}, throwingItem.reference)?.value, 't1-throw://item/token')
  const throwSecond = await throwingResolver.resolve([throwingItem])
  assert.equal(throwSecond.get(throwingItem.reference).value, 't1-throw://item/token')
  assert.equal(throwCalls, 1, 'a throwing transient predicate must fail closed as non-transient')
})

test('host.registerSecretProvider publishes metadata, unmounts cleanly, and preserves historical references', async (t) => {
  const { rt, call, home } = makeRuntime(t, {
    secrets: [
      { name: 'FAKE_TOKEN', kind: 'external', providerId: 'fakevault', reference: 'fv://item/token', scope: 'all', createdAt: 1, updatedAt: 1 },
    ],
  })
  await rt.load()
  let driverState
  const unregister = rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:fakevault',
    name: 'Fake Vault',
    category: 'tools',
    packageName: 'ds-bot-fakevault',
    mount(host) {
      driverState = makeDriver('fakevault', { label: 'Fake Vault', prefix: 'fv://' })
      host.registerSecretProvider(driverState.driver)
      return { dispose() {} }
    },
  }))
  await rt.reconcilePlugins()
  await waitFor(() => rt.secretStoreStatus().providers.some(entry => entry.kind === 'fakevault'))

  const providers = rt.secretStoreStatus().providers
  const metadata = providers.find(entry => entry.kind === 'fakevault')
  assert.equal(metadata.label, 'Fake Vault')
  assert.equal(metadata.referencePrefix, 'fv://')
  assert.equal(metadata.referenceHint, 'fv://item/field')
  assert.deepEqual(metadata.configFields.map(field => field.key), ['endpoint', 'mode', 'note'])
  assert.equal(metadata.supportsUnlock, true)
  assert.equal(metadata.supportsLock, true)
  assert.equal(metadata.supportsStatus, true)
  assert.equal(metadata.builtin, false)
  assert.deepEqual(metadata.config, {})
  assert.equal(JSON.stringify(metadata).includes('function'), false)
  assert.equal(providers.find(entry => entry.kind === 'onepassword').referencePrefix, 'op://')

  const full = await call('state', {})
  assert.equal(full.ok, true)
  assert.deepEqual(full.value.secretStore.providers.map(entry => entry.kind), ['onepassword', 'fakevault'])

  const saved = await call('set-prefs', { secretProviders: { fakevault: { mode: 'local', endpoint: 'https://vault.example.com/', note: 'team' } } })
  assert.equal(saved.ok, true, JSON.stringify(saved.error))
  assert.deepEqual(rt.state.prefs.secretProviders.fakevault, { mode: 'local', endpoint: 'https://vault.example.com', note: 'team' })
  assert.deepEqual(rt.secretStoreStatus().providers.find(entry => entry.kind === 'fakevault').config, {
    mode: 'local', endpoint: 'https://vault.example.com', note: 'team',
  })

  const bad = await call('set-prefs', { theme: 'dark', secretProviders: { fakevault: { mode: 'bogus' } } })
  assert.equal(bad.ok, false)
  assert.equal(bad.error.code, 'bot/invalid')
  assert.equal(rt.state.prefs.theme, undefined, 'a rejected provider config must not partially save other fields')
  assert.deepEqual(rt.state.prefs.secretProviders.fakevault, { mode: 'local', endpoint: 'https://vault.example.com', note: 'team' })

  const resolved = await rt.resolveExternalForBot('m1')
  assert.deepEqual(resolved, { resolved: 1, failed: 0, errors: {} })
  assert.equal(rt.secretValue('FAKE_TOKEN'), 'fakevault:fv://item/token')
  const beforeUnload = await call('state', {})
  assert.equal(beforeUnload.value.secretStore.providers.some(entry => entry.kind === 'fakevault'), true)

  unregister()
  await rt.reconcilePlugins()
  await waitFor(() => !rt.secretStoreStatus().providers.some(entry => entry.kind === 'fakevault'))
  assert.equal(driverState.calls.dispose, 1)
  assert.equal(driverState.calls.clearSession >= 1, true)
  assert.equal(rt.secretStoreStatus().providers.some(entry => entry.kind === 'fakevault'), false)
  assert.equal(rt.secretValue('FAKE_TOKEN'), undefined)
  assert.equal(rt.redactSecrets('fakevault:fv://item/token'), '[secret:FAKE_TOKEN]')
  const view = rt.secretsView().find(entry => entry.name === 'FAKE_TOKEN')
  assert.equal(view.kind, 'external')
  assert.equal(view.providerAvailable, false)
  assert.equal(view.externalStatus, 'unavailable')
  assert.deepEqual(rt.state.prefs.secretProviders.fakevault, { mode: 'local', endpoint: 'https://vault.example.com', note: 'team' })
  const afterUnload = await call('state', {})
  assert.equal(afterUnload.value.secretStore.providers.some(entry => entry.kind === 'fakevault'), false)
  if (afterUnload.value.revision === beforeUnload.value.revision) {
    const live = await call('state', { since: beforeUnload.value.revision, live: beforeUnload.value.liveKey })
    assert.equal(live.ok, true)
    assert.equal(live.value.unchanged, true)
    assert.equal(live.value.secretStore.providers.some(entry => entry.kind === 'fakevault'), false, 'incremental live state must match the full view')
  }
  const disk = JSON.parse(readFileSync(join(home, 'secrets.json'), 'utf8'))
  const diskEntry = disk.secrets.find(entry => entry.name === 'FAKE_TOKEN')
  assert.equal(diskEntry.kind, 'external')
  assert.equal(diskEntry.reference, 'fv://item/token')
  assert.equal('value' in diskEntry, false)

  // An unloaded plugin's config is never overwritten with unvalidated data, but can be cleared.
  const ignored = await call('set-prefs', { secretProviders: { fakevault: { mode: 'bogus' } } })
  assert.equal(ignored.ok, true)
  assert.deepEqual(rt.state.prefs.secretProviders.fakevault, { mode: 'local', endpoint: 'https://vault.example.com', note: 'team' })
  const cleared = await call('set-prefs', { secretProviders: { fakevault: null } })
  assert.equal(cleared.ok, true)
  assert.equal(rt.state.prefs.secretProviders, undefined)

  // 1Password configuration validation still behaves as before.
  const opSaved = await call('set-prefs', { secretProviders: { onepassword: { account: 'my.1password.com' } } })
  assert.equal(opSaved.ok, true)
  assert.deepEqual(rt.state.prefs.secretProviders.onepassword, { account: 'my.1password.com' })
  const opEmpty = await call('set-prefs', { secretProviders: { onepassword: { account: '' } } })
  assert.equal(opEmpty.ok, true)
  assert.equal(rt.state.prefs.secretProviders, undefined)
  const opBad = await call('set-prefs', { secretProviders: { onepassword: { account: '--evil' } } })
  assert.equal(opBad.ok, false)
  assert.equal(opBad.error.code, 'bot/invalid')
})

test('a plugin mount that fails after registering a provider rolls back the registration', async (t) => {
  const { rt } = makeRuntime(t)
  await rt.load()
  let broken
  let brokenState
  const unregisterBroken = rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:broken-secret',
    name: 'Broken Secret',
    category: 'tools',
    packageName: 'ds-bot-broken-secret',
    mount(host) {
      brokenState = makeDriver('broken')
      broken = brokenState.driver
      host.registerSecretProvider(broken)
      throw new Error('mount exploded')
    },
  }))
  await rt.reconcilePlugins()
  await waitFor(() => broken !== undefined && rt.plugins.getActiveMount('plugin:ext:broken-secret') === null)
  assert.equal(rt.secretStoreStatus().providers.some(entry => entry.kind === 'broken'), false)
  assert.equal(brokenState.calls.dispose, 1)
  assert.equal(brokenState.calls.clearSession >= 1, true)

  const unregisterRecovered = rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:recovered-secret',
    name: 'Recovered Secret',
    category: 'tools',
    mount(host) {
      host.registerSecretProvider(makeDriver('broken').driver)
      return { dispose() {} }
    },
  }))
  await rt.reconcilePlugins()
  await waitFor(() => rt.secretStoreStatus().providers.some(entry => entry.kind === 'broken'))
  assert.equal(rt.secretStoreStatus().providers.some(entry => entry.kind === 'broken'), true)
  unregisterBroken()
  unregisterRecovered()
  await rt.reconcilePlugins()
  await waitFor(() => !rt.secretStoreStatus().providers.some(entry => entry.kind === 'broken'))
})

test('transient secret values live at most one 30s window, expire files/env, and stay redacted', async (t) => {
  const { rt, call } = makeRuntime(t, {
    secrets: [
      { name: 'FAKE_PASS', kind: 'external', providerId: 'fakevault', reference: 'fv://item/pass', scope: 'all', createdAt: 1, updatedAt: 1 },
      { name: 'FAKE_TOTP', kind: 'external', providerId: 'fakevault', reference: 'fv://item/totp', scope: 'all', createdAt: 2, updatedAt: 2 },
    ],
  })
  await rt.load()
  let counter = 0
  const { driver, calls } = makeDriver('fakevault', {
    readBatch: async (_config, refs) => new Map(refs.map(ref => [ref, ref.endsWith('/totp') ? `code-${++counter}` : 'pass-value-12345'])),
  })
  const dispose = rt.secrets.registerProvider(driver)
  t.after(dispose)
  const mode = await call('set-prefs', { secretShellMode: 'file' })
  assert.equal(mode.ok, true)

  const realNow = Date.now
  const fixedNow = Math.floor(realNow() / 30_000) * 30_000 + 1_000
  try {
    Date.now = () => fixedNow
    const first = await rt.resolveExternalForBot('m1')
    assert.deepEqual(first, { resolved: 2, failed: 0, errors: {} })
    assert.equal(rt.secretValue('FAKE_PASS'), 'pass-value-12345')
    assert.equal(rt.secretValue('FAKE_TOTP'), 'code-1')
    const env = rt.secretEnvForSession('m1')
    const filePath = env.DSH_SECRET_FILE_FAKE_TOTP
    assert.equal(typeof filePath, 'string')
    assert.equal(existsSync(filePath), true)
    assert.equal(readFileSync(filePath, 'utf8'), 'code-1')
    assert.equal(env.DSH_SECRET_FILE_FAKE_PASS !== undefined, true)

    const readsAfterFirst = calls.read.length
    const second = await rt.resolveExternalForBot('m1')
    assert.deepEqual(second, { resolved: 2, failed: 0, errors: {} })
    assert.equal(calls.read.length, readsAfterFirst, 'a valid transient window must not re-query the driver')
    await rt.prepareSecretEnvForSession('m1')
    assert.equal(calls.read.length, readsAfterFirst)

    Date.now = () => fixedNow + 31_000
    assert.equal(rt.secretValue('FAKE_TOTP'), undefined)
    assert.equal(rt.secretsView().find(entry => entry.name === 'FAKE_TOTP').externalStatus, 'pending')
    assert.equal(rt.redactSecrets('code-1'), '[secret:FAKE_TOTP]')
    assert.equal(existsSync(filePath), false, 'an expired transient shell file must be removed')
    const envAfter = rt.secretEnvForSession('m1')
    assert.equal('DSH_SECRET_FILE_FAKE_TOTP' in envAfter, false)
    assert.equal(rt.secretValue('FAKE_PASS'), 'pass-value-12345')

    Date.now = () => fixedNow + 160_000
    rt.secrets.onPrefsChanged({ shellModeChanged: true })
    assert.equal(rt.redactSecrets('code-1'), 'code-1', 'expired transient values must not stay in the process-lifetime redaction map')
  } finally {
    Date.now = realNow
  }

  const third = await rt.resolveExternalForBot('m1')
  assert.deepEqual(third, { resolved: 2, failed: 0, errors: {} })
  assert.equal(rt.secretValue('FAKE_TOTP'), 'code-2')
})

test('transient values keep a minimum lifetime when resolved at the end of a window', async (t) => {
  const { rt } = makeRuntime(t, {
    secrets: [
      { name: 'FAKE_TOTP', kind: 'external', providerId: 'fakevault', reference: 'fv://item/totp', scope: 'all', createdAt: 1, updatedAt: 1 },
    ],
  })
  await rt.load()
  let counter = 0
  const { driver } = makeDriver('fakevault', {
    readBatch: async (_config, refs) => new Map(refs.map(ref => [ref, `code-${++counter}`])),
  })
  const dispose = rt.secrets.registerProvider(driver)
  t.after(dispose)
  const realNow = Date.now
  const base = Math.floor(realNow() / 30_000) * 30_000
  let now = base + 29_995
  try {
    Date.now = () => now
    const resolved = await rt.resolveExternalForBot('m1')
    assert.deepEqual(resolved, { resolved: 1, failed: 0, errors: {} })
    assert.equal(rt.secretValue('FAKE_TOTP'), 'code-1')
    now = base + 32_995
    assert.equal(rt.secretValue('FAKE_TOTP'), 'code-1', 'a value resolved just before the boundary keeps its minimum window')
    now = base + 34_996
    assert.equal(rt.secretValue('FAKE_TOTP'), undefined)
  } finally {
    Date.now = realNow
  }
})

test('lock synchronously clears transient values, cuts in-flight resolution, and rejects late results', async (t) => {
  const { rt } = makeRuntime(t, {
    secrets: [
      { name: 'FAKE_TOTP', kind: 'external', providerId: 'fakevault', reference: 'fv://item/totp', scope: 'all', createdAt: 1, updatedAt: 1 },
    ],
  })
  await rt.load()
  let readGate = Promise.withResolvers()
  let lockGate = Promise.withResolvers()
  let readCount = 0
  let lastSignal
  let session = false
  const driver = {
    kind: 'fakevault',
    label: 'Fake Vault',
    referencePrefix: 'fv://',
    isReference: value => typeof value === 'string' && value.startsWith('fv://'),
    validateConfig: () => ({}),
    isTransientReference: reference => reference.endsWith('/totp'),
    readBatch: async (_config, refs, signal) => {
      lastSignal = signal
      readCount += 1
      if (readCount > 1) await readGate.promise
      return new Map(refs.map(ref => [ref, readCount === 1 ? 'code-1' : 'late-code']))
    },
    status: async () => ({ providerId: 'fakevault', state: session ? 'ready' : 'locked' }),
    lock: async () => {
      await lockGate.promise
      session = false
      return { providerId: 'fakevault', state: 'locked' }
    },
    clearSession: () => { session = false },
    dispose: () => {},
  }
  const dispose = rt.secrets.registerProvider(driver)
  t.after(dispose)

  const first = await rt.resolveExternalForBot('m1')
  assert.deepEqual(first, { resolved: 1, failed: 0, errors: {} })
  assert.equal(rt.secretValue('FAKE_TOTP'), 'code-1')

  const lockPromise = rt.secrets.secretProviderLock({ providerId: 'fakevault' }, { trusted: true })
  assert.equal(rt.secretValue('FAKE_TOTP'), undefined, 'lock clears the transient cache before the CLI returns')
  assert.equal(rt.redactSecrets('code-1'), '[secret:FAKE_TOTP]')
  lockGate.resolve()
  const locked = await lockPromise
  assert.equal(locked.state, 'locked')
  assert.equal(rt.secretValue('FAKE_TOTP'), undefined)
  assert.equal(rt.redactSecrets('code-1'), '[secret:FAKE_TOTP]')

  // Second resolution ignores AbortSignal; a lock while it is in flight must reject its late answer.
  lockGate = Promise.withResolvers()
  lockGate.resolve()
  readGate = Promise.withResolvers()
  const pending = rt.resolveExternalForBot('m1')
  await new Promise(resolve => setImmediate(resolve))
  const secondLock = rt.secrets.secretProviderLock({ providerId: 'fakevault' }, { trusted: true })
  assert.equal(lastSignal?.aborted, true, 'lock must abort the in-flight batch signal')
  await secondLock
  readGate.resolve()
  const outcome = await pending
  assert.equal(outcome.failed, 1)
  assert.match(outcome.errors.FAKE_TOTP, /changed during resolution/)
  assert.equal(rt.secretValue('FAKE_TOTP'), undefined)
})

test('changing a provider config synchronously clears its session and cached values', async (t) => {
  const { rt, call } = makeRuntime(t, {
    secrets: [
      { name: 'FAKE_TOKEN', kind: 'external', providerId: 'fakevault', reference: 'fv://item/token', scope: 'all', createdAt: 1, updatedAt: 1 },
    ],
  })
  await rt.load()
  const driverState = makeDriver('fakevault', { prefix: 'fv://' })
  const dispose = rt.secrets.registerProvider(driverState.driver)
  t.after(dispose)
  const resolved = await rt.resolveExternalForBot('m1')
  assert.deepEqual(resolved, { resolved: 1, failed: 0, errors: {} })
  assert.equal(rt.secretValue('FAKE_TOKEN'), 'fakevault:fv://item/token')
  const clearBefore = driverState.calls.clearSession
  const resetBefore = driverState.calls.reset
  const changed = await call('set-prefs', { secretProviders: { fakevault: { mode: 'local' } } })
  assert.equal(changed.ok, true, JSON.stringify(changed.error))
  assert.equal(rt.secretValue('FAKE_TOKEN'), undefined)
  assert.equal(rt.redactSecrets('fakevault:fv://item/token'), '[secret:FAKE_TOKEN]')
  assert.equal(driverState.calls.clearSession, clearBefore + 1)
  assert.equal(driverState.calls.reset, resetBefore + 1)
})

test('a late unlock is rejected when a lock happens while unlock is in flight', async (t) => {
  const { rt } = makeRuntime(t)
  await rt.load()
  const unlockGate = Promise.withResolvers()
  let session = false
  let clearCalls = 0
  const driver = {
    kind: 'fakevault',
    label: 'Fake Vault',
    referencePrefix: 'fv://',
    isReference: value => typeof value === 'string' && value.startsWith('fv://'),
    validateConfig: () => ({}),
    readBatch: async () => new Map(),
    status: async () => ({ providerId: 'fakevault', state: session ? 'ready' : 'locked' }),
    unlock: async () => {
      await unlockGate.promise
      session = true
      return { providerId: 'fakevault', state: 'ready' }
    },
    lock: async () => ({ providerId: 'fakevault', state: 'locked' }),
    clearSession: () => {
      clearCalls += 1
      session = false
    },
    dispose: () => {},
  }
  const dispose = rt.secrets.registerProvider(driver)
  t.after(dispose)
  const unlocking = rt.secrets.secretProviderUnlock({ providerId: 'fakevault', secret: 'good' }, { trusted: true })
  await new Promise(resolve => setImmediate(resolve))
  const locked = await rt.secrets.secretProviderLock({ providerId: 'fakevault' }, { trusted: true })
  assert.equal(locked.state, 'locked')
  unlockGate.resolve()
  await assert.rejects(() => unlocking, error => error.code === 'bot/refused' && /changed during unlock/.test(error.message))
  assert.equal(session, false, 'a late unlock must not leave the driver session open')
  assert.equal(clearCalls >= 2, true)
})

test('secret-provider endpoints are computer-only, loopback-only, and cannot be reached through rt.secretEndpoint', async (t) => {
  for (const endpoint of ['secret-provider-status', 'secret-provider-unlock', 'secret-provider-lock']) {
    assert.equal(isComputerOnlyEndpoint(endpoint), true)
    assert.equal(isTeamEndpoint(endpoint), false)
  }
  const { rt, call } = makeRuntime(t)
  await rt.load()
  const { driver } = makeDriver('fakevault', { label: 'Fake Vault' })
  const dispose = rt.secrets.registerProvider(driver)
  t.after(dispose)

  const routes = rt.channelRoutes()
  assert.deepEqual(
    routes.filter(entry => entry.endpoint.startsWith('secret-provider-'))
      .map(entry => [entry.endpoint, entry.readOnly])
      .sort((a, b) => a[0].localeCompare(b[0])),
    [
      ['secret-provider-lock', false],
      ['secret-provider-status', true],
      ['secret-provider-unlock', false],
    ],
  )

  const status = await call('secret-provider-status', { providerId: 'fakevault' })
  assert.equal(status.ok, true, JSON.stringify(status.error))
  assert.equal(status.value.state, 'locked')

  const badHost = await call('secret-provider-unlock', { providerId: 'fakevault', secret: 'good-secret' }, 'http://evil.example/api/bot')
  assert.equal(badHost.ok, false)
  assert.equal(badHost.error.code, 'bot/refused')
  const remote = await rt.channelCall('secret-provider-unlock', { providerId: 'fakevault', secret: 'good-secret' }, undefined, true)
  assert.equal(remote.ok, false)
  assert.equal(remote.error.code, 'bot/refused')

  await assert.rejects(() => rt.secrets.secretProviderStatus({ providerId: 'fakevault' }), error => error.code === 'bot/refused')
  await assert.rejects(() => rt.secrets.secretProviderUnlock({ providerId: 'fakevault', secret: 'good-secret' }), error => error.code === 'bot/refused')
  await assert.rejects(() => rt.secrets.secretProviderLock({ providerId: 'fakevault' }), error => error.code === 'bot/refused')
  for (const endpoint of ['secret-provider-status', 'secret-provider-unlock', 'secret-provider-lock']) {
    await assert.rejects(() => rt.secretEndpoint(endpoint, { providerId: 'fakevault' }), error => error.code === 'bot/refused')
  }

  const missing = await call('secret-provider-status', {})
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'bot/invalid')
  const unknown = await call('secret-provider-status', { providerId: 'nope' })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error.code, 'bot/invalid')

  const unlocked = await call('secret-provider-unlock', { providerId: 'fakevault', secret: 'good-secret' })
  assert.equal(unlocked.ok, true, JSON.stringify(unlocked.error))
  assert.equal(unlocked.value.state, 'ready')
  const unlockedAlias = await call('secret-provider-unlock', { providerId: 'fakevault', masterPassword: 'good-secret' })
  assert.equal(unlockedAlias.ok, true, JSON.stringify(unlockedAlias.error))
  const locked = await call('secret-provider-lock', { providerId: 'fakevault' })
  assert.equal(locked.ok, true, JSON.stringify(locked.error))
  assert.equal(locked.value.state, 'locked')
})

test('secret provider config lookup ignores inherited properties', async (t) => {
  const { rt } = makeRuntime(t)
  await rt.load()
  rt.state.prefs = { ...rt.state.prefs, secretProviders: Object.create({ onepassword: { account: 'inherited.example.com' } }) }
  assert.deepEqual(rt.secretStoreStatus().providers.find(entry => entry.kind === 'onepassword').config, {})
  rt.state.prefs.secretProviders = { onepassword: { account: 'own.example.com' } }
  assert.deepEqual(rt.secretStoreStatus().providers.find(entry => entry.kind === 'onepassword').config, { account: 'own.example.com' })
})

test('a throwing isTransientReference predicate fails closed as non-transient', async (t) => {
  const { rt } = makeRuntime(t, {
    secrets: [{ name: 'FAKE_TOKEN', kind: 'external', providerId: 'fakevault', reference: 'fv://item/token', scope: 'all', createdAt: 1, updatedAt: 1 }],
  })
  await rt.load()
  const state = makeDriver('fakevault', { prefix: 'fv://' })
  const driver = { ...state.driver, isTransientReference: () => { throw new Error('predicate exploded') } }
  const dispose = rt.secrets.registerProvider(driver)
  t.after(dispose)
  const first = await rt.resolveExternalForBot('m1')
  assert.deepEqual(first, { resolved: 1, failed: 0, errors: {} })
  assert.equal(rt.secretValue('FAKE_TOKEN'), 'fakevault:fv://item/token')
  const reads = state.calls.read.length
  const second = await rt.resolveExternalForBot('m1')
  assert.deepEqual(second, { resolved: 1, failed: 0, errors: {} })
  assert.equal(state.calls.read.length, reads, 'a throwing predicate must be treated as non-transient and cached')
})

test('re-registering a disposed driver calls dispose again on the next unregister', async (t) => {
  const { rt } = makeRuntime(t)
  await rt.load()
  const state = makeDriver('fakevault', { prefix: 'fv://' })
  const first = rt.secrets.registerProvider(state.driver)
  first()
  assert.equal(state.calls.dispose, 1)
  const second = rt.secrets.registerProvider(state.driver)
  second()
  assert.equal(state.calls.dispose, 2)
})

test('a driver kind cannot claim the value sentinel the cards use for a typed key', () => {
  const registry = createProviderRegistry()
  assert.throws(() => registry.register(makeDriver('value').driver), /reserved/)
  const withValueField = { ...makeDriver('alpha').driver, configFields: [{ key: 'value', label: 'Value', type: 'text' }] }
  registry.register(withValueField)
  assert.deepEqual(registry.list()[0].configFields.map(field => field.key), ['value'], 'a config field key may still be named value')
})

test('secret-set binds a reference to the provider the user picked, not to the first match', async (t) => {
  const { rt, call } = makeRuntime(t)
  await rt.load()
  const prefixless = (kind, hint) => ({
    kind,
    label: kind,
    referenceHint: hint,
    isReference: value => typeof value === 'string' && value.startsWith('vault/'),
    validateConfig: () => ({}),
    readBatch: async (_config, refs) => new Map(refs.map(ref => [ref, `${kind}:${ref}`])),
  })
  const disposeAlpha = rt.secrets.registerProvider(prefixless('alpha', 'alpha-item/field'))
  const disposeBeta = rt.secrets.registerProvider(prefixless('beta', 'beta-item/field'))
  t.after(() => { disposeAlpha(); disposeBeta() })

  const chosen = await call('secret-set', { name: 'BETA_TOKEN', reference: 'vault/item/field', providerId: 'beta', scope: 'all' })
  assert.equal(chosen.ok, true, JSON.stringify(chosen.error))
  assert.equal(chosen.value.providerId, 'beta')

  const fallback = await call('secret-set', { name: 'PLAIN_TOKEN', reference: 'vault/item/other', scope: 'all' })
  assert.equal(fallback.ok, true, JSON.stringify(fallback.error))
  assert.equal(fallback.value.providerId, 'alpha', 'without a providerId the reference alone still decides')

  const wrong = await call('secret-set', { name: 'BAD_TOKEN', reference: 'op://Vault/Item/field', providerId: 'beta', scope: 'all' })
  assert.equal(wrong.ok, false)
  assert.match(JSON.stringify(wrong.error), /beta-item\/field/, 'the hint must come from the provider the user picked')
})

test('a hanging driver cannot pin its waiters: the host timeout and invalidate both settle them', async () => {
  let reads = 0
  const driver = {
    kind: 'hang',
    label: 'Hang',
    isReference: ref => ref.startsWith('hang://'),
    validateConfig: () => ({}),
    // Never settles and ignores AbortSignal, like a CLI that stopped answering.
    readBatch: () => { reads += 1; return new Promise(() => {}) },
  }
  const resolver = createSecretResolver({ registry: createProviderRegistry([driver]), driverTimeoutMs: 50 })

  const slow = { providerId: 'hang', config: {}, reference: 'hang://item/token' }
  const timedOut = await resolver.resolve([slow])
  assert.equal(timedOut.get(slow.reference).ok, false)
  assert.equal(timedOut.get(slow.reference).error.code, 'SECRET_PROVIDER_TIMEOUT')
  assert.equal(resolver.getCached('hang', {}, slow.reference), undefined, 'a host timeout is not the provider answer and must not be cached')

  const other = { providerId: 'hang', config: {}, reference: 'hang://item/other' }
  const pending = resolver.resolve([other])
  await new Promise(resolve => setImmediate(resolve))
  resolver.invalidate('hang')
  const after = await pending
  assert.equal(after.get(other.reference).ok, false, 'invalidate settles waiters even when the driver ignores AbortSignal')
  assert.equal(reads, 2)
})

test('a hanging driver cannot pin status, unlock or lock', async (t) => {
  const { rt } = makeRuntime(t)
  await rt.load()
  const driver = {
    kind: 'fakevault',
    label: 'Fake Vault',
    referencePrefix: 'fv://',
    isReference: value => typeof value === 'string' && value.startsWith('fv://'),
    validateConfig: () => ({}),
    readBatch: async () => new Map(),
    status: () => new Promise(() => {}),
    unlock: () => new Promise(() => {}),
    lock: () => new Promise(() => {}),
    clearSession: () => {},
    dispose: () => {},
  }
  const dispose = rt.secrets.registerProvider(driver)
  t.after(dispose)

  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const status = rt.secrets.secretProviderStatus({ providerId: 'fakevault' }, { trusted: true })
    const unlocking = rt.secrets.secretProviderUnlock({ providerId: 'fakevault', secret: 'good' }, { trusted: true })
    const locking = rt.secrets.secretProviderLock({ providerId: 'fakevault' }, { trusted: true })
    t.mock.timers.tick(SECRET_PROVIDER_DRIVER_TIMEOUT_MS)
    await assert.rejects(() => status, error => error.code === 'SECRET_PROVIDER_TIMEOUT')
    await assert.rejects(() => unlocking, error => error.code === 'SECRET_PROVIDER_TIMEOUT')
    await assert.rejects(() => locking, error => error.code === 'SECRET_PROVIDER_TIMEOUT')
  } finally {
    t.mock.timers.reset()
  }
})

test('prefixless providers sharing the same transient reference do not collide in resolver or resolveExternalForBot', async (t) => {
  const alphaGate = Promise.withResolvers()
  const betaGate = Promise.withResolvers()
  let alphaCalls = 0
  let betaCalls = 0
  const alphaDriver = {
    kind: 'alpha',
    label: 'Alpha',
    isReference: value => typeof value === 'string' && value.startsWith('prod/'),
    isTransientReference: () => true,
    readBatch: async (_config, refs) => {
      alphaCalls += 1
      if (alphaCalls === 1) await alphaGate.promise
      return new Map(refs.map(ref => [ref, `alpha-secret-${alphaCalls}-${ref}`]))
    },
  }
  const betaDriver = {
    kind: 'beta',
    label: 'Beta',
    isReference: value => typeof value === 'string' && value.startsWith('prod/'),
    isTransientReference: () => true,
    readBatch: async (_config, refs) => {
      betaCalls += 1
      if (betaCalls === 1) await betaGate.promise
      if (refs.includes('prod/fail-beta')) {
        throw new Error('beta provider failed')
      }
      return new Map(refs.map(ref => [ref, `beta-secret-${betaCalls}-${ref}`]))
    },
  }

  // Direct SecretResolver verification: composite keys stay distinct regardless of finish order,
  // while ambiguous bare-reference lookups fail closed.
  const resolver = createSecretResolver({ registry: createProviderRegistry([alphaDriver, betaDriver]) })
  const pending = resolver.resolve([
    { providerId: 'alpha', config: {}, reference: 'prod/token' },
    { providerId: 'beta', config: {}, reference: 'prod/token' },
  ])
  alphaGate.resolve()
  await new Promise(resolve => setImmediate(resolve))
  betaGate.resolve()
  const resolvedDirect = await pending
  assert.equal(resolvedDirect.get(secretResolutionKey('alpha', 'prod/token'))?.value, 'alpha-secret-1-prod/token')
  assert.equal(resolvedDirect.get(secretResolutionKey('beta', 'prod/token'))?.value, 'beta-secret-1-prod/token')
  assert.equal(resolvedDirect.get('prod/token'), undefined, 'ambiguous bare reference lookup must fail closed')
  assert.equal(resolvedDirect.has('prod/token'), false)

  // Full runtime verification: transient values, redactions, cached-vs-pending separation,
  // and per-provider error attribution stay isolated per (providerId, reference).
  const { rt } = makeRuntime(t, {
    secrets: [
      { name: 'SECRET_A', kind: 'external', providerId: 'alpha', reference: 'prod/token', scope: 'all', createdAt: 1, updatedAt: 1 },
      { name: 'SECRET_B', kind: 'external', providerId: 'beta', reference: 'prod/token', scope: 'all', createdAt: 2, updatedAt: 2 },
      { name: 'PARTIAL_A', kind: 'external', providerId: 'alpha', reference: 'prod/fail-beta', scope: 'all', createdAt: 3, updatedAt: 3 },
      { name: 'PARTIAL_B', kind: 'external', providerId: 'beta', reference: 'prod/fail-beta', scope: 'all', createdAt: 4, updatedAt: 4 },
    ],
  })
  await rt.load()
  const disposeAlpha = rt.secrets.registerProvider(alphaDriver)
  const disposeBeta = rt.secrets.registerProvider(betaDriver)
  t.after(() => { disposeAlpha(); disposeBeta() })

  const outcome = await rt.resolveExternalForBot('m1', { names: ['SECRET_A', 'SECRET_B'] })
  assert.deepEqual(outcome, { resolved: 2, failed: 0, errors: {} })
  assert.equal(rt.secretValue('SECRET_A'), 'alpha-secret-2-prod/token')
  assert.equal(rt.secretValue('SECRET_B'), 'beta-secret-2-prod/token')
  assert.equal(rt.redactSecrets('alpha-secret-2-prod/token'), '[secret:SECRET_A]')
  assert.equal(rt.redactSecrets('beta-secret-2-prod/token'), '[secret:SECRET_B]')

  // Invalidate only beta while alpha keeps its valid transient value: resolving again must
  // refresh SECRET_B without overwriting SECRET_A with beta's value.
  rt.secrets.onPrefsChanged({ providersChanged: true, changedProviderKinds: ['beta'] })
  assert.equal(rt.secretValue('SECRET_A'), 'alpha-secret-2-prod/token')
  assert.equal(rt.secretValue('SECRET_B'), undefined)
  const afterBetaRefresh = await rt.resolveExternalForBot('m1', { names: ['SECRET_A', 'SECRET_B'] })
  assert.deepEqual(afterBetaRefresh, { resolved: 2, failed: 0, errors: {} })
  assert.equal(rt.secretValue('SECRET_A'), 'alpha-secret-2-prod/token')
  assert.equal(rt.secretValue('SECRET_B'), 'beta-secret-3-prod/token')

  // Partial failure on identical reference must attribute success and error to the right secrets.
  const partial = await rt.resolveExternalForBot('m1', { names: ['PARTIAL_A', 'PARTIAL_B'] })
  assert.equal(partial.resolved, 1)
  assert.equal(partial.failed, 1)
  assert.equal(rt.secretValue('PARTIAL_A'), 'alpha-secret-3-prod/fail-beta')
  assert.equal(rt.secretValue('PARTIAL_B'), undefined)
  assert.match(partial.errors.PARTIAL_B, /beta provider failed/)
  assert.equal('PARTIAL_A' in partial.errors, false)
})

test('aborted or timed-out secretProviderUnlock cleans up a late-resolving driver.unlock() session', async (t) => {
  const { rt } = makeRuntime(t, {
    secrets: [
      { name: 'FAKE_TOKEN', kind: 'external', providerId: 'fakevault', reference: 'fv://item/token', scope: 'all', createdAt: 1, updatedAt: 1 },
    ],
  })
  await rt.load()
  let unlockGate = Promise.withResolvers()
  let session = false
  let clearCalls = 0
  const driver = {
    kind: 'fakevault',
    label: 'Fake Vault',
    referencePrefix: 'fv://',
    isReference: value => typeof value === 'string' && value.startsWith('fv://'),
    readBatch: async (_config, refs) => new Map(refs.map(ref => [ref, `val:${ref}`])),
    status: async () => ({ providerId: 'fakevault', state: session ? 'ready' : 'locked' }),
    // Ignores AbortSignal so it resolves after abort or host timeout.
    unlock: async () => {
      await unlockGate.promise
      session = true
      return { providerId: 'fakevault', state: 'ready', canUnlock: false }
    },
    clearSession: () => {
      clearCalls += 1
      session = false
    },
  }
  const dispose = rt.secrets.registerProvider(driver)
  t.after(dispose)

  // 1. Aborted unlock: late-resolving driver.unlock() must immediately clearSession and invalidate cache.
  await rt.resolveExternalForBot('m1')
  assert.equal(rt.secretValue('FAKE_TOKEN'), 'val:fv://item/token')
  const ac = new AbortController()
  const abortedUnlock = rt.secrets.secretProviderUnlock({ providerId: 'fakevault', secret: 'good' }, { trusted: true, signal: ac.signal })
  await new Promise(resolve => setImmediate(resolve))
  ac.abort()
  await assert.rejects(() => abortedUnlock, error => error.code === 'ABORT_ERR')
  unlockGate.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(session, false, 'late unlock after abort must not leave the driver unlocked')
  assert.equal(clearCalls, 1)
  assert.equal(rt.secretValue('FAKE_TOKEN'), undefined, 'late unlock cleanup must invalidate cached provider values')

  // 2. Timed-out unlock: late-resolving driver.unlock() must immediately clearSession and invalidate cache.
  await rt.resolveExternalForBot('m1')
  assert.equal(rt.secretValue('FAKE_TOKEN'), 'val:fv://item/token')
  unlockGate = Promise.withResolvers()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const timedOutUnlock = rt.secrets.secretProviderUnlock({ providerId: 'fakevault', secret: 'good' }, { trusted: true })
    t.mock.timers.tick(SECRET_PROVIDER_DRIVER_TIMEOUT_MS)
    await assert.rejects(() => timedOutUnlock, error => error.code === 'SECRET_PROVIDER_TIMEOUT')
  } finally {
    t.mock.timers.reset()
  }
  unlockGate.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(session, false, 'late unlock after timeout must not leave the driver unlocked')
  assert.equal(clearCalls, 2)
  assert.equal(rt.secretValue('FAKE_TOKEN'), undefined, 'late unlock cleanup after timeout must invalidate cached provider values')
})

test('applySecretProvidersPrefs enforces declared configFields even when driver.validateConfig is omitted', async (t) => {
  const { rt, call } = makeRuntime(t)
  await rt.load()
  const declarative = {
    kind: 'declarative',
    label: 'Declarative',
    referencePrefix: 'decl://',
    configFields: [
      { key: 'endpoint', label: 'Endpoint', type: 'https-url', required: true },
      { key: 'mode', label: 'Mode', type: 'enum', options: ['auto', { value: 'local', label: 'Local' }] },
      { key: 'note', label: 'Note', type: 'text' },
    ],
    isReference: value => typeof value === 'string' && value.startsWith('decl://'),
    readBatch: async () => new Map(),
  }
  const minimal = {
    kind: 'minimal',
    label: 'Minimal',
    referencePrefix: 'min://',
    isReference: value => typeof value === 'string' && value.startsWith('min://'),
    readBatch: async () => new Map(),
  }
  const disposeDecl = rt.secrets.registerProvider(declarative)
  const disposeMin = rt.secrets.registerProvider(minimal)
  t.after(() => { disposeDecl(); disposeMin() })

  const invalidCases = [
    { declarative: { endpoint: 'http://insecure.local' } },
    { declarative: { endpoint: 'not-a-url' } },
    { declarative: { endpoint: 'https://vault.example.com/\nfoo' } },
    { declarative: { endpoint: 'https://vault.example.com', mode: 'invalid' } },
    { declarative: { endpoint: 'https://vault.example.com', mode: '' } },
    { declarative: { mode: 'auto' } },
    { declarative: { endpoint: '   ' } },
    { declarative: { endpoint: 'https://vault.example.com', extra: { nested: 1 } } },
    { declarative: { endpoint: 123 } },
    { declarative: { endpoint: 'https://vault.example.com', note: { nested: 1 } } },
    { declarative: { endpoint: 'https://vault.example.com', note: null } },
    { declarative: JSON.parse('{"endpoint":"https://vault.example.com","__proto__":{"polluted":1}}') },
    { minimal: { extra: 'unexpected' } },
  ]
  for (const secretProviders of invalidCases) {
    const res = await call('set-prefs', { theme: 'dark', secretProviders })
    assert.equal(res.ok, false, `expected rejection for ${JSON.stringify(secretProviders)}`)
    assert.equal(res.error.code, 'bot/invalid')
    assert.equal(rt.state.prefs.theme, undefined)
    assert.equal(rt.state.prefs.secretProviders, undefined)
  }

  const saved = await call('set-prefs', {
    secretProviders: { declarative: { endpoint: ' https://vault.example.com ', mode: 'local', note: '' } },
  })
  assert.equal(saved.ok, true, JSON.stringify(saved.error))
  assert.deepEqual(rt.state.prefs.secretProviders.declarative, {
    endpoint: 'https://vault.example.com',
    mode: 'local',
  })

  const cleared = await call('set-prefs', { secretProviders: { declarative: null } })
  assert.equal(cleared.ok, true)
  assert.equal(rt.state.prefs.secretProviders, undefined)
})
