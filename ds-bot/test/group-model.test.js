import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import { build } from 'esbuild'

// #1300: the group chat's member panel moves every member, and the group's own Session
// that no Bot owns, to one model; the picked model's thinking level then applies to all.

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/client/group-model.js', import.meta.url))],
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
const { GroupModelPicker, groupChangeLine } = module.exports
// Values from the bundle's realm compare by content only.
const plain = value => JSON.parse(JSON.stringify(value))

function walk(node, found = []) {
  if (Array.isArray(node)) { for (const child of node) walk(child, found); return found }
  if (node === null || node === undefined || typeof node !== 'object') return found
  found.push(node)
  walk(node.props?.children, found)
  return found
}

const MODELS = [{ ref: 'official/flash', provider: 'official', providerName: 'DeepSeek', name: 'Flash' }]
const members = [{ id: 'chief', name: 'Chief', model: 'official/pro' }, { id: 'writer', name: 'Writer' }]
const room = { id: 'r1', name: 'Pair', members: ['chief', 'writer'] }
const settle = () => new Promise(resolve => setTimeout(resolve, 0))

function picker(overrides = {}) {
  const calls = []
  const actions = {
    updateBot: async (id, patch) => { calls.push(['bot', id, patch]) },
    roomModel: async (roomId, ref, effort) => { calls.push(['room', roomId, ref, effort === undefined ? 'omitted' : effort]) },
    reportError: (error, where) => { calls.push(['error', where, error.message]) },
  }
  const roster = { models: MODELS, byId: Object.fromEntries(members.map(bot => [bot.id, bot])), ...overrides.roster }
  const tree = GroupModelPicker({ room: overrides.room ?? room, members, roster, actions })
  const menu = walk(tree).find(node => typeof node.props?.onPick === 'function')
  return { tree, menu, calls }
}

test('the picker names itself for the whole group and shows the model the group itself runs on', () => {
  const { menu } = picker({ room: { ...room, model: 'official/flash', effort: 'high' } })
  assert.equal(menu.props.label, "Change every member's model")
  assert.equal(menu.props.compact, true)
  assert.equal(menu.props.disabled, false)
  assert.deepEqual({ model: menu.props.bot.model, effort: menu.props.bot.effort }, { model: 'official/flash', effort: 'high' })
})

test('picking a model writes the group before its members, and no level comes with it', async () => {
  const { menu, calls } = picker()
  menu.props.onPick('official/flash')
  await settle()
  assert.deepEqual(plain(calls), [
    ['room', 'r1', 'official/flash', 'omitted'],
    ['bot', 'chief', { model: 'official/flash' }],
    ['bot', 'writer', { model: 'official/flash' }],
  ])
})

test('the thinking level of the picked model goes to the group and every member; Default clears it', async () => {
  const { menu, calls } = picker({ room: { ...room, model: 'official/flash' } })
  menu.props.onPickEffort('high')
  await settle()
  assert.deepEqual(plain(calls), [
    ['room', 'r1', 'official/flash', 'high'],
    ['bot', 'chief', { model: 'official/flash', effort: 'high' }],
    ['bot', 'writer', { model: 'official/flash', effort: 'high' }],
  ])
  // Default clears every member's level; a group that has none is already there.
  calls.length = 0
  menu.props.onPickEffort(undefined)
  await settle()
  assert.deepEqual(plain(calls), [
    ['bot', 'chief', { model: 'official/flash', effort: null }],
    ['bot', 'writer', { model: 'official/flash', effort: null }],
  ])
})

test('a read-only team gets a disabled picker that writes nothing', async () => {
  const { menu, calls } = picker({ roster: { readOnly: true } })
  assert.equal(menu.props.disabled, true)
  menu.props.onPick('official/flash')
  await settle()
  assert.deepEqual(calls, [])
})

test('the status line names the tally, every failure with its reason, and the group itself', () => {
  assert.equal(groupChangeLine([
    { id: 'r1', name: 'Pair', group: true, status: 'updated' },
    { id: 'chief', name: 'Chief', status: 'updated' },
    { id: 'writer', name: 'Writer', status: 'failed', message: 'The model is not available' },
  ]), 'Changed 1 of 2 Bots. · Failed: 1 · Writer: Could not change: The model is not available · This group: Changed')
  assert.equal(groupChangeLine([{ id: 'r1', name: 'Pair', group: true, status: 'failed', message: 'Unknown group chat' }]),
    'This group: Could not change: Unknown group chat')
})
