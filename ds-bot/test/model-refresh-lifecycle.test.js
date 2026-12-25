import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { install, routeIdentity } from '../src/host/model-refresh.js'

// The automatic refresh is a timer, a serial loop and a guarded write. These tests run
// the real module against a small host whose clock, settings, discovery and lease are
// faked, so the schedule and the drop conditions are exercised without network or disk.
// The full host (state pull, bots, channel) is covered in model-refresh-host.test.js.

const customRoute = { providers: { magpie: { baseURL: 'https://gw.example.com/v1', api: 'openai-completions', models: [{ id: 'a', contextWindow: 100 }] } } }

const flush = async () => {
  // A round is a chain of awaited discovery calls (one per route) and saves; give every
  // link of it a macrotask turn before the test asserts.
  for (let turn = 0; turn < 8; turn += 1) {
    for (let index = 0; index < 20; index += 1) await Promise.resolve()
    await new Promise(resolve => setImmediate(resolve))
  }
}

function makeHost({
  user = customRoute,
  base = {},
  prefs = {},
  providerSync = {},
  discover = async () => [{ id: 'a', contextWindow: 100 }],
  config = { firstDelayMs: 1000, intervalMs: 5000 },
  hasLoaded = true,
  readOnly,
  settingsWritable = true,
  assertLease = () => {},
  mutate = undefined,
  credentials = undefined,
} = {}) {
  let revision = 0
  let pi = { user: structuredClone(user), base: structuredClone(base) }
  const piValue = () => ({ providers: { ...pi.base.providers, ...pi.user.providers } })
  const mutations = []
  const cleanups = []
  const requests = []
  const warnings = []
  const state = {
    bots: {
      one: { id: 'one', model: 'magpie/a', effort: 'high', appliedModel: 'magpie/a' },
      two: { id: 'two', model: 'other/x' },
      three: { id: 'three' },
    },
    prefs: { defaultBotModel: 'magpie/a', approvalModel: 'magpie/a', ...prefs },
    providerSync: structuredClone(providerSync),
  }
  const settings = {
    writable: settingsWritable,
    describe: () => [{ ns: 'llm-pi-ai', revision, value: piValue(), user: structuredClone(pi.user), base: structuredClone(pi.base) }],
    mutate: async (ns, ops, expected) => {
      if (mutate !== undefined) return mutate({ ns, ops, expected, current: () => revision, bump: () => { revision += 1 }, apply: () => applyOps(ops) })
      if (expected !== revision) throw Object.assign(new Error('conflict'), { code: 'SETTINGS_CONFLICT' })
      applyOps(ops)
      mutations.push(ops)
    },
  }
  function applyOps(ops) {
    const next = structuredClone(pi.user)
    for (const op of ops) {
      const parent = op.path.slice(0, -1).reduce((value, key) => (value[key] ??= {}), next)
      if (op.op === 'set') parent[op.path.at(-1)] = op.value
      else delete parent[op.path.at(-1)]
    }
    pi = { ...pi, user: next }
    revision += 1
  }
  const ctx = {
    get(name) {
      if (name === 'settings') return settings
      if (name === 'credentials') return credentials
      return undefined
    },
    effect(execute) { cleanups.push(execute()) },
    llm: {
      listConfigurableProviders: () => Object.entries(piValue().providers).map(([id, profile]) => ({
        provider: id,
        displayName: profile.displayName ?? id,
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', id],
        declared: !(id in (pi.base.providers ?? {})),
        // The catalog entries the real adapter ships carry their native auth hints;
        // the key reference of a catalog route is derived from these, never guessed.
        ...((id in (pi.base.providers ?? {})) ? { nativeAuth: { env: [`${id.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`], oauth: false } } : {}),
      })),
      discoverModels: async (ns, request, signal) => {
        requests.push({ ns, request, signal })
        return discover(request, signal)
      },
    },
  }
  const saves = []
  const drops = []
  const lives = []
  const rt = {
    ctx,
    state,
    config: { modelRefresh: { ...config } },
    readOnly: () => readOnly,
    hasLoaded: () => hasLoaded,
    teamWriteLease: () => ({ token: 'lease' }),
    assertTeamWriteLease: assertLease,
    save: async options => { saves.push(options) },
    dropCatalog: () => drops.push(1),
    notifyLive: () => lives.push(1),
    warn: (...args) => warnings.push(args.join(' ')),
  }
  install(rt)
  return {
    rt, state, settings, requests, mutations, saves, drops, lives, warnings,
    settingsState: () => pi,
    models: (provider = 'magpie') => pi.user.providers[provider]?.models,
    dispose: () => cleanups.splice(0).reverse().forEach(cleanup => cleanup()),
  }
}

const deferred = () => {
  const box = Promise.withResolvers()
  return { box, promise: box.promise }
}

test('the first round waits for the first delay, and later rounds chain at the interval', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = makeHost()
  assert.equal(host.requests.length, 0)
  t.mock.timers.tick(999)
  await flush()
  assert.equal(host.requests.length, 0)
  t.mock.timers.tick(1)
  await flush()
  assert.equal(host.requests.length, 1)
  // The next round is scheduled from the end of the previous one, not from the start.
  t.mock.timers.tick(4999)
  await flush()
  assert.equal(host.requests.length, 1)
  t.mock.timers.tick(1)
  await flush()
  assert.equal(host.requests.length, 2)
})

test('a round already running is never overlapped, and the next one starts after it settles', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pending = deferred()
  const host = makeHost({ discover: async () => pending.promise })
  t.mock.timers.tick(1000)
  await flush()
  assert.equal(host.requests.length, 1)
  await host.rt.modelRefreshRound()
  assert.equal(host.requests.length, 1, 'a second round while one is in flight is a no-op')
  pending.box.resolve([{ id: 'a', contextWindow: 100 }])
  await flush()
  assert.equal(host.requests.length, 1)
  t.mock.timers.tick(5000)
  await flush()
  assert.equal(host.requests.length, 2)
})

test('disposing the host clears the timer and aborts an in-flight discovery without writing', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pending = deferred()
  const host = makeHost({
    discover: async (request, signal) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'ABORTED' })))
      pending.promise.then(resolve, reject)
    }),
  })
  t.mock.timers.tick(1000)
  await flush()
  const signal = host.requests[0].signal
  assert.equal(signal.aborted, false)
  host.dispose()
  assert.equal(signal.aborted, true, 'dispose aborts the request instead of letting it finish')
  await flush()
  assert.deepEqual(host.mutations, [])
  assert.deepEqual(host.saves, [])
  assert.deepEqual(host.lives, [])
  t.mock.timers.tick(60 * 60 * 1000)
  await flush()
  assert.equal(host.requests.length, 1, 'no round is scheduled after dispose')
})

test('turning the switch off mid-flight drops the late answer, and later rounds do nothing', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pending = deferred()
  // A route that already has a baseline: a late answer would otherwise be written.
  const host = makeHost({
    providerSync: { magpie: { identity: routeIdentity({ provider: 'magpie', declared: true }, customRoute.providers.magpie), baseline: { a: { contextWindow: 100 } }, excluded: [], added: [] } },
    discover: async () => pending.promise,
  })
  t.mock.timers.tick(1000)
  await flush()
  const record = structuredClone(host.state.providerSync)
  host.state.prefs.autoRefreshModels = false
  pending.box.resolve([{ id: 'a', contextWindow: 999 }, { id: 'b' }])
  await flush()
  assert.deepEqual(host.mutations, [])
  assert.deepEqual(host.saves, [])
  assert.deepEqual(host.state.providerSync, record)
  assert.deepEqual(host.models().map(model => model.id), ['a'])
  t.mock.timers.tick(5000)
  await flush()
  assert.equal(host.requests.length, 1, 'the switch off stops discovery')
  assert.equal(host.rt.modelRefreshEnabled(), false)
})

test('a read-only host, an unloaded host and non-writable settings never discover', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const options of [{ readOnly: 'This host is read-only' }, { hasLoaded: false }, { settingsWritable: false }]) {
    const host = makeHost(options)
    t.mock.timers.tick(1000 + 5000)
    await flush()
    assert.equal(host.requests.length, 0, `no discovery for ${JSON.stringify(Object.keys(options))}`)
    assert.deepEqual(host.mutations, [])
    host.dispose()
  }
})

test('an unloaded host retries boot until the team file is readable', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = makeHost({ hasLoaded: false })
  t.mock.timers.tick(1000 + 5000 + 5000)
  await flush()
  assert.equal(host.requests.length, 0, 'a host that is still loading must not refresh')
  host.rt.hasLoaded = () => true
  t.mock.timers.tick(5000)
  await flush()
  assert.equal(host.requests.length, 0, 'the retry only schedules the normal first delay')
  t.mock.timers.tick(1000)
  await flush()
  assert.equal(host.requests.length, 1)
})

test('every discovery failure class keeps the stored list and writes nothing', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const failures = [
    ['401', { throws: Object.assign(new Error('unauthorized'), { code: 'DISCOVERY_FAILED', status: 401 }) }],
    ['403', { throws: Object.assign(new Error('forbidden'), { code: 'DISCOVERY_FAILED', status: 403 }) }],
    ['429', { throws: Object.assign(new Error('rate limited'), { code: 'DISCOVERY_FAILED', status: 429 }) }],
    ['500', { throws: Object.assign(new Error('server error'), { code: 'DISCOVERY_FAILED', status: 500 }) }],
    ['offline', { throws: new Error('getaddrinfo ENOTFOUND gw.example.com') }],
    ['aborted', { throws: Object.assign(new Error('aborted'), { code: 'ABORTED' }) }],
    ['empty list', { returns: [] }],
    ['null answer', { returns: null }],
    ['non-array answer', { returns: 'not a list' }],
  ]
  for (const [label, failure] of failures) {
    const host = makeHost({
      discover: async () => {
        if ('throws' in failure) throw failure.throws
        return failure.returns
      },
    })
    t.mock.timers.tick(1000)
    await flush()
    assert.deepEqual(host.mutations, [], `${label} must not write the model list`)
    assert.deepEqual(host.models(), [{ id: 'a', contextWindow: 100 }], `${label} must keep the stored list`)
    assert.deepEqual(host.drops, [], `${label} must not drop the catalog`)
    assert.deepEqual(host.lives, [], `${label} must not notify windows`)
    assert.ok(host.warnings.every(line => !line.includes('gw.example.com')), `${label} logs no endpoint`)
    host.dispose()
  }
})

test('a discovery that exceeds its timeout is aborted and writes nothing', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = makeHost({
    config: { firstDelayMs: 1000, intervalMs: 5000, discover: undefined },
    discover: async (request, signal) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'ABORTED' })))
    }),
  })
  host.rt.config.providerTestTimeoutMs = 20000
  t.mock.timers.tick(1000)
  await flush()
  assert.equal(host.requests.length, 1)
  t.mock.timers.tick(19999)
  await flush()
  assert.equal(host.mutations.length, 0)
  t.mock.timers.tick(1)
  await flush()
  assert.equal(host.requests[0].signal.aborted, true, 'the provider timeout aborts the discovery')
  assert.deepEqual(host.mutations, [])
  assert.ok(host.warnings.some(line => line.includes('ABORTED')), 'the failure is logged by class only')
  host.dispose()
})

test('losing the team write lease before the write drops the round', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = makeHost({
    providerSync: { magpie: { identity: routeIdentity({ provider: 'magpie', declared: true }, customRoute.providers.magpie), baseline: { a: { contextWindow: 100 } }, excluded: [], added: [] } },
    discover: async () => [{ id: 'a', contextWindow: 200 }, { id: 'b' }],
    assertLease: () => { throw Object.assign(new Error('lease lost'), { code: 'ELOCKLOST' }) },
  })
  t.mock.timers.tick(1000)
  await flush()
  assert.deepEqual(host.mutations, [])
  assert.deepEqual(host.models().map(model => model.id), ['a'])
  assert.ok(host.warnings.some(line => line.includes('ELOCKLOST')))
  host.dispose()
})

test('a sibling write earns one retry with the latest revision; a change to this route ends the round', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const sync = { magpie: { identity: routeIdentity({ provider: 'magpie', declared: true }, customRoute.providers.magpie), baseline: { a: { contextWindow: 100 } }, excluded: [], added: [] } }
  let attempts = 0
  const expectedRevisions = []
  const sibling = makeHost({
    providerSync: sync,
    discover: async () => [{ id: 'a', contextWindow: 200 }, { id: 'b' }],
    mutate: async ({ ops, expected, apply, bump }) => {
      attempts += 1
      expectedRevisions.push(expected)
      if (attempts === 1) {
        bump() // a sibling provider's save moved the settings revision
        throw Object.assign(new Error('conflict'), { code: 'SETTINGS_CONFLICT' })
      }
      apply()
      sibling.mutations.push(ops)
    },
  })
  t.mock.timers.tick(1000)
  await flush()
  assert.equal(attempts, 2, 'exactly one retry')
  // Checked here, not inside the injected mutate: a failed assertion in there would be
  // swallowed by the round's own catch and only logged as a warning.
  assert.deepEqual(expectedRevisions, [0, 1], 'the retry writes with the revision read after the conflict')
  assert.deepEqual(sibling.warnings, [], 'nothing was swallowed as a refresh failure')
  assert.deepEqual(sibling.models().map(model => model.id), ['a', 'b'])
  assert.equal(sibling.models()[0].contextWindow, 200)
  sibling.dispose()

  const changed = makeHost({
    providerSync: sync,
    discover: async () => [{ id: 'a', contextWindow: 200 }, { id: 'b' }],
  })
  const original = changed.rt.ctx.llm.discoverModels
  changed.rt.ctx.llm.discoverModels = async (request, signal) => {
    const models = await original(request, signal)
    // A manual save lands while the discovery is still being processed.
    const settings = changed.rt.ctx.get('settings')
    await settings.mutate('llm-pi-ai', [{ op: 'set', path: ['providers', 'magpie', 'models'], value: [{ id: 'a', contextWindow: 777 }] }], 0)
    return models
  }
  t.mock.timers.tick(1000)
  await flush()
  assert.equal(changed.mutations.length, 1, 'only the manual save wrote; the stale round did not')
  assert.deepEqual(changed.mutations[0][0].value, [{ id: 'a', contextWindow: 777 }])
  assert.deepEqual(changed.models(), [{ id: 'a', contextWindow: 777 }])
  changed.dispose()
})

test('a successful capability-only change writes only the models path and marks the sync version', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const sync = { magpie: { identity: routeIdentity({ provider: 'magpie', declared: true }, customRoute.providers.magpie), baseline: { a: { contextWindow: 100 } }, excluded: [], added: [] } }
  const host = makeHost({ providerSync: sync, discover: async () => [{ id: 'a', contextWindow: 200, name: 'A2' }] })
  t.mock.timers.tick(1000)
  await flush()
  assert.equal(host.mutations.length, 1)
  assert.deepEqual(host.mutations[0], [{ op: 'set', path: ['providers', 'magpie', 'models'], value: [{ id: 'a', contextWindow: 200, name: 'A2' }] }])
  assert.equal(host.rt.modelSyncVersion, 1)
  assert.equal(host.drops.length, 1)
  assert.equal(host.lives.length, 1)
  assert.equal(host.saves.length, 1, 'the sync record is persisted with the save')
  assert.equal(host.state.providerSync.magpie.baseline.a.contextWindow, 200)
  host.dispose()
})

test('two routes run serially, and one failure does not stop the next', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let active = 0
  let maxActive = 0
  const order = []
  const identityOf = (provider, baseURL) => routeIdentity({ provider, declared: true }, { baseURL, api: 'openai-completions' })
  const host = makeHost({
    user: {
      providers: {
        magpie: { baseURL: 'https://gw.example.com/v1', api: 'openai-completions', models: [{ id: 'a' }] },
        other: { baseURL: 'https://other.example.com/v1', api: 'openai-completions', models: [{ id: 'x' }] },
      },
    },
    providerSync: {
      magpie: { identity: identityOf('magpie', 'https://gw.example.com/v1'), baseline: { a: {} }, excluded: [], added: [] },
      other: { identity: identityOf('other', 'https://other.example.com/v1'), baseline: { x: {} }, excluded: [], added: [] },
    },
    discover: async request => {
      active += 1
      maxActive = Math.max(maxActive, active)
      order.push(request.provider ?? request.baseURL)
      await new Promise(resolve => setImmediate(resolve))
      active -= 1
      if (request.provider === 'magpie') throw Object.assign(new Error('unauthorized'), { code: 'DISCOVERY_FAILED', status: 401 })
      return [{ id: 'x' }, { id: 'y' }]
    },
  })
  t.mock.timers.tick(1000)
  await flush()
  assert.equal(maxActive, 1, 'discovery namespaces are never asked concurrently')
  assert.deepEqual(order, ['magpie', 'other'])
  assert.deepEqual(host.models(), [{ id: 'a' }], 'the failed route keeps its list')
  assert.deepEqual(host.settingsState().user.providers.other.models, [{ id: 'x' }, { id: 'y' }])
  host.dispose()
})

test('the request shape follows the route kind: provider for a custom route, live endpoint without it for a catalog route', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const custom = makeHost({ discover: async () => [{ id: 'a' }] })
  t.mock.timers.tick(1000)
  await flush()
  assert.deepEqual(custom.requests[0].request, { provider: 'magpie', baseURL: 'https://gw.example.com/v1', api: 'openai-completions' })
  custom.dispose()

  const credentials = { resolve: async ref => ({ value: ref === 'OPENROUTER_API_KEY' ? 'sk-live' : undefined }) }
  const catalog = makeHost({
    user: { providers: { openrouter: { baseURL: 'https://openrouter.example/v1', api: 'openai-responses', models: [{ id: 'm' }] } } },
    base: { providers: { openrouter: { displayName: 'OpenRouter' } } },
    credentials,
    discover: async () => [{ id: 'm' }],
  })
  t.mock.timers.tick(1000)
  await flush()
  assert.deepEqual(catalog.requests[0].request, { baseURL: 'https://openrouter.example/v1', api: 'openai-responses', apiKey: 'sk-live' })
  catalog.dispose()
})

test('the automatic round skips non-listable catalog routes before reading credentials', async t => {
  let reads = 0
  const host = makeHost({
    user: { providers: { mistral: { baseURL: 'https://gateway.example/v1', models: [{ id: 'm' }] } } },
    base: { providers: { mistral: { displayName: 'Mistral' } } },
    credentials: { resolve: async () => { reads += 1; return { value: 'mock-key' } } },
  })
  t.after(host.dispose)
  await host.rt.modelRefreshRound()
  assert.equal(reads, 0)
  assert.deepEqual(host.requests, [])
  assert.deepEqual(host.state.providerSync, {})
})

test('a credential rotation or removal during discovery discards the old listing', async t => {
  const oldKeyFingerprint = createHash('sha256').update('old-mock-key').digest('hex')
  for (const declared of [true, false]) {
    const provider = declared ? 'magpie' : 'openrouter'
    const profile = { baseURL: 'https://gateway.example/v1', api: 'openai-completions', apiKeyEnv: 'GATEWAY_API_KEY', models: [{ id: 'a' }] }
    const matchingRecord = () => ({
      identity: routeIdentity({ provider, declared }, profile, undefined, oldKeyFingerprint),
      baseline: { a: {} },
      excluded: [],
      added: [],
    })
    // Control check: with the same key and matching identity, the round is NOT firstSync
    // and would append 'old-account' if the in-flight rotation guard did not trigger.
    const control = makeHost({
      user: { providers: { [provider]: profile } },
      base: declared ? {} : { providers: { [provider]: {} } },
      providerSync: { [provider]: matchingRecord() },
      credentials: { resolve: async () => ({ value: 'old-mock-key' }) },
      discover: async () => [{ id: 'a' }, { id: 'old-account' }],
    })
    t.after(control.dispose)
    await control.rt.modelRefreshRound()
    assert.deepEqual(control.models(provider).map(m => m.id), ['a', 'old-account'], 'matching keyFingerprint identity must not be treated as firstSync')

    for (const nextKey of ['replacement-mock-key', undefined]) {
      const record = matchingRecord()
      let key = 'old-mock-key'
      const reply = deferred()
      const host = makeHost({
        user: { providers: { [provider]: profile } },
        base: declared ? {} : { providers: { [provider]: {} } },
        providerSync: { [provider]: record },
        credentials: { resolve: async () => ({ value: key }) },
        discover: async () => reply.promise,
      })
      t.after(host.dispose)
      const round = host.rt.modelRefreshRound()
      await flush()
      assert.equal(host.requests.length, 1)
      key = nextKey
      reply.box.resolve([{ id: 'a' }, { id: 'old-account' }])
      await round
      assert.deepEqual(host.mutations, [])
      assert.deepEqual(host.state.providerSync[provider], record)
    }
  }
})

test('header edits drop the in-flight listing and start a fresh baseline without storing header values', async t => {
  const profile = { ...customRoute.providers.magpie, headers: { 'x-tenant': 'first-test-tenant' } }
  const reply = deferred()
  let discoveryCount = 0
  const host = makeHost({
    user: { providers: { magpie: profile } },
    discover: async () => ++discoveryCount === 2 ? reply.promise : [{ id: 'a' }, { id: 'new-tenant-model' }],
  })
  t.after(host.dispose)
  await host.rt.modelRefreshRound()
  host.rt.modelSyncRecordManual('magpie', ['a'], ['a', 'excluded'])
  const oldIdentity = host.state.providerSync.magpie.identity
  const round = host.rt.modelRefreshRound()
  await flush()
  assert.equal(host.requests.length, 2)
  await host.settings.mutate('llm-pi-ai', [{ op: 'set', path: ['providers', 'magpie', 'headers'], value: { 'x-tenant': 'second-test-tenant' } }], 0)
  reply.box.resolve([{ id: 'a' }, { id: 'old-tenant-model' }])
  await round
  assert.equal(host.mutations.length, 1, 'only the header edit wrote')
  assert.equal(host.state.providerSync.magpie.identity, oldIdentity)
  await host.rt.modelRefreshRound()
  const record = host.state.providerSync.magpie
  assert.notEqual(record.identity, oldIdentity)
  assert.doesNotMatch(JSON.stringify(record), /x-tenant|test-tenant/)
  assert.deepEqual(record.excluded, [])
  assert.deepEqual(record.baseline, { a: {}, 'new-tenant-model': {} })
  assert.deepEqual(host.models(), profile.models)
})

test('unchanged gateway headers preserve model discovery and exclusions across restart', async t => {
  const profile = { ...customRoute.providers.magpie, headers: { 'x-tenant': 'test-tenant', 'x-api-version': 'test-version' } }
  const first = makeHost({
    user: { providers: { magpie: profile } },
    discover: async () => [{ id: 'a', contextWindow: 100 }, { id: 'b' }],
  })
  t.after(first.dispose)
  await first.rt.modelRefreshRound()
  first.rt.modelSyncRecordManual('magpie', ['a'], ['a', 'b'])
  const persisted = structuredClone(first.state.providerSync)
  first.dispose()

  let served = [{ id: 'a', contextWindow: 200 }, { id: 'c' }]
  const second = makeHost({
    user: { providers: { magpie: { ...profile, headers: { 'x-api-version': 'test-version', 'x-tenant': 'test-tenant' } } } },
    providerSync: persisted,
    discover: async () => served,
  })
  t.after(second.dispose)
  await second.rt.modelRefreshRound()
  assert.deepEqual(second.models(), [{ id: 'a', contextWindow: 200 }, { id: 'c' }])
  assert.equal(second.state.providerSync.magpie.identity, persisted.magpie.identity)
  assert.deepEqual(second.state.providerSync.magpie.excluded, ['b'])

  served = [...served, { id: 'b' }]
  await second.rt.modelRefreshRound()
  assert.deepEqual(second.models().map(model => model.id), ['a', 'c'])
})

test('legacy string model ids survive a refresh that appends a new model', async t => {
  const profile = { ...customRoute.providers.magpie, models: ['legacy', { id: 'a' }] }
  const host = makeHost({
    user: { providers: { magpie: profile } },
    discover: async () => [{ id: 'a' }],
  })
  t.after(host.dispose)
  await host.rt.modelRefreshRound()
  assert.deepEqual(host.models(), profile.models)
  host.rt.ctx.llm.discoverModels = async () => [{ id: 'a' }, { id: 'new' }]
  await host.rt.modelRefreshRound()
  assert.deepEqual(host.models(), [{ id: 'legacy' }, { id: 'a' }, { id: 'new' }])
})

test('the sync record and its exclusions survive a restart', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const first = makeHost({ discover: async () => [{ id: 'a' }, { id: 'removed' }] })
  t.mock.timers.tick(1000)
  await flush()
  assert.deepEqual(first.models().map(model => model.id), ['a'], 'the first round only builds the baseline')
  const persisted = structuredClone(first.state.providerSync)
  assert.deepEqual(persisted.magpie.baseline, { a: {}, removed: {} })
  first.dispose()

  // A hand save removes the model the gateway already serves; the record remembers it.
  const second = makeHost({
    providerSync: persisted,
    discover: async () => [{ id: 'a' }, { id: 'removed' }, { id: 'new' }],
  })
  second.rt.modelSyncRecordManual('magpie', ['a'])
  t.mock.timers.tick(1000)
  await flush()
  const record = second.state.providerSync.magpie
  assert.ok(record.excluded.includes('removed'), 'a hand removal is excluded')
  assert.deepEqual(second.models().map(model => model.id), ['a', 'new'], 'the removed model is not resurrected, the new one is appended')
  second.dispose()
})

test('rotating the key under the same reference starts a fresh baseline instead of merging accounts', async t => {
  const profile = { ...customRoute.providers.magpie, apiKeyEnv: 'MAGPIE_API_KEY' }
  let key = 'first-account-mock-key'
  const host = makeHost({
    user: { providers: { magpie: profile } },
    credentials: { resolve: async () => ({ value: key }) },
    discover: async () => [{ id: 'a' }, { id: 'b' }],
  })
  t.after(host.dispose)
  await host.rt.modelRefreshRound()
  host.rt.modelSyncRecordManual('magpie', ['a'], ['a', 'b'])
  const firstIdentity = host.state.providerSync.magpie.identity
  assert.deepEqual(host.state.providerSync.magpie.excluded, ['b'])

  // The same key keeps the same route: the exclusion still holds.
  await host.rt.modelRefreshRound()
  assert.equal(host.state.providerSync.magpie.identity, firstIdentity)
  assert.deepEqual(host.state.providerSync.magpie.excluded, ['b'])

  // A different key under the same reference is another account: nothing of the old one
  // may merge into its list, and its exclusions no longer apply.
  key = 'second-account-mock-key'
  host.rt.ctx.llm.discoverModels = async () => [{ id: 'a' }, { id: 'x' }, { id: 'y' }]
  await host.rt.modelRefreshRound()
  const record = host.state.providerSync.magpie
  assert.notEqual(record.identity, firstIdentity)
  assert.deepEqual(host.models(), profile.models, 'the new account only builds a baseline')
  assert.deepEqual(record.baseline, { a: {}, x: {}, y: {} })
  assert.deepEqual(record.excluded, [])
  assert.doesNotMatch(JSON.stringify(record), /account-mock-key/, 'the key itself is never stored')

  // Only ids the new account adds after its baseline exists come in; the ones its
  // first round already listed count as not chosen.
  host.rt.ctx.llm.discoverModels = async () => [{ id: 'a' }, { id: 'x' }, { id: 'y' }, { id: 'z' }]
  await host.rt.modelRefreshRound()
  assert.deepEqual(host.models().map(model => model.id), ['a', 'z'])
})

test('an unchanged key keeps the route identity and its exclusions across a restart', async t => {
  const profile = { ...customRoute.providers.magpie, apiKeyEnv: 'MAGPIE_API_KEY' }
  const credentials = { resolve: async () => ({ value: 'restart-account-mock-key' }) }
  const first = makeHost({
    user: { providers: { magpie: profile } },
    credentials,
    discover: async () => [{ id: 'a', contextWindow: 100 }, { id: 'b' }],
  })
  t.after(first.dispose)
  await first.rt.modelRefreshRound()
  first.rt.modelSyncRecordManual('magpie', ['a'], ['a', 'b'])
  const persisted = structuredClone(first.state.providerSync)
  first.dispose()

  const second = makeHost({
    user: { providers: { magpie: profile } },
    credentials,
    providerSync: persisted,
    discover: async () => [{ id: 'a', contextWindow: 200 }, { id: 'b' }, { id: 'c' }],
  })
  t.after(second.dispose)
  await second.rt.modelRefreshRound()
  assert.equal(second.state.providerSync.magpie.identity, persisted.magpie.identity)
  assert.deepEqual(second.state.providerSync.magpie.excluded, ['b'])
  assert.deepEqual(second.models(), [{ id: 'a', contextWindow: 200 }, { id: 'c' }])
})

test('an answer without any usable id never ends the first sync', async t => {
  const host = makeHost({
    discover: async () => [{ error: 'rate_limited' }, { id: '   ' }, { id: 42 }],
  })
  t.after(host.dispose)
  await host.rt.modelRefreshRound()
  assert.deepEqual(host.state.providerSync, {}, 'no identity is bound to an answer that lists nothing')
  assert.deepEqual(host.saves, [])
  assert.deepEqual(host.mutations, [])

  // The gateway recovers: this round is still the first sync, so it only builds a baseline.
  host.rt.ctx.llm.discoverModels = async () => [{ id: 'a' }, { id: 'b' }]
  await host.rt.modelRefreshRound()
  assert.deepEqual(host.models(), customRoute.providers.magpie.models)
  assert.deepEqual(host.state.providerSync.magpie.baseline, { a: {}, b: {} })
})

test('prototype-key route IDs like constructor do not trigger spurious saves or empty sync records', async t => {
  const host = makeHost({
    user: { providers: { constructor: { baseURL: 'https://gw.example.com/v1', api: 'openai-completions', models: [{ id: 'a' }] } } },
  })
  t.after(host.dispose)
  host.rt.modelSyncInvalidate('constructor')
  assert.deepEqual(host.saves, [])
  assert.equal(Object.hasOwn(host.state.providerSync, 'constructor'), false)

  host.rt.modelSyncRecordManual('constructor', ['a'], ['a'])
  assert.deepEqual(host.saves, [])
  assert.equal(Object.hasOwn(host.state.providerSync, 'constructor'), false)
})

test('a key-changing save that removes a model keeps that removal excluded under the new key without inheriting old exclusions', async t => {
  const profile = { baseURL: 'https://gw.example.com/v1', api: 'openai-completions', apiKeyEnv: 'MAGPIE_API_KEY', models: [{ id: 'a' }, { id: 'b' }] }
  let key = 'account-one-key'
  let listing = [{ id: 'a' }, { id: 'b' }, { id: 'old-only' }]
  const host = makeHost({
    user: { providers: { magpie: profile } },
    credentials: { resolve: async () => ({ value: key }) },
    discover: async () => listing,
  })
  t.after(host.dispose)

  // Account 1 establishes baseline and excludes 'old-only'.
  await host.rt.modelRefreshRound()
  host.rt.modelSyncRecordManual('magpie', ['a', 'b'], ['a', 'b', 'old-only'])
  assert.deepEqual(host.state.providerSync.magpie.excluded, ['old-only'])

  // User replaces key to account 2 and removes model 'b' in one save.
  key = 'account-two-key'
  await host.settings.mutate('llm-pi-ai', [{ op: 'set', path: ['providers', 'magpie', 'models'], value: [{ id: 'a' }] }], 0)
  host.rt.modelSyncRecordManual('magpie', ['a'], ['a', 'b'], { resetIdentity: true })
  assert.deepEqual(host.state.providerSync.magpie.excluded, ['b'], 'only the model removed in this save is excluded for the new account')
  assert.equal(host.state.providerSync.magpie.identity, '')

  // First listing under account 2 advertises only 'a' (establishing baseline).
  listing = [{ id: 'a' }]
  await host.rt.modelRefreshRound()
  assert.deepEqual(host.models().map(m => m.id), ['a'])
  assert.deepEqual(host.state.providerSync.magpie.excluded, ['b'])

  // Later listing under account 2 advertises 'a', 'b', and 'old-only':
  // 'b' must stay excluded, while 'old-only' (not excluded on account 2) is appended.
  listing = [{ id: 'a' }, { id: 'b' }, { id: 'old-only' }]
  await host.rt.modelRefreshRound()
  assert.deepEqual(host.models().map(m => m.id), ['a', 'old-only'])
})
