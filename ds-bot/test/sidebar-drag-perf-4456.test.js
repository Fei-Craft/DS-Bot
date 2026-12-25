import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import { buildSync } from 'esbuild'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const require = createRequire(import.meta.url)
const React = require('react')
const { createElement: h, act, useSyncExternalStore } = React
const ReactDOM = require('react-dom')
const { createRoot } = require('react-dom/client')

const here = dirname(fileURLToPath(import.meta.url))
const PLUGIN = join(here, '..')
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, 'dev', 'harness'), 'package.json'))('jsdom')
const sidebarEntry = join(here, '..', 'src', 'client', 'sidebar.js')

const bundled = buildSync({
  entryPoints: [sidebarEntry],
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  logLevel: 'silent',
}).outputFiles[0].text

function loadSidebar() {
  const Icon = props => h('svg', { 'data-icon': true, ...props })
  const primitives = {
    FishLogo: Icon,
    Button: ({ children, ...props }) => h('button', { type: 'button', ...props }, children),
    ConnectionIndicator: () => null,
    Modal: ({ open, children }) => (open === false ? null : h('div', { role: 'dialog' }, children)),
    Tooltip: ({ children }) => children ?? null,
    IconAgentPresetOutlineMedium: Icon,
    IconArchiveOutlineMedium: Icon,
    IconDownloadOutlineRegular: Icon,
    IconLoadingOutlineRegular: Icon,
    IconPersonalizationOutlineMedium: Icon,
    IconSettingsOutlineMedium: Icon,
    IconUserOutlineMedium: Icon,
  }
  const module = { exports: {} }
  runInNewContext(bundled, {
    module,
    exports: module.exports,
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    CSS: { escape: value => String(value) },
    ResizeObserver: globalThis.ResizeObserver,
    getComputedStyle: (...args) => globalThis.getComputedStyle(...args),
    requestAnimationFrame: (...args) => globalThis.requestAnimationFrame(...args),
    cancelAnimationFrame: (...args) => globalThis.cancelAnimationFrame(...args),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    performance,
    Promise,
    console,
    require: (id) => {
      if (id === 'react') return React
      if (id === 'react-dom') return ReactDOM
      if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitives
      throw new Error(`unexpected module: ${id}`)
    },
  })
  return module.exports
}

function observable(initial) {
  let value = initial
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set: (next) => {
      value = typeof next === 'function' ? next(value) : next
      for (const listener of Array.from(listeners)) listener()
    },
  }
}

function makeSelectorHook(source) {
  return (pick = value => value) => useSyncExternalStore(
    source.subscribe,
    () => pick(source.getSnapshot()),
  )
}

async function withSidebarDom(t, run) {
  const dom = new JSDOM('<!doctype html><html><body><div data-bt-center></div><div class="bt-pane" style="left:280px"></div><div id="mount"></div></body></html>', { url: 'http://localhost/' })
  const win = dom.window
  const rafQueue = new Map()
  let nextRaf = 1
  const fakeRaf = (cb) => {
    const id = nextRaf++
    rafQueue.set(id, cb)
    return id
  }
  const fakeCancelRaf = (id) => { rafQueue.delete(id) }
  const flushRaf = (ts = 16) => {
    const pending = [...rafQueue.entries()]
    rafQueue.clear()
    for (const [, cb] of pending) cb(ts)
  }

  const resizeObservers = []
  class FakeResizeObserver {
    constructor(cb) {
      this.cb = cb
      this.targets = new Set()
      this.disconnected = false
      resizeObservers.push(this)
    }
    observe(target) { this.targets.add(target) }
    unobserve(target) { this.targets.delete(target) }
    disconnect() { this.disconnected = true; this.targets.clear() }
  }

  win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  win.ResizeObserver = FakeResizeObserver
  win.requestAnimationFrame = fakeRaf
  win.cancelAnimationFrame = fakeCancelRaf
  Object.defineProperty(win, 'innerWidth', { configurable: true, writable: true, value: 1280 })

  const keys = [
    'window', 'document', 'navigator', 'Element', 'HTMLElement', 'SVGElement', 'Node',
    'Event', 'MouseEvent', 'KeyboardEvent', 'ResizeObserver', 'getComputedStyle',
    'requestAnimationFrame', 'cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT',
  ]
  const saved = new Map(keys.map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]))
  const values = {
    window: win,
    document: win.document,
    navigator: win.navigator,
    Element: win.Element,
    HTMLElement: win.HTMLElement,
    SVGElement: win.SVGElement,
    Node: win.Node,
    Event: win.Event,
    MouseEvent: win.MouseEvent,
    KeyboardEvent: win.KeyboardEvent,
    ResizeObserver: FakeResizeObserver,
    getComputedStyle: win.getComputedStyle.bind(win),
    requestAnimationFrame: fakeRaf,
    cancelAnimationFrame: fakeCancelRaf,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [k, value] of Object.entries(values)) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value })
  }
  t.after(() => {
    for (const [k, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, k, desc)
      else delete globalThis[k]
    }
    dom.window.close()
  })

  const { TeamSidebar } = loadSidebar()
  const bots = Array.from({ length: 12 }, (_, i) => ({
    id: i === 0 ? 'chief' : `bot-${i}`,
    name: i === 0 ? 'Chief' : `Bot ${i}`,
    sessionId: i === 0 ? 'chief' : `bot-${i}`,
    parts: [i === 0 ? 'chief' : `bot-${i}`],
    createdAt: i + 1,
    sectionId: i > 0 ? `sec-${i % 2}` : undefined,
  }))
  const byId = Object.fromEntries(bots.map(b => [b.id, b]))
  const sections = [
    { id: 'sec-0', name: 'A', collapsed: false },
    { id: 'sec-1', name: 'B', collapsed: false },
  ]
  const roster = observable({
    ready: true,
    mainBotId: 'chief',
    mainBotIds: ['chief'],
    bots,
    rooms: [],
    agents: [],
    sections,
    byId,
    roomsById: {},
    agentsById: {},
    exchangeTurns: {},
    botTails: {},
  })
  const ui = observable({ unread: {}, details: null, view: 'details' })
  const frame = observable({ viewport: 1280, sidebarWidth: 280, collapsedWidth: 0, collapsed: true })
  const pref = observable('open')
  const emptyObj = observable({})
  const emptySessions = observable({ ids: [], byId: {} })
  const emptyStatus = observable(new Map())
  const actions = {
    openSession() {}, openAgent() {}, openAgentSession() {}, newAgentSession() {},
    openMenu() {}, reportError() {}, setSidebarWidth(w) { frame.set(f => ({ ...f, sidebarWidth: w })) },
    setSidebarPref(p) { pref.set(p) }, setLeftDrawer() {}, setPanelYield() {},
  }
  const root = createRoot(win.document.getElementById('mount'))
  try {
    await act(async () => {
      root.render(h(TeamSidebar, {
        wide: true,
        actions,
        useRoster: makeSelectorHook(roster),
        useUi: makeSelectorHook(ui),
        useRegistry: makeSelectorHook(emptyObj),
        useSessions: makeSelectorHook(emptySessions),
        useSessionStatus: makeSelectorHook(emptyStatus),
        useSessionRetainInfo: (_id, pick) => makeSelectorHook(emptyObj)(() => pick({})),
        useActivity: makeSelectorHook(emptyObj),
        useWork: makeSelectorHook(emptyObj),
        useBotCompletions: makeSelectorHook(emptyObj),
        useFrame: makeSelectorHook(frame),
        useSidebarPref: makeSelectorHook(pref),
        useUpdate: () => ({}),
      }))
    })
    // Flush initial useListGlide baseline capture frame.
    await act(async () => { flushRaf(1) })
    await run({ win, document: win.document, flushRaf, rafQueue, resizeObservers, frame })
  } finally {
    await act(async () => { root.unmount() })
  }
}

test('Issue #4456: startDrag coalesces rapid pointermove writes to one animation frame and cancels cleanly on pointercancel', async (t) => {
  await withSidebarDom(t, async ({ win, document, flushRaf, rafQueue }) => {
    const grip = document.querySelector('.bt-leftcol-grip')
    const center = document.querySelector('[data-bt-center]')
    assert.ok(grip && center)

    let marginWrites = 0
    const origSetProp = center.style.setProperty.bind(center.style)
    let lastMargin = ''
    center.style.setProperty = (prop, val, priority) => {
      if (prop === 'margin-left') {
        marginWrites += 1
        lastMargin = String(val)
      }
      return origSetProp(prop, val, priority)
    }

    await act(async () => {
      grip.dispatchEvent(new win.MouseEvent('pointerdown', { button: 0, clientX: 280, bubbles: true }))
      for (let i = 1; i <= 20; i += 1) {
        grip.dispatchEvent(new win.MouseEvent('pointermove', { clientX: 280 + i * 4, bubbles: true }))
      }
    })
    assert.equal(marginWrites, 0, 'rapid pointermove events within one frame must coalesce into rAF instead of writing synchronously')
    assert.ok(rafQueue.size > 0, 'pointermove must schedule an animation frame write')

    await act(async () => { flushRaf(16) })
    assert.equal(marginWrites, 1, 'flushing one frame must perform a single layout write with the latest pointer X')
    assert.equal(lastMargin, '360px')

    // pointercancel must cancel any queued frame write so stale coords never apply later.
    await act(async () => {
      grip.dispatchEvent(new win.MouseEvent('pointermove', { clientX: 410, bubbles: true }))
      grip.dispatchEvent(new win.MouseEvent('pointercancel', { clientX: 410, bubbles: true }))
      flushRaf(32)
    })
    assert.equal(marginWrites, 1, 'pointercancel must drop pending rAF write')
  })
})

test('Issue #4456: useListGlide pauses ResizeObserver per-row offsetTop reads during sidebar width drag and refreshes once on end', async (t) => {
  await withSidebarDom(t, async ({ win, document, flushRaf, resizeObservers }) => {
    const grip = document.querySelector('.bt-leftcol-grip')
    const list = document.querySelector('.bt-list')
    assert.ok(grip && list)

    const glideObservers = resizeObservers.filter(obs => !obs.disconnected && obs.targets.has(list))
    assert.ok(glideObservers.length >= 1, 'expected useListGlide ResizeObserver observing .bt-list')

    let offsetTopReads = 0
    const rowNodes = [...list.querySelectorAll('[data-bot-id],[data-sec-id]')]
    assert.ok(rowNodes.length >= 10)
    for (const [idx, node] of rowNodes.entries()) {
      Object.defineProperty(node, 'offsetTop', {
        configurable: true,
        get() { offsetTopReads += 1; return idx * 40 },
      })
    }

    // Outside drag, ResizeObserver still refreshes baseline coordinates.
    for (const obs of glideObservers) obs.cb()
    assert.ok(offsetTopReads >= rowNodes.length, 'baseline ResizeObserver should read row positions outside drag')

    offsetTopReads = 0
    await act(async () => {
      grip.dispatchEvent(new win.MouseEvent('pointerdown', { button: 0, clientX: 280, bubbles: true }))
      for (let i = 1; i <= 10; i += 1) {
        grip.dispatchEvent(new win.MouseEvent('pointermove', { clientX: 280 + i * 6, bubbles: true }))
        flushRaf(16 * i)
        for (const obs of glideObservers) obs.cb()
      }
    })
    assert.equal(offsetTopReads, 0, 'ResizeObserver must pause per-row offsetTop reads while width dragging')

    // Releasing the drag refreshes the baseline once.
    await act(async () => {
      grip.dispatchEvent(new win.MouseEvent('pointerup', { clientX: 340, bubbles: true }))
      flushRaf(200)
    })
    assert.ok(offsetTopReads >= rowNodes.length, 'drag end must schedule a single baseline refresh')
  })
})
