import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import { build } from 'esbuild'

// #1502: Settings → Bot models lists every Bot with its model; a Bot on a local agent
// is shown but cannot be selected, and the results of a batch are visible per Bot.

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/client/bot-models-page.js', import.meta.url))],
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const react = {
  createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }),
  useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect() {}, useLayoutEffect() {}, useMemo: make => make(), useCallback: fn => fn,
  useRef: current => ({ current }), useId: () => 'id', Fragment: Symbol('Fragment'),
}
const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports,
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : {}),
})
const { BotModelsPage, modelLine, modelLineNodes, resultLine, summaryLine } = module.exports

function walk(node, found = []) {
  if (Array.isArray(node)) { for (const child of node) walk(child, found); return found }
  if (node === null || node === undefined || typeof node !== 'object') return found
  found.push(node)
  walk(node.props?.children, found)
  return found
}
const textOf = (node, out = []) => {
  if (Array.isArray(node)) { for (const child of node) textOf(child, out); return out }
  if (typeof node === 'string') { out.push(node); return out }
  if (node && typeof node === 'object') textOf(node.props?.children, out)
  return out
}
const hasText = (node, text) => textOf(node).includes(text)
const shapeOf = node => typeof node === 'string' ? node : [node.props.className, textOf(node).join('')]

const MODELS = [
  { ref: 'official/flash', provider: 'official', providerName: 'DeepSeek', name: 'Flash' },
  { ref: 'official/pro', provider: 'official', providerName: 'DeepSeek', name: 'Pro' },
]
const chiefs = [
  { id: 'chief', name: 'Chief', model: 'official/pro' },
  { id: 'claude', name: 'Claude', model: 'local-claude-code/default' },
  { id: 'newbie', name: 'Newbie' },
]
const roster = {
  bots: chiefs, byId: Object.fromEntries(chiefs.map(bot => [bot.id, bot])), models: MODELS,
  prefs: { defaultBotModel: 'official/flash' }, defaultModel: 'official/flash',
}
const actions = { updateBot: async () => {} }
const Section = 'section'
const page = () => BotModelsPage({ roster, actions, run: promise => promise, Section })

test('the page unifies batch toolbar and Bot list in one Section, hiding local-agent hint when none use local agents', () => {
  const tree = page()
  const sections = walk(tree).filter(node => node.type === Section)
  assert.equal(sections.length, 1, 'batch toolbar and Bot rows live in ONE single Section')
  assert.ok(hasText(tree, 'Bots on a local agent keep their own model.'), 'shows local-agent hint when a Bot runs on one')
  const rows = walk(tree).filter(node => String(node.props?.className ?? '').includes('bt-set-row bt-bm-row'))
  assert.equal(rows.length, 3)
  const rowOf = name => rows.find(row => hasText(row, name))
  for (const bot of chiefs) assert.ok(rowOf(bot.name), `${bot.name} is listed`)
  const boxOf = name => walk(rowOf(name)).find(node => node.type === 'input')
  assert.equal(boxOf('Claude').props.disabled, true)
  assert.equal(boxOf('Chief').props.disabled, false)
  assert.equal(boxOf('Claude').props.checked, false)
  assert.ok(hasText(rowOf('Chief'), 'Pro · DeepSeek'), 'a Bot row shows its model with its provider')
  assert.equal(hasText(rowOf('Claude'), "Change it in the Bot's settings."), false, 'omits repeated per-row local-agent boilerplate')

  const cloudOnly = { ...roster, bots: [chiefs[0], chiefs[2]] }
  const cloudTree = BotModelsPage({ roster: cloudOnly, actions, run: promise => promise, Section })
  assert.equal(hasText(cloudTree, 'Bots on a local agent keep their own model.'), false, 'omits local-agent hint when no Bot uses a local agent')
})

test('a Bot with no model shows the team default, one whose model is gone says so', () => {
  assert.equal(modelLine({ id: 'n', name: 'N' }, roster), 'No model picked yet')
  assert.equal(modelLine({ id: 'g', name: 'G', model: 'official/gone' }, roster), 'gone · official · Unavailable')
  assert.equal(modelLine({ id: 'c', name: 'C', model: 'official/pro' }, roster), 'Pro · DeepSeek')
  // A ref with no '/' and no catalog entry names nothing but itself: no empty name, no leading dot.
  assert.equal(modelLine({ id: 'legacy', name: 'Legacy', model: 'gpt-4o' }, roster), 'gpt-4o · Unavailable')
  assert.deepEqual(Array.from(modelLineNodes({ id: 'legacy', name: 'Legacy', model: 'gpt-4o' }, roster), shapeOf), [
    ['bt-model-name', 'gpt-4o'],
    ['bt-model-sep', ' · '],
    ['bt-model-status', 'Unavailable'],
  ])
})

test('the model line names its provider so same-name models stay apart, while a local-agent row keeps only its model', () => {
  const twins = { models: [
    { ref: 'acme/sonnet', provider: 'acme', providerName: 'Acme Gateway', name: 'Sonnet' },
    { ref: 'beta/sonnet', provider: 'beta', providerName: 'Beta Proxy', name: 'Sonnet' },
    { ref: 'local-claude-code/default', provider: 'local-claude-code', providerName: 'Claude Code', name: 'CLI default' },
  ] }
  assert.equal(modelLine({ id: 'a', model: 'acme/sonnet' }, twins), 'Sonnet · Acme Gateway')
  assert.equal(modelLine({ id: 'b', model: 'beta/sonnet' }, twins), 'Sonnet · Beta Proxy')
  assert.equal(modelLine({ id: 'l', model: 'local-claude-code/default' }, twins), 'CLI default')
})

test('the model line renders the provider and the unavailable marker in their own spans, and the title reads exactly what the spans say', () => {
  const twins = { models: [
    { ref: 'acme/sonnet', provider: 'acme', providerName: 'Acme Gateway', name: 'Sonnet' },
    { ref: 'beta/sonnet', provider: 'beta', providerName: 'Beta Proxy', name: 'Sonnet' },
    { ref: 'local-claude-code/default', provider: 'local-claude-code', providerName: 'Claude Code', name: 'CLI default' },
  ] }
  const lineOf = (bot, models) => textOf(modelLineNodes(bot, models)).join('')
  for (const bot of [
    { id: 'a', model: 'acme/sonnet' },
    { id: 'l', model: 'local-claude-code/default' },
    { id: 'g', name: 'G', model: 'official/gone' },
    { id: 'n', name: 'N' },
  ]) {
    const models = bot.model === 'acme/sonnet' || bot.model === 'local-claude-code/default' ? twins : roster
    assert.equal(modelLine(bot, models), lineOf(bot, models), `${bot.id}: the title and the rendered spans agree`)
  }
  assert.deepEqual(Array.from(modelLineNodes({ id: 'a', model: 'acme/sonnet' }, twins), shapeOf), [
    ['bt-model-name', 'Sonnet'],
    ['bt-model-sep', ' · '],
    ['bt-model-provider', 'Acme Gateway'],
  ])
  assert.deepEqual(Array.from(modelLineNodes({ id: 'l', model: 'local-claude-code/default' }, twins), shapeOf), [
    ['bt-model-name', 'CLI default'],
  ])
  // The unavailable marker sits after the provider, outside the ellipsized model name.
  assert.deepEqual(Array.from(modelLineNodes({ id: 'g', name: 'G', model: 'official/gone' }, roster), shapeOf), [
    ['bt-model-name', 'gone'],
    ['bt-model-sep', ' · '],
    ['bt-model-provider', 'official'],
    ['bt-model-sep', ' · '],
    ['bt-model-status', 'Unavailable'],
  ])
  // No model picked: one shrinkable span, so the flex host ellipsizes it instead of hard-clipping a bare text node.
  assert.deepEqual(shapeOf(modelLineNodes({ id: 'n', name: 'N' }, roster)), ['bt-model-name', 'No model picked yet'])
})

test('two providers that share a display name stay apart in the model line by their provider id', () => {
  const same = { models: [
    { ref: 'gw-a/sonnet', provider: 'gw-a', providerName: 'Gateway', name: 'Sonnet' },
    { ref: 'gw-b/sonnet', provider: 'gw-b', providerName: 'Gateway', name: 'Sonnet' },
  ] }
  assert.equal(modelLine({ id: 'a', model: 'gw-a/sonnet' }, same), 'Sonnet · Gateway (gw-a)')
  assert.equal(modelLine({ id: 'b', model: 'gw-b/sonnet' }, same), 'Sonnet · Gateway (gw-b)')
  assert.deepEqual(Array.from(modelLineNodes({ id: 'b', model: 'gw-b/sonnet' }, same), shapeOf), [
    ['bt-model-name', 'Sonnet'],
    ['bt-model-sep', ' · '],
    ['bt-model-provider', 'Gateway (gw-b)'],
  ])
})

test('each result names its outcome, and a failure keeps the reason', () => {
  assert.equal(resultLine({ status: 'updated' }), 'Changed')
  assert.equal(resultLine({ status: 'unchanged' }), 'Already on this model')
  assert.equal(resultLine({ status: 'skipped', reason: 'local-agent' }), 'Skipped: runs on a local agent')
  assert.equal(resultLine({ status: 'skipped', reason: 'unavailable' }), 'Skipped: not available now')
  assert.equal(resultLine({ status: 'failed', message: 'The model is not available' }), 'Could not change: The model is not available')
})

test('the summary counts changed and failed Bots', () => {
  assert.equal(summaryLine([
    { status: 'updated' }, { status: 'updated' }, { status: 'failed', message: 'x' }, { status: 'skipped', reason: 'local-agent' },
  ]), 'Changed 2 of 4 Bots. · Skipped: 1 · Failed: 1')
})
