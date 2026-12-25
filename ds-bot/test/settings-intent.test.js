import assert from 'node:assert/strict'
import { test } from 'node:test'
import { INTENT_TEXT_MAX, acceptValue, cleanSpecs, readPlan } from '../src/shared/settings-intent.js'
import { INTENT_SYSTEM, planSettings } from '../src/host/settings-intent.js'
import { redactor } from '../src/host/secrets.js'

const SPECS = [
  { id: 'color-mode', kind: 'choice', name: 'Color mode', value: 'light', options: [['light', 'Light'], ['dark', 'Dark']] },
  { id: 'font-size', kind: 'number', name: 'Font size', value: 14, min: 12, max: 20, step: 1 },
  { id: 'line-height', kind: 'number', name: 'Line height', value: 1.55, min: 1.2, max: 2, step: 0.05 },
  { id: 'thinking', kind: 'switch', name: 'Show thinking', value: true },
  { id: 'accent', kind: 'color', name: 'Accent', value: null, nullable: true },
  { id: 'default-model', kind: 'model', name: 'Default model', value: null, nullable: true },
  { id: 'im', kind: 'open', name: 'IM' },
]
const MODELS = [{ ref: 'deepseek/chat', name: 'Chat' }]
const specs = () => cleanSpecs(SPECS)

test('a setting takes only a value it can keep', () => {
  const of = id => specs().get(id)
  assert.deepEqual(acceptValue(of('color-mode'), 'dark'), { value: 'dark' })
  assert.equal(acceptValue(of('color-mode'), 'sepia'), undefined)
  assert.deepEqual(acceptValue(of('font-size'), '16'), { value: 16 })
  assert.deepEqual(acceptValue(of('font-size'), 16.4), { value: 16 })
  assert.equal(acceptValue(of('font-size'), 99), undefined, 'out of range is refused, never clamped to something nobody said')
  assert.equal(acceptValue(of('font-size'), ''), undefined)
  assert.deepEqual(acceptValue(of('line-height'), 1.7), { value: 1.7 })
  assert.deepEqual(acceptValue({ kind: 'number', min: 0, max: 11, step: 3 }, 11), { value: 9 }, 'the last step, not one past the maximum')
  assert.equal(acceptValue(of('thinking'), 'false'), undefined)
  assert.deepEqual(acceptValue(of('accent'), '#AABBCC'), { value: '#aabbcc' })
  assert.deepEqual(acceptValue(of('accent'), null), { value: null })
  assert.equal(acceptValue(of('thinking'), null), undefined)
  assert.deepEqual(acceptValue(of('default-model'), 'deepseek/chat', MODELS), { value: 'deepseek/chat' })
  assert.equal(acceptValue(of('default-model'), 'made/up', MODELS), undefined)
  assert.equal(acceptValue(of('im'), true), undefined)
})

test('specs a control could not draw are left out', () => {
  const kept = cleanSpecs([
    ...SPECS, { id: 'font-size', kind: 'switch', value: false }, null, { id: 'x', kind: 'script' },
    { id: 'empty', kind: 'choice', options: [] }, { id: 'open-range', kind: 'number', min: 1 }, { kind: 'switch' },
  ])
  assert.deepEqual([...kept.keys()], SPECS.map(spec => spec.id))
  assert.equal(kept.get('font-size').kind, 'number', 'the first of two equal ids stays')
})

test('a plan keeps order, drops unknown ids and shows a setting whose value does not fit', () => {
  const answer = '```json\n{"items":[{"id":"font-size","value":16},{"id":"nope","value":1},{"id":"color-mode","value":"sepia"},{"id":"im","value":"x"},{"id":"thinking"}],"note":" two\\n lines "}\n```'
  assert.deepEqual(readPlan(answer, specs(), MODELS), {
    items: [{ id: 'font-size', value: 16 }, { id: 'color-mode' }, { id: 'im' }, { id: 'thinking' }], note: 'two lines', dropped: 2,
  })
  for (const bad of ['', 'Sure, done!', '[1]', '{"items":', '{}']) assert.equal(readPlan(bad, specs()), undefined, bad)
})

function host({ answer = '{"items":[],"note":""}', finish = { kind: 'stop' }, ref = 'deepseek/chat', ...extra } = {}) {
  const calls = []
  return {
    calls,
    defaultBotModel: async () => ref,
    isLocalAgentRef: value => value.startsWith('agent:'),
    ctx: { llm: { resolveModelInfo: async () => ({ defaultMaxTokens: 4_000 }) } },
    tagUsage: (messages, tag) => { calls.push({ tag }); return messages },
    assembleLlm: async (options) => { calls.push(options); return { finish, blocks: () => [{ type: 'thinking', text: 'hm {"items":[]}' }, { type: 'text', text: answer }] } },
    ...extra,
  }
}

test('the host asks the default model once, counts it as Settings and saves nothing', async () => {
  const rt = host({ answer: '{"items":[{"id":"color-mode","value":"dark"}],"note":""}' })
  const { signal } = new AbortController()
  assert.deepEqual(await planSettings(rt, { text: ' go dark ', settings: SPECS, models: MODELS }, signal), { items: [{ id: 'color-mode', value: 'dark' }], note: '' })
  const [{ tag }, call] = rt.calls
  assert.equal(rt.calls.length, 2)
  assert.equal(tag.kind, 'settings')
  assert.equal(call.system, INTENT_SYSTEM)
  assert.deepEqual([call.provider, call.model, call.maxTokens, call.tools], ['deepseek', 'chat', 4_000, []])
  assert.equal(call.signal, signal)
  const sent = JSON.parse(call.messages[0].content[0].text)
  assert.equal(sent.request, 'go dark')
  assert.deepEqual(sent.settings.map(spec => spec.id), SPECS.map(spec => spec.id))
})

test('the host refuses what it cannot plan, before any model call where it can', async () => {
  const body = { text: 'go dark', settings: SPECS, models: MODELS }
  for (const [rt, request, message] of [
    [host(), { ...body, text: ' ' }, /Say what you want/],
    [host(), { ...body, text: 'x'.repeat(INTENT_TEXT_MAX + 1) }, /too long/],
    [host(), { ...body, settings: [] }, /No settings/],
    [host({ defaultBotModel: async () => undefined }), body, /No model is available yet/],
    [host({ ref: 'agent:codex/default' }), body, /No model is available yet/],
    [host({ redactSecrets: text => text.replace('hunter2', '***') }), { ...body, text: 'password hunter2' }, /saved secret/],
    [host(), { ...body, text: `use sk-${'a1B2'.repeat(10)}` }, /contains a secret/],
  ]) {
    await assert.rejects(planSettings(rt, request), message)
    assert.equal(rt.calls.length, 0, String(message))
  }
  // Saved secrets are read before the request is checked against them, not some time later.
  let redact = text => text
  const early = host({ redactSecrets: text => redact(text), loadSecrets: async () => { redact = text => text.replace('hunter2', '***') } })
  await assert.rejects(planSettings(early, { ...body, text: 'password hunter2' }), /saved secret/)
  await assert.rejects(planSettings(host({ finish: { kind: 'length' } }), body), /did not finish/)
  await assert.rejects(planSettings(host({ finish: { kind: 'error', failure: { message: 'Out of quota' } } }), body), /Out of quota/)
  await assert.rejects(planSettings(host({ answer: 'Done!' }), body), /cannot read/)
})

test('short saved secrets matching static catalog options or bounds do not lock out planSettings, while user text, values, dynamic entities, and models stay blocked', async () => {
  const shortRedact = redactor([
    { name: 'MODE_PIN', value: 'dark' },
    { name: 'AUTO_KEY', value: 'auto' },
    { name: 'CODE_KEY', value: 'code' },
    { name: 'PIN_1000', value: '1000' },
    { name: 'PASS', value: 'hunter2' },
  ])
  const richSpecs = [
    ...SPECS.map(spec => (spec.id === 'color-mode' ? { ...spec, value: 'dark' }
      : spec.id === 'default-model' ? { ...spec, value: 'deepseek/chat' }
        : spec)),
    { id: 'theme-picker', kind: 'choice', name: 'Appearance: Theme', value: 'deepseek', options: [['deepseek', 'DeepSeek'], ['mono', 'Mono'], ['paper', 'Paper']] },
    { id: 'auto-update', kind: 'switch', name: 'Updates: Automatic updates', value: true },
    { id: 'code-font', kind: 'text', name: 'Appearance: Code font', value: null, nullable: true },
    { id: 'memory-limit-team', kind: 'number', name: 'Memory: Team memory size', value: 4000, min: 1000, max: 200000, step: 1000 },
    { id: 'network-proxy-address', kind: 'text', name: 'Network: Proxy address', value: 'http://127.0.0.1:7890', nullable: true },
    { id: 'bot:chief:name', kind: 'text', name: 'Chief: Name', value: 'Chief' },
    { id: 'go:bot:chief', kind: 'open', name: 'Bot: Chief, all settings' },
    { id: 'go:app:mail', kind: 'open', name: 'Connector: Mailbox, connect or disconnect' },
  ]
  const rt = host({
    redactSecrets: shortRedact,
    answer: '{"items":[{"id":"font-size","value":16}],"note":""}',
  })
  assert.deepEqual(
    await planSettings(rt, { text: 'make font bigger', settings: richSpecs, models: MODELS }),
    { items: [{ id: 'font-size', value: 16 }], note: '' },
  )
  assert.equal(rt.calls.length, 2)

  const longBotName = `${'A'.repeat(150)} hunter2`
  // Saved secrets in user input, free-text values, dynamic entity names (including clipped >160-char
  // Bot/Group names, plugins, connectors, providers), custom theme options, or models are refused.
  for (const badBody of [
    { text: 'set password to hunter2', settings: richSpecs, models: MODELS },
    { text: 'switch to dark mode', settings: richSpecs, models: MODELS },
    {
      text: 'make font bigger',
      settings: [...richSpecs.filter(s => s.id !== 'network-proxy-address'), { id: 'network-proxy-address', kind: 'text', name: 'Network: Proxy address', value: 'http://proxy.internal/hunter2', nullable: true }],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: [...richSpecs, { id: 'bot:b2:role', kind: 'text', name: 'Ops: Label', value: 'uses hunter2', nullable: true }],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: [...richSpecs, { id: 'go:bot:b3', kind: 'open', name: 'Bot: hunter2, all settings' }],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: [...richSpecs, { id: 'go:bot:long', kind: 'open', name: `Bot: ${'x'.repeat(135)} hunter2, all settings` }],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: [...richSpecs, { id: 'bot:long:model', kind: 'model', name: `${longBotName}: Model`, value: 'deepseek/chat' }],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: [...richSpecs, { id: 'bot:b4:model', kind: 'model', name: 'hunter2: Model', value: 'deepseek/chat' }],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: [...richSpecs, { id: 'go:plugin:custom-1', kind: 'open', name: 'Plugin: https://corp.example/hunter2.git, install, turn on or off' }],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: [...richSpecs, { id: 'go:plugin:dsh:/tmp/hunter2-plugin', kind: 'open', name: 'Plugin: Tools, install, turn on or off' }],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: [...richSpecs, { id: 'go:provider:corp-hunter2', kind: 'open', name: 'Model provider: Custom Gateway, API key and models' }],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: [...richSpecs, { id: 'go:app:mcp-hunter2', kind: 'open', name: 'Connector: Internal Docs, connect or disconnect' }],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: [...richSpecs, { id: 'bot:hunter2:model', kind: 'model', name: 'Ops: Model', value: 'deepseek/chat' }],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: [...richSpecs, { id: 'go:app:mcp-1', kind: 'open', name: 'Connector: corp-hunter2-mcp, connect or disconnect' }],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: [...richSpecs, { id: 'go:provider:p-1', kind: 'open', name: 'Model provider: corp-hunter2, API key and models' }],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: [
        ...richSpecs.filter(s => s.id !== 'theme-picker'),
        { id: 'theme-picker', kind: 'choice', name: 'Appearance: Theme', value: 'my-custom', options: [['deepseek', 'DeepSeek'], ['my-custom', 'My hunter2 theme']] },
      ],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: richSpecs,
      models: [...MODELS, { ref: 'custom/hunter2-7b', name: 'Custom Model' }],
    },
  ]) {
    const blocked = host({ redactSecrets: shortRedact })
    await assert.rejects(planSettings(blocked, badBody), /saved secret/)
    assert.equal(blocked.calls.length, 0)
  }

  // Structured credentials (e.g. credentialed git URL in a custom plugin name or token in a custom model)
  // are still blocked across the entire serialized payload via detectSecrets(input).
  for (const secretBody of [
    {
      text: 'open plugins',
      settings: [...richSpecs, { id: 'go:plugin:priv', kind: 'open', name: 'Plugin: https://alice:ghp_1234567890abcdef1234567890abcdef1234@github.com/org/repo.git, install, turn on or off' }],
      models: MODELS,
    },
    {
      text: 'open providers',
      settings: richSpecs,
      models: [...MODELS, { ref: `custom/sk-${'a1B2'.repeat(10)}`, name: 'Leaked Key Model' }],
    },
  ]) {
    const blocked = host()
    await assert.rejects(planSettings(blocked, secretBody), /contains a secret/)
    assert.equal(blocked.calls.length, 0)
  }
})
