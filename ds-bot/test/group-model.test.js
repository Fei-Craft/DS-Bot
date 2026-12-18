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
    sideCall: async (name, body) => { calls.push([name, body]) },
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
    ['room-model', { roomId: 'r1', ref: 'official/flash' }],
    ['bot', 'chief', { model: 'official/flash' }],
    ['bot', 'writer', { model: 'official/flash' }],
  ])
})

test('the thinking level of the picked model goes to the group and every member; Default clears it', async () => {
  const { menu, calls } = picker({ room: { ...room, model: 'official/flash' } })
  menu.props.onPickEffort('high')
  await settle()
  assert.deepEqual(plain(calls), [
    ['room-model', { roomId: 'r1', ref: 'official/flash', effort: 'high' }],
    ['bot', 'chief', { model: 'official/flash', effort: 'high' }],
    ['bot', 'writer', { model: 'official/flash', effort: 'high' }],
  ])
  // Default clears every member's level, and the group the first run moved to high too.
  calls.length = 0
  menu.props.onPickEffort(undefined)
  await settle()
  assert.deepEqual(plain(calls), [
    ['room-model', { roomId: 'r1', ref: 'official/flash', effort: null }],
    ['bot', 'chief', { model: 'official/flash', effort: null }],
    ['bot', 'writer', { model: 'official/flash', effort: null }],
  ])
})

test('the picker keeps its group-wide scope cue inline once the group runs on a model', () => {
  const { tree, menu } = picker({ room: { ...room, model: 'official/flash' } })
  const hint = walk(tree).find(node => node.props?.className === 'bt-gm-hint')
  assert.equal(hint, undefined)
  const scope = walk(menu.props.leading).find(node => node.props?.className === 'bt-gm-scope')
  assert.deepEqual(plain(scope?.props.children), ['All'])
  assert.equal(menu.props.label, "Change every member's model")
})

// `EffortBar` hands back the save it started and queues its next stop behind it, so a pick
// that lands while a run is out must follow that run instead of being dropped.
test('a level picked while a run is out follows it instead of being dropped', async () => {
  const calls = []
  const gates = []
  const actions = {
    updateBot: async (id, patch) => { calls.push(['bot', id, patch]) },
    sideCall: async (name, body) => { calls.push([name, body]); await new Promise(resolve => gates.push(resolve)) },
  }
  const roster = { models: MODELS, byId: Object.fromEntries(members.map(bot => [bot.id, bot])) }
  const tree = GroupModelPicker({ room: { ...room, model: 'official/flash' }, members, roster, actions })
  const menu = walk(tree).find(node => typeof node.props?.onPickEffort === 'function')
  const first = menu.props.onPickEffort('high')
  const second = menu.props.onPickEffort('low')
  await settle()
  assert.equal(gates.length, 1, 'the second run waits for the first one to finish')
  gates.shift()()
  await first
  await settle()
  assert.equal(gates.length, 1, 'the second run starts once the first one is done')
  gates.shift()()
  await second
  assert.deepEqual(plain(calls), [
    ['room-model', { roomId: 'r1', ref: 'official/flash', effort: 'high' }],
    ['bot', 'chief', { model: 'official/flash', effort: 'high' }],
    ['bot', 'writer', { model: 'official/flash', effort: 'high' }],
    ['room-model', { roomId: 'r1', ref: 'official/flash', effort: 'low' }],
    ['bot', 'chief', { model: 'official/flash', effort: 'low' }],
    ['bot', 'writer', { model: 'official/flash', effort: 'low' }],
  ])
})

// `EffortBar` calls its next pick before React commits the render that carries the first
// run's writes, so a drag back to the stop the group started on must be written again
// instead of looking unchanged against the props the first run rendered.
test('a pick that returns to the starting stop while a run is out is written again', async () => {
  const calls = []
  const gates = []
  const actions = {
    updateBot: async (id, patch) => { calls.push(['bot', id, patch]) },
    sideCall: async (name, body) => { calls.push([name, body]); await new Promise(resolve => gates.push(resolve)) },
  }
  const onPick = [{ id: 'chief', name: 'Chief', model: 'official/flash' }, { id: 'writer', name: 'Writer', model: 'official/flash' }]
  const roster = { models: MODELS, byId: Object.fromEntries(onPick.map(bot => [bot.id, bot])) }
  const tree = GroupModelPicker({ room: { ...room, model: 'official/flash' }, members: onPick, roster, actions })
  const menu = walk(tree).find(node => typeof node.props?.onPickEffort === 'function')
  const first = menu.props.onPickEffort('high')
  await settle()
  assert.equal(gates.length, 1, 'the first run is out')
  const second = menu.props.onPickEffort(undefined)
  gates.shift()()
  await first
  await settle()
  assert.equal(gates.length, 1, 'the second run follows the first one')
  gates.shift()()
  await second
  assert.deepEqual(plain(calls), [
    ['room-model', { roomId: 'r1', ref: 'official/flash', effort: 'high' }],
    ['bot', 'chief', { model: 'official/flash', effort: 'high' }],
    ['bot', 'writer', { model: 'official/flash', effort: 'high' }],
    ['room-model', { roomId: 'r1', ref: 'official/flash', effort: null }],
    ['bot', 'chief', { model: 'official/flash', effort: null }],
    ['bot', 'writer', { model: 'official/flash', effort: null }],
  ])
})

test('a model the catalog stopped serving rejects too, so the slider falls back', async () => {
  const calls = []
  const actions = {
    updateBot: async (id, patch) => { calls.push(['bot', id, patch]) },
    sideCall: async (name, body) => { calls.push([name, body]) },
  }
  const tree = GroupModelPicker({ room: { ...room, model: 'official/flash' }, members, roster: { models: [], byId: {} }, actions })
  const menu = walk(tree).find(node => typeof node.props?.onPickEffort === 'function')
  await assert.rejects(menu.props.onPickEffort('high'), /not available now/)
  assert.deepEqual(plain(calls), [])
})

test('a group write the host refuses rejects, so the slider falls back, and no member is written', async () => {
  const calls = []
  const actions = {
    updateBot: async (id, patch) => { calls.push(['bot', id, patch]) },
    sideCall: async () => { throw new Error('Choose a model API for a group chat') },
  }
  const roster = { models: MODELS, byId: Object.fromEntries(members.map(bot => [bot.id, bot])) }
  const tree = GroupModelPicker({ room: { ...room, model: 'official/flash' }, members, roster, actions })
  const menu = walk(tree).find(node => typeof node.props?.onPickEffort === 'function')
  await assert.rejects(menu.props.onPickEffort('high'), /Choose a model API for a group chat/)
  assert.deepEqual(plain(calls), [])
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
