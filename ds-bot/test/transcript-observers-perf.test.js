import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const REPO = dirname(PLUGIN)
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, 'dev', 'harness'), 'package.json'))('jsdom')

function requireReactPkg(specifier) {
  for (const anchor of [join(PLUGIN, 'package.json'), join(REPO, 'app', 'package.json')]) {
    try {
      return createRequire(anchor)(specifier)
    } catch { /* try next */ }
  }
  throw new Error(`Could not resolve ${specifier} from ds-bot or app node_modules`)
}

const React = requireReactPkg('react')
const ReactDOM = requireReactPkg('react-dom')
const { createRoot } = requireReactPkg('react-dom/client')
const { act, createElement: h, Fragment } = React

const { outputFiles } = await build({
  stdin: {
    contents: [
      "export { NewDivider, newDividerIn, subscribeNewDividers } from './src/client/cells.js'",
      "export { InlineCleanHistory, useTranscriptView } from './src/client/header.js'",
      "export { IntoTranscript } from './src/client/ui/deep-view-row.js'",
      "export { registerHostNodeSync } from './src/client/chat-room.js'",
    ].join('\n'),
    resolveDir: PLUGIN,
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/*'],
})

const BUNDLE_CODE = outputFiles[0].text

function createTestEnv(html, t) {
  const dom = new JSDOM(html, { url: 'http://localhost/' })
  const win = dom.window
  const { document } = win
  const rafs = []
  const observeCalls = []
  const counts = {
    getBoundingClientRect: 0,
    getComputedStyle: 0,
    querySelector: 0,
    querySelectorAll: 0,
    closest: 0,
    syncHostAncestors: 0,
    rafScheduled: 0,
  }

  const NativeMO = win.MutationObserver
  class TrackingMutationObserver extends NativeMO {
    observe(target, options) {
      observeCalls.push({ target, options: { ...options } })
      return super.observe(target, options)
    }
  }

  win.MutationObserver = TrackingMutationObserver
  win.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  win.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} }
  win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })

  const requestAnimationFrame = (cb) => {
    counts.rafScheduled += 1
    rafs.push(cb)
    return rafs.length
  }
  const cancelAnimationFrame = (id) => {
    if (id > 0 && id <= rafs.length) rafs[id - 1] = null
  }
  win.requestAnimationFrame = requestAnimationFrame
  win.cancelAnimationFrame = cancelAnimationFrame

  const origGcs = win.getComputedStyle.bind(win)
  const trackedGcs = (el, pseudo) => {
    counts.getComputedStyle += 1
    return origGcs(el, pseudo)
  }
  win.getComputedStyle = trackedGcs

  const origGbcr = win.Element.prototype.getBoundingClientRect
  win.Element.prototype.getBoundingClientRect = function (...args) {
    counts.getBoundingClientRect += 1
    return origGbcr.apply(this, args)
  }
  const origElQs = win.Element.prototype.querySelector
  win.Element.prototype.querySelector = function (...args) {
    counts.querySelector += 1
    return origElQs.apply(this, args)
  }
  const origDocQs = win.Document.prototype.querySelector
  win.Document.prototype.querySelector = function (...args) {
    counts.querySelector += 1
    return origDocQs.apply(this, args)
  }
  const origElQsa = win.Element.prototype.querySelectorAll
  win.Element.prototype.querySelectorAll = function (...args) {
    counts.querySelectorAll += 1
    return origElQsa.apply(this, args)
  }
  const origDocQsa = win.Document.prototype.querySelectorAll
  win.Document.prototype.querySelectorAll = function (...args) {
    counts.querySelectorAll += 1
    return origDocQsa.apply(this, args)
  }
  const origClosest = win.Element.prototype.closest
  win.Element.prototype.closest = function (...args) {
    counts.closest += 1
    return origClosest.apply(this, args)
  }

  const globalKeys = [
    'window', 'document', 'navigator', 'Element', 'HTMLElement', 'SVGElement', 'Node',
    'MutationObserver', 'ResizeObserver', 'IntersectionObserver', 'Event',
    'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT',
  ]
  const saved = new Map(globalKeys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const installed = {
    window: win,
    document,
    navigator: win.navigator,
    Element: win.Element,
    HTMLElement: win.HTMLElement,
    SVGElement: win.SVGElement,
    Node: win.Node,
    MutationObserver: TrackingMutationObserver,
    ResizeObserver: win.ResizeObserver,
    IntersectionObserver: win.IntersectionObserver,
    Event: win.Event,
    getComputedStyle: trackedGcs,
    requestAnimationFrame,
    cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [key, value] of Object.entries(installed)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }

  const mod = { exports: {} }
  const fn = new Function(
    'module', 'exports', 'require', 'window', 'document', 'Element', 'HTMLElement', 'SVGElement', 'Node',
    'MutationObserver', 'ResizeObserver', 'IntersectionObserver',
    'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame',
    BUNDLE_CODE,
  )
  fn(
    mod,
    mod.exports,
    id => (id === 'react' ? React : id === 'react-dom' ? ReactDOM : { MarkdownText: () => null }),
    win,
    document,
    win.Element,
    win.HTMLElement,
    win.SVGElement,
    win.Node,
    TrackingMutationObserver,
    win.ResizeObserver,
    win.IntersectionObserver,
    trackedGcs,
    requestAnimationFrame,
    cancelAnimationFrame,
  )

  const unregSync = mod.exports.registerHostNodeSync(() => {
    counts.syncHostAncestors += 1
  })

  const roots = []
  const mount = async (container, element) => {
    const root = createRoot(container)
    roots.push(root)
    await act(async () => { root.render(element) })
    return root
  }

  const flushRaf = async () => {
    await act(async () => {
      while (rafs.length > 0) {
        const cb = rafs.shift()
        if (typeof cb === 'function') cb(performance.now())
      }
    })
  }

  const flushAll = async () => {
    await act(async () => {
      await Promise.resolve()
      while (rafs.length > 0) {
        const cb = rafs.shift()
        if (typeof cb === 'function') cb(performance.now())
        await Promise.resolve()
      }
    })
  }

  const resetCounts = () => {
    for (const key of Object.keys(counts)) counts[key] = 0
  }

  t.after(async () => {
    unregSync()
    for (const root of roots.splice(0)) {
      await act(async () => { root.unmount() })
    }
    for (const [key, desc] of saved) {
      if (desc === undefined) delete globalThis[key]
      else Object.defineProperty(globalThis, key, desc)
    }
    dom.window.close()
  })

  return {
    dom,
    win,
    document,
    exports: mod.exports,
    counts,
    observeCalls,
    mount,
    flushRaf,
    flushAll,
    resetCounts,
  }
}

test('useTranscriptView skips layout/style reads while pinned, uses attribute-only observation, and reacts to pin flips and NewDivider', async (t) => {
  const env = createTestEnv(`<!doctype html><html><body>
    <div id="head"></div>
    <div id="scroller" data-bt-scroll="" data-bt-following-tail="true">
      <div id="flow" data-bt-flow=""><div id="bubble"></div></div>
    </div>
    <div id="app"></div>
    <div id="divider-slot"></div>
  </body></html>`, t)

  const { document, exports, counts, observeCalls } = env
  const scroller = document.getElementById('scroller')
  const head = document.getElementById('head')
  const bubble = document.getElementById('bubble')
  const flow = document.getElementById('flow')

  Object.defineProperty(env.win, 'innerHeight', { value: 800, configurable: true })
  const origGbcr = scroller.getBoundingClientRect
  scroller.getBoundingClientRect = function () {
    origGbcr.call(this)
    return { left: 100, top: 40, right: 900, bottom: 700, width: 800, height: 660 }
  }
  head.getBoundingClientRect = function () {
    origGbcr.call(this)
    return { left: 100, top: 0, right: 900, bottom: 48, width: 800, height: 48 }
  }

  let latestView = 'unset'
  const headRef = { current: head }
  let setShowDivider = null
  function Harness() {
    latestView = exports.useTranscriptView(headRef)
    const [showDivider, setShow] = React.useState(false)
    setShowDivider = setShow
    return showDivider ? ReactDOM.createPortal(h(exports.NewDivider), flow) : null
  }

  await env.mount(document.getElementById('app'), h(Harness))
  await env.flushAll()

  // Initial pinned state with no divider must perform zero layout/style reads.
  assert.equal(latestView, null)
  assert.equal(counts.getBoundingClientRect, 0, 'pinned initial measure skips getBoundingClientRect')
  assert.equal(counts.getComputedStyle, 0, 'pinned initial measure skips getComputedStyle')

  const scrollerObs = observeCalls.filter(call => call.target === scroller)
  assert.equal(scrollerObs.length, 1)
  assert.deepEqual(scrollerObs[0].options, { attributes: true, attributeFilter: ['data-bt-following-tail'] })

  // 1. Streaming childList mutations while tail-following trigger 0 observer wakeups & 0 layout/style reads.
  env.resetCounts()
  for (let i = 0; i < 50; i += 1) {
    const span = document.createElement('span')
    span.textContent = `chunk-${i}`
    bubble.appendChild(span)
    await Promise.resolve()
  }
  await env.flushAll()
  assert.equal(counts.rafScheduled, 0, 'attribute-only observer does not wake on streaming childList mutations')
  assert.equal(counts.getBoundingClientRect, 0)
  assert.equal(counts.getComputedStyle, 0)

  // Scroll event while still pinned and without divider also skips layout/style reads.
  scroller.dispatchEvent(new env.win.Event('scroll', { bubbles: true }))
  await env.flushAll()
  assert.equal(counts.getBoundingClientRect, 0)
  assert.equal(counts.getComputedStyle, 0)

  // 2. Flipping data-bt-following-tail to false immediately measures and updates view.
  scroller.setAttribute('data-bt-following-tail', 'false')
  await env.flushAll()
  assert.equal(latestView?.unpinned, true)
  assert.equal(latestView?.center, 500)
  assert.equal(latestView?.top, 56)
  assert.ok(counts.getBoundingClientRect > 0, 'unpinned state measures rects')
  assert.ok(counts.getComputedStyle > 0, 'unpinned state reads --bt-composer-inset')

  // Flipping back to true resets state cleanly without layout reads.
  env.resetCounts()
  scroller.setAttribute('data-bt-following-tail', 'true')
  await env.flushAll()
  assert.equal(latestView, null, 'returning to pinned with no divider resets view cleanly')
  assert.equal(counts.getBoundingClientRect, 0)
  assert.equal(counts.getComputedStyle, 0)

  // 3. Mounting NewDivider triggers measure() via subscribeNewDividers even with attribute-only observer.
  await act(async () => { setShowDivider(true) })
  const sep = flow.querySelector('.bt-new-sep')
  assert.ok(sep, 'NewDivider mounted inside flow')
  sep.getBoundingClientRect = function () {
    origGbcr.call(this)
    return { left: 100, top: 10, right: 900, bottom: 30, width: 800, height: 20 }
  }
  await env.flushAll()
  assert.equal(latestView?.unpinned, false)
  assert.equal(latestView?.divider, 'above', 'NewDivider mount triggers measure immediately')

  // Unmounting NewDivider triggers measure() and resets view back to null with 0 layout reads.
  env.resetCounts()
  await act(async () => { setShowDivider(false) })
  await env.flushAll()
  assert.equal(latestView, null, 'NewDivider unmount resets view cleanly')
  assert.equal(counts.getBoundingClientRect, 0)
  assert.equal(counts.getComputedStyle, 0)

  // 4. Fallback: removing data-bt-following-tail switches to childList fallback to detect [data-bt-to-bottom].
  scroller.removeAttribute('data-bt-following-tail')
  await env.flushAll()
  const fallbackObs = observeCalls.filter(call => call.target === scroller).at(-1)
  assert.equal(fallbackObs.options.childList, true)
  assert.equal(fallbackObs.options.subtree, true)

  const backBtn = document.createElement('button')
  backBtn.setAttribute('data-bt-to-bottom', '')
  scroller.appendChild(backBtn)
  await env.flushAll()
  assert.equal(latestView?.unpinned, true, 'fallback childList observer detects [data-bt-to-bottom]')

  // Restoring data-bt-following-tail upgrades back to attribute-only observation.
  backBtn.remove()
  scroller.setAttribute('data-bt-following-tail', 'true')
  await env.flushAll()
  const upgradedObs = observeCalls.filter(call => call.target === scroller).at(-1)
  assert.deepEqual(upgradedObs.options, { attributes: true, attributeFilter: ['data-bt-following-tail'] })
  assert.equal(latestView, null)
})

test('InlineCleanHistory short-circuits mutations inside cached flow and re-anchors cleanly on flow remount or foreign .bt-earlier', async (t) => {
  const env = createTestEnv(`<!doctype html><html><body>
    <div id="center" data-bt-center="">
      <div id="head"></div>
      <div id="scroller" data-bt-scroll="">
        <div id="col" data-bt-column="">
          <div id="flow" data-bt-flow=""><div id="bubble"></div></div>
        </div>
      </div>
    </div>
    <div id="app"></div>
  </body></html>`, t)

  const { document, exports, counts } = env
  const head = document.getElementById('head')
  const col = document.getElementById('col')
  const flow = document.getElementById('flow')
  const bubble = document.getElementById('bubble')

  await env.mount(document.getElementById('app'), h(exports.InlineCleanHistory, {
    sessionId: 'p2',
    headRef: { current: head },
    roster: { byId: {}, roomsById: {} },
    actions: { earlier: () => new Promise(() => {}) },
    useUi: sel => sel({}),
  }))
  await env.flushAll()

  const host = document.querySelector('[data-bt-clean-earlier]')
  assert.ok(host, 'InlineCleanHistory mounted')
  assert.equal(host.nextSibling, flow, 'anchored directly before [data-bt-flow]')

  // 1. Streaming childList mutations inside cached flow skip syncHostAncestors, querySelectorAll('.bt-earlier'), and sync().
  env.resetCounts()
  for (let i = 0; i < 50; i += 1) {
    const span = document.createElement('span')
    span.textContent = `tok-${i}`
    bubble.appendChild(span)
    await Promise.resolve()
  }
  await env.flushAll()
  assert.equal(counts.syncHostAncestors, 0, 'flow mutations must not invoke syncHostAncestors')
  assert.equal(counts.querySelectorAll, 0, 'flow mutations must not scan querySelectorAll(".bt-earlier")')
  assert.equal(counts.rafScheduled, 0, 'flow mutations must not schedule sync()')
  assert.equal(host.nextSibling, flow)

  // 2. A foreign .bt-earlier mounted inside flow still unmounts InlineCleanHistory cleanly.
  const foreign = document.createElement('div')
  foreign.className = 'bt-earlier'
  flow.appendChild(foreign)
  await env.flushAll()
  assert.equal(document.querySelector('[data-bt-clean-earlier]'), null, 'unmounts when foreign .bt-earlier enters flow')
  foreign.remove()
  await env.flushAll()
  assert.equal(document.querySelector('[data-bt-clean-earlier]')?.nextSibling, flow, 're-anchors once foreign .bt-earlier leaves')

  // 3. Detaching and remounting [data-bt-flow] re-anchors cleanly right before the replacement flow.
  flow.remove()
  const flow2 = document.createElement('div')
  flow2.id = 'flow-2'
  flow2.setAttribute('data-bt-flow', '')
  col.appendChild(flow2)
  await env.flushAll()
  const hostAfter = document.querySelector('[data-bt-clean-earlier]')
  assert.ok(hostAfter, 'host stays mounted after flow remount')
  assert.equal(hostAfter.nextSibling, flow2, 're-anchored directly before replacement [data-bt-flow]')
})

test('IntoTranscript O(1) fast path skips closest/querySelector while attached to connected flow and re-attaches on detach or parent change', async (t) => {
  const env = createTestEnv(`<!doctype html><html><body>
    <main id="center" data-bt-center="">
      <div id="flow" data-bt-flow=""><div id="bubble"></div></div>
      <div id="seat" data-bt-composer=""><div id="dock-mount"></div></div>
    </main>
  </body></html>`, t)

  const { document, exports, counts } = env
  const center = document.getElementById('center')
  const flow = document.getElementById('flow')
  const bubble = document.getElementById('bubble')

  await env.mount(
    document.getElementById('dock-mount'),
    h(exports.IntoTranscript, { blank: true }, h('div', { id: 'card' }, 'Pending card')),
  )
  await env.flushAll()

  const host = flow.querySelector('.bt-tail-host')
  assert.ok(host, 'tail host attached into flow')
  assert.equal(host.parentNode, flow)

  // 1. Streaming childList mutations while attached to connected flow trigger 0 closest / querySelector calls.
  env.resetCounts()
  for (let i = 0; i < 50; i += 1) {
    const span = document.createElement('span')
    span.textContent = `tok-${i}`
    bubble.appendChild(span)
    await Promise.resolve()
  }
  await env.flushAll()
  assert.equal(counts.closest, 0, 'fast path must not call closest() while host is in connected flow')
  assert.equal(counts.querySelector, 0, 'fast path must not call querySelector() while host is in connected flow')

  // 2. Detaching host re-attaches cleanly into flow.
  host.remove()
  await env.flushAll()
  assert.equal(host.parentNode, flow, 'detached host re-attaches cleanly to flow')

  // 3. Replacing flow (parent disconnects) re-attaches cleanly into the replacement flow.
  const flow2 = document.createElement('div')
  flow2.id = 'flow-2'
  flow2.setAttribute('data-bt-flow', '')
  center.insertBefore(flow2, document.getElementById('seat'))
  flow.remove()
  await env.flushAll()
  assert.equal(host.parentNode, flow2, 'host migrates cleanly to replacement [data-bt-flow]')

  // 4. Stripping data-bt-flow from parent triggers fallback placement (blank seat).
  flow2.removeAttribute('data-bt-flow')
  const trigger = document.createElement('span')
  flow2.appendChild(trigger)
  await env.flushAll()
  assert.equal(host.parentNode, center, 'when parent is no longer a flow, host falls back cleanly to blank seat')
  assert.equal(host.nextSibling, document.getElementById('seat'))

  // 5. Re-attach into flow2, then move flow2 into ANOTHER connected column while inserting flow3 in original column.
  flow2.setAttribute('data-bt-flow', '')
  const moveTrigger = document.createElement('span')
  center.appendChild(moveTrigger)
  await env.flushAll()
  assert.equal(host.parentNode, flow2)

  const otherCenter = document.createElement('div')
  otherCenter.id = 'other-center'
  otherCenter.setAttribute('data-bt-center', '')
  document.body.appendChild(otherCenter)
  otherCenter.appendChild(flow2)
  const flow3 = document.createElement('div')
  flow3.id = 'flow-3'
  flow3.setAttribute('data-bt-flow', '')
  center.insertBefore(flow3, document.getElementById('seat'))
  await env.flushAll()
  assert.equal(host.parentNode, flow3, 'host must NOT stay trapped inside a flow moved to another connected column')
})

test('combined 1000 streaming childList mutations while tail-following trigger zero layout, style, and DOM-walk queries', async (t) => {
  const env = createTestEnv(`<!doctype html><html><body>
    <div id="center" data-bt-center="">
      <div id="head"></div>
      <div id="scroller" data-bt-scroll="" data-bt-following-tail="true">
        <div id="col" data-bt-column="">
          <div id="flow" data-bt-flow=""><div id="bubble"></div></div>
        </div>
      </div>
      <div id="seat" data-bt-composer=""><div id="dock-mount"></div></div>
    </div>
  </body></html>`, t)

  const { document, exports, counts } = env
  const headRef = { current: document.getElementById('head') }
  const actions = { earlier: () => new Promise(() => {}) }
  const useUi = sel => sel({})

  function CombinedHarness() {
    exports.useTranscriptView(headRef)
    return h(Fragment, null,
      h(exports.InlineCleanHistory, { sessionId: 'p2', headRef, roster: { byId: {}, roomsById: {} }, actions, useUi }),
      h(exports.IntoTranscript, { blank: true }, h('div', { className: 'tail-card' }, 'Pending')),
    )
  }

  await env.mount(document.getElementById('dock-mount'), h(CombinedHarness))
  await env.flushAll()

  const flow = document.getElementById('flow')
  assert.equal(document.querySelector('[data-bt-clean-earlier]')?.nextSibling, flow)
  assert.equal(flow.querySelector('.bt-tail-host')?.parentNode, flow)

  env.resetCounts()
  const bubble = document.getElementById('bubble')
  for (let i = 0; i < 1000; i += 1) {
    const span = document.createElement('span')
    span.textContent = `tok-${i} `
    bubble.appendChild(span)
    await Promise.resolve()
    await env.flushRaf()
  }

  assert.equal(counts.getBoundingClientRect, 0)
  assert.equal(counts.getComputedStyle, 0)
  assert.equal(counts.querySelector, 0)
  assert.equal(counts.querySelectorAll, 0)
  assert.equal(counts.closest, 0)
  assert.equal(counts.syncHostAncestors, 0)
  assert.equal(counts.rafScheduled, 0)
})
