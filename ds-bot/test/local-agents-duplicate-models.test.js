import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { AcpEngine, modelsFromProbe } from '../src/host/local-agents/acp.js'

const route = 'local-copilot-cli'
const high = { id: 'high', name: 'Deep', description: 'More thinking' }
const low = { id: 'low', name: 'low' }
const levels = [low, high, { id: 'max', name: 'max' }]
const reply = {
  sessionId: 'probe',
  configOptions: [{ id: 'model', currentValue: 'a', options: [
    { value: 'a', name: 'Alpha' }, { value: 'b', name: 'Beta' }, { value: 'a', name: 'Alias' },
  ] }],
  models: { availableModels: [
    { modelId: 'a', _meta: { reasoningEfforts: ['max', high] } },
    { modelId: 'b', _meta: { reasoningEfforts: ['medium'] } },
    { modelId: 'a', _meta: { reasoningEfforts: ['low', 'high'] } },
  ] },
}

function copilot(probe = reply) {
  const engine = new AcpEngine(route, { name: 'Fake Copilot' })
  engine.peer = { request: async method => {
    assert.equal(method, 'session/new')
    return structuredClone(probe)
  } }
  return engine
}

test('Copilot ACP discovery combines repeated IDs within one reply only (#4692)', async t => {
  const engine = copilot()
  t.after(() => engine.close())
  const models = await engine.listModels({ cwd: tmpdir() })
  assert.deepEqual(models, [
    { id: 'a', name: 'Alpha', reasoning: { efforts: levels } },
    { id: 'b', name: 'Beta', reasoning: { efforts: [{ id: 'medium', name: 'medium' }] } },
  ])
  assert.deepEqual(engine.discoveredModels(), models)
  engine.remember({ models: { availableModels: [{ modelId: 'a', _meta: { reasoningEfforts: ['low'] } }] } })
  assert.deepEqual(engine.discoveredModels()[0].reasoning.efforts, [low])
})

test('distinct ACP IDs with identical names and explicit empty levels stay separate (#4692)', () => {
  const models = modelsFromProbe({
    configOptions: [{ id: 'thought_level', options: [high, low] }],
    models: { availableModels: [
      { modelId: 'A', name: 'Same', _meta: { reasoningEfforts: [] } },
      { modelId: 'a', name: 'Same' },
    ] },
  })
  assert.deepEqual(models, [{ id: 'A', name: 'Same' }, { id: 'a', name: 'Same', reasoning: { efforts: [low, high] } }])
})

test('legacy and workspace ACP listings keep the first occurrence and per-model levels (#4692)', () => {
  const legacy = modelsFromProbe({ models: reply.models })
  assert.deepEqual(legacy.map(model => model.id), ['a', 'b'])
  assert.deepEqual(legacy[0].reasoning.efforts, levels)
  const scoped = modelsFromProbe(reply, { modelScopedThoughtLevels: true, modelThoughtOptions: new Map([['b', [high, low]]]) })
  assert.deepEqual(scoped, [
    { id: 'a', name: 'Alpha' },
    { id: 'b', name: 'Beta', reasoning: { efforts: [low, high] } },
  ])
})

async function registerAdapter(t, provider, deps) {
  const { LocalAgentAdapter } = await import('../src/host/local-agents/adapter.js')
  const ctx = new Context()
  const llm = new LlmRuntime(ctx)
  const adapter = new LocalAgentAdapter(deps)
  t.after(async () => { await adapter.dispose(); await ctx.fiber.dispose() })
  llm.registerAdapter([provider], adapter)
  return { adapter, llm }
}

async function probeCopilot(t, probe) {
  const { adapter, llm } = await registerAdapter(t, route, { spawnEngine: () => copilot(probe), probeCwd: tmpdir })
  const probed = await adapter.probeModels(route)
  return { llm, probed }
}

test('duplicate ACP model IDs publish a valid Copilot catalog in DSH (#4692)', async t => {
  const { llm, probed } = await probeCopilot(t, reply)
  const catalog = await llm.listModels(route)
  assert.deepEqual(catalog.map(({ id, name }) => [id, name]), [['default', 'CLI default'], ['a', 'Alpha'], ['b', 'Beta']])
  assert.deepEqual(probed.map(model => model.id), ['default', 'a', 'b'])
  assert.deepEqual((await llm.resolveModelInfo(route, 'a')).reasoning.efforts, levels)
})

test('a blank first model name does not invalidate the whole DSH catalog (#4692)', async t => {
  const { llm } = await probeCopilot(t, {
    ...reply,
    configOptions: [{ id: 'model', currentValue: 'a', options: [
      { value: 'a', name: '' }, { value: 'a', name: 'Alpha' }, { value: 'b', name: 'Beta' },
    ] }],
  })
  const catalog = await llm.listModels(route)
  assert.deepEqual(catalog.map(({ id, name }) => [id, name]), [['default', 'CLI default'], ['a', 'Alpha'], ['b', 'Beta']])
  assert.equal((await llm.resolveModelInfo(route, 'a')).name, 'Alpha')
})

test('ACP config and legacy duplicates use the first nonblank label before falling back to the ID (#4692)', () => {
  const rows = [
    { id: 'a' }, { id: 'a', name: '  ' }, { id: 'a', name: 'Alpha' }, { id: 'a', name: 'Alias' },
    { id: 'b', name: '' }, { id: 'b', name: '' },
  ]
  const expected = [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'b' }]
  assert.deepEqual(modelsFromProbe({ configOptions: [{ id: 'model', options: rows }] }), expected)
  assert.deepEqual(modelsFromProbe({ models: { availableModels: rows } }), expected)
})

test('native efforts on duplicate base rows retain details from an ACP variant in DSH (#4692)', async t => {
  const xhigh = { id: 'xhigh', name: 'Extra high', description: 'More thinking' }
  const { llm } = await probeCopilot(t, {
    sessionId: 'probe',
    configOptions: [{ id: 'model', currentValue: 'm', options: [{ value: 'm', name: 'M' }] }],
    models: { availableModels: [
      { modelId: 'm', _meta: { reasoningEfforts: ['xhigh'] } },
      { modelId: 'm', _meta: { reasoningEfforts: ['medium'] } },
      { modelId: 'm-high', _meta: { reasoningEfforts: [xhigh] } },
    ] },
  })
  assert.deepEqual((await llm.resolveModelInfo(route, 'm')).reasoning.efforts, [
    { id: 'medium', name: 'medium' }, { id: 'high', name: 'High' }, xhigh,
  ])
})

test('cached, used and workspace models collapse by ID without mixing catalogs (#4692)', async t => {
  const provider = 'local-opencode'
  const { adapter, llm } = await registerAdapter(t, provider, { usedModels: () => ['a', 'saved', 'default', 'saved'] })
  const models = [
    { id: 'a', name: 'Alpha', reasoning: { efforts: [high] } },
    { id: 'b', name: 'Beta' },
    { id: 'a', name: 'Alias', reasoning: { efforts: [low], defaultEffort: 'low' } },
  ]
  const expected = { efforts: [low, high], defaultEffort: 'low' }
  const epoch = adapter.modelEpochOf(provider)
  adapter.recordDiscoveredModels(provider, [...models, { id: 'default', name: 'Alias' }], { cwd: 'one', liveModel: 'a' })
  assert.equal(adapter.recordDiscoveredModels(provider, [{ id: 'stale' }], { epoch }), false)
  const cached = await adapter.modelsInWorkspace(provider, 'a', 'one')
  assert.deepEqual(cached.map(model => model.id), ['a', 'b'])
  assert.deepEqual(cached[0].reasoning, expected)
  await adapter.withWorkspaceModels(provider, Promise.resolve(models), async () => {
    const scoped = await llm.listModels(provider)
    assert.deepEqual(scoped.map(model => model.id), ['a', 'b'])
    assert.deepEqual((await llm.resolveModelInfo(provider, 'a')).reasoning, expected)
  })
  const catalog = await llm.listModels(provider)
  assert.deepEqual(catalog.map(({ id, name }) => [id, name]), [
    ['default', 'CLI default'], ['a', 'Alpha'], ['b', 'Beta'], ['saved', 'saved'],
  ])
  assert.deepEqual((await llm.resolveModelInfo(provider, 'a')).reasoning, expected)
})
