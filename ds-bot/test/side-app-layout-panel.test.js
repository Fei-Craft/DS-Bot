import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

// The panel's own wiring for the new placements (the pure geometry lives in
// side-app-mode.test.js): the drawn mode reaches the DOM as `data-mode`, only the
// workbench and drawer keep a grip, and a full screen takes the conversation and the
// left column out of reach until it leaves.

function findAll(node, match, out = []) {
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, match, out)
    return out
  }
  if (!node || typeof node !== 'object') return out
  if (match(node)) out.push(node)
  findAll(node.children ?? [], match, out)
  return out
}

async function withPanel(t) {
  const code = await loadClientBundle(`
    export { BotPanel } from './src/client/browser-pane.js'
  `)
  const harness = makeStatefulReact()
  const mod = { exports: {} }
  const before = Object.fromEntries(['window', 'document', 'localStorage', 'ResizeObserver', 'requestAnimationFrame', 'cancelAnimationFrame'].map(name => [name, globalThis[name]]))
  const left = { inert: false }
  const center = { inert: false }
  globalThis.window = {
    innerWidth: 1440, innerHeight: 900,
    addEventListener() {}, removeEventListener() {},
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
  }
  globalThis.document = {
    body: { dataset: {} },
    documentElement: { style: { setProperty() {}, removeProperty() {} }, hasAttribute: () => false },
    activeElement: null,
    querySelector: () => null,
    querySelectorAll: selector => (String(selector).includes('bt-leftcol') ? [left, center] : []),
    addEventListener() {}, removeEventListener() {},
    head: { appendChild() {} },
    createElement: () => ({
      dataset: {}, style: {}, textContent: '',
      sheet: { cssRules: [{ style: { setProperty() {}, removeProperty() {}, toString: () => '' } }] },
      remove() {},
    }),
  }
  globalThis.localStorage = { getItem: () => null, setItem() {} }
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  globalThis.requestAnimationFrame = () => 0
  globalThis.cancelAnimationFrame = () => {}
  t.after(() => {
    harness.unmount()
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete globalThis[name]
      else globalThis[name] = value
    }
  })
  new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (id === 'react-dom' ? { createPortal: el => el } : harness.React))
  const roster = {
    bots: [{ id: 'b1', name: 'Scout' }], rooms: [],
    byId: { b1: { id: 'b1', name: 'Scout', parts: [] } }, roomsById: {},
    mainBotIds: ['b1'], exchangeTurns: {}, models: [], sideChats: {}, browser: false,
  }
  const actions = { closeOverlay() {}, closePanel() {}, setPanelView() {}, browserShow: () => Promise.resolve() }
  const draw = mode => harness.render(harness.React.createElement(mod.exports.BotPanel, {
    pane: { id: 'b1', view: 'details', renaming: false, tab: null, side: null },
    leaving: false, room: 1000, overlay: false, mode, roster, actions,
    useSessions: sel => sel({ ids: [], byId: {}, projectionsBySession: {} }),
    useSessionStatus: sel => sel(new Map()),
    useActivity: sel => sel({}),
    useWork: sel => sel({ bots: {}, rooms: {}, approvals: [], waiting: {} }),
    useBrowserTabs: sel => sel({}),
    useBrowserPages: sel => sel({}),
    useBrowserHolds: sel => sel({}),
    useComputer: sel => sel({}),
  }))
  return { harness, draw, left, center }
}

const panelOf = tree => findAll(tree, node => node.props?.className === 'bt-panel')[0]
const gripOf = tree => findAll(tree, node => node.props?.className === 'bt-panel-grip')[0]

test('each placement reaches the DOM as its own mode, and only drawer and workbench keep a grip', async (t) => {
  const { draw } = await withPanel(t)
  for (const mode of ['sidebar', 'drawer', 'workbench', 'fullscreen']) {
    const tree = draw(mode)
    const panel = panelOf(tree)
    assert.ok(panel, mode)
    assert.equal(panel.props['data-mode'], mode, mode)
    if (mode === 'fullscreen') {
      assert.equal(gripOf(tree), undefined, 'a full screen has nothing to drag')
      continue
    }
    const grip = gripOf(tree)
    assert.ok(grip, `${mode} keeps its grip`)
    assert.equal(grip.props['data-edge'], mode === 'workbench' ? 'right' : undefined, mode)
  }
})

test('a full screen takes the conversation and the left column out of reach, and gives them back', async (t) => {
  const { draw, left, center } = await withPanel(t)
  draw('workbench')
  assert.equal(left.inert, false, 'the workbench keeps the conversation reachable')
  assert.equal(center.inert, false)
  draw('fullscreen')
  assert.equal(left.inert, true, 'the left column is inert under a full screen')
  assert.equal(center.inert, true, 'the conversation is inert under a full screen')
  // Coming back to a placement that sits beside the conversation releases both.
  draw('sidebar')
  assert.equal(left.inert, false)
  assert.equal(center.inert, false)
})

test('the workbench hands its own sizes to the panel and the chat width it keeps', async (t) => {
  const { draw } = await withPanel(t)
  const workbench = panelOf(draw('workbench'))
  assert.match(workbench.props.style['--bt-workbench-chat'], /^\d+px$/)
  // Switching to the sidebar drops the workbench's chat width again.
  const sidebar = panelOf(draw('sidebar'))
  assert.match(sidebar.props.style['--bt-panel-w'], /^\d+px$/)
})
