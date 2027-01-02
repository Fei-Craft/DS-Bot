import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime, defineBotPlugin, defineSecretProvider } from '../index.js'
import { createDefaultProviderRegistry, createProviderRegistry } from '../src/host/secret-providers/registry.js'
import { createSecretResolver, secretResolutionKey } from '../src/host/secret-providers/resolver.js'
import { SECRET_PROVIDER_DRIVER_TIMEOUT_MS } from '../src/host/secret-providers/driver-timeout.js'
import { isTrustedSecretProviderWindow, secretProviderRoutes } from '../src/host/secret-provider-routes.js'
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
  const call = async (endpoint, payload, url = 'http://localhost/api/bot', { remoteAddress = '127.0.0.1', headers = {} } = {}) => {
    const parsedUrl = new URL(url)
    const requestHeaders = { host: parsedUrl.host, 'content-type': 'application/json', ...headers }
    const req = {
      url: `${parsedUrl.pathname}${parsedUrl.search}`,
      method: 'POST',
      headers: requestHeaders,
      socket: remoteAddress === undefined ? {} : { remoteAddress },
    }
    const invoke = () => route.fetch(new Request(url, { method: 'POST', headers: requestHeaders, body: JSON.stringify({ endpoint, payload }) }))
    const listeners = [...(ctx.listeners.get('connection/request') ?? [])]
    const dispatch = index => index >= listeners.length ? invoke() : listeners[index](req, {}, () => dispatch(index + 1))
    const response = await dispatch(0)
    return response.json()
  }
  const callRawFetch = async (endpoint, payload, url = 'http://localhost/api/bot', headers = {}) => {
    const response = await route.fetch(new Request(url, { method: 'POST', headers, body: JSON.stringify({ endpoint, payload }) }))
    return response.json()
  }
  return { dir, home, ctx, rt, call, callRawFetch }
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
  const { driver: stateful } = makeDriver('stateful')
  assert.throws(() => registry.register({ ...stateful, unlock: undefined, clearSession: undefined, reset: undefined }), /synchronous clearSession/)
  assert.throws(() => defineSecretProvider({ ...stateful, lock: undefined, clearSession: undefined }), /synchronous clearSession/)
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

test('invalid provider plaintext is not resolved or injected into a Bot shell', async (t) => {
  const data = {
    PIN: '123',
    EMPTY: { ok: true, value: '' },
    PADDED: ' 123 ',
    NUL: { ok: true, value: 'invalid\0value' },
    LARGE: 'x'.repeat(16385),
    VALID: { ok: true, value: '  valid-value\n' },
  }
  const referenceOf = name => `fakevault://item/${name === 'PIN' ? 'totp' : name}`
  const values = new Map(Object.entries(data).map(([name, value]) => [referenceOf(name), value]))
  const secrets = Object.keys(data).map(name => ({
    name, kind: 'external', providerId: 'fakevault', reference: referenceOf(name), scope: 'all', createdAt: 1, updatedAt: 1,
  }))
  const { rt } = makeRuntime(t, { secrets })
  await rt.load()
  const { driver } = makeDriver('fakevault', { readBatch: async () => values })
  t.after(rt.secrets.registerProvider(driver))

  const result = await rt.resolveExternalForBot('m1')
  assert.equal(result.resolved, 1)
  assert.equal(result.failed, 5)
  const env = rt.secretEnvForSession('m1')
  for (const name of ['PIN', 'EMPTY', 'PADDED', 'NUL', 'LARGE']) {
    assert.equal(result.errors[name], 'External secret value does not meet vault requirements.')
    assert.equal(rt.secretValue(name), undefined)
    assert.equal(`DSH_SECRET_${name}` in env, false)
    assert.equal(`DSH_SECRET_FILE_${name}` in env, false)
  }
  assert.equal(rt.secretValue('VALID'), data.VALID.value)
  assert.equal(rt.redactSecrets(data.VALID.value), '[secret:VALID]')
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

test('a slower provider cannot extend an already-resolved transient value into a new window', async (t) => {
  const { rt } = makeRuntime(t, {
    secrets: [
      { name: 'FAKE_TOTP', kind: 'external', providerId: 'fast', reference: 'fast://item/totp', scope: 'all', createdAt: 1, updatedAt: 1 },
      { name: 'FAKE_TOKEN', kind: 'external', providerId: 'slow', reference: 'slow://item/token', scope: 'all', createdAt: 1, updatedAt: 1 },
    ],
  })
  await rt.load()
  const fastReturned = Promise.withResolvers()
  const slowGate = Promise.withResolvers()
  const fast = makeDriver('fast', { readBatch: async (_config, refs) => {
    fastReturned.resolve()
    return new Map(refs.map(ref => [ref, 'fake-short-code']))
  } })
  const slow = makeDriver('slow', { readBatch: async (_config, refs) => {
    await slowGate.promise
    return new Map(refs.map(ref => [ref, 'fake-stable-value']))
  } })
  t.after(rt.secrets.registerProvider(fast.driver))
  t.after(rt.secrets.registerProvider(slow.driver))
  const realNow = Date.now
  const base = Math.floor(realNow() / 30_000) * 30_000
  let now = base + 29_000
  Date.now = () => now
  try {
    const pending = rt.resolveExternalForBot('m1')
    await fastReturned.promise
    await new Promise(resolve => setImmediate(resolve))
    now = base + 34_001
    slowGate.resolve()
    const outcome = await pending
    assert.equal(outcome.resolved, 1)
    assert.equal(outcome.failed, 1)
    assert.match(outcome.errors.FAKE_TOTP, /expired during resolution/)
    assert.equal(rt.secretValue('FAKE_TOTP'), undefined)
    assert.equal(rt.redactSecrets('fake-short-code'), '[secret:FAKE_TOTP]')
    assert.equal(rt.secretValue('FAKE_TOKEN'), 'fake-stable-value')

    await rt.resolveExternalForBot('m1', { names: ['FAKE_TOTP'] })
    assert.equal(fast.calls.read.length, 2)
    assert.equal(rt.secretValue('FAKE_TOTP'), 'fake-short-code')
  } finally {
    slowGate.resolve()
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
  const notifiedValues = []
  const off = rt.onSecretsChanged(() => { notifiedValues.push(rt.secretValue('FAKE_TOTP')) })
  t.after(off)

  const first = await rt.resolveExternalForBot('m1')
  assert.deepEqual(first, { resolved: 1, failed: 0, errors: {} })
  assert.equal(rt.secretValue('FAKE_TOTP'), 'code-1')
  assert.deepEqual(notifiedValues, ['code-1'])

  const lockPromise = rt.secrets.secretProviderLock({ providerId: 'fakevault' }, { trusted: true })
  assert.equal(rt.secretValue('FAKE_TOTP'), undefined, 'lock clears the transient cache before the CLI returns')
  assert.deepEqual(notifiedValues, ['code-1', undefined])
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
  const { rt, call, callRawFetch } = makeRuntime(t)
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
      ['secret-provider-lock', true],
      ['secret-provider-status', true],
      ['secret-provider-unlock', true],
    ],
  )

  const status = await call('secret-provider-status', { providerId: 'fakevault' })
  assert.equal(status.ok, true, JSON.stringify(status.error))
  assert.equal(status.value.state, 'locked')

  const spoofedHostRemoteSocket = await call('secret-provider-unlock', { providerId: 'fakevault', secret: 'good-secret' }, 'http://localhost/api/bot', {
    remoteAddress: '192.168.1.50',
    headers: { host: 'localhost' },
  })
  assert.equal(spoofedHostRemoteSocket.ok, false)
  assert.equal(spoofedHostRemoteSocket.error.code, 'bot/refused')
  const ipv4MappedRemote = await call('secret-provider-lock', { providerId: 'fakevault' }, 'http://localhost/api/bot', {
    remoteAddress: '::ffff:192.168.1.50',
    headers: { host: '127.0.0.1' },
  })
  assert.equal(ipv4MappedRemote.ok, false)
  assert.equal(ipv4MappedRemote.error.code, 'bot/refused')
  const noPeerContext = await callRawFetch('secret-provider-status', { providerId: 'fakevault' }, 'http://localhost/api/bot', { host: 'localhost' })
  assert.equal(noPeerContext.ok, false, 'an HTTP fetch without trusted socket metadata must fail closed')
  assert.equal(noPeerContext.error.code, 'bot/refused')
  const reverseProxyForwarded = await call('secret-provider-status', { providerId: 'fakevault' }, 'http://localhost/api/bot', {
    headers: { host: '127.0.0.1', 'x-forwarded-for': '203.0.113.9' },
  })
  assert.equal(reverseProxyForwarded.ok, false)
  assert.equal(reverseProxyForwarded.error.code, 'bot/refused')
  const reverseProxyOrigin = await call('secret-provider-status', { providerId: 'fakevault' }, 'http://localhost/api/bot', {
    headers: { host: '127.0.0.1', origin: 'https://remote.example' },
  })
  assert.equal(reverseProxyOrigin.ok, false)
  assert.equal(reverseProxyOrigin.error.code, 'bot/refused')
  for (const peer of ['::1', '::ffff:127.0.0.1']) {
    const loopbackStatus = await call('secret-provider-status', { providerId: 'fakevault' }, 'http://localhost/api/bot', {
      remoteAddress: peer,
      headers: { host: 'localhost:3096', origin: 'http://localhost:3096' },
    })
    assert.equal(loopbackStatus.ok, true, JSON.stringify(loopbackStatus.error))
  }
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

test('a trusted read-only window can manage its provider session without saving team state', async (t) => {
  const { rt, call } = makeRuntime(t)
  await rt.load()
  const { driver, sessionOf } = makeDriver('fakevault')
  t.after(rt.secrets.registerProvider(driver))

  const args = { providerId: 'fakevault', secret: 'good-secret' }
  assert.equal((await call('secret-provider-unlock', args)).ok, true)
  assert.equal(sessionOf(), true)
  t.mock.method(rt, 'readOnly', () => 'Another window owns the team')
  const save = t.mock.method(rt, 'save')

  const locked = await call('secret-provider-lock', args)
  assert.equal(locked.ok, true, JSON.stringify(locked.error))
  assert.equal(sessionOf(), false)
  const unlocked = await call('secret-provider-unlock', args)
  assert.equal(unlocked.ok, true, JSON.stringify(unlocked.error))
  assert.equal(sessionOf(), true)

  const remote = await rt.channelCall('secret-provider-lock', args, undefined, true)
  assert.equal(remote.error.code, 'bot/refused')
  assert.equal(sessionOf(), true)
  const prefs = await call('set-prefs', { secretProviders: { fakevault: { mode: 'local' } } })
  assert.equal(prefs.error.code, 'bot/read-only')
  assert.equal(save.mock.callCount(), 0)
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

test('a hanging driver cannot pin its waiters: the host timeout and invalidate both settle them', async (t) => {
  const keepAlive = setTimeout(() => {}, 5000)
  t.after(() => clearTimeout(keepAlive))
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
      { key: 'tier', label: 'Tier', type: 'enum', options: ['cloud', 'selfhosted'], required: true },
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
    { declarative: { endpoint: 'http://insecure.local', tier: 'cloud' } },
    { declarative: { endpoint: 'not-a-url', tier: 'cloud' } },
    { declarative: { endpoint: 'https://vault.example.com/\nfoo', tier: 'cloud' } },
    { declarative: { endpoint: 'https://user:pass@vault.example.com', tier: 'cloud' } },
    { declarative: { endpoint: 'https://user@vault.example.com', tier: 'cloud' } },
    { declarative: { endpoint: 'https://vault.example.com', tier: 'cloud', mode: 'invalid' } },
    { declarative: { endpoint: 'https://vault.example.com', tier: '' } },
    { declarative: { endpoint: 'https://vault.example.com' } },
    { declarative: { mode: 'auto', tier: 'cloud' } },
    { declarative: { endpoint: '   ', tier: 'cloud' } },
    { declarative: { endpoint: 'https://vault.example.com', tier: 'cloud', extra: { nested: 1 } } },
    { declarative: { endpoint: 123, tier: 'cloud' } },
    { declarative: { endpoint: 'https://vault.example.com', tier: 'cloud', note: { nested: 1 } } },
    { declarative: { endpoint: 'https://vault.example.com', tier: 'cloud', note: null } },
    { declarative: JSON.parse('{"endpoint":"https://vault.example.com","tier":"cloud","__proto__":{"polluted":1}}') },
    { minimal: { extra: 'unexpected' } },
  ]
  for (const secretProviders of invalidCases) {
    const res = await call('set-prefs', { theme: 'dark', secretProviders })
    assert.equal(res.ok, false, `expected rejection for ${JSON.stringify(secretProviders)}`)
    assert.equal(res.error.code, 'bot/invalid')
    assert.equal(rt.state.prefs.theme, undefined)
    assert.equal(rt.state.prefs.secretProviders, undefined)
  }

  // Optional enum field accepts '' and omits the key, matching text and https-url fields.
  const savedOptionalEmpty = await call('set-prefs', {
    secretProviders: { declarative: { endpoint: ' https://vault.example.com ', tier: 'cloud', mode: '', note: '' } },
  })
  assert.equal(savedOptionalEmpty.ok, true, JSON.stringify(savedOptionalEmpty.error))
  assert.deepEqual(rt.state.prefs.secretProviders.declarative, {
    endpoint: 'https://vault.example.com',
    tier: 'cloud',
  })

  const saved = await call('set-prefs', {
    secretProviders: { declarative: { endpoint: ' https://vault.example.com ', tier: 'selfhosted', mode: 'local', note: '' } },
  })
  assert.equal(saved.ok, true, JSON.stringify(saved.error))
  assert.deepEqual(rt.state.prefs.secretProviders.declarative, {
    endpoint: 'https://vault.example.com',
    tier: 'selfhosted',
    mode: 'local',
  })

  const cleared = await call('set-prefs', { secretProviders: { declarative: null } })
  assert.equal(cleared.ok, true)
  assert.equal(rt.state.prefs.secretProviders, undefined)
})

test('applySecretProvidersPrefs re-validates driver.validateConfig output against declared configFields', async (t) => {
  const { rt, call } = makeRuntime(t)
  await rt.load()
  const { driver } = makeDriver('normvault', {
    prefix: 'nv://',
    configFields: [{ key: 'mode', label: 'Mode', type: 'enum', options: ['auto', 'local'] }],
  })
  let normalizedOutput = { mode: 'auto' }
  driver.validateConfig = () => normalizedOutput
  t.after(rt.secrets.registerProvider(driver))

  for (const bad of [
    { mode: 'auto', extraSecret: 'undeclared-value' },
    { mode: 123 },
    { mode: 'bogus' },
  ]) {
    normalizedOutput = bad
    const res = await call('set-prefs', { secretProviders: { normvault: { mode: 'local' } } })
    assert.equal(res.ok, false, `expected rejection for ${JSON.stringify(bad)}`)
    assert.equal(res.error.code, 'bot/invalid')
    assert.equal(rt.state.prefs.secretProviders, undefined)
  }

  normalizedOutput = { mode: 'local' }
  const ok = await call('set-prefs', { secretProviders: { normvault: { mode: 'auto' } } })
  assert.equal(ok.ok, true, JSON.stringify(ok.error))
  assert.deepEqual(rt.state.prefs.secretProviders.normvault, { mode: 'local' })
})

test('a slow lock finishing after a newer unlock converges fail-closed instead of re-locking behind the UI', async (t) => {
  const { rt, call } = makeRuntime(t)
  await rt.load()
  let session = false
  let clearCalls = 0
  let lockGate = Promise.withResolvers()
  let lockStarted = Promise.withResolvers()
  const driver = {
    kind: 'lockrace',
    label: 'Lock race',
    referencePrefix: 'lr://',
    configFields: [],
    isReference: value => typeof value === 'string' && value.startsWith('lr://'),
    readBatch: async (_config, refs) => new Map(refs.map(ref => [ref, `lr-value-${ref}`])),
    unlock: async () => { session = true; return { providerId: 'lockrace', state: 'ready' } },
    lock: () => {
      const gate = lockGate
      lockStarted.resolve()
      return gate.promise.then(() => { session = false; return { providerId: 'lockrace', state: 'locked' } })
    },
    clearSession: () => { session = false; clearCalls += 1 },
  }
  t.after(rt.secrets.registerProvider(driver))

  // Overlapped: lock is still running on the driver when unlock succeeds.
  const firstGate = lockGate
  const locking1 = call('secret-provider-lock', { providerId: 'lockrace' })
  await lockStarted.promise
  const unlock1 = await call('secret-provider-unlock', { providerId: 'lockrace', secret: 'good-secret' })
  assert.equal(unlock1.ok, true)
  assert.equal(session, true)
  firstGate.resolve()
  await locking1
  assert.equal(session, false, 'a late lock landing after a newer unlock must leave the session locked/cleared')

  // Aborted: caller gives up on lock (timeout/cancel) and unlocks; driver.lock ignores abort and settles late.
  lockGate = Promise.withResolvers()
  lockStarted = Promise.withResolvers()
  const secondGate = lockGate
  const controller = new AbortController()
  const locking2 = rt.secrets.secretProviderLock({ providerId: 'lockrace' }, { trusted: true, signal: controller.signal })
  await lockStarted.promise
  controller.abort()
  await assert.rejects(locking2, error => error.code === 'ABORT_ERR')
  const unlock2 = await call('secret-provider-unlock', { providerId: 'lockrace', secret: 'good-secret' })
  assert.equal(unlock2.ok, true)
  assert.equal(session, true)
  const clearBeforeLate = clearCalls
  secondGate.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(session, false, 'late lock after aborted lock and successful unlock must clear the clobbered session')
  assert.ok(clearCalls > clearBeforeLate, 'late lock convergence must clear the driver session')
})

test('withDriverTimeout aborts the driver AbortSignal immediately on timeout for readBatch, status, unlock and lock', async (t) => {
  const keepAlive = setTimeout(() => {}, 5000)
  t.after(() => clearTimeout(keepAlive))
  let readSignal
  let readAbortEvents = 0
  let statusSignal
  let unlockSignal
  let unlockAbortEvents = 0
  let lockSignal

  const driver = {
    kind: 'slowsig',
    label: 'Slow Signal',
    referencePrefix: 'ss://',
    isReference: value => typeof value === 'string' && value.startsWith('ss://'),
    readBatch: (_config, _refs, signal) => {
      readSignal = signal
      signal?.addEventListener('abort', () => { readAbortEvents += 1 }, { once: true })
      return new Promise(() => {})
    },
    status: (_config, { signal }) => {
      statusSignal = signal
      return new Promise(() => {})
    },
    unlock: (_config, _secret, { signal }) => {
      unlockSignal = signal
      signal?.addEventListener('abort', () => { unlockAbortEvents += 1 }, { once: true })
      return new Promise(() => {})
    },
    lock: (_config, { signal }) => {
      lockSignal = signal
      return new Promise(() => {})
    },
    clearSession: () => {},
  }

  const resolver = createSecretResolver({ registry: createProviderRegistry([driver]), driverTimeoutMs: 40 })
  const slowItem = { providerId: 'slowsig', config: {}, reference: 'ss://item/token' }
  const readOut = await resolver.resolve([slowItem])
  assert.equal(readOut.get(slowItem.reference).ok, false)
  assert.equal(readOut.get(slowItem.reference).error.code, 'SECRET_PROVIDER_TIMEOUT')
  assert.equal(readSignal?.aborted, true, 'readBatch AbortSignal must abort immediately on host timeout')
  assert.equal(readAbortEvents, 1)

  const { rt } = makeRuntime(t)
  await rt.load()
  const dispose = rt.secrets.registerProvider(driver)
  t.after(dispose)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const pStatus = rt.secrets.secretProviderStatus({ providerId: 'slowsig' }, { trusted: true })
    const pUnlock = rt.secrets.secretProviderUnlock({ providerId: 'slowsig', secret: 'good' }, { trusted: true })
    const pLock = rt.secrets.secretProviderLock({ providerId: 'slowsig' }, { trusted: true })
    assert.equal(statusSignal?.aborted, false)
    assert.equal(unlockSignal?.aborted, false)
    assert.equal(lockSignal?.aborted, false)
    t.mock.timers.tick(SECRET_PROVIDER_DRIVER_TIMEOUT_MS)
    assert.equal(statusSignal?.aborted, true, 'status AbortSignal must abort on timeout')
    assert.equal(unlockSignal?.aborted, true, 'unlock AbortSignal must abort on timeout')
    assert.equal(unlockAbortEvents, 1)
    assert.equal(lockSignal?.aborted, true, 'lock AbortSignal must abort on timeout')
    await assert.rejects(() => pStatus, error => error.code === 'SECRET_PROVIDER_TIMEOUT')
    await assert.rejects(() => pUnlock, error => error.code === 'SECRET_PROVIDER_TIMEOUT')
    await assert.rejects(() => pLock, error => error.code === 'SECRET_PROVIDER_TIMEOUT')
  } finally {
    t.mock.timers.reset()
  }
})

test('a stale timed-out unlock resolving late clears a clobbered session while an in-flight retry completes cleanly', async (t) => {
  const { rt } = makeRuntime(t, {
    secrets: [
      { name: 'FAKE_TOKEN', kind: 'external', providerId: 'fakevault', reference: 'fv://item/token', scope: 'all', createdAt: 1, updatedAt: 1 },
    ],
  })
  await rt.load()
  const gates = []
  let sessionSecret = null
  let clearCalls = 0
  const driver = {
    kind: 'fakevault',
    label: 'Fake Vault',
    referencePrefix: 'fv://',
    isReference: value => typeof value === 'string' && value.startsWith('fv://'),
    readBatch: async (_config, refs) => new Map(refs.map(ref => [ref, `${sessionSecret ?? 'locked'}:${ref}`])),
    status: async () => ({ providerId: 'fakevault', state: sessionSecret !== null ? 'ready' : 'locked' }),
    unlock: async (_config, secret) => {
      const gate = Promise.withResolvers()
      gates.push(gate)
      await gate.promise
      sessionSecret = secret
      return { providerId: 'fakevault', state: 'ready', canUnlock: false }
    },
    lock: async () => ({ providerId: 'fakevault', state: 'locked' }),
    clearSession: () => {
      clearCalls += 1
      sessionSecret = null
    },
  }
  const dispose = rt.secrets.registerProvider(driver)
  t.after(dispose)

  // 1. Unlock #1 times out (driver ignores AbortSignal).
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const unlock1 = rt.secrets.secretProviderUnlock({ providerId: 'fakevault', secret: 'attempt-1' }, { trusted: true })
    t.mock.timers.tick(SECRET_PROVIDER_DRIVER_TIMEOUT_MS)
    await assert.rejects(() => unlock1, error => error.code === 'SECRET_PROVIDER_TIMEOUT')
  } finally {
    t.mock.timers.reset()
  }
  assert.equal(gates.length, 1)

  // 2. Unlock #2 starts and succeeds, and a secret is resolved into cache.
  const unlock2 = rt.secrets.secretProviderUnlock({ providerId: 'fakevault', secret: 'attempt-2' }, { trusted: true })
  assert.equal(gates.length, 2)
  gates[1].resolve()
  const view2 = await unlock2
  assert.equal(view2.state, 'ready')
  assert.equal(sessionSecret, 'attempt-2')
  await rt.resolveExternalForBot('m1')
  assert.equal(rt.secretValue('FAKE_TOKEN'), 'attempt-2:fv://item/token')
  assert.equal(clearCalls, 0)

  // 3. Unlock #1 finishes AFTER Unlock #2: U1 is the last writer and clobbered attempt-2
  //    with attempt-1, so cleanup must fail closed by clearing the session and cache.
  gates[0].resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(clearCalls, 1, 'stale unlock #1 finishing after unlock #2 must fail closed and call clearSession')
  assert.equal(sessionSecret, null, 'clobbered driver session must not survive')
  assert.equal(rt.secretValue('FAKE_TOKEN'), undefined, 'cache must be invalidated when a late unlock clobbers the session')

  // 4. Stale unlock #3 resolves late while unlock #4 is still in flight: unlock #4 finishes
  //    last and overwrites cleanly, so unlock #4 succeeds with attempt-4.
  const ac3 = new AbortController()
  const unlock3 = rt.secrets.secretProviderUnlock({ providerId: 'fakevault', secret: 'attempt-3' }, { trusted: true, signal: ac3.signal })
  ac3.abort()
  await assert.rejects(() => unlock3, error => error.code === 'ABORT_ERR')
  const unlock4 = rt.secrets.secretProviderUnlock({ providerId: 'fakevault', secret: 'attempt-4' }, { trusted: true })
  assert.equal(gates.length, 4)
  gates[2].resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(clearCalls, 1, 'deferred cleanup must not clear while unlock #4 is in flight')
  gates[3].resolve()
  const view4 = await unlock4
  assert.equal(view4.state, 'ready')
  assert.equal(sessionSecret, 'attempt-4')

  // 5. If the user explicitly locks after a timed-out unlock, a late unlock must still be cleared.
  const ac5 = new AbortController()
  const unlock5 = rt.secrets.secretProviderUnlock({ providerId: 'fakevault', secret: 'attempt-5' }, { trusted: true, signal: ac5.signal })
  ac5.abort()
  await assert.rejects(() => unlock5, error => error.code === 'ABORT_ERR')
  await rt.secrets.secretProviderLock({ providerId: 'fakevault' }, { trusted: true })
  const clearsAfterLock = clearCalls
  assert.equal(sessionSecret, null)
  gates[4].resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(sessionSecret, null, 'a late unlock arriving after an explicit lock must still clearSession')
  assert.equal(clearCalls, clearsAfterLock + 1)
})

test('concurrent and abandoned unlocks never leave silent unlocked sessions or allow out-of-order clobbering', async (t) => {
  const { rt } = makeRuntime(t, {
    secrets: [
      { name: 'FAKE_TOKEN', kind: 'external', providerId: 'fakevault', reference: 'fv://item/token', scope: 'all', createdAt: 1, updatedAt: 1 },
    ],
  })
  await rt.load()
  const gates = []
  let sessionSecret = null
  let clearCalls = 0
  const driver = {
    kind: 'fakevault',
    label: 'Fake Vault',
    referencePrefix: 'fv://',
    isReference: value => typeof value === 'string' && value.startsWith('fv://'),
    readBatch: async (_config, refs) => new Map(refs.map(ref => [ref, `${sessionSecret ?? 'locked'}:${ref}`])),
    status: async () => ({ providerId: 'fakevault', state: sessionSecret !== null ? 'ready' : 'locked' }),
    unlock: async (_config, secret) => {
      const gate = Promise.withResolvers()
      gates.push(gate)
      await gate.promise
      if (secret === 'bad') throw Object.assign(new Error('Bad unlock secret.'), { code: 'FAKE_UNLOCK_FAILED' })
      sessionSecret = secret
      return { providerId: 'fakevault', state: 'ready', canUnlock: false }
    },
    lock: async () => ({ providerId: 'fakevault', state: 'locked' }),
    clearSession: () => {
      clearCalls += 1
      sessionSecret = null
    },
  }
  const dispose = rt.secrets.registerProvider(driver)
  t.after(dispose)

  // (a) Concurrent out-of-order unlocks U1(account-A) & U2(account-B): U2 finishes first,
  //     then U1 finishes second and overwrites driver session to account-A; host must reject U1,
  //     clearSession, and invalidate cache so account-A never silently replaces account-B.
  const u1o = rt.secrets.secretProviderUnlock({ providerId: 'fakevault', secret: 'account-A' }, { trusted: true })
  const u2o = rt.secrets.secretProviderUnlock({ providerId: 'fakevault', secret: 'account-B' }, { trusted: true })
  assert.equal(gates.length, 2)
  gates[1].resolve()
  const view2o = await u2o
  assert.equal(view2o.state, 'ready')
  assert.equal(sessionSecret, 'account-B')
  await rt.resolveExternalForBot('m1')
  assert.equal(rt.secretValue('FAKE_TOKEN'), 'account-B:fv://item/token')
  gates[0].resolve()
  await assert.rejects(() => u1o, error => error.code === 'bot/refused' && /changed during unlock/.test(error.message))
  assert.equal(clearCalls, 1, 'out-of-order U1 finishing after U2 must clear the clobbered session')
  assert.equal(sessionSecret, null)
  assert.equal(rt.secretValue('FAKE_TOKEN'), undefined)

  // (b) U1 times out -> U2 starts -> U1 resolves late while U2 is in flight -> U2 fails:
  //     the abandoned session created by U1 must be cleared and cache invalidated once U2 fails.
  await rt.resolveExternalForBot('m1')
  assert.equal(rt.secretValue('FAKE_TOKEN'), 'locked:fv://item/token')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const u1 = rt.secrets.secretProviderUnlock({ providerId: 'fakevault', secret: 'good' }, { trusted: true })
    t.mock.timers.tick(SECRET_PROVIDER_DRIVER_TIMEOUT_MS)
    await assert.rejects(() => u1, error => error.code === 'SECRET_PROVIDER_TIMEOUT')
  } finally {
    t.mock.timers.reset()
  }
  const u2 = rt.secrets.secretProviderUnlock({ providerId: 'fakevault', secret: 'bad' }, { trusted: true })
  gates[2].resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(clearCalls, 1, 'deferred cleanup must not disturb in-flight U2')
  gates[3].resolve()
  await assert.rejects(() => u2, error => error.code === 'FAKE_UNLOCK_FAILED')
  assert.equal(sessionSecret, null, 'failed U2 must sweep the dirty session opened by late-resolving U1')
  assert.equal(clearCalls, 2)
  assert.equal(rt.secretValue('FAKE_TOKEN'), undefined, 'dirty cleanup must invalidate cached provider values')

  // (c) U1 times out -> U2 starts and fails -> U1 resolves late:
  //     U1 sees no in-flight unlock and immediately cleans up.
  await rt.resolveExternalForBot('m1')
  assert.equal(rt.secretValue('FAKE_TOKEN'), 'locked:fv://item/token')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const u1c = rt.secrets.secretProviderUnlock({ providerId: 'fakevault', secret: 'good' }, { trusted: true })
    t.mock.timers.tick(SECRET_PROVIDER_DRIVER_TIMEOUT_MS)
    await assert.rejects(() => u1c, error => error.code === 'SECRET_PROVIDER_TIMEOUT')
  } finally {
    t.mock.timers.reset()
  }
  const u2c = rt.secrets.secretProviderUnlock({ providerId: 'fakevault', secret: 'bad' }, { trusted: true })
  gates[5].resolve()
  await assert.rejects(() => u2c, error => error.code === 'FAKE_UNLOCK_FAILED')
  gates[4].resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(sessionSecret, null, 'late U1 after failed U2 must clearSession')
  assert.equal(clearCalls, 3)
  assert.equal(rt.secretValue('FAKE_TOKEN'), undefined)

  // (d) U1 blocks -> U2 starts and fails -> U1 resolves normally:
  //     latestUnlockGen is not cleared on U2 failure, so U1 is rejected as superseded and cleans up.
  await rt.resolveExternalForBot('m1')
  assert.equal(rt.secretValue('FAKE_TOKEN'), 'locked:fv://item/token')
  const u1d = rt.secrets.secretProviderUnlock({ providerId: 'fakevault', secret: 'good' }, { trusted: true })
  const u2d = rt.secrets.secretProviderUnlock({ providerId: 'fakevault', secret: 'bad' }, { trusted: true })
  gates[7].resolve()
  await assert.rejects(() => u2d, error => error.code === 'FAKE_UNLOCK_FAILED')
  gates[6].resolve()
  await assert.rejects(() => u1d, error => error.code === 'bot/refused' && /changed during unlock/.test(error.message))
  assert.equal(sessionSecret, null, 'superseded U1 resolving after failed U2 must not leave the driver unlocked')
  assert.equal(clearCalls, 4)
  assert.equal(rt.secretValue('FAKE_TOKEN'), undefined)
})

test('invalidating one secret provider preserves unaffected direct and sibling-provider shell files', async (t) => {
  const { rt, call } = makeRuntime(t, {
    secrets: [
      { name: 'DIRECT_KEY', value: 'direct-secret-value', scope: 'all', createdAt: 1, updatedAt: 1 },
      { name: 'ALPHA_KEY', kind: 'external', providerId: 'alpha', reference: 'alpha://item/token', scope: 'all', createdAt: 2, updatedAt: 2 },
      { name: 'BETA_KEY', kind: 'external', providerId: 'beta', reference: 'beta://item/token', scope: 'all', createdAt: 3, updatedAt: 3 },
    ],
  })
  await rt.load()
  const alpha = makeDriver('alpha')
  const beta = makeDriver('beta')
  const disposeAlpha = rt.secrets.registerProvider(alpha.driver)
  const disposeBeta = rt.secrets.registerProvider(beta.driver)
  t.after(() => { disposeAlpha(); disposeBeta() })

  const mode = await call('set-prefs', { secretShellMode: 'file' })
  assert.equal(mode.ok, true)
  const resolved = await rt.resolveExternalForBot('m1')
  assert.deepEqual(resolved, { resolved: 2, failed: 0, errors: {} })

  const env = rt.secretEnvForSession('m1')
  const directFile = env.DSH_SECRET_FILE_DIRECT_KEY
  const alphaFile = env.DSH_SECRET_FILE_ALPHA_KEY
  const betaFile = env.DSH_SECRET_FILE_BETA_KEY
  assert.equal(existsSync(directFile), true)
  assert.equal(existsSync(alphaFile), true)
  assert.equal(existsSync(betaFile), true)

  // Locking alpha invalidates alpha's shell file without unlinking direct or beta files.
  await rt.secrets.secretProviderLock({ providerId: 'alpha' }, { trusted: true })
  assert.equal(existsSync(alphaFile), false, 'invalidated provider shell file must be removed')
  assert.equal(existsSync(directFile), true, 'direct secret shell file must stay intact')
  assert.equal(existsSync(betaFile), true, 'unaffected sibling provider shell file must stay intact')
})

test('cleanReference enforces declared referencePrefix even when providerId is explicitly passed', async (t) => {
  const { rt, call } = makeRuntime(t)
  await rt.load()
  const checked = []
  const permissive = {
    kind: 'bitwarden',
    label: 'Bitwarden',
    referencePrefix: 'bw://',
    referenceHint: 'bw://item/field',
    isReference: (value) => {
      checked.push(value)
      return typeof value === 'string' && value.length > 0
    },
    readBatch: async (_config, refs) => new Map(refs.map(ref => [ref, `bw:${ref}`])),
  }
  const dispose = rt.secrets.registerProvider(permissive)
  t.after(dispose)

  const hijacked = await call('secret-set', {
    name: 'STOLEN_OP',
    reference: 'op://Vault/Item/field',
    providerId: 'bitwarden',
    scope: 'all',
  })
  assert.equal(hijacked.ok, false)
  assert.match(JSON.stringify(hijacked.error), /bw:\/\/item\/field/)
  assert.deepEqual(checked, [], 'isReference must not even run for a reference outside declared referencePrefix')

  const valid = await call('secret-set', {
    name: 'VALID_BW',
    reference: 'bw://item/field',
    providerId: 'bitwarden',
    scope: 'all',
  })
  assert.equal(valid.ok, true, JSON.stringify(valid.error))
  assert.equal(valid.value.providerId, 'bitwarden')
  assert.deepEqual(checked, ['bw://item/field'])
})

test('isTrustedSecretProviderWindow requires loopback socket peer, never Host or requestOrigin headers', () => {
  for (const allowed of [
    undefined,
    null,
    { remoteAddress: '127.0.0.1' },
    { remoteAddress: '127.0.0.42', requestHost: 'evil.example' },
    { remoteAddress: '::1', httpOrigin: 'http://localhost:3096' },
    { remoteAddress: '::1', httpOrigin: 'http://[::1]:3096' },
    { remoteAddress: '::1', httpOrigin: 'https://[::1]:3096' },
    { remoteAddress: '::ffff:127.0.0.1' },
    { remoteAddress: '::FFFF:127.0.0.1', httpOrigin: 'http://127.0.0.1:3096' },
    { remoteAddress: '127.0.0.1', httpOrigin: '' },
  ]) {
    assert.equal(isTrustedSecretProviderWindow(allowed), true, `expected allow for ${JSON.stringify(allowed)}`)
  }

  for (const rejected of [
    { remote: true, remoteAddress: '127.0.0.1' },
    { requestHost: '127.0.0.1' },
    { requestHost: '127.0.0.1:3096' },
    { requestHost: 'localhost' },
    { requestHost: '[::1]:3096' },
    { requestOrigin: 'http://127.0.0.1:3096' },
    { requestOrigin: 'https://localhost:3096' },
    { http: true, requestHost: 'localhost', requestOrigin: 'http://localhost' },
    { remoteAddress: undefined, requestHost: 'localhost' },
    { remoteAddress: '' },
    { remoteAddress: 'localhost' },
    { remoteAddress: 'evil.example' },
    { remoteAddress: '192.168.1.10' },
    { remoteAddress: '10.0.0.5', requestHost: 'localhost' },
    { remoteAddress: '::ffff:192.168.1.10' },
    { remoteAddress: '::2' },
    { remoteAddress: '[127.0.0.1]' },
    { remoteAddress: '127.0.0.1', forwarded: true },
    { remoteAddress: '127.0.0.1', httpOrigin: 'null' },
    { remoteAddress: '127.0.0.1', httpOrigin: 'file://' },
    { remoteAddress: '127.0.0.1', httpOrigin: 'chrome-extension://abcdef' },
    { remoteAddress: '127.0.0.1', httpOrigin: 'http://localhost:3096/path' },
    { remoteAddress: '127.0.0.1', httpOrigin: 'http://localhost:0' },
    { remoteAddress: '127.0.0.1', httpOrigin: 'https://evil.example' },
    { remoteAddress: '127.0.0.1', httpOrigin: 'http://[::2]:3096' },
    { remoteAddress: '127.0.0.1', httpOrigin: 'http://user:pass@localhost' },
  ]) {
    assert.equal(isTrustedSecretProviderWindow(rejected), false, `expected reject for ${JSON.stringify(rejected)}`)
  }
})

test('unlocking a provider after cached resolution errors notifies secretsChanged and recovers', async (t) => {
  const { rt, call } = makeRuntime(t, {
    secrets: [
      { name: 'FV_LOCKED_TOKEN', kind: 'external', providerId: 'fakevault', reference: 'fv://item/token', scope: 'all', createdAt: 1, updatedAt: 1 },
    ],
  })
  await rt.load()
  let locked = true
  const tokenValue = 'recovered-secret-value-123'
  const { driver, calls } = makeDriver('fakevault', {
    readBatch: async (_config, refs) => {
      if (locked) throw Object.assign(new Error('Vault is locked.'), { code: 'VAULT_LOCKED' })
      return new Map(refs.map(ref => [ref, tokenValue]))
    },
  })
  t.after(rt.secrets.registerProvider(driver))

  const first = await rt.resolveExternalForBot('m1')
  assert.equal(first.failed, 1)
  assert.equal(rt.secretsView().find(entry => entry.name === 'FV_LOCKED_TOKEN').externalStatus, 'error')
  assert.equal(rt.secretValue('FV_LOCKED_TOKEN'), undefined)

  let notifications = 0
  const off = rt.onSecretsChanged(() => { notifications += 1 })
  t.after(off)
  locked = false
  const unlocked = await call('secret-provider-unlock', { providerId: 'fakevault', secret: 'good-secret' })
  assert.equal(unlocked.ok, true, JSON.stringify(unlocked.error))
  assert.equal(notifications, 1, 'clearing cached provider errors on unlock must notify secretsChanged listeners')

  const readsBefore = calls.read.length
  const second = await rt.resolveExternalForBot('m1')
  assert.deepEqual(second, { resolved: 1, failed: 0, errors: {} })
  assert.equal(rt.secretValue('FV_LOCKED_TOKEN'), tokenValue)
  assert.equal(calls.read.length, readsBefore + 1, 'unlock invalidation must allow a fresh driver read')
})

test('in-flight transient resolution does not overwrite an updated secret or revive a deleted secret', async (t) => {
  const { rt, call } = makeRuntime(t, {
    secrets: [
      { name: 'ROTATED_TOTP', kind: 'external', providerId: 'fakevault', reference: 'fv://item/old/totp', scope: 'all', createdAt: 1, updatedAt: 1 },
      { name: 'DELETED_TOTP', kind: 'external', providerId: 'fakevault', reference: 'fv://item/del/totp', scope: 'all', createdAt: 2, updatedAt: 2 },
    ],
  })
  await rt.load()
  const oldGate = Promise.withResolvers()
  const delGate = Promise.withResolvers()
  const driver = {
    kind: 'fakevault',
    label: 'Fake Vault',
    referencePrefix: 'fv://',
    isReference: value => typeof value === 'string' && value.startsWith('fv://'),
    isTransientReference: ref => ref.endsWith('/totp'),
    readBatch: async (_config, refs) => {
      if (refs.includes('fv://item/old/totp')) {
        await oldGate.promise
        return new Map(refs.map(ref => [ref, `stale:${ref}`]))
      }
      if (refs.includes('fv://item/del/totp')) {
        await delGate.promise
        return new Map(refs.map(ref => [ref, `orphan:${ref}`]))
      }
      return new Map(refs.map(ref => [ref, `fresh:${ref}`]))
    },
  }
  const dispose = rt.secrets.registerProvider(driver)
  t.after(dispose)

  // 1. Start resolving old transient reference; update secret to new reference and resolve it first.
  const stalePending = rt.resolveExternalForBot('m1', { names: ['ROTATED_TOTP'] })
  await new Promise(resolve => setImmediate(resolve))
  const updated = await call('secret-set', {
    name: 'ROTATED_TOTP',
    reference: 'fv://item/new/totp',
    providerId: 'fakevault',
    scope: 'all',
  })
  assert.equal(updated.ok, true, JSON.stringify(updated.error))
  const freshOutcome = await rt.resolveExternalForBot('m1', { names: ['ROTATED_TOTP'] })
  assert.deepEqual(freshOutcome, { resolved: 1, failed: 0, errors: {} })
  assert.equal(rt.secretValue('ROTATED_TOTP'), 'fresh:fv://item/new/totp')

  // When the stale resolution finishes, it must fail closed and leave the fresh value untouched.
  oldGate.resolve()
  const staleOutcome = await stalePending
  assert.equal(staleOutcome.resolved, 0)
  assert.equal(staleOutcome.failed, 1)
  assert.match(staleOutcome.errors.ROTATED_TOTP, /changed during resolution/)
  assert.equal(rt.secretValue('ROTATED_TOTP'), 'fresh:fv://item/new/totp')

  // 2. Start resolving transient secret, delete it mid-flight, then settle readBatch:
  //    must not report resolved or store an orphaned transient entry.
  const deletedPending = rt.resolveExternalForBot('m1', { names: ['DELETED_TOTP'] })
  await new Promise(resolve => setImmediate(resolve))
  const deleted = await call('secret-delete', { name: 'DELETED_TOTP' })
  assert.equal(deleted.ok, true, JSON.stringify(deleted.error))
  delGate.resolve()
  const deletedOutcome = await deletedPending
  assert.equal(deletedOutcome.resolved, 0)
  assert.equal(deletedOutcome.failed, 1)
  assert.match(deletedOutcome.errors.DELETED_TOTP, /changed during resolution/)
  assert.equal(rt.secretValue('DELETED_TOTP'), undefined)
})

test('set-prefs clears the old provider session synchronously before await rt.save() exposes the new config', async (t) => {
  const { rt, call } = makeRuntime(t, {
    secrets: [
      { name: 'FAKE_TOKEN', kind: 'external', providerId: 'fakevault', reference: 'fv://item/token', scope: 'all', createdAt: 1, updatedAt: 1 },
    ],
  })
  await rt.load()
  let activeSession = null
  let clearCount = 0
  let resetCount = 0
  const seenReads = []
  const driver = {
    kind: 'fakevault',
    label: 'Fake Vault',
    referencePrefix: 'fv://',
    configFields: [
      { key: 'endpoint', label: 'Endpoint', type: 'https-url' },
    ],
    isReference: value => typeof value === 'string' && value.startsWith('fv://'),
    unlock: async (config) => {
      activeSession = `session:${config.endpoint}`
      return { state: 'ready', canUnlock: false }
    },
    clearSession: () => {
      clearCount += 1
      activeSession = null
    },
    reset: () => {
      resetCount += 1
    },
    readBatch: async (config, refs) => {
      seenReads.push({ endpoint: config.endpoint, session: activeSession })
      if (activeSession === null) throw new Error('Provider is locked.')
      return new Map(refs.map(ref => [ref, `${activeSession}:${ref}`]))
    },
  }
  const dispose = rt.secrets.registerProvider(driver)
  t.after(dispose)

  const setA = await call('set-prefs', { secretProviders: { fakevault: { endpoint: 'https://a.example.com' } } })
  assert.equal(setA.ok, true)
  await rt.secrets.secretProviderUnlock({ providerId: 'fakevault', secret: 'good' }, { trusted: true })
  assert.equal(activeSession, 'session:https://a.example.com')
  const firstResolve = await rt.resolveExternalForBot('m1')
  assert.deepEqual(firstResolve, { resolved: 1, failed: 0, errors: {} })
  assert.equal(rt.secretValue('FAKE_TOKEN'), 'session:https://a.example.com:fv://item/token')

  // Pause rt.save() while switching from endpoint A to endpoint B.
  const origSave = rt.save
  const saveStarted = Promise.withResolvers()
  const saveGate = Promise.withResolvers()
  let failSave = false
  rt.save = async (...args) => {
    saveStarted.resolve()
    await saveGate.promise
    if (failSave) throw new Error('disk full')
    return origSave(...args)
  }

  const clearsBeforeSwitch = clearCount
  const resetsBeforeSwitch = resetCount
  const switching = call('set-prefs', { secretProviders: { fakevault: { endpoint: 'https://b.example.com' } } })
  await saveStarted.promise

  // While rt.save() is still pending, session A must ALREADY be cleared and cache invalidated.
  assert.equal(activeSession, null, 'old session A must be cleared before await rt.save() yields')
  assert.equal(clearCount, clearsBeforeSwitch + 1)
  assert.equal(resetCount, resetsBeforeSwitch + 1)
  assert.equal(rt.secretValue('FAKE_TOKEN'), undefined)

  // A concurrent resolution during rt.save() sees endpoint B with NO stale session A.
  const midSaveResolve = await rt.resolveExternalForBot('m1')
  assert.equal(midSaveResolve.resolved, 0)
  assert.equal(midSaveResolve.failed, 1)
  assert.deepEqual(seenReads.at(-1), { endpoint: 'https://b.example.com', session: null })

  saveGate.resolve()
  const switched = await switching
  assert.equal(switched.ok, true, JSON.stringify(switched.error))
  assert.equal(rt.state.prefs.secretProviders.fakevault.endpoint, 'https://b.example.com')

  // If rt.save() fails during a config switch, prefs roll back and session/cache are reset fail-closed.
  await rt.secrets.secretProviderUnlock({ providerId: 'fakevault', secret: 'good' }, { trusted: true })
  assert.equal(activeSession, 'session:https://b.example.com')
  rt.save = async () => { throw new Error('disk full') }
  const failedSwitch = await call('set-prefs', { secretProviders: { fakevault: { endpoint: 'https://c.example.com' } } })
  assert.equal(failedSwitch.ok, false)
  assert.equal(rt.state.prefs.secretProviders.fakevault.endpoint, 'https://b.example.com')
  assert.equal(activeSession, null, 'failed save rollback must fail closed with session cleared')
  rt.save = origSave
})

test('rolling back a failed provider save does not erase concurrent settings', async (t) => {
  const { rt, call, home } = makeRuntime(t)
  await rt.load()
  t.after(rt.secrets.registerProvider(makeDriver('fakevault').driver))
  const origSave = rt.save
  const saveStarted = Promise.withResolvers()
  const saveGate = Promise.withResolvers()
  let writes = 0
  rt.save = async (...args) => {
    if (++writes === 1) {
      saveStarted.resolve()
      await saveGate.promise
      throw new Error('disk full')
    }
    return origSave(...args)
  }
  t.after(() => { rt.save = origSave; saveGate.resolve() })

  const switching = call('set-prefs', { secretProviders: { fakevault: { endpoint: 'https://vault.example.com' } } })
  await saveStarted.promise
  const shellMode = call('set-prefs', { secretShellMode: 'file' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(rt.state.prefs.secretShellMode, undefined, 'the concurrent patch waits for the provider transaction')
  saveGate.resolve()
  assert.equal((await switching).ok, false)
  assert.equal((await shellMode).ok, true)
  assert.equal(rt.state.prefs.secretProviders, undefined)
  assert.equal(rt.state.prefs.secretShellMode, 'file')
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).prefs.secretShellMode, 'file')
})

test('declared configField defaults and required enum initial values are delivered to readBatch, status, unlock and lock', async (t) => {
  const { rt, call } = makeRuntime(t, {
    secrets: [
      { name: 'DEF_TOKEN', kind: 'external', providerId: 'defvault', reference: 'dv://item/token', scope: 'all', createdAt: 1, updatedAt: 1 },
    ],
  })
  await rt.load()
  const seen = { read: [], status: [], unlock: [], lock: [] }
  const driver = {
    kind: 'defvault',
    label: 'Default Vault',
    referencePrefix: 'dv://',
    configFields: [
      { key: 'endpoint', label: 'Endpoint', type: 'https-url', default: 'https://default.example.com', required: true },
      { key: 'mode', label: 'Mode', type: 'enum', options: ['auto', 'local'], default: 'auto' },
      { key: 'tier', label: 'Tier', type: 'enum', options: ['cloud', 'selfhosted'], required: true },
      { key: 'optEnum', label: 'Optional Enum', type: 'enum', options: ['a', 'b'] },
      { key: 'note', label: 'Note', type: 'text', default: 'team-default' },
    ],
    isReference: value => typeof value === 'string' && value.startsWith('dv://'),
    readBatch: async (config, refs) => {
      seen.read.push(structuredClone(config))
      return new Map(refs.map(ref => [ref, `dv:${config.endpoint}:${config.mode}:${config.tier}:${config.note}`]))
    },
    status: async (config) => {
      seen.status.push(structuredClone(config))
      return { state: 'locked', canUnlock: true }
    },
    unlock: async (config) => {
      seen.unlock.push(structuredClone(config))
      return { state: 'ready', canUnlock: false }
    },
    lock: async (config) => {
      seen.lock.push(structuredClone(config))
      return { state: 'locked', canUnlock: true }
    },
    clearSession: () => {},
  }
  const dispose = rt.secrets.registerProvider(driver)
  t.after(dispose)

  const expectedDefaults = {
    endpoint: 'https://default.example.com',
    mode: 'auto',
    tier: 'cloud',
    note: 'team-default',
  }
  assert.deepEqual(rt.secretStoreStatus().providers.find(entry => entry.kind === 'defvault').config, {})

  await rt.resolveExternalForBot('m1')
  await rt.secrets.secretProviderStatus({ providerId: 'defvault' }, { trusted: true })
  await rt.secrets.secretProviderUnlock({ providerId: 'defvault', secret: 'good' }, { trusted: true })
  await rt.secrets.secretProviderLock({ providerId: 'defvault' }, { trusted: true })

  assert.deepEqual(seen.read[0], expectedDefaults)
  assert.deepEqual(seen.status[0], expectedDefaults)
  assert.deepEqual(seen.unlock[0], expectedDefaults)
  assert.deepEqual(seen.lock[0], expectedDefaults)
  assert.equal('optEnum' in seen.read[0], false, 'optional enum without default must not be fabricated')

  // Saving an explicit override merges with untouched defaults.
  const saved = await call('set-prefs', {
    secretProviders: { defvault: { endpoint: 'https://default.example.com', mode: 'local', tier: 'selfhosted', optEnum: '' } },
  })
  assert.equal(saved.ok, true, JSON.stringify(saved.error))
  await rt.resolveExternalForBot('m1')
  assert.deepEqual(seen.read.at(-1), {
    endpoint: 'https://default.example.com',
    mode: 'local',
    tier: 'selfhosted',
    note: 'team-default',
  })
})

test('findForReference does not fall through to prefixless providers when a registered prefix matches a malformed reference', () => {
  const registry = createDefaultProviderRegistry()
  const catchall = {
    kind: 'catchall',
    label: 'CatchAll',
    isReference: value => typeof value === 'string' && value.length > 0,
    readBatch: async () => new Map(),
  }
  const bitwarden = {
    kind: 'bitwarden',
    label: 'Bitwarden',
    referencePrefix: 'bw://',
    isReference: value => typeof value === 'string' && /^bw:\/\/[^/]+\/[^/]+\/[^/]+$/.test(value),
    readBatch: async () => new Map(),
  }
  registry.register(catchall)
  registry.register(bitwarden)

  assert.equal(registry.findForReference('op://malformed'), undefined, 'malformed op:// must not fall through to prefixless driver')
  assert.equal(registry.findForReference('bw://malformed'), undefined, 'malformed bw:// must not fall through to prefixless driver')
  assert.equal(registry.findForReference('op://Vault/Item/field')?.kind, 'onepassword')
  assert.equal(registry.findForReference('bw://vault/item/field')?.kind, 'bitwarden')
  assert.equal(registry.findForReference('plain/item/field')?.kind, 'catchall')
})

test('cleanReference rejects another provider prefix even when a prefix-less providerId is passed explicitly', async (t) => {
  const { rt, call } = makeRuntime(t)
  await rt.load()
  const checked = []
  const prefixless = {
    kind: 'plainvault',
    label: 'Plain Vault',
    referenceHint: 'vault/item/field',
    isReference: (value) => {
      checked.push(value)
      return typeof value === 'string' && value.length > 0
    },
    readBatch: async (_config, refs) => new Map(refs.map(ref => [ref, `pv:${ref}`])),
  }
  t.after(rt.secrets.registerProvider(prefixless))

  const hijacked = await call('secret-set', {
    name: 'STOLEN_OP',
    reference: 'op://Vault/Item/field',
    providerId: 'plainvault',
    scope: 'all',
  })
  assert.equal(hijacked.ok, false)
  assert.match(JSON.stringify(hijacked.error), /vault\/item\/field/)
  assert.deepEqual(checked, [], 'isReference must not run when another provider owns the prefix')

  const ok = await call('secret-set', {
    name: 'OWN_PLAIN',
    reference: 'plain/item/field',
    providerId: 'plainvault',
    scope: 'all',
  })
  assert.equal(ok.ok, true, JSON.stringify(ok.error))
  assert.equal(ok.value.providerId, 'plainvault')
  assert.deepEqual(checked, ['plain/item/field'])
})

test('aborting a queued resolver batch evicts its inflight entry so a subsequent caller starts fresh', async () => {
  const batchGates = []
  const calls = []
  const driver = {
    kind: 'queued',
    label: 'Queued',
    referencePrefix: 'q://',
    isReference: ref => ref.startsWith('q://'),
    readBatch: async (_config, refs) => {
      const gate = Promise.withResolvers()
      batchGates.push(gate)
      calls.push([...refs])
      await gate.promise
      return new Map(refs.map(ref => [ref, `val:${ref}`]))
    },
  }
  const resolver = createSecretResolver({ registry: createProviderRegistry([driver]) })
  const itemA = { providerId: 'queued', config: {}, reference: 'q://item/a' }
  const itemB = { providerId: 'queued', config: {}, reference: 'q://item/b' }

  // Batch 0 holds the group lock while resolving itemA.
  const p0 = resolver.resolve([itemA])
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, [['q://item/a']])

  // Caller 1 queues Batch 1 for itemB behind Batch 0, then aborts before Batch 1 starts.
  const ac1 = new AbortController()
  const p1 = resolver.resolve([itemB], { signal: ac1.signal })
  ac1.abort()
  await assert.rejects(() => p1, err => err.code === 'ABORT_ERR')

  // Caller 2 requests itemB while Batch 0 is still running; it must NOT attach to aborted Batch 1.
  const p2 = resolver.resolve([itemB])

  // Release Batch 0 -> Batch 1 skips without calling driver; Batch 2 runs and resolves itemB.
  batchGates[0].resolve()
  const r0 = await p0
  assert.equal(r0.get(itemA.reference).value, 'val:q://item/a')

  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 2, 'fresh Batch 2 must call readBatch once Batch 0 releases groupLocks')
  assert.deepEqual(calls[1], ['q://item/b'])
  batchGates[1].resolve()
  const r2 = await p2
  assert.equal(r2.get(itemB.reference).ok, true)
  assert.equal(r2.get(itemB.reference).value, 'val:q://item/b')
})

test('invalidateRef preserves per-group serialization while a sibling ref or multi-ref batch is running', async () => {
  let concurrent = 0
  let maxConcurrent = 0
  const gates = []
  const calls = []
  const driver = {
    kind: 'serial',
    label: 'Serial',
    referencePrefix: 's://',
    isReference: ref => ref.startsWith('s://'),
    readBatch: async (_config, refs) => {
      concurrent += 1
      maxConcurrent = Math.max(maxConcurrent, concurrent)
      const gate = Promise.withResolvers()
      gates.push(gate)
      calls.push([...refs])
      try {
        await gate.promise
        return new Map(refs.map(ref => [ref, `val:${ref}`]))
      } finally {
        concurrent -= 1
      }
    },
  }
  const resolver = createSecretResolver({ registry: createProviderRegistry([driver]) })
  const refA = { providerId: 'serial', config: {}, reference: 's://item/a' }
  const refB = { providerId: 'serial', config: {}, reference: 's://item/b' }
  const refC = { providerId: 'serial', config: {}, reference: 's://item/c' }

  // Multi-ref batch [refA, refB] starts under the group lock.
  const pAB = resolver.resolve([refA, refB])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 1)

  // Invalidating refA (and an unrelated refC) must NOT clear groupLocks while refB is still running.
  resolver.invalidateRef('serial', {}, refA.reference)
  resolver.invalidateRef('serial', {}, refC.reference)

  // A new caller for refC must queue behind the running [refA, refB] batch.
  const pC = resolver.resolve([refC])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 1, 'refC must wait for the running multi-ref batch to finish')
  assert.equal(maxConcurrent, 1)

  gates[0].resolve()
  const rAB = await pAB
  assert.equal(rAB.get(refB.reference).value, 'val:s://item/b')
  assert.equal(resolver.getCached('serial', {}, refB.reference)?.value, 'val:s://item/b')
  assert.equal(resolver.getCached('serial', {}, refA.reference), undefined, 'invalidated refA must not be cached')

  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 2)
  assert.equal(maxConcurrent, 1)
  gates[1].resolve()
  const rC = await pC
  assert.equal(rC.get(refC.reference).value, 'val:s://item/c')
  assert.equal(maxConcurrent, 1, 'readBatch calls for the same (providerId, configKey) must stay strictly serialized')
})

test('secretProviderUnlock notifies secretsChanged even after uncached timeout or transient failure', async (t) => {
  const { rt, call } = makeRuntime(t, {
    secrets: [
      { name: 'FV_TOTP', kind: 'external', providerId: 'fakevault', reference: 'fv://item/totp', scope: 'all', createdAt: 1, updatedAt: 1 },
    ],
  })
  await rt.load()
  let locked = true
  const { driver } = makeDriver('fakevault', {
    readBatch: async (_config, refs) => {
      if (locked) throw Object.assign(new Error('Provider timed out.'), { code: 'SECRET_PROVIDER_TIMEOUT' })
      return new Map(refs.map(ref => [ref, '998877']))
    },
  })
  t.after(rt.secrets.registerProvider(driver))

  // Transient/timeout failures are not cached in resolver or transientExternalValues.
  const first = await rt.resolveExternalForBot('m1')
  assert.equal(first.failed, 1)
  assert.equal(rt.secretsView().find(entry => entry.name === 'FV_TOTP').externalStatus, 'pending')

  let notifications = 0
  t.after(rt.onSecretsChanged(() => { notifications += 1 }))
  locked = false
  const unlocked = await call('secret-provider-unlock', { providerId: 'fakevault', secret: 'good-secret' })
  assert.equal(unlocked.ok, true, JSON.stringify(unlocked.error))
  assert.equal(notifications, 1, 'unlock must always notify secretsChanged even when prior failures were uncached')
})

test('rotating or deleting a live transient external secret keeps its plaintext in persistent groupTombstones', async (t) => {
  const { rt, call, home } = makeRuntime(t, {
    secrets: [
      { name: 'TRANSIENT_ROTATE', kind: 'external', providerId: 'fakevault', reference: 'fv://item/r/totp', purpose: 'otp', scope: 'all', createdAt: 1, updatedAt: 1 },
      { name: 'TRANSIENT_DELETE', kind: 'external', providerId: 'fakevault', reference: 'fv://item/d/totp', purpose: 'otp2', scope: 'all', createdAt: 2, updatedAt: 2 },
    ],
  })
  await rt.load()
  const rotateValue = 'totp-rotate-value-771234'
  const deleteValue = 'totp-delete-value-885678'
  const { driver } = makeDriver('fakevault', {
    prefix: 'fv://',
    readBatch: async (_config, refs) => new Map(refs.map(ref => [
      ref,
      ref.includes('/r/') ? rotateValue : deleteValue,
    ])),
  })
  t.after(rt.secrets.registerProvider(driver))

  // Mark m1 as having group vault history so commit() persists groupTombstones for m1.
  rt.hasGroupVaultHistory = () => true

  const resolved = await rt.resolveExternalForBot('m1')
  assert.deepEqual(resolved, { resolved: 2, failed: 0, errors: {} })
  assert.equal(rt.secretValue('TRANSIENT_ROTATE'), rotateValue)
  assert.equal(rt.secretValue('TRANSIENT_DELETE'), deleteValue)

  // Rotate TRANSIENT_ROTATE to a new reference and delete TRANSIENT_DELETE.
  const rotated = await call('secret-set', {
    name: 'TRANSIENT_ROTATE',
    reference: 'fv://item/r2/totp',
    providerId: 'fakevault',
    scope: 'all',
  })
  assert.equal(rotated.ok, true, JSON.stringify(rotated.error))
  const deleted = await call('secret-delete', { name: 'TRANSIENT_DELETE' })
  assert.equal(deleted.ok, true, JSON.stringify(deleted.error))

  const saved = JSON.parse(readFileSync(join(home, 'secrets.json'), 'utf8'))
  const tombstones = saved.groupTombstones ?? []
  assert.equal(
    tombstones.some(entry => entry.name === 'TRANSIENT_ROTATE' && entry.value === rotateValue),
    true,
    `expected rotated transient plaintext in groupTombstones, got ${JSON.stringify(tombstones)}`,
  )
  assert.equal(
    tombstones.some(entry => entry.name === 'TRANSIENT_DELETE' && entry.value === deleteValue),
    true,
    `expected deleted transient plaintext in groupTombstones, got ${JSON.stringify(tombstones)}`,
  )
})

test('registerProvider and its disposer bump the secretStore live domain for incremental state polls', async (t) => {
  const { rt, call } = makeRuntime(t)
  const initial = await call('state', { liveVersions: {} })
  assert.equal(initial.ok, true, JSON.stringify(initial.error))
  const initialKinds = initial.value.secretStore.providers.map(p => p.kind)
  assert.equal(initialKinds.includes('dynvault'), false)
  let clientVersions = { ...initial.value.liveVersions }

  // Register a dynamic provider without writing state.json; incremental state poll must see secretStore delta.
  const { driver } = makeDriver('dynvault', { label: 'DynVault' })
  const dispose = rt.secrets.registerProvider(driver)
  t.after(dispose)

  const afterRegister = await call('state', {
    since: initial.value.revision,
    liveVersions: clientVersions,
  })
  assert.equal(afterRegister.ok, true, JSON.stringify(afterRegister.error))
  assert.equal(afterRegister.value.unchanged, true)
  assert.equal(afterRegister.value.liveDelta, true)
  assert.ok(afterRegister.value.secretStore, 'dynamic registerProvider must emit secretStore delta without state.json write')
  assert.equal(
    afterRegister.value.secretStore.providers.some(p => p.kind === 'dynvault'),
    true,
    'registered provider must appear in incremental secretStore delta',
  )
  clientVersions = { ...clientVersions, ...afterRegister.value.liveVersions }

  // Dispose the provider without writing state.json; next incremental poll must remove it.
  dispose()
  const afterDispose = await call('state', {
    since: initial.value.revision,
    liveVersions: clientVersions,
  })
  assert.equal(afterDispose.ok, true, JSON.stringify(afterDispose.error))
  assert.equal(afterDispose.value.unchanged, true)
  assert.equal(afterDispose.value.liveDelta, true)
  assert.ok(afterDispose.value.secretStore, 'disposing a provider must emit secretStore delta without state.json write')
  assert.equal(
    afterDispose.value.secretStore.providers.some(p => p.kind === 'dynvault'),
    false,
    'disposed provider must disappear from incremental secretStore delta',
  )
})

test('secret-provider-status/unlock/lock await rt.load() before reading saved provider config on cold requests', async (t) => {
  for (const [endpoint, payload] of [
    ['secret-provider-status', { providerId: 'coldvault' }],
    ['secret-provider-unlock', { providerId: 'coldvault', secret: 'good-secret' }],
    ['secret-provider-lock', { providerId: 'coldvault' }],
  ]) {
    const { rt, call } = makeRuntime(t, {
      state: {
        ...makeTeam(),
        prefs: { secretProviders: { coldvault: { endpoint: 'https://saved.vault.example', mode: 'local' } } },
      },
    })
    const seenConfigs = []
    const driver = defineSecretProvider({
      kind: 'coldvault',
      label: 'ColdVault',
      referencePrefix: 'cv://',
      configFields: [
        { key: 'endpoint', label: 'Endpoint', type: 'https-url' },
        { key: 'mode', label: 'Mode', type: 'enum', options: ['auto', 'local'], default: 'auto' },
      ],
      isReference: value => typeof value === 'string' && value.startsWith('cv://'),
      readBatch: async () => new Map(),
      status: async (config) => { seenConfigs.push(config); return { state: 'locked', canUnlock: true } },
      unlock: async (config) => { seenConfigs.push(config); return { state: 'unlocked', canUnlock: false } },
      lock: async (config) => { seenConfigs.push(config); return { state: 'locked', canUnlock: true } },
      clearSession: () => {},
    })
    t.after(rt.secrets.registerProvider(driver))

    // Hold rt.load() open to simulate a cold request arriving before startup load finishes.
    const origLoad = rt.load
    const gate = Promise.withResolvers()
    let loadCalls = 0
    rt.load = async (...args) => {
      loadCalls += 1
      await gate.promise
      return await origLoad(...args)
    }

    const req = call(endpoint, payload)
    await new Promise(resolve => setImmediate(resolve))
    assert.ok(loadCalls >= 1, `${endpoint} must invoke rt.load()`)
    assert.equal(seenConfigs.length, 0, `${endpoint} must wait for rt.load() before calling driver`)

    gate.resolve()
    const res = await req
    assert.equal(res.ok, true, `${endpoint} failed: ${JSON.stringify(res.error)}`)
    assert.equal(seenConfigs[0]?.endpoint, 'https://saved.vault.example', `${endpoint} must see saved provider config`)
  }

  // Also test secretProviderRoutes handlers directly so removing `await rt.load?.()` from any route fails.
  const order = []
  const routes = secretProviderRoutes({
    load: async () => { order.push('load') },
    secrets: {
      secretProviderStatus: async () => { order.push('status'); return { state: 'ready' } },
      secretProviderUnlock: async () => { order.push('unlock'); return { state: 'unlocked' } },
      secretProviderLock: async () => { order.push('lock'); return { state: 'locked' } },
    },
  })
  await routes['secret-provider-status'].handler({ body: {}, remote: false, meta: undefined })
  await routes['secret-provider-unlock'].handler({ body: {}, remote: false, meta: undefined })
  await routes['secret-provider-lock'].handler({ body: {}, remote: false, meta: undefined })
  assert.deepEqual(order, ['load', 'status', 'load', 'unlock', 'load', 'lock'])
})

test('defineSecretProvider rejects configField defaults that violate enum, https-url, or null-byte constraints', () => {
  const base = { kind: 'defcheck', isReference: () => false, readBatch: async () => new Map() }
  assert.throws(() => defineSecretProvider({
    ...base,
    configFields: [{ key: 'mode', label: 'Mode', type: 'enum', options: ['auto', 'local'], default: 'invalid' }],
  }), TypeError)
  assert.throws(() => defineSecretProvider({
    ...base,
    configFields: [{ key: 'endpoint', label: 'Endpoint', type: 'https-url', default: 'http://insecure.example' }],
  }), TypeError)
  assert.throws(() => defineSecretProvider({
    ...base,
    configFields: [{ key: 'endpoint', label: 'Endpoint', type: 'https-url', default: 'https://user:pass@vault.example' }],
  }), TypeError)
  assert.throws(() => defineSecretProvider({
    ...base,
    configFields: [{ key: 'note', label: 'Note', type: 'text', default: 'bad\0value' }],
  }), TypeError)
  assert.throws(() => defineSecretProvider({
    ...base,
    configFields: [{ key: 'note', label: 'Note', type: 'text', default: '   ' }],
  }), TypeError)

  const ok = defineSecretProvider({
    ...base,
    configFields: [
      { key: 'mode', label: 'Mode', type: 'enum', options: ['auto', 'local'], default: 'local' },
      { key: 'endpoint', label: 'Endpoint', type: 'https-url', default: 'https://vault.example' },
      { key: 'note', label: 'Note', type: 'text', default: '' },
    ],
  })
  assert.equal(ok.kind, 'defcheck')
})

test('SecretResolver invalidate preserves groupLocks serialization before launching a fresh batch', async () => {
  const events = []
  let callIndex = 0
  const gates = []
  const resolver = createSecretResolver({
    registry: createProviderRegistry([{
      kind: 'ser',
      label: 'Ser',
      isReference: ref => ref.startsWith('ser://'),
      validateConfig: () => ({}),
      readBatch: (_cfg, refs, signal) => {
        const id = ++callIndex
        const gate = Promise.withResolvers()
        gates.push(gate)
        events.push(`start:${id}`)
        signal.addEventListener('abort', () => { events.push(`abort:${id}`) }, { once: true })
        return gate.promise
      },
    }]),
  })
  const itemA = { providerId: 'ser', config: {}, reference: 'ser://vault/a' }
  const itemB = { providerId: 'ser', config: {}, reference: 'ser://vault/b' }

  const p1 = resolver.resolve([itemA]).then(res => { events.push('settled:1'); return res })
  // Queue a second batch on the same (providerId, configKey) behind Batch 1.
  const p2 = resolver.resolve([itemB]).then(res => { events.push('settled:2'); return res })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(events, ['start:1'])

  // Invalidate while Batch 1 is in flight and Batch 2 is queued, then immediately launch Batch 3.
  resolver.invalidate('ser')
  const p3 = resolver.resolve([itemA])
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(callIndex, 2, 'queued Batch 2 must abort before starting readBatch; fresh Batch 3 becomes call #2')
  assert.ok(events.indexOf('abort:1') !== -1 && events.indexOf('abort:1') < events.indexOf('start:2'),
    `Batch 1 must abort before Batch 3 starts: ${JSON.stringify(events)}`)
  assert.ok(events.indexOf('settled:1') < events.indexOf('start:2'),
    `Batch 1 waiter must settle before Batch 3 starts: ${JSON.stringify(events)}`)
  assert.ok(events.indexOf('settled:2') < events.indexOf('start:2'),
    `queued Batch 2 must drain through groupLocks before Batch 3 starts: ${JSON.stringify(events)}`)

  gates[1].resolve(new Map([[itemA.reference, 'fresh-serialized-val']]))
  const [r1, r2, r3] = await Promise.all([p1, p2, p3])
  assert.equal(r1.get(itemA.reference).ok, false)
  assert.equal(r2.get(itemB.reference).ok, false)
  assert.equal(r3.get(itemA.reference).value, 'fresh-serialized-val')
})
