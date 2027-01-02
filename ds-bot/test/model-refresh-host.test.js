import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createRuntime } from '../index.js'
import { routeIdentity } from '../src/host/model-refresh.js'
import { fakeContext } from './fake-ctx.js'

// The full plugin host: a temp team file, the real store/channel/models modules, and a
// fake settings section for one custom gateway. A refresh round must only move that
// section's model list; every Bot, its effort, the default models and `modelOverrides`
// stay byte-identical, and the changed list must reach an open window through the
// ordinary state pull (modelsKey).

const customModels = [{ id: 'a', contextWindow: 100 }]

function teamState() {
  return {
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    prefs: { defaultBotModel: 'magpie/a', approvalModel: 'magpie/a' },
    bots: {
      b1: { id: 'b1', sessionId: 'b1', name: 'Writer', role: 'Writer', instructions: '', createdAt: 1, model: 'magpie/a', effort: 'high', appliedModel: 'magpie/a' },
      b2: { id: 'b2', sessionId: 'b2', name: 'Coder', role: 'Engineer', instructions: '', createdAt: 2, model: 'magpie/a' },
      b3: { id: 'b3', sessionId: 'b3', name: 'Blank', role: 'Helper', instructions: '', createdAt: 3 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }
}

function fakeSettings({ user, base = {}, onMutate = undefined }) {
  let revision = 0
  let pi = { user: structuredClone(user), base: structuredClone(base) }
  const mutations = []
  const settings = {
    writable: true,
    mutations,
    revision: () => revision,
    value: () => pi,
    describe: () => [
      { ns: 'llm-pi-ai', revision, value: { providers: { ...pi.base.providers, ...pi.user.providers } }, user: structuredClone(pi.user), base: structuredClone(pi.base) },
      { ns: 'llm-deepseek', revision: 0, value: {}, user: {}, base: {} },
    ],
    mutate: async (ns, ops, expected) => {
      if (onMutate !== undefined) onMutate(ns, ops, expected)
      if (expected !== revision) throw Object.assign(new Error('settings conflict'), { code: 'SETTINGS_CONFLICT' })
      const next = structuredClone(pi.user)
      for (const op of ops) {
        const parent = op.path.slice(0, -1).reduce((value, key) => (value[key] ??= {}), next)
        if (op.op === 'set') parent[op.path.at(-1)] = op.value
        else delete parent[op.path.at(-1)]
      }
      pi = { ...pi, user: next }
      revision += 1
      mutations.push({ ns, ops })
    },
  }
  return settings
}

const fakeCredentials = {
  async describe(ref) { return { configured: false, writable: true, ref } },
  async set() {},
  async unset() {},
  async resolve() { return undefined },
}

async function startHost(t, { user, base = {}, discover, state = teamState(), settingsExtra = undefined, configurable = undefined, credentials = undefined, installedCatalog = undefined } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-model-refresh-host-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  const root = new Context()
  t.after(async () => {
    await root.fiber.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  const settings = fakeSettings({ user, base, onMutate: settingsExtra })
  root.provide('settings', settings)
  root.provide('credentials', credentials ?? fakeCredentials)
  const fake = fakeContext()
  root.provide('events', fake.events)
  root.provide('tools', fake.tools)
  root.provide('systemPrompt', fake.systemPrompt)
  root.provide('connection', fake.connection)
  const discovered = []
  root.provide('llm', {
    listProviders: () => [{ id: 'magpie', name: 'Magpie' }, { id: 'deepseek-official', name: 'DeepSeek' }],
    listModels: async provider => {
      if (provider === 'deepseek-official') return [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }]
      const models = settings.value().user.providers?.[provider]?.models ?? settings.value().user.providers.magpie?.models ?? []
      return models.map(model => ({ ...model, inputModalities: model.input }))
    },
    listConfigurableProviders: () => configurable ?? [
      { provider: 'deepseek-official', displayName: 'DeepSeek', settingsNs: 'llm-deepseek', settingsPath: [] },
      { provider: 'magpie', displayName: 'Magpie', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'magpie'], declared: true },
    ],
    discoverModels: async (ns, request) => {
      if (installedCatalog && request?.provider && !request?.baseURL && installedCatalog[request.provider]) {
        return installedCatalog[request.provider]
      }
      discovered.push({ ns, request })
      return discover(request)
    },
    resolveModelInfo: async () => ({}),
  })
  root.provide('workspaceRegistry', { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {} })
  root.provide('sessionController', {
    create: async () => ({ sessionId: 's1' }),
    resolveAgent: async id => ({ agent: { session: { id, seq: 1 }, followup() {}, status: 'idle' } }),
    selectModel: async () => {},
    prompt: async () => {},
    page: async () => ({ records: [], hasMore: false }),
  })
  root.provide('sessionTitle', { rename: async () => {} })
  root.provide('sessions', { flush: async () => {} })
  let rt
  await root.plugin((sub) => { rt = createRuntime(sub, { home, coldCatalogRefreshDebounceMs: 0, modelRefresh: { firstDelayMs: 60 * 60 * 1000, intervalMs: 60 * 60 * 1000 } }) })
  // Settle the host first: the providers module backfills route compat and models.js
  // finishes initial appliedModel resolution on load, which is not a refresh write.
  const boot = await rt.channelCall('state', {})
  assert.equal(boot.ok, true, JSON.stringify(boot))
  await rt.syncModels?.()
  await new Promise(resolve => setImmediate(resolve))
  discovered.length = 0
  settings.mutations.length = 0
  return { root, rt, home, settings, discovered }
}

// Records every assignment on the live Bot objects, so a write that is undone before the
// round returns is caught too. Each Bot object and the map holding them are proxied; the
// test proves the trap fires before trusting an empty log.
function watchBots(bots) {
  const writes = []
  const wrap = (target, path) => new Proxy(target, {
    set(object, key, value) { writes.push([...path, String(key)]); object[key] = value; return true },
    deleteProperty(object, key) { writes.push([...path, String(key), 'delete']); delete object[key]; return true },
  })
  const map = {}
  for (const [id, bot] of Object.entries(bots)) map[id] = wrap(bot, ['bots', id])
  return { writes, map: wrap(map, ['bots']) }
}

const rows = (...models) => models.map(model => (typeof model === 'string' ? { id: model } : model))

test('a refresh moves only the gateway model list; every Bot, default and override stays identical', async t => {
  const overrides = { providers: { magpie: { modelOverrides: { a: { contextWindow: 777 } } } } }
  const { rt, settings } = await startHost(t, {
    user: { providers: { magpie: { baseURL: 'https://gw.example.com/v1', api: 'openai-completions', models: customModels, ...overrides.providers.magpie } } },
    discover: async () => rows('a'),
  })
  // modelOverrides makes the route ineligible, so no round may touch it at all.
  const before = JSON.stringify(settings.value().user)
  await rt.modelRefreshRound()
  assert.equal(JSON.stringify(settings.value().user), before)
  assert.deepEqual(settings.mutations, [])
})

// The fields a refresh must never touch. `appliedModel` is the catalog's own runtime
// resolution of a Bot's model (models.js maintains it), not a configured model, so it is
// deliberately not part of the protected snapshot.
const protectedBots = bots => Object.values(bots)
  .map(bot => ({ id: bot.id, model: bot.model, effort: bot.effort }))
  .sort((left, right) => String(left.id).localeCompare(String(right.id)))
const protectedPrefs = prefs => ({ defaultBotModel: prefs.defaultBotModel, approvalModel: prefs.approvalModel })

test('the round writes only providers.<id>.models and the state pull carries the change to windows', async t => {
  const { rt, settings, home, discovered } = await startHost(t, {
    user: { providers: { magpie: { baseURL: 'https://gw.example.com/v1', api: 'openai-completions', models: customModels } } },
    discover: async () => rows({ id: 'a', contextWindow: 100 }),
  })
  const first = await rt.channelCall('state', {})
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.deepEqual(first.value.models.map(entry => entry.ref), ['magpie/a', 'deepseek-official/deepseek-flash'])
  const known = { since: first.value.revision, models: first.value.modelsKey }
  const botsBefore = protectedBots(rt.state.bots)
  const prefsBefore = protectedPrefs(rt.state.prefs)
  const watched = watchBots(rt.state.bots)
  rt.state.bots = watched.map
  // Self-check the watcher: a same-value write must be seen before an empty log is trusted.
  const probe = rt.state.bots.b1.model
  rt.state.bots.b1.model = probe
  assert.deepEqual(watched.writes, [['bots', 'b1', 'model']], 'the Bot write watcher is live')
  watched.writes.length = 0

  // Round 1 only builds the baseline; round 2 changes a capability and appends a model.
  await rt.modelRefreshRound()
  assert.deepEqual(settings.mutations, [])
  rt.config.modelRefresh.discover = async () => rows({ id: 'a', contextWindow: 200 }, { id: 'b', contextWindow: 50000 })
  await rt.modelRefreshRound()

  assert.equal(settings.mutations.length, 1)
  assert.equal(settings.mutations[0].ns, 'llm-pi-ai')
  assert.deepEqual(settings.mutations[0].ops, [{ op: 'set', path: ['providers', 'magpie', 'models'], value: [{ id: 'a', contextWindow: 200 }, { id: 'b', contextWindow: 50000 }] }])
  assert.equal(rt.modelSyncVersion, 1, 'a successful write marks the models key')

  // Nothing outside the model list changed — including no transient Bot write.
  assert.deepEqual(watched.writes, [])
  assert.deepEqual(protectedBots(rt.state.bots), botsBefore)
  assert.deepEqual(protectedPrefs(rt.state.prefs), prefsBefore)
  assert.equal(rt.state.prefs.defaultBotModel, 'magpie/a')
  assert.equal(rt.state.bots.b1.model, 'magpie/a')
  assert.equal(rt.state.bots.b1.effort, 'high')

  // An open window that knew the old revision and key gets the new list, not "unchanged".
  const next = await rt.channelCall('state', known)
  assert.equal(next.ok, true)
  assert.equal(next.value.unchanged, undefined, 'a changed modelsKey must not answer unchanged')
  assert.notEqual(next.value.modelsKey, known.models)
  assert.ok(next.value.models.some(entry => entry.ref === 'magpie/b'), 'the appended model reaches the state view')
  assert.deepEqual(protectedBots(next.value.bots), botsBefore, 'the same state pull leaves the Bots identical')

  // The sync record is persisted in the team file, and no Bot field is in it.
  const saved = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(saved.providerSync.magpie.baseline.b.contextWindow, 50000)
  assert.deepEqual(protectedBots(saved.bots), botsBefore)
  assert.equal(discovered.length, 1, 'the fake llm discovery was used through the module')
})

test('the switch writes the preference, gates the round, and a late answer is dropped', async t => {
  const { rt, settings, discovered } = await startHost(t, {
    user: { providers: { magpie: { baseURL: 'https://gw.example.com/v1', api: 'openai-completions', models: customModels } } },
    discover: async () => rows('a'),
  })
  const off = await rt.channelCall('set-prefs', { autoRefreshModels: false })
  assert.equal(off.ok, true, JSON.stringify(off))
  assert.equal(rt.state.prefs.autoRefreshModels, false)
  assert.equal(rt.modelRefreshEnabled(), false)
  const before = settings.mutations.length
  await rt.modelRefreshRound()
  assert.equal(settings.mutations.length, before)
  assert.equal(discovered.length, 0, 'a disabled round never asks the gateway')

  const on = await rt.channelCall('set-prefs', { autoRefreshModels: true })
  assert.equal(on.ok, true, JSON.stringify(on))
  assert.equal('autoRefreshModels' in rt.state.prefs, false, 'on is the default and is not stored')
  await rt.modelRefreshRound()
  assert.equal(discovered.length, 1)

  const bad = await rt.channelCall('set-prefs', { autoRefreshModels: 'sometimes' })
  assert.equal(bad.ok, false)
})

test('an in-flight round is dropped when the user turns the switch off', async t => {
  const pending = Promise.withResolvers()
  const { rt, settings } = await startHost(t, {
    user: { providers: { magpie: { baseURL: 'https://gw.example.com/v1', api: 'openai-completions', models: customModels } } },
    discover: async () => pending.promise,
  })
  // A route that already has a baseline: a late answer would otherwise be written.
  rt.state.providerSync = {
    magpie: {
      identity: routeIdentity({ provider: 'magpie', declared: true }, { baseURL: 'https://gw.example.com/v1', api: 'openai-completions' }),
      baseline: { a: { contextWindow: 100 } }, excluded: [], added: [],
    },
  }
  const record = structuredClone(rt.state.providerSync)
  const round = rt.modelRefreshRound()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(settings.mutations.length, 0)
  rt.state.prefs.autoRefreshModels = false
  pending.resolve(rows({ id: 'a', contextWindow: 999 }, 'b'))
  await round
  assert.equal(settings.mutations.length, 0, 'the late answer was dropped')
  assert.deepEqual(rt.state.providerSync, record, 'and nothing was recorded for it')
  assert.deepEqual(settings.value().user.providers.magpie.models, customModels)
})

test('a model dropped by hand before the first round is not readmitted later', async t => {
  const { rt, settings } = await startHost(t, {
    user: { providers: { magpie: { baseURL: 'https://gw.example.com/v1', api: 'openai-completions', models: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] } } },
    discover: async () => rows('a', 'b'),
  })
  // The user drops c by hand before any round has run: no record exists yet.
  await rt.saveProviderModels({ provider: 'magpie', models: [{ id: 'a' }, { id: 'b' }] })
  assert.deepEqual(rt.state.providerSync.magpie.excluded, ['c'])
  await rt.modelRefreshRound()
  assert.deepEqual(rt.state.providerSync.magpie.excluded, ['c'], 'the first round keeps the hand removal')
  rt.config.modelRefresh.discover = async () => rows('a', 'b', 'c')
  await rt.modelRefreshRound()
  assert.deepEqual(settings.value().user.providers.magpie.models.map(model => model.id), ['a', 'b'])
})

test('a settings write the host refuses leaves the sync record alone', async t => {
  const { rt } = await startHost(t, {
    user: { providers: { magpie: { baseURL: 'https://gw.example.com/v1', api: 'openai-completions', models: [{ id: 'a' }, { id: 'b' }] } } },
    discover: async () => rows('a', 'b'),
    settingsExtra: (ns, ops) => {
      if (ops.some(op => op.path?.at(-1) === 'baseURL')) throw Object.assign(new Error('settings conflict'), { code: 'SETTINGS_CONFLICT' })
    },
  })
  await rt.modelRefreshRound()
  const record = structuredClone(rt.state.providerSync.magpie)
  assert.notEqual(record, undefined)
  // The endpoint change is refused, so the route never moved: its baseline must stay.
  await assert.rejects(() => rt.saveProvider({ provider: 'magpie', patch: { baseURL: 'https://other.example.com/v1' } }))
  assert.deepEqual(rt.state.providerSync.magpie, record)
})

test('a read-only host never refreshes, even with the preference on', async t => {
  const { rt, settings, discovered } = await startHost(t, {
    user: { providers: { magpie: { baseURL: 'https://gw.example.com/v1', api: 'openai-completions', models: customModels } } },
    discover: async () => rows('a'),
  })
  rt.readOnly = () => 'This team is open in another window'
  await rt.modelRefreshRound()
  assert.equal(discovered.length, 0)
  assert.equal(settings.mutations.length, 0)
})

test('the real providers module keeps the sync record honest on hand saves and endpoint changes', async t => {
  const { rt } = await startHost(t, {
    user: { providers: { magpie: { baseURL: 'https://gw.example.com/v1', api: 'openai-completions', models: [{ id: 'a' }, { id: 'b' }] } } },
    discover: async () => rows('a', 'b', 'c'),
  })
  await rt.modelRefreshRound()
  assert.deepEqual(Object.keys(rt.state.providerSync.magpie.baseline).sort(), ['a', 'b', 'c'])

  // A hand-picked list drops stored model b while leaving untouched discovery candidate c
  // in baseline so manual exclusions stay bounded to explicitly removed stored models.
  await rt.saveProviderModels({ provider: 'magpie', models: [{ id: 'a' }] })
  assert.deepEqual([...rt.state.providerSync.magpie.excluded].sort(), ['b'])
  assert.equal(Object.hasOwn(rt.state.providerSync.magpie.baseline, 'c'), true)
  assert.deepEqual(rt.state.providerSync.magpie.added, [])

  // Subsequent refresh respects both the exclusion of b and the baseline record for c.
  await rt.modelRefreshRound()
  assert.deepEqual(rt.state.providerSync.magpie.added, [])

  // Retargeting the route invalidates the whole record: the new endpoint starts clean.
  await rt.saveProvider({ provider: 'magpie', patch: { baseURL: 'https://other.example.com/v1' } })
  assert.equal(rt.state.providerSync.magpie, undefined)
})

test('clearing a catalog model list invalidates sync instead of excluding its models', async t => {
  let listing = rows('a', 'b')
  const { rt, settings } = await startHost(t, {
    user: { providers: { anthropic: { baseURL: 'https://gw.example.com/v1', models: [{ id: 'a' }, { id: 'b' }] } } },
    configurable: [
      { provider: 'anthropic', displayName: 'Anthropic', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'anthropic'], declared: false },
    ],
    discover: async () => listing,
  })
  await rt.modelRefreshRound()
  assert.deepEqual(rt.state.providerSync.anthropic.baseline, { a: {}, b: {} })

  await rt.saveProvider({ provider: 'anthropic', patch: { models: [] } })
  assert.equal(settings.value().user.providers.anthropic.models, undefined)
  assert.equal(rt.state.providerSync.anthropic, undefined)

  listing = rows('a')
  await rt.saveProvider({ provider: 'anthropic', patch: { models: [{ id: 'a' }] } })
  await rt.modelRefreshRound()
  listing = rows('a', 'b')
  await rt.modelRefreshRound()
  assert.deepEqual(settings.value().user.providers.anthropic.models, [{ id: 'a' }, { id: 'b' }])
})

test('manual model saves on subscription plan routes keep no sync record', async t => {
  const configurable = [
    { provider: 'deepseek-official', displayName: 'DeepSeek', settingsNs: 'llm-deepseek', settingsPath: [] },
    { provider: 'magpie', displayName: 'Magpie', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'magpie'], declared: true },
    { provider: 'openai-chatgpt', displayName: 'ChatGPT Plan', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'openai-chatgpt'], declared: true },
    { provider: 'xai-plan', displayName: 'SpaceXSI Plan', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'xai-plan'], declared: true },
  ]
  const { rt, settings } = await startHost(t, {
    configurable,
    user: {
      providers: {
        'openai-chatgpt': { displayName: 'ChatGPT Plan', api: 'openai-responses', baseURL: 'http://127.0.0.1:51234/v1', apiKeyEnv: 'OPENAI_CHATGPT_API_KEY', models: [{ id: 'gpt-5' }, { id: 'gpt-5-mini' }] },
      },
    },
    discover: async () => rows('gpt-5', 'gpt-5-mini', 'grok-4.3', 'grok-4.3-mini'),
  })
  // The sign-in flows refresh plan routes through saveProviderModels. Boot clears a
  // signed-out xai-plan route, so restore it to exercise the same hook.
  await settings.mutate('llm-pi-ai', [{ op: 'set', path: ['providers', 'xai-plan'], value: { displayName: 'SpaceXSI Plan', api: 'openai-responses', baseURL: 'http://127.0.0.1:51235/v1', apiKeyEnv: 'XAI_PLAN_API_KEY', models: [{ id: 'grok-4.3' }, { id: 'grok-4.3-mini' }] } }], settings.revision())
  await rt.saveProviderModels({ provider: 'openai-chatgpt', models: [{ id: 'gpt-5' }] })
  await rt.saveProviderModels({ provider: 'xai-plan', models: [{ id: 'grok-4.3' }] })
  // The provider page saves through saveProvider.
  await rt.saveProvider({ provider: 'openai-chatgpt', patch: { models: [{ id: 'gpt-5-mini' }] } })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(rt.state.providerSync ?? {}, {}, 'plan routes never enter the automatic refresh record')
})

test('resetting a catalog route to its built-in list drops the previous sync baseline', async t => {
  const configurable = [
    { provider: 'deepseek-official', displayName: 'DeepSeek', settingsNs: 'llm-deepseek', settingsPath: [] },
    { provider: 'magpie', displayName: 'Magpie', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'magpie'], declared: true },
    { provider: 'anthropic', displayName: 'Anthropic', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'anthropic'], declared: false },
  ]
  const { rt } = await startHost(t, {
    configurable,
    base: { providers: { anthropic: { apiKeyEnv: 'ANTHROPIC_API_KEY' } } },
    user: { providers: { anthropic: { models: [{ id: 'claude-a' }, { id: 'claude-b' }, { id: 'claude-extra' }] } } },
    discover: async () => rows('claude-a', 'claude-b'),
  })
  rt.state.providerSync = {
    anthropic: { identity: 'old-identity', baseline: { 'claude-a': {}, 'claude-b': {} }, excluded: ['claude-extra'], added: [] },
  }
  await rt.saveProvider({ provider: 'anthropic', patch: { models: null } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(rt.state.providerSync.anthropic, undefined, 'the built-in catalog starts a fresh baseline')
})

test('resubmitting the same key or failing credentials.set preserves sync baseline, while key-only rotation clears pre-baseline exclusions', async t => {
  const store = new Map([['MAGPIE_API_KEY', 'sk-account-one-1234']])
  let failSet = false
  const credentials = {
    async describe(ref) { return { configured: store.has(ref), writable: true, source: 'file', ref } },
    async set(ref, value) {
      if (failSet) throw new Error('keychain unavailable')
      store.set(ref, value)
    },
    async unset(ref) { store.delete(ref) },
    async resolve(ref) { return store.has(ref) ? { value: store.get(ref) } : undefined },
  }
  let listing = rows('a', 'b')
  const { rt, settings } = await startHost(t, {
    credentials,
    user: { providers: { magpie: { baseURL: 'https://gw.example.com/v1', api: 'openai-completions', apiKeyEnv: 'MAGPIE_API_KEY', models: [{ id: 'a' }, { id: 'b' }] } } },
    discover: async () => listing,
  })
  await rt.modelRefreshRound()
  const identityBefore = rt.state.providerSync.magpie.identity
  assert.ok(identityBefore)

  // 1. Resubmitting the exact same API key alongside a model edit keeps identity/baseline intact so new models append.
  await rt.saveProvider({ provider: 'magpie', patch: { models: [{ id: 'a' }, { id: 'b' }] }, key: 'sk-account-one-1234' })
  assert.equal(rt.state.providerSync.magpie.identity, identityBefore)
  listing = rows('a', 'b', 'c')
  await rt.modelRefreshRound()
  assert.deepEqual(settings.value().user.providers.magpie.models.map(m => m.id), ['a', 'b', 'c'])

  // 2. A failed credentials.set after settings.mutate succeeds must NOT reset sync identity/baseline.
  failSet = true
  await assert.rejects(
    rt.saveProvider({ provider: 'magpie', patch: { models: [{ id: 'a' }, { id: 'b' }] }, key: 'sk-account-two-5678' }),
    /keychain unavailable/,
  )
  failSet = false
  assert.equal(rt.state.providerSync.magpie.identity, identityBefore, 'failed credential write must keep existing identity')
  assert.deepEqual(rt.state.providerSync.magpie.excluded, ['c'])

  // 3. Key-only rotation (no patch.models, no settings ops) clears pre-baseline exclusions (`identity: ''`).
  rt.state.providerSync.magpie = { identity: '', baseline: {}, excluded: ['x'], added: [] }
  await rt.saveProvider({ provider: 'magpie', patch: {}, key: 'sk-account-two-5678' })
  assert.equal(rt.state.providerSync.magpie, undefined, 'key-only rotation must clear pre-baseline exclusions')

  // 4. setProviderKey with a new key clears pre-baseline exclusions; repeating same key keeps them.
  rt.state.providerSync.magpie = { identity: '', baseline: {}, excluded: ['x'], added: [] }
  await rt.setProviderKey('magpie', 'sk-account-two-5678')
  assert.deepEqual(rt.state.providerSync.magpie.excluded, ['x'])
  await rt.setProviderKey('magpie', 'sk-account-three-9999')
  assert.equal(rt.state.providerSync.magpie, undefined)
})

test('catalog route auto-refresh matches repairStoredRoutes window check and does not write unsafe maxTokens', async t => {
  const configurable = [
    { provider: 'deepseek-official', displayName: 'DeepSeek', settingsNs: 'llm-deepseek', settingsPath: [] },
    { provider: 'anthropic', displayName: 'Anthropic', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'anthropic'], declared: false },
  ]
  const installedCatalog = {
    anthropic: [{ id: 'claude-x', contextWindow: 200_000 }],
  }
  let listing = [{ id: 'claude-x' }]
  const { rt, settings } = await startHost(t, {
    configurable,
    installedCatalog,
    base: { providers: { anthropic: { defaultContextWindow: 1_000_000 } } },
    user: { providers: { anthropic: { baseURL: 'https://gw.example.com/v1', models: [{ id: 'claude-x' }] } } },
    discover: async () => listing,
  })
  await rt.modelRefreshRound()
  // Gateway advertises maxTokens=180_000 (fits synthetic 1M default, unsafe for installed 200k window).
  listing = [{ id: 'claude-x', maxTokens: 180_000 }]
  await rt.modelRefreshRound()
  assert.equal(settings.value().user.providers.anthropic.models[0].maxTokens, undefined, 'unsafe maxTokens for catalog 200k window must not be written')
  assert.equal(rt.state.providerSync.anthropic.baseline['claude-x'].maxTokens, undefined)

  // Later gateway advertises a safe maxTokens=64_000 -> syncs cleanly (not locked as user-customized).
  listing = [{ id: 'claude-x', maxTokens: 64_000 }]
  await rt.modelRefreshRound()
  assert.equal(settings.value().user.providers.anthropic.models[0].maxTokens, 64_000)
})

test('auto-refresh aborts without writing if disabled or write lease is lost during installed catalog lookup', async t => {
  const configurable = [
    { provider: 'deepseek-official', displayName: 'DeepSeek', settingsNs: 'llm-deepseek', settingsPath: [] },
    { provider: 'anthropic', displayName: 'Anthropic', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'anthropic'], declared: false },
  ]
  for (const mode of ['disabled', 'lease-lost']) {
    let listing = [{ id: 'claude-a' }]
    let releaseCatalog
    let onCatalogLookup
    const { rt, settings } = await startHost(t, {
      configurable,
      installedCatalog: { anthropic: [{ id: 'claude-a', contextWindow: 200_000 }] },
      base: { providers: { anthropic: { defaultContextWindow: 1_000_000 } } },
      user: { providers: { anthropic: { baseURL: 'https://gw.example.com/v1', models: [{ id: 'claude-a' }] } } },
      discover: async () => listing,
    })
    // Establish initial baseline cleanly.
    await rt.modelRefreshRound()
    const syncBefore = structuredClone(rt.state.providerSync.anthropic)
    const mutationsBefore = settings.mutations.length

    // Wrap ctx.llm.discoverModels so the installed catalog lookup pauses while we toggle
    // autoRefreshModels off or revoke the team write lease.
    const llm = rt.ctx.get('llm')
    const origDiscover = llm.discoverModels.bind(llm)
    let leaseRevoked = false
    const origAssertLease = rt.assertTeamWriteLease
    rt.assertTeamWriteLease = (...args) => {
      if (leaseRevoked) throw Object.assign(new Error('lease lost'), { code: 'ELOCKLOST' })
      return origAssertLease?.(...args)
    }
    const catalogStarted = new Promise(resolve => { onCatalogLookup = resolve })
    llm.discoverModels = async (ns, request, signal) => {
      if (request?.provider === 'anthropic' && !request?.baseURL) {
        onCatalogLookup?.()
        await new Promise(resolve => { releaseCatalog = resolve })
      }
      return origDiscover(ns, request, signal)
    }

    // Gateway announces a new model with maxTokens and no explicit contextWindow, forcing installed catalog lookup.
    listing = [{ id: 'claude-a' }, { id: 'claude-b', maxTokens: 8_192 }]
    const pendingRound = rt.modelRefreshRound()
    await catalogStarted
    if (mode === 'disabled') rt.state.prefs.autoRefreshModels = false
    else leaseRevoked = true
    releaseCatalog()
    await pendingRound

    assert.equal(settings.mutations.length, mutationsBefore, `${mode}: must not write models after lookup`)
    assert.deepEqual(settings.value().user.providers.anthropic.models, [{ id: 'claude-a' }])
    assert.deepEqual(rt.state.providerSync.anthropic, syncBefore, `${mode}: must not update sync record after lookup`)
  }
})
