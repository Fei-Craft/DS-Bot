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
  const cancelledRafIds = new Set()
  const fakeCancelRaf = (id) => { cancelledRafIds.add(id); rafQueue.delete(id) }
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
  const sessions = observable({ ids: [], byId: {} })
  const emptySessions = sessions
  const emptyStatus = observable(new Map())
  const widthCalls = []
  const prefCalls = []
  const actions = {
    openSession() {}, openAgent() {}, openAgentSession() {}, newAgentSession() {},
    openMenu() {}, reportError() {},
    setSidebarWidth(w) { widthCalls.push(w); frame.set(f => ({ ...f, sidebarWidth: w })) },
    setSidebarPref(p) { prefCalls.push(p); pref.set(p) }, setLeftDrawer() {}, setPanelYield() {},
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
    await run({ win, document: win.document, flushRaf, rafQueue, cancelledRafIds, resizeObservers, frame, sessions, pref, widthCalls, prefCalls })
  } finally {
    await act(async () => { root.unmount() })
  }
}

test('Issue #4456: startDrag coalesces rapid pointermove writes to one animation frame and cancels cleanly on pointercancel', async (t) => {
  await withSidebarDom(t, async ({ win, document, flushRaf, rafQueue, cancelledRafIds, widthCalls }) => {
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
    assert.equal(rafQueue.size, 1, '20 coalesced pointermoves must leave exactly one pending move rAF in queue')

    await act(async () => { flushRaf(16) })
    assert.equal(marginWrites, 1, 'flushing one frame must perform a single layout write with the latest pointer X')
    assert.equal(lastMargin, '360px')

    // Queue an unflushed move at 410 then cancel: the queued frame callback itself must be
    // cancelled & removed from rafQueue (not merely skipped via done guard), and non-pointerup
    // cancellation must NOT persist stale last=360 via actions.setSidebarWidth.
    let queuedMoveId = 0
    await act(async () => {
      grip.dispatchEvent(new win.MouseEvent('pointermove', { clientX: 410, bubbles: true }))
    })
    assert.equal(rafQueue.size, 1, 'one unflushed move must queue one move rAF')
    queuedMoveId = [...rafQueue.keys()][0]

    await act(async () => {
      grip.dispatchEvent(new win.MouseEvent('pointercancel', { clientX: 0, bubbles: true }))
    })
    assert.ok(cancelledRafIds.has(queuedMoveId), 'pointercancel must cancel the pending move rAF id via cancelAnimationFrame')
    assert.ok(!rafQueue.has(queuedMoveId), 'cancelled move rAF id must be removed from rafQueue')

    await act(async () => {
      for (let i = 0; i < 8 && rafQueue.size > 0; i += 1) flushRaf(32 + i)
    })
    assert.equal(rafQueue.size, 0, 'after draining cleanup rAFs the rAF queue must be completely empty')
    assert.equal(marginWrites, 1, 'pointercancel must never apply the queued 410 move write')
    assert.deepEqual(widthCalls, [], 'pointercancel must abort without persisting stale last width 360')
  })
})

test('Issue #4456: useListGlide pauses ResizeObserver and transitionend offsetTop reads during drag and refreshes once on end', async (t) => {
  await withSidebarDom(t, async ({ win, document, flushRaf, resizeObservers }) => {
    const grip = document.querySelector('.bt-leftcol-grip')
    const list = document.querySelector('.bt-list')
    assert.ok(grip && list)

    const glideObservers = () => resizeObservers.filter(obs => !obs.disconnected && obs.targets.has(list))
    assert.ok(glideObservers().length >= 1, 'expected useListGlide ResizeObserver observing .bt-list')

    let offsetTopReads = 0
    const rowNodes = [...list.querySelectorAll('[data-bot-id],[data-room-id],[data-agent-id],[data-sec-id]')]
    assert.ok(rowNodes.length >= 10)
    for (const [idx, node] of rowNodes.entries()) {
      Object.defineProperty(node, 'offsetTop', {
        configurable: true,
        get() { offsetTopReads += 1; return idx * 40 },
      })
    }

    // Measure exact single-baseline cost dynamically outside drag.
    for (const obs of glideObservers()) obs.cb()
    const oneMeasureReads = offsetTopReads
    assert.ok(oneMeasureReads > 0, 'baseline ResizeObserver should read row positions outside drag')

    offsetTopReads = 0
    await act(async () => {
      grip.dispatchEvent(new win.MouseEvent('pointerdown', { button: 0, clientX: 280, bubbles: true }))
      for (let i = 1; i <= 10; i += 1) {
        grip.dispatchEvent(new win.MouseEvent('pointermove', { clientX: 280 + i * 6, bubbles: true }))
        flushRaf(16 * i)
        for (const obs of glideObservers()) obs.cb()
      }
    })
    assert.equal(offsetTopReads, 0, 'ResizeObserver must pause per-row offsetTop reads while width dragging')

    // grid-template-rows transitionend during pause must also defer baseline measurement.
    await act(async () => {
      const ev = new win.Event('transitionend', { bubbles: true })
      Object.defineProperty(ev, 'propertyName', { value: 'grid-template-rows' })
      list.dispatchEvent(ev)
    })
    assert.equal(offsetTopReads, 0, 'transitionend grid-template-rows must not read offsetTop while paused')

    // Releasing the drag unpauses: even if ResizeObserver fires before the scheduled resumeFrame,
    // the baseline refresh must run exactly once (no duplicate rAF measure afterwards).
    await act(async () => {
      grip.dispatchEvent(new win.MouseEvent('pointerup', { clientX: 340, bubbles: true }))
    })
    await act(async () => {
      for (const obs of glideObservers()) obs.cb()
      flushRaf(200)
      flushRaf(240)
    })
    assert.equal(offsetTopReads, oneMeasureReads, 'drag end with RO + resumeFrame must perform exactly one baseline refresh')
  })
})

test('Issue #4456 R4: pointerup commits latest unflushed X once while lostpointercapture aborts without stale rail commit', async (t) => {
  await withSidebarDom(t, async ({ win, document, flushRaf, rafQueue, widthCalls, prefCalls, pref }) => {
    const grip = document.querySelector('.bt-leftcol-grip')
    assert.ok(grip)

    // Case 1: flushed move to 360 then unflushed move to 390 then pointerup at 390.
    await act(async () => {
      grip.dispatchEvent(new win.MouseEvent('pointerdown', { button: 0, clientX: 280, bubbles: true }))
      grip.dispatchEvent(new win.MouseEvent('pointermove', { clientX: 360, bubbles: true }))
      flushRaf(16)
      grip.dispatchEvent(new win.MouseEvent('pointermove', { clientX: 390, bubbles: true }))
      grip.dispatchEvent(new win.MouseEvent('pointerup', { clientX: 390, bubbles: true }))
      // Browser may emit trailing lostpointercapture right after pointerup; done guard must ignore it.
      grip.dispatchEvent(new win.MouseEvent('lostpointercapture', { clientX: 390, bubbles: true }))
    })
    assert.deepEqual(widthCalls, [390], 'pointerup must commit latest unflushed width 390 exactly once (no stale 360 or double commit)')
    assert.equal(prefCalls.filter(p => p === 'open').length, 1, 'pointerup commits sidebar pref open exactly once')
    await act(async () => { for (let i = 0; i < 8 && rafQueue.size; i += 1) flushRaf(40 + i) })
    assert.equal(widthCalls.length, 1, 'no queued rAF or trailing event may write width again after pointerup')

    // Case 2: fresh drag flushes rail position (x=100 -> rail), then queues move back to open 320 (unflushed),
    // then lostpointercapture (without pointerup) must NOT commit stale rail mode/pref from previous frame.
    widthCalls.length = 0
    prefCalls.length = 0
    await act(async () => {
      grip.dispatchEvent(new win.MouseEvent('pointerdown', { button: 0, clientX: 390, bubbles: true }))
      grip.dispatchEvent(new win.MouseEvent('pointermove', { clientX: 100, bubbles: true }))
      flushRaf(80)
      grip.dispatchEvent(new win.MouseEvent('pointermove', { clientX: 320, bubbles: true }))
      grip.dispatchEvent(new win.MouseEvent('lostpointercapture', { clientX: 320, bubbles: true }))
      flushRaf(96)
    })
    assert.deepEqual(widthCalls, [], 'lostpointercapture must not commit a width')
    assert.ok(!prefCalls.includes('rail'), 'lostpointercapture must not commit stale rail pref from prior frame')
    assert.notEqual(pref.getSnapshot(), 'rail', 'sidebar pref must not be switched to stale rail on lostpointercapture')
  })
})

test('Issue #4456 R4: useListGlide never animates from stale tops or measures mid-drag when glideKey changes while paused', async (t) => {
  await withSidebarDom(t, async ({ win, document, flushRaf, resizeObservers, sessions }) => {
    const grip = document.querySelector('.bt-leftcol-grip')
    const list = document.querySelector('.bt-list')
    const glideObservers = () => resizeObservers.filter(obs => !obs.disconnected && obs.targets.has(list))
    const rowNodes = [...list.querySelectorAll('[data-bot-id],[data-room-id],[data-agent-id],[data-sec-id]')]
    const posByNode = new Map(rowNodes.map((node, idx) => [node, idx * 40]))
    let offsetTopReads = 0
    const animateCalls = []
    for (const node of rowNodes) {
      Object.defineProperty(node, 'offsetTop', {
        configurable: true,
        get() { offsetTopReads += 1; return posByNode.get(node) },
      })
      node.animate = (frames) => { animateCalls.push(frames); return { playState: 'finished', cancel() {} } }
    }
    for (const obs of glideObservers()) obs.cb()

    // Start width drag and shift row positions by +160 (like section/drawer height expansion above rows).
    await act(async () => {
      grip.dispatchEvent(new win.MouseEvent('pointerdown', { button: 0, clientX: 280, bubbles: true }))
    })
    for (const node of rowNodes) posByNode.set(node, posByNode.get(node) + 160)
    offsetTopReads = 0
    animateCalls.length = 0
    await act(async () => {
      for (const obs of glideObservers()) obs.cb()
      const ev = new win.Event('transitionend', { bubbles: true })
      Object.defineProperty(ev, 'propertyName', { value: 'grid-template-rows' })
      list.dispatchEvent(ev)
    })
    assert.equal(offsetTopReads, 0, 'paused RO and transitionend must not read positions')

    // Bot activity update reorders rows -> glideKey changes mid-drag while still paused.
    await act(async () => {
      sessions.set({ ids: ['bot-1'], byId: { 'bot-1': { updatedAt: 9999999999999 } } })
    })
    assert.equal(offsetTopReads, 0, 'glideKey change while paused must not run synchronous per-row offsetTop reads')
    assert.equal(animateCalls.length, 0, 'glideKey change while paused must not play FLIP animations from stale pre-drag tops')

    // Release drag, then change glideKey again BEFORE resumeFrame executes: dirty baseline must sync
    // with measure(false) and never animate with stale tops from before height transition.
    await act(async () => {
      grip.dispatchEvent(new win.MouseEvent('pointerup', { clientX: 340, bubbles: true }))
    })
    await act(async () => {
      sessions.set({ ids: ['bot-2'], byId: { 'bot-2': { updatedAt: 99999999999999 } } })
    })
    await act(async () => { flushRaf(300); flushRaf(320) })
    assert.equal(animateCalls.length, 0, 'reorder before resume baseline refresh must not play FLIP from stale pre-drag tops')
    assert.ok(offsetTopReads > 0, 'resume after dirty pause must eventually refresh baseline positions')
  })
})

test('Issue #4456 R4: useListGlide still-branch layout-switch rAF skips measure during active rail crossing drag', async (t) => {
  await withSidebarDom(t, async ({ win, document, flushRaf, rafQueue }) => {
    const grip = document.querySelector('.bt-leftcol-grip')
    const list = document.querySelector('.bt-list')
    assert.ok(grip && list)

    let offsetTopReads = 0
    const rowNodes = [...list.querySelectorAll('[data-bot-id],[data-room-id],[data-agent-id],[data-sec-id]')]
    for (const [idx, node] of rowNodes.entries()) {
      Object.defineProperty(node, 'offsetTop', {
        configurable: true,
        get() { offsetTopReads += 1; return idx * 40 },
      })
    }

    await act(async () => {
      grip.dispatchEvent(new win.MouseEvent('pointerdown', { button: 0, clientX: 280, bubbles: true }))
    })
    // Cross RAIL_SNAP (x=100 < rail snap) -> wideContent/layout switches -> useListGlide takes `still` branch
    // and schedules its baseline-capture rAF inside this act's React commit (after flushRaf below ran).
    await act(async () => {
      grip.dispatchEvent(new win.MouseEvent('pointermove', { clientX: 100, bubbles: true }))
      flushRaf(16)
    })
    offsetTopReads = 0
    // Flush the scheduled layout-switch rAF while pointer is STILL down (glidePausedRef still true).
    await act(async () => { flushRaf(48) })
    assert.equal(offsetTopReads, 0, 'still-branch layout-switch rAF must not measure all row offsetTop mid-drag across RAIL_SNAP')

    // Cleanly end the cancelled drag and drain baseline refresh + hold rAFs.
    await act(async () => {
      grip.dispatchEvent(new win.MouseEvent('pointercancel', { clientX: 100, bubbles: true }))
      for (let i = 0; i < 8 && rafQueue.size > 0; i += 1) flushRaf(64 + i)
    })
    assert.ok(offsetTopReads > 0, 'baseline positions must refresh after drag pause is released')
  })
})

test('Issue #4456 R5: pointercancel on open-width drag rolls back inline column width to declarative 280px', async (t) => {
  await withSidebarDom(t, async ({ win, document, flushRaf, rafQueue, widthCalls, prefCalls, pref }) => {
    const grip = document.querySelector('.bt-leftcol-grip')
    const column = grip?.parentElement
    assert.ok(grip && column)
    assert.equal(column.style.width, '280px', 'initial declarative inline width is 280px')

    await act(async () => {
      grip.dispatchEvent(new win.MouseEvent('pointerdown', { button: 0, clientX: 280, bubbles: true }))
      grip.dispatchEvent(new win.MouseEvent('pointermove', { clientX: 360, bubbles: true }))
      flushRaf(16)
    })
    assert.equal(column.style.width, '360px', 'track must have written inline width 360px before abort')
    assert.deepEqual(widthCalls, [], 'no width committed during live drag')

    await act(async () => {
      grip.dispatchEvent(new win.MouseEvent('pointercancel', { clientX: 360, bubbles: true }))
      for (let i = 0; i < 8 && rafQueue.size > 0; i += 1) flushRaf(32 + i)
    })
    assert.equal(column.style.width, '280px', 'pointercancel must restore DOM inline column width to declarative 280px')
    assert.deepEqual(widthCalls, [], 'pointercancel must not persist width via actions.setSidebarWidth')
    assert.deepEqual(prefCalls, [], 'pointercancel must not write sidebar pref')
    assert.equal(pref.getSnapshot(), 'open')

    // Benign control: a normal pointerup still commits and keeps the landed width.
    await act(async () => {
      grip.dispatchEvent(new win.MouseEvent('pointerdown', { button: 0, clientX: 280, bubbles: true }))
      grip.dispatchEvent(new win.MouseEvent('pointermove', { clientX: 350, bubbles: true }))
      grip.dispatchEvent(new win.MouseEvent('pointerup', { clientX: 350, bubbles: true }))
      for (let i = 0; i < 8 && rafQueue.size > 0; i += 1) flushRaf(64 + i)
    })
    assert.deepEqual(widthCalls, [350], 'pointerup still commits latest width once')
    assert.equal(column.style.width, '350px', 'pointerup landed inline width stays')
  })
})

test('Issue #4456 R5: standalone lostpointercapture without pointerup rolls back inline column width to 280px', async (t) => {
  await withSidebarDom(t, async ({ win, document, flushRaf, rafQueue, widthCalls, prefCalls, pref }) => {
    const grip = document.querySelector('.bt-leftcol-grip')
    const column = grip?.parentElement
    assert.ok(grip && column)
    assert.equal(column.style.width, '280px')

    await act(async () => {
      grip.dispatchEvent(new win.MouseEvent('pointerdown', { button: 0, clientX: 280, bubbles: true }))
      grip.dispatchEvent(new win.MouseEvent('pointermove', { clientX: 360, bubbles: true }))
      flushRaf(16)
    })
    assert.equal(column.style.width, '360px', 'live track wrote inline width 360px before lostpointercapture')

    await act(async () => {
      grip.dispatchEvent(new win.MouseEvent('lostpointercapture', { clientX: 360, bubbles: true }))
      for (let i = 0; i < 8 && rafQueue.size > 0; i += 1) flushRaf(32 + i)
    })
    assert.equal(column.style.width, '280px', 'standalone lostpointercapture must restore DOM inline width to 280px')
    assert.deepEqual(widthCalls, [], 'lostpointercapture must not persist width')
    assert.deepEqual(prefCalls, [], 'lostpointercapture must not write pref')
    assert.equal(pref.getSnapshot(), 'open')
  })
})

test('Issue #4456 R5: useListGlide dedupes rAF-first resumeFrame then trailing RO and transitionend to one baseline', async (t) => {
  await withSidebarDom(t, async ({ win, document, flushRaf, resizeObservers }) => {
    const grip = document.querySelector('.bt-leftcol-grip')
    const list = document.querySelector('.bt-list')
    assert.ok(grip && list)
    const glideObservers = () => resizeObservers.filter(obs => !obs.disconnected && obs.targets.has(list))

    let offsetTopReads = 0
    const rowNodes = [...list.querySelectorAll('[data-bot-id],[data-room-id],[data-agent-id],[data-sec-id]')]
    assert.ok(rowNodes.length >= 10)
    for (const [idx, node] of rowNodes.entries()) {
      Object.defineProperty(node, 'offsetTop', {
        configurable: true,
        get() { offsetTopReads += 1; return idx * 40 },
      })
    }

    for (const obs of glideObservers()) obs.cb()
    const oneMeasureReads = offsetTopReads
    assert.ok(oneMeasureReads > 0)
    offsetTopReads = 0

    await act(async () => {
      grip.dispatchEvent(new win.MouseEvent('pointerdown', { button: 0, clientX: 280, bubbles: true }))
      grip.dispatchEvent(new win.MouseEvent('pointermove', { clientX: 340, bubbles: true }))
      flushRaf(16)
      for (const obs of glideObservers()) obs.cb()
    })
    assert.equal(offsetTopReads, 0, 'no baseline reads while paused')

    // Real browser rendering steps order: resumeFrame (rAF) runs FIRST.
    await act(async () => {
      grip.dispatchEvent(new win.MouseEvent('pointerup', { clientX: 340, bubbles: true }))
    })
    await act(async () => {
      flushRaf(200)
    })
    assert.equal(offsetTopReads, oneMeasureReads, 'resumeFrame alone performs one baseline read')

    // Trailing RO notification and transitionend from the same width/row change arrive AFTER resumeFrame.
    await act(async () => {
      for (const obs of glideObservers()) obs.cb()
      const ev = new win.Event('transitionend', { bubbles: true })
      Object.defineProperty(ev, 'propertyName', { value: 'grid-template-rows' })
      list.dispatchEvent(ev)
    })
    assert.equal(offsetTopReads, oneMeasureReads, 'trailing RO and transitionend after resumeFrame must not re-measure the same recovery window')

    // Non-blocking 3 control: once the recovery window has closed, a later independent RO still measures normally.
    await act(async () => {
      flushRaf(240)
    })
    const beforeLaterRo = offsetTopReads
    await act(async () => {
      for (const obs of glideObservers()) obs.cb()
    })
    assert.equal(offsetTopReads - beforeLaterRo, oneMeasureReads, 'later non-recovery ResizeObserver outside recovery window must still measure baseline')
  })
})

for (const endType of ['pointercancel', 'lostpointercapture']) {
  test(`Issue #4456 R5 Fei2411 P1: ${endType} after mid-drag switch to rail restores declarative rail width, not startWidthCss closure`, async (t) => {
    await withSidebarDom(t, async ({ win, document, flushRaf, rafQueue, widthCalls, prefCalls, pref }) => {
      const grip = document.querySelector('.bt-leftcol-grip')
      const column = grip?.parentElement
      assert.ok(grip && column)
      assert.equal(column.dataset.left, 'open')
      assert.equal(column.style.width, '280px', 'initial declarative width is 280px')

      await act(async () => {
        grip.dispatchEvent(new win.MouseEvent('pointerdown', { button: 0, clientX: 280, bubbles: true }))
        grip.dispatchEvent(new win.MouseEvent('pointermove', { clientX: 340, bubbles: true }))
        flushRaf(16)
      })
      assert.equal(column.style.width, '340px', 'live drag track wrote inline 340px within open range')

      // External layout switch to rail mid-drag: drag state is null so mode follows layout.left.
      await act(async () => { pref.set('rail') })
      assert.equal(column.dataset.left, 'rail', 'declarative mode switched to rail (proves drag state / dragRef stayed null)')
      assert.equal(column.style.width, '88px', 'React committed declarative rail width 88px before cancel')

      await act(async () => {
        grip.dispatchEvent(new win.MouseEvent(endType, { clientX: 340, bubbles: true }))
        for (let i = 0; i < 8 && rafQueue.size > 0; i += 1) flushRaf(32 + i)
      })
      assert.equal(column.style.width, '88px', `${endType} must not overwrite current declarative rail width with stale 280px startWidthCss`)
      assert.equal(column.dataset.left, 'rail')
      assert.equal(pref.getSnapshot(), 'rail')
      assert.deepEqual(widthCalls, [], `${endType} must not persist drag width via actions.setSidebarWidth`)
      assert.deepEqual(prefCalls, [], `${endType} must not write sidebar pref via actions.setSidebarPref`)
    })
  })
}

for (const endType of ['pointercancel', 'lostpointercapture']) {
  test(`Issue #4456 R6 Fei2411 P1: ${endType} before React commits queued setDrag(last) leaves no preview mode stuck`, async (t) => {
    await withSidebarDom(t, async ({ win, document, flushRaf, rafQueue, widthCalls, prefCalls, pref }) => {
      const grip = document.querySelector('.bt-leftcol-grip')
      const column = grip?.parentElement
      assert.ok(grip && column)
      assert.equal(column.dataset.left, 'open')
      assert.equal(column.style.width, '280px', 'initial declarative width is 280px')

      await act(async () => {
        grip.dispatchEvent(new win.MouseEvent('pointerdown', { button: 0, clientX: 280, bubbles: true }))
      })

      // Queue cross-snap track in rAF outside act so React queues setDrag(last) without committing it yet.
      grip.dispatchEvent(new win.MouseEvent('pointermove', { clientX: 100, bubbles: true }))
      flushRaf(16)
      assert.equal(column.style.width, '88px', 'rAF track wrote inline rail preview width before cancel')

      // Cancel in the same synchronous turn before React commits the queued setDrag(last).
      grip.dispatchEvent(new win.MouseEvent(endType, { clientX: 100, bubbles: true }))

      // Now let React commit whatever updates were queued before and during cancel.
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 30))
        for (let i = 0; i < 8 && rafQueue.size > 0; i += 1) flushRaf(32 + i)
      })

      assert.equal(column.dataset.left, 'open', `${endType} must not commit stale preview drag.left after cancel`)
      assert.equal(column.style.width, '280px', `${endType} must keep restored declarative open width 280px`)
      assert.equal(pref.getSnapshot(), 'open')
      assert.deepEqual(widthCalls, [], `${endType} must not persist width`)
      assert.deepEqual(prefCalls, [], `${endType} must not write pref`)
    })
  })
}

test('Issue #4456 R9 P1: zero-move pointerup click does not commit width, pref, yield or rail collapse', async (t) => {
  await withSidebarDom(t, async ({ win, document, flushRaf, widthCalls, prefCalls, pref, frame }) => {
    const grip = document.querySelector('.bt-leftcol-grip')
    const column = grip?.parentElement
    assert.ok(grip && column)
    assert.equal(column.style.width, '280px')

    // 1. Pure click at the same x position without any pointermove.
    await act(async () => {
      grip.dispatchEvent(new win.MouseEvent('pointerdown', { button: 0, clientX: 280, bubbles: true }))
      grip.dispatchEvent(new win.MouseEvent('pointerup', { clientX: 280, bubbles: true }))
      flushRaf(16)
    })
    assert.deepEqual(widthCalls, [], 'zero-move click must not persist sidebar width')
    assert.deepEqual(prefCalls, [], 'zero-move click must not write sidebar pref')
    assert.equal(pref.getSnapshot(), 'open', 'zero-move click must keep open pref')
    assert.equal(frame.getSnapshot().sidebarWidth, 280, 'committed frame width stays 280')
    assert.equal(column.style.width, '280px', 'inline width stays declarative 280px')

    // 2. Zero-move release at low/zero clientX must not collapse sidebar to rail.
    await act(async () => {
      grip.dispatchEvent(new win.MouseEvent('pointerdown', { button: 0, clientX: 280, bubbles: true }))
      grip.dispatchEvent(new win.MouseEvent('pointerup', { clientX: 0, bubbles: true }))
      flushRaf(32)
    })
    assert.deepEqual(widthCalls, [], 'zero-move click at clientX=0 must not persist width')
    assert.deepEqual(prefCalls, [], 'zero-move click at clientX=0 must not collapse pref to rail')
    assert.equal(pref.getSnapshot(), 'open')
    assert.equal(column.style.width, '280px', 'inline width must stay 280px rather than rail 57px')
  })
})

test('Issue #4456 R9 P1 benign: drag with pointermove then pointerup still commits width and pref once', async (t) => {
  await withSidebarDom(t, async ({ win, document, flushRaf, widthCalls, prefCalls, pref }) => {
    const grip = document.querySelector('.bt-leftcol-grip')
    assert.ok(grip)
    await act(async () => {
      grip.dispatchEvent(new win.MouseEvent('pointerdown', { button: 0, clientX: 280, bubbles: true }))
      grip.dispatchEvent(new win.MouseEvent('pointermove', { clientX: 350, bubbles: true }))
      grip.dispatchEvent(new win.MouseEvent('pointerup', { clientX: 350, bubbles: true }))
      flushRaf(64)
    })
    assert.deepEqual(widthCalls, [350], 'drag with real move still commits latest width once')
    assert.deepEqual(prefCalls, ['open'], 'drag with real move commits open pref once')
    assert.equal(pref.getSnapshot(), 'open')
  })
})
