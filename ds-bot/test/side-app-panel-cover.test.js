import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

// The panel's own behaviour for the placements that take the conversation away: a
// panel that covers it makes the chat and the column inert, and text handed to the
// chat through the panel's actions brings them back without touching the saved
// layout. The workbench's divider moves the conversation the way it is dragged.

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
  const names = ['window', 'document', 'localStorage', 'ResizeObserver', 'MutationObserver', 'requestAnimationFrame', 'cancelAnimationFrame']
  const before = Object.fromEntries(names.map(name => [name, globalThis[name]]))
  const left = { inert: false }
  const toggle = { inert: false }
  const classic = { inert: false }
  const center = { inert: false }
  const dynamicNodes = { left: [left], toggle: [toggle], classic: [classic], center: [center] }
  const observers = []
  const margin = new Map()
  const written = []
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
    querySelectorAll: selector => [
      ...(selector.includes('bt-leftcol') ? dynamicNodes.left : []),
      ...(selector.includes('bt-title-toggle') ? dynamicNodes.toggle : []),
      ...(selector.includes('.dsb-frame[data-surface="agent"] > .dsb-side') ? dynamicNodes.classic : []),
      ...(selector.includes('[data-bt-center]') ? dynamicNodes.center : []),
    ],
    addEventListener() {}, removeEventListener() {},
    head: { appendChild() {} },
    createElement: () => ({
      dataset: {}, style: {}, textContent: '',
      sheet: { cssRules: [{ style: { setProperty: (name, value) => margin.set(name, value), removeProperty: name => margin.delete(name), getPropertyValue: name => margin.get(name) ?? '', toString: () => '' } }] },
      remove() {},
    }),
  }
  globalThis.localStorage = { getItem: () => null, setItem: (key, value) => written.push([key, value]) }
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  globalThis.MutationObserver = class {
    constructor(cb) { this.cb = cb; this.active = false }
    observe() { this.active = true; observers.push(this) }
    disconnect() { this.active = false }
  }
  const emitMutation = (records) => { for (const o of observers) if (o.active) o.cb(records) }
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
  // Plugin Side Apps expose the panel's handoff without driving a built-in view.
  let handed = null
  const probe = { id: 'probe', label: 'Probe', width: { min: 280, initial: 320 } }
  const wide = { id: 'wide', label: 'Wide', width: { min: 400, initial: 400 } }
  for (const spec of [probe, wide]) {
    mod.exports.registerSideApp({
      ...spec,
      render: props => { handed = { ...props.actions, view: spec.id }; return { type: 'div', props: { className: spec.id }, children: [] } },
    })
  }
  const roster = {
    bots: [{ id: 'b1', name: 'Scout' }], rooms: [],
    byId: { b1: { id: 'b1', name: 'Scout', parts: [] } }, roomsById: {},
    mainBotIds: ['b1'], exchangeTurns: {}, models: [], sideChats: {}, browser: false,
  }
  const calls = []
  const closed = []
  const actions = {
    closeOverlay: () => closed.push('overlay'), closePanel: () => closed.push('closed'), setPanelView() {},
    browserEnsure: () => Promise.resolve(), browserShow: () => Promise.resolve(),
    draftInsert: (...args) => calls.push(args),
  }
  const draw = (mode, overlay = false, attachRefs, { room = 1000, view = 'probe', fixedColumn, leaving = false } = {}) => harness.render(harness.React.createElement(mod.exports.BotPanel, {
    pane: { id: 'b1', view, renaming: false, tab: null, side: null },
    leaving, room, overlay, mode, fixedColumn, roster: view === 'browser' ? { ...roster, browser: true } : roster, actions,
    useSessions: sel => sel({ ids: [], byId: {}, projectionsBySession: {} }),
    useSessionStatus: sel => sel(new Map()),
    useActivity: sel => sel({}),
    useWork: sel => sel({ bots: {}, rooms: {}, approvals: [], waiting: {} }),
    useBrowserTabs: sel => sel(view === 'browser' ? { b1: { active: 't1', ids: ['t1'] } } : {}),
    useBrowserPages: sel => sel(view === 'browser' ? { t1: { url: 'http://localhost:3000', consoleErrors: [{ message: 'Preview error' }] } } : {}),
    useBrowserHolds: sel => sel({}),
    useComputer: sel => sel({}),
  }), attachRefs)
  return { draw, left, toggle, classic, center, dynamicNodes, emitMutation, margin, written, calls, closed, handed: () => handed }
}

const panelOf = tree => findAll(tree, node => node.props?.className === 'bt-panel')[0]
const gripOf = tree => findAll(tree, node => node.props?.className === 'bt-panel-grip')[0]

test('the Classic workbench starts after its grid column and adds only the panel width', async (t) => {
  const { draw, margin } = await withPanel(t)
  const panel = { getBoundingClientRect: () => ({ width: 720 }) }
  const attach = tree => { panelOf(tree).props.ref.current = panel }
  const tree = draw('workbench', false, attach, { fixedColumn: 280 })
  assert.equal(panelOf(tree).props.style['--bt-left-inset'], '280px')
  assert.equal(margin.get('margin-left'), '720px', 'the grid already reserves the 280px sidebar')
  draw('workbench', false, attach, { fixedColumn: 280, leaving: true })
  assert.equal(margin.has('margin-left'), false)
})

test('dismissal releases the Classic sidebar and chat before focusing the opener', async (t) => {
  const { draw, classic, center } = await withPanel(t)
  const active = {}
  let focused = false
  const opener = { focus: () => { focused = !classic.inert && !center.inert } }
  document.activeElement = opener
  const panel = { contains: element => element === active }
  const attach = tree => { panelOf(tree).props.ref.current = panel }
  draw('fullscreen', false, attach)
  assert.equal(classic.inert, true)
  assert.equal(center.inert, true)
  document.activeElement = active
  draw('fullscreen', false, attach, { leaving: true })
  assert.equal(focused, true)
  assert.equal(classic.inert, false)
})

test('BrowserView Add to chat clears covering mode', async (t) => {
  const { draw, calls, center } = await withPanel(t)
  const render = () => draw('fullscreen', false, undefined, { view: 'browser' })
  const tree = render()
  assert.equal(center.inert, true)
  findAll(tree, node => node.props?.className === 'bt-preview-err-btn')[0].props.onClick()
  const add = findAll(render(), node => node.type === 'button' && node.children.includes('Add to chat'))[0]
  add.props.onClick()
  assert.equal(calls[0][0], 'b1')
  assert.match(calls[0][1], /Preview error/)
  assert.equal(panelOf(render()).props['data-mode'], 'sidebar')
  assert.equal(center.inert, false)
})

test('a panel that covers the conversation makes it inert, and Add to chat hands it back', async (t) => {
  const { draw, left, center, written, calls, handed } = await withPanel(t)
  // Beside the conversation: both stay reachable.
  draw('workbench')
  assert.equal(left.inert, false)
  assert.equal(center.inert, false)

  // Too narrow to sit beside it, so it covers.
  let tree = draw('workbench', true)
  assert.equal(panelOf(tree).props['data-overlay'], true)
  assert.equal(left.inert, true, 'the left column is inert while a panel covers it')
  assert.equal(center.inert, true, 'the conversation is inert while a panel covers it')

  const actions = handed()
  assert.equal(typeof actions?.draftInsert, 'function', 'the view receives the panel actions')
  actions.draftInsert('session-1', 'add this to the chat')
  assert.deepEqual(calls.at(-1), ['session-1', 'add this to the chat'], 'the text reaches the chat unchanged')

  tree = draw('workbench', true)
  assert.equal(left.inert, false, 'the column is reachable again')
  assert.equal(center.inert, false, 'the conversation is reachable again')
  assert.equal(panelOf(tree).props['data-overlay'], undefined, 'the panel no longer covers the conversation')
  assert.equal(panelOf(tree).props['data-mode'], 'sidebar')
  assert.deepEqual(written.filter(([k]) => k !== 'ds-bot:panel-tabs'), [], 'the saved layout is untouched')
})

test('a full screen covers the conversation and hands it back the same way', async (t) => {
  const { draw, left, center, handed } = await withPanel(t)
  draw('fullscreen')
  assert.equal(left.inert, true)
  assert.equal(center.inert, true)
  handed().draftInsert('session-1', 'text')
  const panel = panelOf(draw('fullscreen'))
  assert.equal(panel.props['data-mode'], 'sidebar')
  assert.equal(left.inert, false)
  assert.equal(center.inert, false)
})

test('Add to chat in a window too narrow for the panel puts the panel away', async (t) => {
  const { draw, left, center, written, calls, closed, handed } = await withPanel(t)
  // A 390px window with an App that needs 400px beside a 420px chat: the sidebar can
  // never stand in, so the panel has to leave instead of drawing over the chat.
  let tree = draw('workbench', true, undefined, { room: 390, view: 'wide' })
  assert.equal(panelOf(tree).props['data-overlay'], true)
  assert.equal(left.inert, true)
  assert.equal(center.inert, true)

  handed().draftInsert('session-1', 'add this to the chat')
  assert.deepEqual(calls.at(-1), ['session-1', 'add this to the chat'], 'the text reaches the chat unchanged')
  assert.deepEqual(closed, ['closed'], 'the panel leaves the chat the whole window')
  tree = draw('workbench', true, undefined, { room: 390, view: 'wide' })
  assert.equal(left.inert, false, 'the column is reachable while the panel leaves')
  assert.equal(center.inert, false, 'the conversation is reachable while the panel leaves')
  assert.equal(panelOf(tree).props['data-overlay'], true, 'it never stands in as a sidebar that cannot fit')
  assert.deepEqual(written.filter(([k]) => k !== 'ds-bot:panel-tabs'), [], 'the saved layout is untouched')
})

test('Add to chat stands the panel in the sidebar once the room holds both', async (t) => {
  const { draw, left, center, closed, handed } = await withPanel(t)
  // 768px wide minus a 280px column: 488px of room, short of 400 + 420.
  draw('workbench', true, undefined, { room: 488, view: 'wide' })
  handed().draftInsert('session-1', 'text')
  assert.deepEqual(closed, ['closed'], 'too little room: the panel leaves')
  // With the column gone the room holds the App's minimum and the chat's: it stays.
  let tree = draw('workbench', true, undefined, { room: 820, view: 'wide' })
  handed().draftInsert('session-1', 'text')
  tree = draw('workbench', true, undefined, { room: 820, view: 'wide' })
  assert.equal(closed.length, 1, 'enough room: the panel stays')
  assert.equal(panelOf(tree).props['data-mode'], 'sidebar')
  assert.equal(panelOf(tree).props['data-overlay'], undefined)
  assert.equal(left.inert, false)
  assert.equal(center.inert, false)
})

test('the workbench divider moves the conversation in the direction it is dragged', async (t) => {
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
  const chatWidth = () => panelStyle.get('--bt-workbench-chat')
  const start = clientX => { const tree = draw('workbench', false, wire); gripOf(tree).props.onPointerDown({ button: 0, pointerId: 1, clientX, preventDefault() {}, currentTarget: grip }) }
  const move = clientX => listeners.get('pointermove')({ clientX })
  const end = clientX => listeners.get('pointerup')({ type: 'pointerup', clientX })

  // The divider sits between the panel and the conversation: 440 px of chat to start.
  start(900)
  move(910)
  assert.equal(chatWidth(), '430px', 'dragging right shrinks the conversation')
  end(910)
  start(900)
  move(850)
  assert.equal(chatWidth(), '480px', 'dragging left grows the conversation')
  end(850)
  start(900)
  move(1400)
  assert.equal(chatWidth(), '420px', 'a long right drag stops at the minimum')
  move(0)
  assert.equal(chatWidth(), '640px', 'a long left drag stops at the maximum')
  end(0)
})

test('a covering panel locks the floating sidebar toggle and re-locks late-mounted or replaced shell columns', async (t) => {
  const { draw, left, toggle, center, dynamicNodes, emitMutation } = await withPanel(t)
  // Start with sidebar hidden (no .bt-leftcol mounted yet) and floating .bt-title-toggle present.
  dynamicNodes.left = []
  draw('fullscreen')
  assert.equal(toggle.inert, true, 'floating sidebar toggle is inert behind a covering panel')
  assert.equal(center.inert, true, 'center column is inert behind a covering panel')

  // Simulate late-mounted .bt-leftcol and host-replaced [data-bt-center] while panel stays covering.
  const lateLeft = { inert: false }
  const nextCenter = { inert: false }
  dynamicNodes.left = [lateLeft]
  dynamicNodes.center = [nextCenter]
  // Streaming chat mutations inside [data-bt-flow] are ignored, whereas body childList mutations re-sync inert.
  emitMutation([{ type: 'childList', target: { nodeType: 1, closest: sel => (sel.includes('data-bt-flow') ? {} : null) } }])
  assert.equal(lateLeft.inert, false, 'streaming chat flow churn does not rescan')
  emitMutation([{ type: 'childList', target: document.body }])
  assert.equal(lateLeft.inert, true, 'late-mounted .bt-leftcol becomes inert while covering panel stays open')
  assert.equal(nextCenter.inert, true, 'replaced [data-bt-center] becomes inert while covering panel stays open')
  assert.equal(center.inert, false, 'removed previous center node releases its inert lock')

  // Leaving releases every held node cleanly.
  draw('fullscreen', false, undefined, { leaving: true })
  assert.equal(toggle.inert, false)
  assert.equal(lateLeft.inert, false)
  assert.equal(nextCenter.inert, false)
  assert.equal(left.inert, false)
})

test('a panel in separate window mode omits the resize grip and never writes main-window docked width', async (t) => {
  const { draw, written } = await withPanel(t)
  const windowTree = draw('window', false, undefined, { room: 720 })
  assert.equal(panelOf(windowTree).props['data-mode'], 'window')
  assert.equal(gripOf(windowTree), undefined, 'separate window relies on OS window resize, not an inner docked grip')
  assert.deepEqual(written.filter(([k]) => k !== 'ds-bot:panel-tabs'), [], 'window mode never touches ds-bot:browser-width')

  const sidebarTree = draw('sidebar', false, undefined, { room: 1200 })
  assert.ok(gripOf(sidebarTree), 'docked sidebar mode keeps its resize grip')
})

test('reopening a covering panel during its linger exit resets revealed and dismissed state', async (t) => {
  const { draw, left, center, handed } = await withPanel(t)
  // Narrow fullscreen: Add to chat sets dismissed=true and begins leaving.
  let tree = draw('fullscreen', false, undefined, { room: 480, view: 'wide' })
  assert.equal(center.inert, true)
  handed().draftInsert('session-1', 'narrow text')
  tree = draw('fullscreen', false, undefined, { room: 480, view: 'wide', leaving: true })
  assert.equal(center.inert, false)
  // Reopen the same subject within 300ms (leaving: true -> false) without unmounting.
  tree = draw('fullscreen', false, undefined, { room: 480, view: 'wide', leaving: false })
  assert.equal(panelOf(tree).props['data-mode'], 'fullscreen')
  assert.equal(panelOf(tree).props['data-overlay'], true)
  assert.equal(center.inert, true, 'dismissed resets on reopen so covering panel re-locks the chat')
  assert.equal(left.inert, true)

  // Wide fullscreen: Add to chat sets revealed=true (docks as sidebar), then closes and reopens within 300ms.
  tree = draw('fullscreen', false, undefined, { room: 1200, view: 'wide' })
  handed().draftInsert('session-1', 'wide text')
  tree = draw('fullscreen', false, undefined, { room: 1200, view: 'wide' })
  assert.equal(panelOf(tree).props['data-mode'], 'sidebar')
  tree = draw('fullscreen', false, undefined, { room: 1200, view: 'wide', leaving: true })
  assert.equal(panelOf(tree).props['data-mode'], 'sidebar', 'linger exit keeps docked placement while leaving')
  tree = draw('fullscreen', false, undefined, { room: 1200, view: 'wide', leaving: false })
  assert.equal(panelOf(tree).props['data-mode'], 'fullscreen', 'reopening resets revealed back to fullscreen')
  assert.equal(panelOf(tree).props['data-overlay'], true)
  assert.equal(center.inert, true)
})
