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
    export { registerSideApp } from './src/client/side-apps.js'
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
  // A plugin Side App stands in for the view: it is the renderer that receives the
  // panel's actions, which is how text is handed to the conversation.
  let handed = null
  mod.exports.registerSideApp({
    id: 'probe', label: 'Probe', width: { min: 280, initial: 320 },
    render: props => { handed = props.actions; return { type: 'div', props: { className: 'probe' }, children: [] } },
  })
  const roster = {
    bots: [{ id: 'b1', name: 'Scout' }], rooms: [],
    byId: { b1: { id: 'b1', name: 'Scout', parts: [] } }, roomsById: {},
    mainBotIds: ['b1'], exchangeTurns: {}, models: [], sideChats: {}, browser: false,
  }
  const actions = { closeOverlay() {}, closePanel() {}, setPanelView() {}, browserShow: () => Promise.resolve() }
  const draw = (mode, extra = {}, attachRefs) => harness.render(harness.React.createElement(mod.exports.BotPanel, {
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
    ...extra,
  }), attachRefs)
  return { harness, draw, left, center, handed: () => handed }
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

// The workbench's divider sits between the panel (left) and the conversation (right):
// dragging it right must hand the conversation less room, and dragging it left more.
test('the workbench divider moves the conversation in the drag\'s direction', async (t) => {
  const { draw } = await withPanel(t)
  const panelStyle = new Map()
  const panel = {
    isConnected: true,
    style: {
      setProperty: (name, value) => panelStyle.set(name, value),
      removeProperty: name => panelStyle.delete(name),
      get width() { return '' }, set width(_) {},
    },
    getBoundingClientRect: () => ({ width: 520, left: 280, right: 800, top: 0, bottom: 900 }),
  }
  const listeners = new Map()
  const grip = {
    setPointerCapture() {}, releasePointerCapture() {},
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: type => listeners.delete(type),
  }
  const wire = tree => {
    const walk = node => {
      if (Array.isArray(node)) { node.forEach(walk); return }
      if (!node || typeof node !== 'object') return
      const ref = node.props?.ref
      if (ref && typeof ref === 'object') {
        if (node.props?.className === 'bt-panel') ref.current = panel
        else if (node.props?.className === 'bt-panel-grip') ref.current = grip
      }
      walk(node.children ?? [])
    }
    walk(tree)
  }
  const drawn = []
  const actions = { closeOverlay() {}, closePanel() {}, setPanelView() {}, draftInsert: (...args) => drawn.push(args) }
  const render = () => draw('workbench', { actions }, wire)
  let tree = render()
  const gripNode = () => findAll(tree, node => node.props?.className === 'bt-panel-grip')[0]
  const chatWidth = () => panelStyle.get('--bt-workbench-chat')

  const start = (clientX) => {
    tree = render()
    gripNode().props.onPointerDown({
      button: 0, pointerId: 1, clientX, preventDefault() {}, currentTarget: grip,
    })
  }
  const move = (clientX) => listeners.get('pointermove')({ clientX })
  const end = (clientX) => listeners.get('pointerup')({ type: 'pointerup', clientX })

  // Chat starts at its default 440 px; 10 px to the right leaves it 430.
  start(900)
  move(910)
  assert.equal(chatWidth(), '430px', 'dragging the divider right shrinks the conversation')
  end(910)

  // 50 px back to the left returns it to 480.
  start(900)
  move(850)
  assert.equal(chatWidth(), '480px', 'dragging the divider left grows the conversation')
  end(850)

  // The 420–640 range still holds in both directions.
  start(900)
  move(1400)
  assert.equal(chatWidth(), '420px', 'a long right drag stops at the minimum')
  move(0)
  assert.equal(chatWidth(), '640px', 'a long left drag stops at the maximum')
  end(0)
})

// A panel that covers the conversation (a full screen, or the workbench and drawer when
// the window is too narrow to sit beside it) must take the chat and the column out of
// reach, and text handed to the chat must bring them back while keeping the draft.
test('a covering panel blocks the conversation and hands it back on Add to chat', async (t) => {
  const { draw, left, center, handed } = await withPanel(t)
  const calls = []
  const actions = { closeOverlay() {}, closePanel() {}, setPanelView() {}, draftInsert: (...args) => calls.push(args) }
  const pane = { id: 'b1', view: 'probe', renaming: false, tab: null, side: null }
  let tree = draw('workbench', { overlay: true, actions, pane })
  assert.equal(panelOf(tree).props['data-overlay'], true)
  assert.equal(left.inert, true, 'the left column is inert while a panel covers it')
  assert.equal(center.inert, true, 'the conversation is inert while a panel covers it')

  const holder = handed()
  assert.ok(holder && typeof holder.draftInsert === 'function', 'a rendered view receives the panel actions')
  holder.draftInsert('session-1', 'add this to the chat')
  assert.deepEqual(calls.at(-1), ['session-1', 'add this to the chat'], 'the text still reaches the chat')

  tree = draw('workbench', { overlay: true, actions, pane })
  assert.equal(left.inert, false, 'the column is reachable again')
  assert.equal(center.inert, false, 'the conversation is reachable again')
  const after = panelOf(tree)
  assert.ok(after.props['data-overlay'] !== true || after.props['data-mode'] === 'sidebar', 'the panel no longer covers the conversation')
})
