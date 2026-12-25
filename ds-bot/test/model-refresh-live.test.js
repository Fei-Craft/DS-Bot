import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import * as PiAiPlugin from '@deepseek-ai/dsh-llm-pi-ai'
import { install } from '../src/host/model-refresh.js'

// The locked DSH 0.2.2-rc.5 discovery, over a real local HTTP endpoint. This is the
// evidence for the capability boundary: the wire answer advertises input modalities and
// reasoning levels, but pi-ai's remote parser only carries id/name/contextWindow/
// maxTokens. The merge supports the other fields; the pinned upstream does not deliver
// them yet, and no test here may claim the gateway's capabilities are fully synced.

const extra = {
  inputModalities: ['text', 'image'],
  input_modalities: ['text', 'image'],
  reasoningEfforts: { low: 'low', high: 'high' },
  reasoning_efforts: ['low', 'high'],
  supportsReasoning: true,
  capabilities: { vision: true },
}

function fakeSettings({ user, base = {} }) {
  let revision = 0
  let pi = { user: structuredClone(user), base: structuredClone(base) }
  const mutations = []
  return {
    mutations,
    describe: () => [{ ns: 'llm-pi-ai', revision, value: { providers: { ...pi.base.providers, ...pi.user.providers } }, user: structuredClone(pi.user), base: structuredClone(pi.base) }],
    mutate: async (ns, ops, expected) => {
      if (expected !== revision) throw Object.assign(new Error('conflict'), { code: 'SETTINGS_CONFLICT' })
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
}

test('the pinned pi-ai discovery carries only id/name/contextWindow/maxTokens from a live gateway', async t => {
  const hits = []
  let openaiListing = [
    { id: 'a', name: 'A', contextWindow: 200_000, maxTokens: 8000, ...extra },
  ]
  let anthropicListing = [
    { id: 'claude-x', display_name: 'Claude X', contextWindow: 300000, maxTokens: 64000, ...extra },
  ]
  const server = createServer((req, res) => {
    hits.push({ url: req.url, authorization: req.headers.authorization, key: req.headers['x-api-key'] })
    res.setHeader('content-type', 'application/json')
    if (req.url === '/gw/v1/models') return res.end(JSON.stringify({ data: openaiListing }))
    if (req.url?.startsWith('/anthropic/v1/models')) return res.end(JSON.stringify({ data: anthropicListing }))
    res.statusCode = 404
    res.end(JSON.stringify({ error: 'not found' }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const base = `http://127.0.0.1:${server.address().port}`

  const user = {
    providers: {
      magpie: { baseURL: `${base}/gw/v1`, api: 'openai-completions', models: [{ id: 'a', name: 'A', contextWindow: 200_000, maxTokens: 8000 }] },
      // A catalog route's user layer never carries `api`: the host infers the protocol
      // from the catalog (anthropic → anthropic-messages), and the refresh must too.
      anthropic: { baseURL: `${base}/anthropic`, models: [{ id: 'claude-x', contextWindow: 300000, maxTokens: 64000 }] },
    },
  }
  const settings = fakeSettings({ user, base: { providers: { anthropic: { displayName: 'Anthropic' } } } })

  const root = new Context()
  t.after(() => root.fiber.dispose())
  await root.plugin(LlmRuntime)
  await root.plugin(PiAiPlugin, {
    providers: {
      magpie: { displayName: 'Magpie', api: 'openai-completions', baseURL: `${base}/gw/v1`, models: [{ id: 'a', contextWindow: 200_000 }] },
      anthropic: { api: 'anthropic-messages', baseURL: `${base}/anthropic`, models: [{ id: 'claude-x', contextWindow: 300000 }] },
    },
  })
  await new Promise(resolve => root.inject(['llm'], resolve))

  // The host's own provider list is what the refresh enumerates; discovery itself is the
  // real plugin over the wire.
  const entries = [
    { provider: 'magpie', displayName: 'Magpie', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'magpie'], declared: true },
    // The nativeAuth shape the real adapter ships for anthropic, per provider-data:
    // the derived key reference lives in these hints, not in a `<PROVIDER>_API_KEY` guess.
    { provider: 'anthropic', displayName: 'Anthropic', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'anthropic'], declared: false, nativeAuth: { env: ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'], oauth: true }, defaultBaseURL: 'https://api.anthropic.com' },
  ]
  const llm = new Proxy(root.llm, {
    get(target, property) {
      if (property === 'listConfigurableProviders') return () => entries
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  const credentials = { resolve: async ref => (ref === 'ANTHROPIC_API_KEY' ? { value: 'sk-live' } : undefined) }
  const state = { bots: {}, prefs: {}, providerSync: {} }
  const ctx = {
    get: name => (name === 'settings' ? settings : name === 'credentials' ? credentials : undefined),
    effect: (execute, label) => root.effect(execute, label),
    llm,
  }
  const mutations = []
  const rt = {
    ctx,
    state,
    config: { modelRefresh: { firstDelayMs: 60 * 60 * 1000, intervalMs: 60 * 60 * 1000 } },
    readOnly: () => undefined,
    hasLoaded: () => true,
    teamWriteLease: () => undefined,
    assertTeamWriteLease: () => {},
    save: async () => {},
    dropCatalog: () => {},
    notifyLive: () => {},
    warn: (...args) => { mutations.push(args.join(' ')) },
  }
  install(rt)

  // Round 1: the baseline only. The gateway advertises rich metadata; the pinned
  // discovery must have dropped it before the baseline was recorded.
  await rt.modelRefreshRound()
  assert.deepEqual(settings.mutations, [])
  assert.deepEqual(Object.keys(state.providerSync.magpie.baseline.a).sort(), ['contextWindow', 'maxTokens', 'name'])
  assert.equal(state.providerSync.magpie.baseline.a.input, undefined, 'pi-ai does not pass input modalities through')
  assert.equal(state.providerSync.magpie.baseline.a.reasoningEfforts, undefined, 'pi-ai does not pass reasoning levels through')
  assert.equal(state.providerSync.magpie.baseline.b, undefined, 'a model not served in the first round has no baseline')

  // Round 2: a capability moves and a model appears on both routes.
  openaiListing = [{ id: 'a', name: 'A', contextWindow: 250_000, maxTokens: 8000, ...extra }, { id: 'b', name: 'B', contextWindow: 50000, maxTokens: 4096, ...extra }]
  anthropicListing = [...anthropicListing, { id: 'live-only', display_name: 'Live Only', contextWindow: 32000, maxTokens: 2000, ...extra }]
  await rt.modelRefreshRound()

  const magpie = settings.mutations.find(mutation => mutation.ops[0].path[1] === 'magpie')
  assert.ok(magpie, 'the custom gateway wrote its model list')
  assert.deepEqual(magpie.ops, [{
    op: 'set',
    path: ['providers', 'magpie', 'models'],
    value: [
      { id: 'a', name: 'A', contextWindow: 250_000, maxTokens: 8000 },
      { id: 'b', name: 'B', contextWindow: 50000, maxTokens: 4096 },
    ],
  }])
  for (const model of magpie.ops[0].value) {
    assert.equal(model.input, undefined, 'no input modalities may be claimed from the wire')
    assert.equal(model.reasoningEfforts, undefined, 'no reasoning levels may be claimed from the wire')
  }

  // The catalog route pointed at a custom endpoint must be asked live; naming it would
  // return the bundled catalog instead. `live-only` exists only on the wire.
  const anthropic = settings.mutations.find(mutation => mutation.ops[0].path[1] === 'anthropic')
  assert.ok(anthropic, 'the catalog route with a custom endpoint was refreshed live')
  assert.deepEqual(anthropic.ops[0].value.map(model => model.id), ['claude-x', 'live-only'])
  assert.equal(anthropic.ops[0].value[0].contextWindow, 300000)
  assert.ok(!anthropic.ops[0].value.some(model => model.id === 'claude-fable-5'), 'the bundled catalog was not merged')

  // The live endpoint was really hit for both routes (no catalog short-circuit).
  assert.ok(hits.some(hit => hit.url === '/gw/v1/models'))
  assert.ok(hits.filter(hit => hit.url?.startsWith('/anthropic/v1/models')).length >= 2)
  assert.ok(hits.some(hit => hit.key === 'sk-live'), 'the derived stored key went with the catalog route probe')

  // Control: naming the catalog provider alone answers from the installed catalog with
  // no network call — the exact trap the refresh avoids.
  const before = hits.length
  const bundled = await root.llm.discoverModels('llm-pi-ai', { provider: 'anthropic' })
  assert.ok(bundled.some(model => model.id === 'claude-fable-5'))
  assert.equal(hits.length, before, 'the bundled catalog is served without touching the endpoint')

  // The boundary, stated for the record: even when the gateway answers with richer
  // capabilities, the pinned discovery returns four fields only.
  const wire = await root.llm.discoverModels('llm-pi-ai', { baseURL: `${base}/gw/v1`, api: 'openai-completions', apiKey: 'sk-live' })
  for (const model of wire) {
    assert.deepEqual(Object.keys(model).sort(), ['contextWindow', 'id', 'maxTokens', 'name'])
  }
})
