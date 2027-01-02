import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mergeDiscovered, recordManualModels, routeIdentity, refreshableRoute, materializedList, install } from '../src/host/model-refresh.js'

// --- merge rules -----------------------------------------------------------

const stored = (...rows) => rows.map(([id, extra = {}]) => ({ id, ...extra }))
const remote = (...rows) => rows.map(([id, extra = {}]) => ({ id, ...extra }))

test('the first successful round only builds the baseline and changes nothing', () => {
  const record = { identity: 'x', baseline: {}, excluded: [], added: [] }
  const merged = mergeDiscovered(
    stored(['a', { contextWindow: 100 }]),
    remote(['a', { contextWindow: 200 }], ['b', { contextWindow: 50 }]),
    record,
    { firstSync: true },
  )
  assert.equal(merged.models, undefined)
  assert.deepEqual(merged.baseline, { a: { contextWindow: 200 }, b: { contextWindow: 50 } })
  assert.deepEqual(merged.added, [])
})

test('mergeDiscovered ignores prototype-polluting model ids across rounds', () => {
  const first = mergeDiscovered(
    stored(['a']),
    remote(['__proto__', { contextWindow: 50 }], ['constructor', { contextWindow: 60 }], ['a']),
    {},
    { firstSync: true },
  )
  assert.deepEqual(Object.keys(first.baseline), ['a'])
  const second = mergeDiscovered(stored(['a']), remote(['__proto__', { contextWindow: 50 }], ['constructor']), { baseline: first.baseline })
  assert.equal(Object.hasOwn(second.baseline, '__proto__'), false)
  assert.equal(second.models?.some(model => model.id === '__proto__' || model.id === 'constructor') ?? false, false)
})

test('a genuinely new model appends at the end with the capabilities the gateway gave', () => {
  const record = { identity: 'x', baseline: { a: { contextWindow: 100 } }, excluded: [], added: [] }
  const merged = mergeDiscovered(
    stored(['a', { contextWindow: 100 }]),
    remote(['a', { contextWindow: 100 }], ['b', { name: 'B', contextWindow: 50, maxTokens: 8, inputModalities: ['text', 'image'] }]),
    record,
  )
  assert.deepEqual(merged.models, [
    { id: 'a', contextWindow: 100 },
    { id: 'b', name: 'B', contextWindow: 50, maxTokens: 8, input: ['text', 'image'] },
  ])
  assert.deepEqual(merged.added, ['b'])
})

test('only supported modalities and valid reasoning efforts enter the baseline or saved models', () => {
  const models = stored(['a', { input: ['image'], reasoningEfforts: { low: 'low' } }])
  const answer = remote(
    ['a', { inputModalities: ['audio'], reasoningEfforts: null }],
    ['b', { inputModalities: ['text', 'audio', 'text'], reasoningEfforts: { low: '  low  ', bogus: 'yes' } }],
    ['c', { reasoningEfforts: {} }],
    ['d', { reasoningEfforts: false }],
  )
  const baseline = { a: { input: ['image'], reasoningEfforts: { low: 'low' } } }
  const merged = mergeDiscovered(models, answer, { baseline })
  const expected = { b: { input: ['text'], reasoningEfforts: { low: 'low' } }, c: {}, d: { reasoningEfforts: false } }
  assert.deepEqual(merged.baseline, { ...baseline, ...expected })
  assert.deepEqual(merged.models, [...models, ...stored(...Object.entries(expected))])
  assert.deepEqual(mergeDiscovered(models, answer, {}, { firstSync: true }).baseline, { a: {}, ...expected })
})

test('a capability change follows the gateway only while the field still matches the baseline', () => {
  const record = { identity: 'x', baseline: { a: { contextWindow: 100, name: 'A' } }, excluded: [], added: [] }
  const merged = mergeDiscovered(
    stored(['a', { contextWindow: 100, name: 'A' }]),
    remote(['a', { contextWindow: 200, name: 'A2' }]),
    record,
  )
  assert.deepEqual(merged.models[0], { id: 'a', contextWindow: 200, name: 'A2' })
  // Now the user (or the add flow) tuned the window away from the baseline: the next
  // gateway change must not overwrite it, while the untouched name still follows.
  const tuned = mergeDiscovered(
    stored(['a', { contextWindow: 128, name: 'A2' }]),
    remote(['a', { contextWindow: 300, name: 'A3' }]),
    { ...record, baseline: merged.baseline },
  )
  assert.deepEqual(tuned.models[0], { id: 'a', contextWindow: 128, name: 'A3' })
})

test('a gateway value briefly matching a customization does not take ownership', () => {
  const models = stored(['a', { contextWindow: 64_000 }])
  const record = { baseline: { a: { contextWindow: 128_000 } } }
  const matching = mergeDiscovered(models, remote(['a', { contextWindow: 64_000 }]), record)
  assert.equal(matching.models, undefined)
  const changed = mergeDiscovered(models, remote(['a', { contextWindow: 128_000 }]), { baseline: matching.baseline })
  assert.equal(changed.models, undefined)
})

test('a smaller window cannot invalidate a saved output limit the gateway omitted', () => {
  const models = stored(['a', { contextWindow: 1_000_000, maxTokens: 131_072 }])
  const record = { baseline: { a: { contextWindow: 1_000_000, maxTokens: 131_072 } } }
  const shrunk = mergeDiscovered(models, remote(['a', { contextWindow: 204_800, name: 'A' }]), record)
  assert.deepEqual(shrunk.models, stored(['a', { contextWindow: 1_000_000, maxTokens: 131_072, name: 'A' }]))
  const safe = mergeDiscovered(shrunk.models, remote(['a', { contextWindow: 204_800, maxTokens: 32_768 }]), { baseline: shrunk.baseline })
  assert.deepEqual(safe.models, stored(['a', { contextWindow: 204_800, maxTokens: 32_768, name: 'A' }]))
})

test('model refresh accepts a smaller window with the saved output limit when the new limit is unsafe', () => {
  const initial = { contextWindow: 1_000_000, maxTokens: 16_384 }
  const record = { baseline: { a: initial } }
  const merged = mergeDiscovered(
    stored(['a', initial]),
    remote(['a', { contextWindow: 204_800, maxTokens: 131_072 }]),
    record,
  )
  assert.deepEqual(merged.models, stored(['a', { contextWindow: 204_800, maxTokens: 16_384 }]))
  assert.deepEqual(merged.baseline.a, { contextWindow: 204_800, maxTokens: 16_384 })
})

test('model refresh drops unsafe advertised limits against explicit and inherited windows', () => {
  const models = stored(['a'])
  const record = { baseline: { a: {} } }
  const answer = remote(['a', { maxTokens: 131_072 }], ['b', { contextWindow: 204_800, maxTokens: 131_072 }], ['c', { maxTokens: 131_072 }])
  const options = { defaultContextWindow: 204_800 }
  const merged = mergeDiscovered(models, answer, record, options)
  assert.deepEqual(merged.models, stored(['a'], ['b', { contextWindow: 204_800 }], ['c']))
  const safe = mergeDiscovered(merged.models, remote(['b', { maxTokens: 32_768 }], ['c', { maxTokens: 32_768 }]), { baseline: merged.baseline }, options)
  assert.deepEqual(safe.models, stored(['a'], ['b', { contextWindow: 204_800, maxTokens: 32_768 }], ['c', { maxTokens: 32_768 }]))
})

test('a field the gateway omits keeps the local value, never a guessed default', () => {
  const record = { identity: 'x', baseline: { a: { contextWindow: 100 } }, excluded: [], added: [] }
  const merged = mergeDiscovered(
    stored(['a', { contextWindow: 100, input: ['text', 'image'] }]),
    remote(['a']), // gateway omits everything beyond the id
    record,
  )
  assert.equal(merged.models, undefined)
  // The omitted field keeps its baseline entry: a later round that serves it again must
  // still compare against the last value the gateway actually stated, or a user-tuned
  // window would silently lose its customization protection.
  assert.deepEqual(merged.baseline.a, { contextWindow: 100 })
})

test('an explicit reasoningEfforts false syncs as a real capability change', () => {
  const record = { identity: 'x', baseline: { a: { reasoningEfforts: { low: 'low' } } }, excluded: [], added: [] }
  const merged = mergeDiscovered(
    stored(['a', { reasoningEfforts: { low: 'low' } }]),
    remote(['a', { reasoningEfforts: false }]),
    record,
  )
  // false is a schema-valid explicit non-reasoning capability, kept as the value itself.
  assert.deepEqual(merged.models[0], { id: 'a', reasoningEfforts: false })
})

test('an excluded model never comes back and a gateway removal deletes nothing', () => {
  const record = { identity: 'x', baseline: { a: {}, b: {} }, excluded: ['b'], added: [] }
  const merged = mergeDiscovered(
    stored(['a']),
    remote(['a'], ['b', { contextWindow: 50 }]),
    record,
  )
  assert.equal(merged.models, undefined)
  // The gateway drops `a` entirely: it stays, and no id mapping is inferred.
  const shrunk = mergeDiscovered(stored(['a']), remote(['c']), { ...record, baseline: merged.baseline })
  assert.deepEqual(shrunk.models, [{ id: 'a' }, { id: 'c' }])
})

test('duplicate and blank ids in a gateway answer collapse and never duplicate the list', () => {
  const record = { identity: 'x', baseline: { a: {} }, excluded: [], added: [] }
  const merged = mergeDiscovered(
    stored(['a']),
    remote(['a'], ['a'], ['', { contextWindow: 1 }], ['b'], ['b', { contextWindow: 9 }]),
    record,
  )
  assert.deepEqual(merged.models.map(model => model.id), ['a', 'b'])
})

test('compat switches and unknown fields survive the merge untouched', () => {
  const record = { identity: 'x', baseline: { a: { contextWindow: 100 } }, excluded: [], added: [] }
  const merged = mergeDiscovered(
    stored(['a', { contextWindow: 100, compat: { supportsStore: false }, customField: 1 }]),
    remote(['a', { contextWindow: 200 }]),
    record,
  )
  assert.deepEqual(merged.models[0], { id: 'a', contextWindow: 200, compat: { supportsStore: false }, customField: 1 })
})

test('nothing changed means no write at all', () => {
  const record = { identity: 'x', baseline: { a: { contextWindow: 100 } }, excluded: [], added: [] }
  const merged = mergeDiscovered(
    stored(['a', { contextWindow: 100 }]),
    remote(['a', { contextWindow: 100 }]),
    record,
  )
  assert.equal(merged.models, undefined)
})

test('a model the capacity cap keeps out earns no baseline entry and joins once capacity frees', () => {
  // Fill the stored list to the cap so a genuinely new id cannot append this round.
  const full = Array.from({ length: 500 }, (_, index) => [`s${index}`, { contextWindow: 100 }])
  const record = { identity: 'x', baseline: Object.fromEntries(full.map(([id]) => [id, { contextWindow: 100 }])), excluded: [], added: [] }
  const merged = mergeDiscovered(
    stored(...full),
    remote(...full, ['newcomer', { contextWindow: 50 }]),
    record,
  )
  assert.equal(merged.models, undefined, 'the capped model does not append')
  assert.equal(merged.baseline.newcomer, undefined, 'the capped model earns no baseline entry')
  // A round later with capacity free, the id must still count as genuinely new.
  const slim = mergeDiscovered(
    stored(['s0', { contextWindow: 100 }]),
    remote(['s0', { contextWindow: 100 }], ['newcomer', { contextWindow: 50 }]),
    { ...record, baseline: merged.baseline, added: merged.added },
  )
  assert.deepEqual(slim.models.map(model => model.id), ['s0', 'newcomer'])
  assert.deepEqual(slim.baseline.newcomer, { contextWindow: 50 })
})

// --- manual-save linkage ---------------------------------------------------

test('a hand-saved list turns removals into exclusions and re-adds lift them', () => {
  const record = { identity: 'x', baseline: { a: {}, b: {}, c: {} }, excluded: ['c'], added: ['b'] }
  const next = recordManualModels(record, ['a'])
  assert.deepEqual([...next.excluded].sort(), ['b', 'c'])
  assert.deepEqual(next.added, [])
  // Re-adding b by hand lifts its exclusion again.
  const readded = recordManualModels(next, ['a', 'b'])
  assert.deepEqual(readded.excluded, ['c'])
  assert.deepEqual(readded.added, [])
})

test('a hand removal before any round has run is remembered as an exclusion', () => {
  // No record exists yet: the ids the route held before the save are the only evidence
  // of what the user dropped.
  const next = recordManualModels(undefined, ['a', 'b'], ['a', 'b', 'c'])
  assert.deepEqual(next.excluded, ['c'])
  assert.deepEqual(next.added, [])
  // Re-adding it by hand lifts the exclusion again.
  assert.deepEqual(recordManualModels(next, ['a', 'b', 'c'], ['a', 'b']).excluded, [])
})

// --- route eligibility -----------------------------------------------------

test('only a writable, explicit, override-free list on a listable endpoint joins', () => {
  const entry = { provider: 'magpie', settingsNs: 'llm-pi-ai', declared: true }
  const profile = { baseURL: 'https://gw.example.com/v1', api: 'openai-completions' }
  assert.equal(refreshableRoute(entry, profile, { models: [] }), true)
  assert.equal(refreshableRoute(entry, { ...profile, baseURL: '' }, { models: [] }), false)
  assert.equal(refreshableRoute(entry, { ...profile, api: 'weird' }, { models: [] }), false)
  assert.equal(refreshableRoute(entry, profile, undefined), false)
  assert.equal(refreshableRoute({ ...entry, settingsNs: 'llm-deepseek' }, profile, { models: [] }), false)
  assert.equal(materializedList({ models: [] }), true)
  assert.equal(materializedList({ models: [], modelOverrides: { a: {} } }), false)
  assert.equal(materializedList({}), false)
})

test('the route identity pins provider, endpoint, protocol and declaration', () => {
  const entry = { provider: 'magpie', declared: true }
  const a = routeIdentity(entry, { baseURL: 'https://x', api: 'openai-completions' })
  assert.notEqual(routeIdentity(entry, { baseURL: 'https://y', api: 'openai-completions' }), a)
  assert.notEqual(routeIdentity(entry, { baseURL: 'https://x', api: 'anthropic-messages' }), a)
  assert.notEqual(routeIdentity({ ...entry, provider: 'other' }, { baseURL: 'https://x', api: 'openai-completions' }), a)
})

// --- round orchestration ---------------------------------------------------

function host({ user = {}, base = {}, discover, prefs = {}, providerSync = {}, revisionStart = 0, writableSettings = true, hasLoaded = true } = {}) {
  let revision = revisionStart
  let pi = { user: structuredClone(user), base: structuredClone(base) }
  const piValue = () => {
    const providers = { ...(pi.base.providers ?? {}) }
    for (const [id, overlay] of Object.entries(pi.user.providers ?? {})) {
      providers[id] = { ...(providers[id] ?? {}), ...overlay }
    }
    return { providers }
  }
  const mutations = []
  const listeners = new Map()
  const state = { bots: {}, prefs: { ...prefs }, providerSync: structuredClone(providerSync) }
  const saves = []
  const drops = []
  const lives = []
  const ctx = {
    on(name, listener) { listeners.set(name, listener); return () => listeners.delete(name) },
    effect(cleanup) { ctx.cleanups.push(cleanup) ; return () => {} },
    cleanups: [],
    get: name => ({
      settings: {
        writable: writableSettings,
        describe: () => [{ ns: 'llm-pi-ai', revision, value: piValue(), user: structuredClone(pi.user), base: structuredClone(pi.base) }],
        mutate: async (ns, ops, expected) => {
          if (expected !== revision) { const error = new Error('conflict'); error.code = 'SETTINGS_CONFLICT'; throw error }
          const next = structuredClone(pi.user)
          for (const op of ops) {
            const parent = op.path.slice(0, -1).reduce((value, key) => (value[key] ??= {}), next)
            if (op.op === 'set') parent[op.path.at(-1)] = op.value
            else delete parent[op.path.at(-1)]
          }
          pi = { ...pi, user: next }
          revision += 1
          mutations.push(ops)
        },
      },
    }[name]),
    llm: {
      listConfigurableProviders: () => Object.entries(piValue().providers).map(([id, profile]) => ({
        provider: id,
        displayName: profile.displayName ?? id,
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', id],
        declared: !(id in (base.providers ?? {})),
      })),
      discoverModels: discover ?? (async () => [{ id: 'relay-1' }]),
    },
  }
  const rt = {
    ctx,
    state,
    config: { modelRefresh: { discover: discover ?? (async () => [{ id: 'relay-1' }]), intervalMs: 3600_000, firstDelayMs: 3600_000 } },
    readOnly: () => undefined,
    hasLoaded: () => hasLoaded,
    teamWriteLease: () => undefined,
    assertTeamWriteLease: () => {},
    save: async options => { saves.push(options) },
    dropCatalog: () => drops.push(1),
    notifyLive: () => lives.push(1),
    warn: () => {},
  }
  install(rt)
  return { rt, state, mutations, saves, drops, lives, pi: () => pi }
}

const customRoute = { providers: { magpie: { baseURL: 'https://gw.example.com/v1', api: 'openai-completions', models: [{ id: 'a', contextWindow: 100 }] } } }

test('a first round builds the baseline without writing the model list', async () => {
  const { rt, state, mutations, pi } = host({
    user: customRoute,
    discover: async () => [{ id: 'a', contextWindow: 200 }, { id: 'b', contextWindow: 50 }],
  })
  await rt.modelRefreshRound()
  assert.deepEqual(mutations, [])
  assert.equal(pi().user.providers.magpie.models.length, 1)
  assert.deepEqual(state.providerSync.magpie.baseline, { a: { contextWindow: 200 }, b: { contextWindow: 50 } })
})

test('later rounds append new models and update capabilities, never touching exclusion', async () => {
  const sync = { magpie: { identity: routeIdentity({ provider: 'magpie', declared: true }, customRoute.providers.magpie), baseline: { a: { contextWindow: 100 } }, excluded: ['z'], added: [] } }
  const { rt, mutations, pi, state } = host({
    user: customRoute,
    providerSync: sync,
    discover: async () => [{ id: 'a', contextWindow: 200 }, { id: 'b' }, { id: 'z' }],
  })
  await rt.modelRefreshRound()
  assert.equal(mutations.length, 1)
  const models = pi().user.providers.magpie.models
  assert.deepEqual(models.map(model => model.id), ['a', 'b'])
  assert.equal(models[0].contextWindow, 200)
  assert.ok(state.providerSync.magpie.excluded.includes('z'))
})

test('an empty, failed or malformed answer never clears the stored list', async () => {
  for (const discover of [async () => [], async () => { throw new Error('offline') }, async () => null]) {
    const { rt, mutations, pi } = host({ user: customRoute, discover })
    await rt.modelRefreshRound()
    assert.deepEqual(mutations, [])
    assert.deepEqual(pi().user.providers.magpie.models, [{ id: 'a', contextWindow: 100 }])
  }
})

test('the switch off and a read-only or unloaded host skip the round entirely', async () => {
  for (const setup of [{ prefs: { autoRefreshModels: false } }, { writableSettings: false }, { hasLoaded: false }]) {
    const { rt, mutations } = host({ user: customRoute, ...setup })
    await rt.modelRefreshRound()
    assert.deepEqual(mutations, [])
  }
})

test('a manual save that lands mid-round wins over the in-flight discovery', async () => {
  let releaseDiscovery
  const discovery = new Promise(resolve => { releaseDiscovery = resolve })
  const user = structuredClone(customRoute)
  let revision = 0
  const pi = { user, base: {} }
  const mutations = []
  const state = { bots: {}, prefs: {}, providerSync: {} }
  const ctx = {
    on() {}, effect() { return () => {} },
    get: name => ({
      settings: {
        describe: () => [{ ns: 'llm-pi-ai', revision, value: { providers: { ...pi.user.providers } }, user: structuredClone(pi.user), base: {} }],
        mutate: async (ns, ops, expected) => {
          if (expected !== revision) { const error = new Error('conflict'); error.code = 'SETTINGS_CONFLICT'; throw error }
          const next = structuredClone(pi.user)
          for (const op of ops) {
            const parent = op.path.slice(0, -1).reduce((value, key) => (value[key] ??= {}), next)
            if (op.op === 'set') parent[op.path.at(-1)] = op.value
          }
          pi.user = next
          revision += 1
          mutations.push(ops)
        },
      },
    }[name]),
    llm: {
      listConfigurableProviders: () => [{ provider: 'magpie', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'magpie'], declared: true }],
      discoverModels: async () => discovery,
    },
  }
  const rt = {
    ctx, state,
    config: { modelRefresh: { discover: async () => discovery, intervalMs: 3600_000, firstDelayMs: 3600_000 } },
    readOnly: () => undefined, hasLoaded: () => true,
    teamWriteLease: () => undefined, assertTeamWriteLease: () => {},
    save: async () => {}, dropCatalog: () => {}, notifyLive: () => {}, warn: () => {},
  }
  install(rt)
  const round = rt.modelRefreshRound()
  // The manual save lands while the discovery is still in flight.
  pi.user = { providers: { magpie: { ...pi.user.providers.magpie, models: [{ id: 'a', contextWindow: 100, custom: true }] } } }
  revision += 1
  releaseDiscovery([{ id: 'a', contextWindow: 999 }, { id: 'b' }])
  await round
  // The round is dropped entirely: no background write over the user's save.
  assert.deepEqual(mutations, [])
  assert.deepEqual(pi.user.providers.magpie.models, [{ id: 'a', contextWindow: 100, custom: true }])
})

test('a user layer that only stores models still discovers with the effective profile route', async () => {
  const seen = []
  const { rt } = host({
    base: { providers: { anthropic: { displayName: 'Anthropic', baseURL: 'https://gw.example.com', api: 'anthropic-messages' } } },
    user: { providers: { anthropic: { models: [{ id: 'a' }] } } },
    discover: async request => { seen.push(request); return [{ id: 'a' }] },
  })
  await rt.modelRefreshRound()
  assert.equal(seen[0]?.provider, undefined)
  assert.equal(seen[0]?.baseURL, 'https://gw.example.com')
  assert.equal(seen[0]?.api, 'anthropic-messages')
})

test('a catalog route pointed at a custom endpoint is asked live, not from the bundled catalog', async () => {
  const seen = []
  const { rt } = host({
    user: { providers: { openrouter: { baseURL: 'https://gw.example.com/v1', api: 'openai-completions', models: [{ id: 'a' }] } } },
    base: { providers: { openrouter: { displayName: 'OpenRouter' } } },
    discover: async request => { seen.push(request); return [{ id: 'a' }] },
  })
  await rt.modelRefreshRound()
  assert.deepEqual(seen[0]?.provider, undefined)
  assert.equal(seen[0]?.baseURL, 'https://gw.example.com/v1')
})

test('an overridden route and a route without a materialized list are left alone', async () => {
  const seen = []
  const { rt, mutations } = host({
    user: {
      providers: {
        magpie: { baseURL: 'https://gw.example.com/v1', api: 'openai-completions', models: [{ id: 'a' }], modelOverrides: { a: { contextWindow: 5 } } },
        // A catalog route whose user layer stores only its key reference: nothing to merge.
        openrouter: { apiKeyEnv: 'OPENROUTER_API_KEY' },
      },
    },
    base: { providers: { openrouter: { displayName: 'OpenRouter', baseURL: 'https://openrouter.ai/api/v1', api: 'openai-completions' } } },
    discover: async request => { seen.push(request); return [{ id: 'a' }] },
  })
  await rt.modelRefreshRound()
  assert.deepEqual(seen, [])
  assert.deepEqual(mutations, [])
})

test('a subscription plan route is never listed by the background refresh', async () => {
  const seen = []
  const { rt, mutations, state } = host({
    user: {
      providers: {
        'openai-chatgpt': { displayName: 'ChatGPT Plan', api: 'openai-responses', baseURL: 'http://127.0.0.1:51234/v1', apiKeyEnv: 'OPENAI_CHATGPT_API_KEY', models: [{ id: 'gpt-5' }] },
        'xai-plan': { displayName: 'SpaceXSI Plan', api: 'openai-responses', baseURL: 'http://127.0.0.1:51235/v1', apiKeyEnv: 'XAI_PLAN_API_KEY', models: [{ id: 'grok-4.3' }] },
      },
    },
    discover: async request => { seen.push(request); return [{ id: 'grok-2-image-1212' }] },
  })
  await rt.modelRefreshRound()
  assert.deepEqual(seen, [], 'the local plan relays are never asked')
  assert.deepEqual(mutations, [])
  assert.deepEqual(state.providerSync, {})
  // The eligibility rule itself, without a host around it.
  const plan = { provider: 'openai-chatgpt', settingsNs: 'llm-pi-ai', declared: true }
  assert.equal(refreshableRoute(plan, { baseURL: 'http://127.0.0.1:51234/v1', api: 'openai-responses' }, { models: [] }), false)
  assert.equal(refreshableRoute({ ...plan, provider: 'xai-plan' }, { baseURL: 'http://127.0.0.1:51235/v1', api: 'openai-responses' }, { models: [] }), false)
})

test('a model dropped by hand before the first round stays out once the gateway serves it', async () => {
  let served = [{ id: 'a' }, { id: 'b' }]
  const { rt, state, mutations, pi } = host({
    user: { providers: { magpie: { baseURL: 'https://gw.example.com/v1', api: 'openai-completions', models: [{ id: 'a' }, { id: 'b' }] } } },
    discover: async () => served,
  })
  // The user adds the route and drops c by hand before any round has run.
  rt.modelSyncRecordManual('magpie', ['a', 'b'], ['a', 'b', 'c'])
  assert.deepEqual(state.providerSync.magpie.excluded, ['c'])
  await rt.modelRefreshRound()
  assert.deepEqual(mutations, [], 'the first round only builds the baseline')
  assert.deepEqual(state.providerSync.magpie.excluded, ['c'], 'the first round keeps the hand removal')
  served = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
  await rt.modelRefreshRound()
  assert.deepEqual(pi().user.providers.magpie.models.map(model => model.id), ['a', 'b'])
})

test('a manual exclusion persists on a writable host and survives the adopt wipe', async () => {
  const sync = { magpie: { identity: 'x', baseline: { a: {}, b: {} }, excluded: [], added: [] } }
  const { rt, state, saves } = host({ user: customRoute, providerSync: sync })
  const before = saves.length
  rt.modelSyncRecordManual('magpie', ['a'])
  assert.deepEqual(state.providerSync.magpie.excluded, ['b'])
  // The exclusion must reach the team file on its own: the settings save of the manual
  // edit does not carry the sync record, and a restart without it would readmit `b`.
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(saves.length > before, 'the manual record change is persisted')
  // An unchanged repeat is a no-op without another save.
  const counted = saves.length
  rt.modelSyncRecordManual('magpie', ['a'])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(saves.length, counted)
  // Invalidating a route that has a record drops it and persists the change.
  rt.modelSyncInvalidate('magpie')
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(saves.length > counted, 'the invalidation is persisted')
  assert.equal(state.providerSync.magpie, undefined)
  // A provider with no record at all writes nothing.
  const settled = saves.length
  rt.modelSyncInvalidate('never-configured')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(saves.length, settled)
})

test('no model of any Bot is ever written by a round', async () => {
  const { rt, state } = host({
    user: customRoute,
    providerSync: { magpie: { identity: routeIdentity({ provider: 'magpie', declared: true }, customRoute.providers.magpie), baseline: { a: { contextWindow: 100 } }, excluded: [], added: [] } },
    discover: async () => [{ id: 'a', contextWindow: 200 }, { id: 'b' }],
  })
  state.bots = { one: { id: 'one', model: 'magpie/a' }, two: { id: 'two', model: 'magpie/b' } }
  const before = structuredClone(state.bots)
  await rt.modelRefreshRound()
  assert.deepEqual(state.bots, before)
  assert.equal(state.prefs.defaultBotModel, undefined)
})

test('a round survives the store adopt wiping the install-time providerSync key', async () => {
  const { rt, state } = host({
    user: customRoute,
    discover: async () => [{ id: 'a', contextWindow: 200 }],
  })
  // The real store's adopt() deletes every key of the state object and rebuilds it
  // from its captured EMPTY shape plus the file: a state.json written before this
  // feature existed carries no providerSync, so the key is simply gone afterwards.
  for (const key of Object.keys(state)) if (key !== 'prefs' && key !== 'bots') delete state[key]
  delete state.providerSync
  const warnings = []
  rt.warn = (...args) => warnings.push(args.join(' '))
  await rt.modelRefreshRound()
  assert.equal(state.providerSync.magpie?.baseline?.a?.contextWindow, 200)
  assert.deepEqual(warnings.filter(line => line.includes('TypeError')), [])
})

test('discovered baseline and appended models match cleanModel name normalization (omit name === id and cap at 120 chars)', async () => {
  const longName = 'N'.repeat(160)
  const route = { providers: { magpie: { baseURL: 'https://gw.example.com/v1', api: 'openai-completions', models: [{ id: 'gpt-5' }] } } }
  let listing = [{ id: 'gpt-5', name: 'gpt-5' }]
  const { rt, state, pi } = host({
    user: route,
    discover: async () => listing,
  })
  // First sync: gateway echoes name === id, so baseline omits name (matching cleanModel).
  await rt.modelRefreshRound()
  assert.equal(Object.hasOwn(state.providerSync.magpie.baseline['gpt-5'], 'name'), false)

  // Next round: gateway updates gpt-5 display name and adds two new models (one with name === id, one >120 chars).
  listing = [
    { id: 'gpt-5', name: 'GPT-5' },
    { id: 'echo-id', name: 'echo-id' },
    { id: 'long-name', name: longName },
  ]
  await rt.modelRefreshRound()
  const models = pi().user.providers.magpie.models
  assert.deepEqual(models, [
    { id: 'gpt-5', name: 'GPT-5' },
    { id: 'echo-id' },
    { id: 'long-name', name: 'N'.repeat(120) },
  ])
})

test('firstSync and rotating discovery rounds cap baseline to MAX_SYNC_MODELS and leave uncapped tail models eligible', () => {
  const many = Array.from({ length: 800 }, (_, i) => [`m${i}`, { contextWindow: 100 }])
  const first = mergeDiscovered(
    stored(['m0', { contextWindow: 100 }]),
    remote(...many),
    undefined,
    { firstSync: true },
  )
  assert.equal(first.models, undefined)
  assert.equal(Object.keys(first.baseline).length, 500, 'firstSync baseline must be capped to MAX_SYNC_MODELS')
  assert.equal(first.baseline.m0 !== undefined, true)
  assert.equal(first.baseline.m600, undefined, 'tail models past MAX_SYNC_MODELS must not be baselined')

  // Later round where m600 moves into the gateway listing: because it was never baselined, it appends cleanly.
  const next = mergeDiscovered(
    stored(['m0', { contextWindow: 100 }]),
    remote(['m0', { contextWindow: 100 }], ['m600', { contextWindow: 200 }]),
    { identity: 'x', baseline: first.baseline, excluded: [], added: [] },
  )
  assert.deepEqual(next.models.map(m => m.id), ['m0', 'm600'])
  assert.ok(Object.keys(next.baseline).length <= 500, 'subsequent rounds must keep baseline bounded to MAX_SYNC_MODELS')
})

test('mergeDiscovered honors contextWindowFor for maxTokens safety checks', () => {
  const record = { identity: 'x', baseline: { 'claude-x': {} }, excluded: [], added: [] }
  // Catalog model has 200k window even though synthetic defaultContextWindow is 1M:
  // maxTokens=180_000 is unsafe for 200k (fits 1M) and must be rejected.
  const merged = mergeDiscovered(
    stored(['claude-x']),
    remote(['claude-x', { maxTokens: 180_000 }]),
    record,
    { defaultContextWindow: 1_000_000, contextWindowFor: id => (id === 'claude-x' ? 200_000 : 1_000_000) },
  )
  assert.equal(merged.models, undefined, 'unsafe maxTokens for catalog window must not be written')
  assert.equal(merged.baseline['claude-x'].maxTokens, undefined)
})

test('failed sync record persistence stays dirty and retries on the next round instead of short-circuiting on sameValue', async () => {
  let failSave = true
  let saveAttempts = 0
  const { rt, state } = host({
    user: customRoute,
    discover: async () => [{ id: 'a', contextWindow: 200 }],
  })
  rt.save = async () => {
    saveAttempts += 1
    if (failSave) throw Object.assign(new Error('lock lost'), { code: 'ELOCKLOST' })
  }
  await rt.modelRefreshRound()
  assert.equal(saveAttempts, 1)
  assert.equal(state.providerSync.magpie.baseline.a.contextWindow, 200)

  // Next round computes the exact same record, but because the previous save failed it must retry saving.
  failSave = false
  await rt.modelRefreshRound()
  assert.equal(saveAttempts, 2, 'dirty sync record must retry rt.save instead of skipping via sameValue')

  // Once saved cleanly, an identical third round does not re-save.
  await rt.modelRefreshRound()
  assert.equal(saveAttempts, 2)

  // Manual exclusion whose save fails also retries on the next round.
  failSave = true
  rt.modelSyncRecordManual('magpie', [], ['a'])
  await new Promise(resolve => setImmediate(resolve))
  const afterFailedManual = saveAttempts
  assert.ok(afterFailedManual >= 3)
  failSave = false
  await rt.modelRefreshRound()
  assert.ok(saveAttempts > afterFailedManual, 'failed manual save must retry once host can save')
})

test('unchanged 501-model listing with a saved model past rank 500 does not append on subsequent passes', () => {
  const listing = Array.from({ length: 501 }, (_, i) => [`model-${i}`, { contextWindow: 100 }])
  const saved = stored(['model-0', { contextWindow: 100 }], ['model-500', { contextWindow: 100 }])
  const first = mergeDiscovered(saved, remote(...listing), undefined, { firstSync: true })
  assert.equal(first.models, undefined)
  assert.equal(Object.keys(first.baseline).length, 500)
  assert.notEqual(first.baseline['model-500'], undefined)

  // Identical second and third passes must not append model-499 (or anything else).
  const second = mergeDiscovered(saved, remote(...listing), { identity: 'x', baseline: first.baseline, excluded: [], added: [] })
  assert.equal(second.models, undefined, 'unchanged listing must not append models when a saved model ranks past 500')
  assert.equal(Object.keys(second.baseline).length, 500)

  const third = mergeDiscovered(saved, remote(...listing), { identity: 'x', baseline: second.baseline, excluded: [], added: [] })
  assert.equal(third.models, undefined)

  // Adding a genuinely new model at the head appends only that model, and a follow-up identical pass stays quiet.
  const withNew = [['brand-new', { contextWindow: 200 }], ...listing]
  const fourth = mergeDiscovered(saved, remote(...withNew), { identity: 'x', baseline: third.baseline, excluded: [], added: [] })
  assert.deepEqual(fourth.models.map(m => m.id), ['model-0', 'model-500', 'brand-new'])
  assert.equal(Object.keys(fourth.baseline).length, 500)

  const fifth = mergeDiscovered(fourth.models, remote(...withNew), { identity: 'x', baseline: fourth.baseline, excluded: [], added: fourth.added })
  assert.equal(fifth.models, undefined, 'identical listing after genuine append must stay quiet')
})

test('retiring a saved model at rank 500 does not block a replacement arrival at rank 500 and preserves capability sync if it returns', () => {
  const initialListing = Array.from({ length: 500 }, (_, i) => [`m-${i}`, { contextWindow: 100 }])
  const saved = stored(['m-0', { contextWindow: 100 }], ['m-499', { contextWindow: 100, name: 'Custom 499' }])
  const first = mergeDiscovered(saved, remote(...initialListing), undefined, { firstSync: true })
  assert.equal(first.models, undefined)
  assert.equal(Object.keys(first.baseline).length, 500)
  assert.deepEqual(first.savedBaseline['m-499'], { contextWindow: 100 })

  // Gateway replaces m-499 at rank 500 with m-500-replacement: the retired saved id
  // must not reserve a discovery slot or evict live candidates from the baseline, yet
  // its last synced values remain in savedBaseline for when it returns.
  const replacedListing = [...initialListing.slice(0, 499), ['m-500-replacement', { contextWindow: 200 }]]
  const second = mergeDiscovered(
    saved,
    remote(...replacedListing),
    { identity: 'x', baseline: first.baseline, savedBaseline: first.savedBaseline, excluded: [], added: [] },
  )
  assert.deepEqual(second.models.map(m => m.id), ['m-0', 'm-499', 'm-500-replacement'])
  assert.equal(Object.keys(second.baseline).length, 500)
  assert.notEqual(second.baseline['m-500-replacement'], undefined)
  assert.notEqual(second.baseline['m-498'], undefined, 'live candidate must take priority over absent retired saved id in baseline')
  assert.equal(second.baseline['m-499'], undefined)
  assert.deepEqual(second.savedBaseline['m-499'], { contextWindow: 100 }, 'absent saved model keeps its synced capability history')

  // Subsequent identical refresh stays quiet (no re-appends of m-498 or duplicates).
  const third = mergeDiscovered(
    second.models,
    remote(...replacedListing),
    { identity: 'x', baseline: second.baseline, savedBaseline: second.savedBaseline, excluded: [], added: second.added },
  )
  assert.equal(third.models, undefined, 'follow-up identical listing after rank-500 replacement must stay quiet')

  // When m-499 returns with a changed capability, untouched synced fields update while user edits stay intact.
  const returnedListing = [...initialListing.slice(0, 498), ['m-500-replacement', { contextWindow: 200 }], ['m-499', { contextWindow: 32_000, name: 'Upstream 499' }]]
  const returned = mergeDiscovered(
    second.models,
    remote(...returnedListing),
    { identity: 'x', baseline: third.baseline, savedBaseline: third.savedBaseline, excluded: [], added: third.added },
  )
  const returningModel = returned.models.find(m => m.id === 'm-499')
  assert.equal(returningModel.contextWindow, 32_000, 'returning saved model must receive updated synced capability')
  assert.equal(returningModel.name, 'Custom 499', 'user-customized name must remain intact when model returns')

  // When capacity permits (<500 live models), absent saved models remain in baseline ahead of stale keys.
  const smallerListing = Array.from({ length: 499 }, (_, i) => [`m-${i}`, { contextWindow: 100 }])
  const withStaleKey = { ...first.baseline, 'stale-extra-1': { contextWindow: 50 }, 'stale-extra-2': { contextWindow: 50 } }
  const retained = mergeDiscovered(saved, remote(...smallerListing), { identity: 'x', baseline: withStaleKey, savedBaseline: first.savedBaseline, excluded: [], added: [] })
  assert.equal(retained.models, undefined)
  assert.equal(Object.keys(retained.baseline).length, 500)
  assert.notEqual(retained.baseline['m-499'], undefined, 'absent saved model is retained in baseline when space permits')
  assert.equal(retained.baseline['stale-extra-1'], undefined)
})

test('deleting a model and later bare-re-adding it clears stale baseline so gateway capabilities sync again', () => {
  const first = mergeDiscovered(
    stored(['a', { contextWindow: 100 }], ['b', { contextWindow: 128_000 }]),
    remote(['a', { contextWindow: 100 }], ['b', { contextWindow: 128_000 }]),
    undefined,
    { firstSync: true },
  )
  const afterDelete = recordManualModels(
    { identity: 'x', baseline: first.baseline, savedBaseline: first.savedBaseline, excluded: [], added: [] },
    ['a'],
    ['a', 'b'],
  )
  assert.ok(afterDelete.excluded.includes('b'))
  assert.equal(afterDelete.baseline.b, undefined)
  assert.equal(afterDelete.savedBaseline.b, undefined)

  // User later bare-re-adds `{ id: 'b' }` without an explicit contextWindow.
  const afterReAdd = recordManualModels(afterDelete, ['a', 'b'], ['a'])
  assert.equal(afterReAdd.excluded.includes('b'), false)
  const synced = mergeDiscovered(
    stored(['a', { contextWindow: 100 }], ['b']),
    remote(['a', { contextWindow: 100 }], ['b', { contextWindow: 256_000 }]),
    afterReAdd,
  )
  assert.equal(synced.models.find(m => m.id === 'b')?.contextWindow, 256_000, 'bare re-added model must receive gateway capabilities')
})

test('firstSync sanitizes invalid maxTokens in baseline so later valid gateway maxTokens still syncs', () => {
  const first = mergeDiscovered(
    stored(['a', { contextWindow: 128_000 }]),
    remote(['a', { contextWindow: 128_000, maxTokens: 128_000 }]),
    undefined,
    { firstSync: true },
  )
  assert.equal(first.baseline.a.maxTokens, undefined)
  assert.equal(first.savedBaseline.a.maxTokens, undefined)

  const second = mergeDiscovered(
    stored(['a', { contextWindow: 128_000 }]),
    remote(['a', { contextWindow: 128_000, maxTokens: 16_384 }]),
    { identity: 'x', baseline: first.baseline, savedBaseline: first.savedBaseline, excluded: [], added: [] },
  )
  assert.equal(second.models.find(m => m.id === 'a')?.maxTokens, 16_384)
})

test('firstSync validates stored model maxTokens against inherited context window rather than advertised window', () => {
  // Stored model has no explicit contextWindow (inherits 1,000,000) and maxTokens: 64,000.
  // Gateway advertises a smaller 128,000 contextWindow with the same 64,000 maxTokens
  // (which does not fit 128,000 under compaction headroom, but DOES fit inherited 1,000,000).
  const first = mergeDiscovered(
    stored(['a', { maxTokens: 64_000 }]),
    remote(['a', { contextWindow: 128_000, maxTokens: 64_000 }]),
    undefined,
    { firstSync: true, defaultContextWindow: 1_000_000 },
  )
  assert.equal(first.baseline.a.maxTokens, 64_000)
  assert.equal(first.savedBaseline.a.maxTokens, 64_000)

  // Later gateway update lowers maxTokens to 16,000; because firstSync kept 64,000 in the
  // baseline, it is not misclassified as a local customization and updates cleanly.
  const second = mergeDiscovered(
    stored(['a', { maxTokens: 64_000 }]),
    remote(['a', { contextWindow: 128_000, maxTokens: 16_000 }]),
    { identity: 'x', baseline: first.baseline, savedBaseline: first.savedBaseline, excluded: [], added: [] },
    { defaultContextWindow: 1_000_000 },
  )
  assert.equal(second.models.find(m => m.id === 'a')?.maxTokens, 16_000)
})

test('recordManualModels with previousIds keeps untouched baseline candidates out of excluded', () => {
  const first = mergeDiscovered(
    stored(['a', { contextWindow: 100 }]),
    remote(['a', { contextWindow: 100 }], ['cand-1', { contextWindow: 200 }], ['cand-2', { contextWindow: 300 }]),
    undefined,
    { firstSync: true },
  )
  const edited = recordManualModels(
    { identity: 'x', baseline: first.baseline, savedBaseline: first.savedBaseline, excluded: [], added: [] },
    ['a'],
    ['a'],
  )
  assert.deepEqual(edited.excluded, [])
  assert.ok(Object.hasOwn(edited.baseline, 'cand-1'))
  assert.ok(Object.hasOwn(edited.baseline, 'cand-2'))
})

test('refreshOne skips writing stale sync record if credentials are invalidated while settings.mutate is in flight', async () => {
  let currentKey = 'key-a'
  let releaseMutate
  const mutateGate = new Promise(resolve => { releaseMutate = resolve })
  const route = { providers: { magpie: { baseURL: 'https://gw.example.com/v1', api: 'openai-completions', apiKeyEnv: 'MAGPIE_API_KEY', models: [{ id: 'a', contextWindow: 100 }] } } }
  let revision = 0
  let pi = { user: structuredClone(route), base: {} }
  const state = { bots: {}, prefs: {}, providerSync: {} }
  const ctx = {
    on() { return () => {} },
    effect() { return () => {} },
    get: name => ({
      credentials: { resolve: async () => currentKey },
      settings: {
        writable: true,
        describe: () => [{ ns: 'llm-pi-ai', revision, value: { providers: structuredClone(pi.user.providers) }, user: structuredClone(pi.user), base: {} }],
        mutate: async (ns, ops, expected) => {
          assert.equal(expected, revision)
          await mutateGate
          const next = structuredClone(pi.user)
          for (const op of ops) {
            const parent = op.path.slice(0, -1).reduce((value, key) => (value[key] ??= {}), next)
            if (op.op === 'set') parent[op.path.at(-1)] = op.value
          }
          pi = { ...pi, user: next }
          revision += 1
        },
      },
    }[name]),
    llm: {
      listConfigurableProviders: () => [{ provider: 'magpie', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'magpie'], declared: true }],
      discoverModels: async () => [{ id: 'a', contextWindow: 200 }],
    },
  }
  const rt = {
    ctx,
    state,
    config: { modelRefresh: { discover: async () => [{ id: 'a', contextWindow: 200 }], intervalMs: 3600_000, firstDelayMs: 3600_000 } },
    readOnly: () => undefined,
    hasLoaded: () => true,
    teamWriteLease: () => undefined,
    assertTeamWriteLease: () => {},
    save: async () => {},
    dropCatalog: () => {},
    notifyLive: () => {},
    warn: () => {},
  }
  install(rt)
  // Seed matching identity for key-a so refreshOne reaches settings.mutate.
  const identityA = routeIdentity(
    { provider: 'magpie', declared: true },
    route.providers.magpie,
    undefined,
    (await import('node:crypto')).createHash('sha256').update('key-a').digest('hex'),
  )
  state.providerSync.magpie = { identity: identityA, baseline: { a: { contextWindow: 100 } }, savedBaseline: { a: { contextWindow: 100 } }, excluded: [], added: [] }

  const round = rt.modelRefreshRound()
  await new Promise(resolve => setTimeout(resolve, 20))
  // Key rotates to key-b while settings.mutate is suspended (revision unchanged).
  currentKey = 'key-b'
  rt.modelSyncInvalidate('magpie')
  assert.equal(state.providerSync.magpie, undefined)
  releaseMutate()
  await round

  assert.equal(state.providerSync.magpie, undefined, 'stale key-a sync record must not overwrite concurrent key invalidation')
})
