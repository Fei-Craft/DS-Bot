import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

// The two settings carriers of the Side App layout (docs/plans/2026-11-25-side-app-workbench.md):
// the team default in Appearance and a Bot's or group chat's own choice beside its chat
// background. Both must be the canonical SelectMenu, five placements in one order, and
// "Follow global" only where a chat can inherit.

async function load() {
  const code = await loadClientBundle(`
    export { AppearancePage, SideAppLayoutSection } from './src/client/appearance-page.js'
  `)
  const harness = makeStatefulReact()
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
    id === 'react-dom'
      ? { createPortal: el => el }
      : harness.React
  ))
  return { harness, ...mod.exports }
}

const find = (tree, match) => {
  if (Array.isArray(tree)) {
    for (const child of tree) {
      const found = find(child, match)
      if (found) return found
    }
    return undefined
  }
  if (!tree || typeof tree !== 'object') return undefined
  if (match(tree)) return tree
  return find(tree.children ?? [], match)
}
const findAll = (tree, match, out = []) => {
  if (Array.isArray(tree)) {
    for (const child of tree) findAll(child, match, out)
    return out
  }
  if (!tree || typeof tree !== 'object') return out
  if (match(tree)) out.push(tree)
  findAll(tree.children ?? [], match, out)
  return out
}
const textOf = node => (typeof node === 'string' || typeof node === 'number'
  ? String(node)
  : Array.isArray(node)
    ? node.map(textOf).join('')
    : (node?.children ?? []).map(textOf).join(''))
const triggerIn = (tree, label) => findAll(tree, node => node.type === 'button' && node.props?.['aria-label'] === label && node.props?.['aria-haspopup'] === 'listbox')[0]
const optionLabels = tree => findAll(tree, node => node.props?.role === 'option').map(textOf)
const openOptions = (harness, draw, trigger) => {
  trigger().props.onClick({ detail: 1 })
  return harness.render(draw())
}

function withWindow(t) {
  const names = ['window', 'document', 'requestAnimationFrame', 'cancelAnimationFrame']
  const before = Object.fromEntries(names.map(name => [name, globalThis[name]]))
  globalThis.window = {
    innerWidth: 1440,
    innerHeight: 900,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
  }
  globalThis.document = { body: { dataset: {}, hasAttribute: () => false }, documentElement: { dataset: {}, style: {} }, activeElement: null }
  globalThis.requestAnimationFrame = run => setTimeout(() => run(performance.now()), 0)
  globalThis.cancelAnimationFrame = id => clearTimeout(id)
  t.after(() => {
    for (const name of names) {
      if (before[name] === undefined) delete globalThis[name]
      else globalThis[name] = before[name]
    }
  })
}

const colors = { bg: '#fafafa', sidebar: '#f0f0f0', bubble: '#eeeeee', card: '#ffffff', text: '#111111', user: '#222222', userText: '#ffffff', accent: '#4d6bfe' }

function page({ harness, AppearancePage, prefs }) {
  const picked = []
  const actions = { setPrefs: change => { picked.push(change); return Promise.resolve() } }
  const Section = ({ children }) => harness.React.createElement('div', null, children)
  const Row = ({ label, hint, children }) => harness.React.createElement('div', { 'data-row': label, 'data-hint': hint }, children)
  const roster = { bots: [{ id: 'chief', name: 'Chief' }], byId: { chief: { id: 'chief', name: 'Chief' } }, mainBotIds: ['chief'], prefs: { theme: 'deepseek', themes: { 'my-custom': { label: 'Custom', light: colors, dark: colors } }, ...prefs } }
  const draw = () => harness.React.createElement(AppearancePage, {
    roster, actions, run: p => p, Section, Row, Choice: () => null, Switch: () => null, ownWindow: false,
  })
  return { picked, draw }
}

test('the Appearance page offers the five placements in one SelectMenu, following the team default', async (t) => {
  withWindow(t)
  const { harness, AppearancePage } = await load()
  const current = page({ harness, AppearancePage, prefs: { sideAppLayout: 'workbench' } })
  let tree = harness.render(current.draw())

  // The canonical carrier, in the same section order the design names: after Density.
  const row = find(tree, node => node.props?.['data-row'] === 'Side App layout')
  assert.ok(row, 'the Appearance page carries a Side App layout row')
  assert.equal(findAll(tree, node => node.type === 'select').length, 0, 'never a raw HTML <select>')
  assert.equal(findAll(tree, node => node.props?.role === 'switch').length, 0, 'never a hand-rolled switch')

  const trigger = () => triggerIn(tree, 'Side App layout')
  assert.ok(trigger(), 'the row uses the SelectMenu trigger')
  assert.equal(trigger().props['data-value'], 'workbench')
  assert.equal(textOf(trigger()), 'Workbench')

  tree = openOptions(harness, current.draw, trigger)
  assert.deepEqual(optionLabels(tree), ['Sidebar', 'Drawer', 'Workbench', 'Full screen', 'Separate window'])
  const options = findAll(tree, node => node.props?.role === 'option')
  assert.equal(options[2].props['aria-selected'], true, 'the saved layout is the selected one')

  // Picking one saves the team default through the regular prefs channel.
  options[1].props.onClick()
  assert.deepEqual(current.picked.at(-1), { sideAppLayout: 'drawer' })

  // An absent value draws the fallback, and so does a value a newer host wrote.
  for (const sideAppLayout of [undefined, 'floating']) {
    const other = page({ harness, AppearancePage, prefs: { sideAppLayout } })
    tree = harness.render(other.draw())
    assert.equal(triggerIn(tree, 'Side App layout').props['data-value'], 'sidebar', String(sideAppLayout))
    assert.equal(textOf(triggerIn(tree, 'Side App layout')), 'Sidebar')
  }
})

function chat({ harness, SideAppLayoutSection, owner, ownerKind, prefs, disabled = false }) {
  const saved = []
  const actions = { setChatSideAppLayout: body => { saved.push(body); return Promise.resolve() } }
  const Section = ({ title, children }) => harness.React.createElement('div', { 'data-section': title }, children)
  const Row = ({ label, hint, children }) => harness.React.createElement('div', { 'data-row': label, 'data-hint': hint }, children)
  const draw = () => harness.React.createElement(SideAppLayoutSection, {
    owner, ownerKind, actions, run: p => p, Section, Row, prefs, disabled,
  })
  return { saved, draw }
}

test('a chat starts on Follow global, names what it inherits, and can clear back to it', async (t) => {
  withWindow(t)
  const { harness, SideAppLayoutSection } = await load()
  const inherited = chat({ harness, SideAppLayoutSection, owner: { id: 'writer' }, ownerKind: 'bot', prefs: { sideAppLayout: 'drawer' } })
  let tree = harness.render(inherited.draw())

  const row = () => find(tree, node => node.props?.['data-row'] === 'Side App layout')
  assert.ok(row(), 'the chat settings carry the layout row')
  assert.match(String(row().props['data-hint']), /Drawer/, 'the hint names the inherited layout')
  const trigger = () => triggerIn(tree, 'Side App layout')
  assert.equal(trigger().props['data-value'], 'follow-global')

  // The chat's list starts with the inherited choice, then the five placements.
  tree = openOptions(harness, inherited.draw, trigger)
  assert.deepEqual(optionLabels(tree), ['Follow global', 'Sidebar', 'Drawer', 'Workbench', 'Full screen', 'Separate window'])
  const options = findAll(tree, node => node.props?.role === 'option')
  assert.equal(options[0].props['aria-selected'], true)

  options[3].props.onClick()
  assert.deepEqual(inherited.saved.at(-1), { botId: 'writer', layout: 'workbench' })
  assert.equal(triggerIn(harness.render(inherited.draw()), 'Side App layout').props['data-value'], 'follow-global', 'the host state stays the source of truth')

  // A chat with an explicit layout clears it by picking Follow global; picking the value
  // it already has is a no-op, so only a real override can be cleared.
  const explicit = chat({ harness, SideAppLayoutSection, owner: { id: 'writer', sideAppLayout: 'workbench' }, ownerKind: 'bot', prefs: { sideAppLayout: 'drawer' } })
  tree = harness.render(explicit.draw())
  tree = openOptions(harness, explicit.draw, () => triggerIn(tree, 'Side App layout'))
  const listed = findAll(tree, node => node.props?.role === 'option')
  assert.equal(listed.length, 6)
  listed[0].props.onClick()
  assert.deepEqual(explicit.saved.at(-1), { botId: 'writer', layout: null })
})

test('an explicit choice shows itself, and a separate window says where it opens', async (t) => {
  withWindow(t)
  const { harness, SideAppLayoutSection } = await load()
  const own = chat({ harness, SideAppLayoutSection, owner: { id: 'writer', sideAppLayout: 'window' }, ownerKind: 'bot', prefs: { sideAppLayout: 'drawer' } })
  const tree = harness.render(own.draw())
  const trigger = triggerIn(tree, 'Side App layout')
  assert.equal(trigger.props['data-value'], 'window')
  assert.equal(textOf(trigger), 'Separate window')
  const hintOf = () => String(find(harness.render(own.draw()), node => node.props?.['data-row'] === 'Side App layout').props['data-hint'])
  // Everywhere but the desktop app the panel stays docked, and says so.
  assert.match(hintOf(), /desktop app/)
  assert.match(hintOf(), /stays docked/)
  // The desktop app opens it in a window of its own.
  globalThis.dsBotApp = {}
  t.after(() => { delete globalThis.dsBotApp })
  assert.match(hintOf(), /own window/)
  assert.doesNotMatch(hintOf(), /Following global/, 'an explicit choice does not claim to follow the team')
  delete globalThis.dsBotApp
  // The separate window's preload exposes dsBotSideApp and not dsBotApp.
  globalThis.dsBotSideApp = {}
  t.after(() => { delete globalThis.dsBotSideApp })
  assert.match(hintOf(), /own window/)
  assert.doesNotMatch(hintOf(), /desktop app/)
  delete globalThis.dsBotSideApp
  assert.match(hintOf(), /desktop app/)

  // A value a newer host wrote is no override here: the chat follows the team again.
  const stale = chat({ harness, SideAppLayoutSection, owner: { id: 'writer', sideAppLayout: 'floating' }, ownerKind: 'bot', prefs: { sideAppLayout: 'workbench' } })
  const staleTree = harness.render(stale.draw())
  assert.equal(triggerIn(staleTree, 'Side App layout').props['data-value'], 'follow-global')
})

test('the Appearance page in the separate window treats that window as its own', async (t) => {
  withWindow(t)
  const { harness, AppearancePage } = await load()
  const prevApp = globalThis.dsBotApp
  const prevSide = globalThis.dsBotSideApp
  t.after(() => {
    if (prevApp === undefined) delete globalThis.dsBotApp
    else globalThis.dsBotApp = prevApp
    if (prevSide === undefined) delete globalThis.dsBotSideApp
    else globalThis.dsBotSideApp = prevSide
  })
  delete globalThis.dsBotApp
  delete globalThis.dsBotSideApp
  const hintOf = () => String(find(
    harness.render(page({ harness, AppearancePage, prefs: { sideAppLayout: 'window' } }).draw()),
    node => node.props?.['data-row'] === 'Side App layout',
  ).props['data-hint'])
  assert.match(hintOf(), /desktop app/)
  globalThis.dsBotSideApp = {}
  assert.match(hintOf(), /own window/)
  assert.doesNotMatch(hintOf(), /desktop app/)
})

test('a group chat saves through its own id, and a read-only window cannot change it', async (t) => {
  withWindow(t)
  const { harness, SideAppLayoutSection } = await load()
  const room = chat({ harness, SideAppLayoutSection, owner: { id: 'desk' }, ownerKind: 'room', prefs: { sideAppLayout: 'sidebar' } })
  let tree = harness.render(room.draw())
  tree = openOptions(harness, room.draw, () => triggerIn(tree, 'Side App layout'))
  findAll(tree, node => node.props?.role === 'option')[2].props.onClick()
  assert.deepEqual(room.saved.at(-1), { roomId: 'desk', layout: 'drawer' })

  const frozen = chat({ harness, SideAppLayoutSection, owner: { id: 'writer', sideAppLayout: 'drawer' }, ownerKind: 'bot', prefs: {}, disabled: true })
  const frozenTree = harness.render(frozen.draw())
  assert.equal(triggerIn(frozenTree, 'Side App layout').props.disabled, true)
})
