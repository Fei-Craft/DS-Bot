import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, '..', 'deepseek-harness'), 'package.json'))('jsdom')

const { outputFiles } = await build({
  stdin: {
    contents: [
      "export { installDshAdapter, syncDshNode, syncDshAncestors } from './src/client/adapter-dsh.js'",
      "export { CellEmpty } from './src/client/cell-empty.js'",
      "export { GroupMessage, syncGroupChains } from './src/client/cells.js'",
      "export { findHost, releaseHost } from './src/client/activity-row.js'",
      "export { useTranscriptView } from './src/client/header.js'",
      "export { syncHostAncestors } from './src/client/chat-room.js'",
    ].join('\n'),
    resolveDir: PLUGIN,
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

function loadAdapterEnv(html = '<!doctype html><body></body>') {
  const dom = new JSDOM(html)
  const layoutEffects = []
  const passiveEffects = []
  const refs = []
  let stateVal = null
  const states = []
  const react = {
    Fragment: Symbol('Fragment'),
    createContext: (init) => { const ctx = { value: init }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
    useContext: ctx => ctx.value,
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useRef: (init) => { const r = { current: init }; refs.push(r); return r },
    useLayoutEffect: (fn) => { layoutEffects.push(fn) },
    useEffect: (fn) => { passiveEffects.push(fn) },
    useState: (init) => {
      const idx = states.length
      const v = typeof init === 'function' ? init() : init
      states.push(v)
      return [v, (next) => {
        const prev = states[idx]
        const resolved = typeof next === 'function' ? next(prev) : next
        states[idx] = resolved
        stateVal = resolved
      }]
    },
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useId: () => 'id',
    memo: fn => fn,
  }
  const mod = { exports: {} }
  let resizeCb = null
  const observedResize = []
  let rafQueue = []
  runInNewContext(outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    document: dom.window.document,
    window: Object.assign(dom.window, {
      matchMedia: () => ({ matches: false }),
      getComputedStyle: () => ({ getPropertyValue: () => '0px' }),
    }),
    getComputedStyle: () => ({ getPropertyValue: () => '0px' }),
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    MutationObserver: dom.window.MutationObserver,
    ResizeObserver: class {
      constructor(cb) { resizeCb = cb }
      observe(el) { observedResize.push(el) }
      disconnect() {}
    },
    requestAnimationFrame: (fn) => { rafQueue.push(fn); return rafQueue.length },
    cancelAnimationFrame: () => {},
    queueMicrotask,
    setTimeout,
    clearTimeout,
    require: (name) => (
      name === 'react' ? react
        : name === 'react-dom' ? { createPortal: node => node }
          : { MarkdownText: () => null, writeClipboard: async () => true }
    ),
  })
  return {
    dom,
    exports: mod.exports,
    layoutEffects,
    passiveEffects,
    refs,
    getLastState: () => stateVal,
    getResizeCb: () => resizeCb,
    observedResize,
    flushRaf: () => { const q = rafQueue; rafQueue = []; for (const fn of q) fn() },
  }
}

const flushMicrotasks = () => new Promise(resolve => setTimeout(resolve, 0))

test('synchronous bridge stamps newly mounted DSH ancestors in useLayoutEffect before MutationObserver fires (CellEmpty & GroupMessage)', async () => {
  const env = loadAdapterEnv()
  const { document } = env.dom.window
  const { installDshAdapter, CellEmpty, GroupMessage } = env.exports
  const stop = installDshAdapter(document)
  try {
    // Append brand-new DSH nodes AFTER installDshAdapter — do NOT await microtasks,
    // simulating React running useLayoutEffect synchronously during commit before MO fires.
    const slot = document.createElement('div')
    slot.setAttribute('data-slot', 'conversation.chat.node')
    const marker = document.createElement('span')
    marker.setAttribute('data-bt-empty', '')
    slot.appendChild(marker)
    document.body.appendChild(slot)
    assert.equal(slot.hasAttribute('data-bt-slot'), false, 'MO must not have run synchronously yet')

    CellEmpty({})
    env.refs.at(-1).current = marker
    const cleanupCell = env.layoutEffects.pop()()
    assert.equal(slot.getAttribute('data-bt-slot'), 'conversation.chat.node', 'sync bridge must stamp data-bt-slot synchronously')
    assert.equal(slot.hasAttribute('data-bt-emptied'), true, 'CellEmpty must mark data-bt-emptied on first mount')
    cleanupCell?.()

    // Same synchronous mount test for GroupMessage inside newly mounted [data-chat-flow] > [data-chat-group-key]
    const flow = document.createElement('div')
    flow.setAttribute('data-chat-flow', '')
    const turn1 = document.createElement('div')
    turn1.setAttribute('data-chat-group-key', 't1')
    const msg1 = document.createElement('div')
    msg1.className = 'bt-group-msg'
    msg1.dataset.botId = 'b1'
    turn1.appendChild(msg1)
    const turn2 = document.createElement('div')
    turn2.setAttribute('data-chat-group-key', 't2')
    const msg2 = document.createElement('div')
    msg2.className = 'bt-group-msg'
    msg2.dataset.botId = 'b1'
    turn2.appendChild(msg2)
    flow.append(turn1, turn2)
    document.body.appendChild(flow)
    assert.equal(flow.hasAttribute('data-bt-flow'), false, 'MO must not have stamped flow yet')

    GroupMessage({
      bot: { id: 'b1', name: 'Bot' },
      text: 'hi',
      room: { id: 'r1' },
      roster: { prefs: {}, byId: { b1: { id: 'b1', name: 'Bot' } } },
      actions: { openSession() {} },
    })
    env.refs.at(-1).current = msg2
    const cleanupGroup = env.layoutEffects.pop()()
    assert.equal(flow.hasAttribute('data-bt-flow'), true, 'GroupMessage must synchronously stamp data-bt-flow')
    await flushMicrotasks()
    assert.equal(msg1.dataset.chainNext, '', 'first group message should chain forward')
    assert.equal(msg2.dataset.chainPrev, '', 'second group message should chain backward')
    assert.equal(turn1.dataset.btChainNext, '', 'first turn wrapper should receive data-bt-chain-next')
    assert.equal(turn2.dataset.btChainPrev, '', 'second turn wrapper should receive data-bt-chain-prev')
    cleanupGroup?.()
  } finally {
    stop()
  }
})

test('adapter isolates covered DSH columns, including a replacement column, and restores host state', async () => {
  const env = loadAdapterEnv('<main class="host_centerCol" aria-hidden="false"><button>Composer</button></main><aside>Sidebar</aside>')
  const { document } = env.dom.window
  const original = document.querySelector('main')
  const next = document.createElement('main')
  let setCovered
  const stop = env.exports.installDshAdapter(document, sync => {
    setCovered = sync
    return () => { setCovered = undefined }
  })
  try {
    setCovered(true)
    assert.equal(original.inert, true)
    assert.equal(original.getAttribute('aria-hidden'), 'true')
    assert.notEqual(document.querySelector('aside').inert, true)

    next.className = 'host_centerCol'
    original.replaceWith(next)
    await flushMicrotasks()
    assert.equal(original.inert, false)
    assert.equal(original.getAttribute('aria-hidden'), 'false')
    assert.equal(next.inert, true)
    assert.equal(next.getAttribute('aria-hidden'), 'true')

    setCovered(false)
    assert.equal(next.inert, false)
    assert.equal(next.hasAttribute('aria-hidden'), false)
    setCovered(true)
  } finally {
    stop()
    env.dom.window.close()
  }
  assert.equal(next.inert, false)
  assert.equal(next.hasAttribute('aria-hidden'), false)
  assert.equal(setCovered, undefined)
})

test('adapter-dsh removes data-bt-* flags when DSH removes source attributes and updates tail state on _toBottomSlot class change', async () => {
  const env = loadAdapterEnv(`<!doctype html><body>
    <div class="x_centerCol" id="center">
      <div data-conversation-scroll id="scroll">
        <div data-chat-flow id="flow">
          <div data-chat-running id="run"></div>
        </div>
        <div id="slotWrap"><button id="toBottomBtn">v</button></div>
      </div>
      <div data-composer-card id="card">
        <div role="textbox" contenteditable="true" id="tb"></div>
      </div>
    </div>
  </body>`)
  const { document } = env.dom.window
  const { installDshAdapter, findHost, releaseHost } = env.exports
  const stop = installDshAdapter(document)
  try {
    const center = document.getElementById('center')
    const scroll = document.getElementById('scroll')
    const run = document.getElementById('run')
    const slotWrap = document.getElementById('slotWrap')
    const toBottomBtn = document.getElementById('toBottomBtn')
    const card = document.getElementById('card')
    const tb = document.getElementById('tb')

    assert.equal(center.hasAttribute('data-bt-center'), true)
    assert.equal(run.hasAttribute('data-bt-running'), true)
    assert.equal(tb.hasAttribute('data-bt-composer-input'), true)
    assert.equal(scroll.getAttribute('data-bt-following-tail'), 'true')
    assert.equal(findHost()?.id, 'flow')

    // 1. Removing data-chat-running must remove data-bt-running (not leave it stuck)
    run.removeAttribute('data-chat-running')
    await flushMicrotasks()
    assert.equal(run.hasAttribute('data-bt-running'), false, 'data-bt-running must be removed when data-chat-running is removed')
    releaseHost()

    // 2. Adding/removing _toBottomSlot class updates data-bt-to-bottom AND data-bt-following-tail
    slotWrap.className = 'abc_toBottomSlot'
    await flushMicrotasks()
    assert.equal(toBottomBtn.hasAttribute('data-bt-to-bottom'), true, 'button inside _toBottomSlot gets data-bt-to-bottom')
    assert.equal(scroll.getAttribute('data-bt-following-tail'), 'false', 'scroller flips unpinned when _toBottomSlot activates')

    slotWrap.className = 'abc_hidden'
    await flushMicrotasks()
    assert.equal(toBottomBtn.hasAttribute('data-bt-to-bottom'), false, 'data-bt-to-bottom must be removed when _toBottomSlot leaves')
    assert.equal(scroll.getAttribute('data-bt-following-tail'), 'true', 'scroller returns to pinned when _toBottomSlot leaves')

    // 3. Removing _centerCol class and data-composer-card cleans up flags
    center.className = 'plain'
    card.removeAttribute('data-composer-card')
    await flushMicrotasks()
    assert.equal(center.hasAttribute('data-bt-center'), false)
    assert.equal(card.hasAttribute('data-bt-composer'), false)
    assert.equal(tb.hasAttribute('data-bt-composer-input'), false)
  } finally {
    stop()
  }
})

test('useTranscriptView observes [data-bt-scroll] with ResizeObserver and recomputes bottom when desktop composer grows', () => {
  const env = loadAdapterEnv('<!doctype html><body><div data-bt-scroll data-bt-following-tail="false" id="s"></div></body>')
  const { document, window } = env.dom.window
  const scroller = document.getElementById('s')
  let boxBottom = 700
  scroller.getBoundingClientRect = () => ({ left: 200, top: 0, right: 1000, bottom: boxBottom, width: 800, height: boxBottom })
  Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true })

  env.exports.useTranscriptView({ current: null })
  const cleanup = env.passiveEffects.pop()()
  env.flushRaf()
  assert.equal(env.observedResize.includes(scroller), true, 'ResizeObserver must observe [data-bt-scroll]')
  assert.equal(env.getLastState().bottom, 108)

  // Composer grows by 80px -> scroller shrinks so box.bottom drops from 700 to 620.
  boxBottom = 620
  env.getResizeCb()()
  env.flushRaf()
  assert.equal(env.getLastState().bottom, 188, 'down-pill bottom must rise with growing composer')
  cleanup?.()
})

test('installDshAdapter stamps and clears data-bt-column on DSH column/scrollBody inside conversation scroll', async () => {
  const env = loadAdapterEnv(`<!doctype html><body>
    <div id="outer" class="abc_column"></div>
    <div id="scroll" data-conversation-scroll>
      <div id="col" class="abc_column"></div>
    </div>
  </body>`)
  const { document } = env.dom.window
  const stop = env.exports.installDshAdapter(document)
  try {
    const outer = document.getElementById('outer')
    const scroll = document.getElementById('scroll')
    const col = document.getElementById('col')
    assert.equal(outer.hasAttribute('data-bt-column'), false, 'columns outside conversation scroll are ignored')
    assert.equal(col.hasAttribute('data-bt-column'), true, 'initial _column inside scroll gets data-bt-column')

    col.className = 'plain'
    await flushMicrotasks()
    assert.equal(col.hasAttribute('data-bt-column'), false, 'clearing _column removes data-bt-column')

    col.className = 'xyz_scrollBody'
    await flushMicrotasks()
    assert.equal(col.hasAttribute('data-bt-column'), true, '_scrollBody inside scroll gets data-bt-column')

    scroll.removeAttribute('data-conversation-scroll')
    await flushMicrotasks()
    assert.equal(col.hasAttribute('data-bt-column'), false, 'removing data-conversation-scroll clears data-bt-column')
  } finally {
    stop()
  }
})

test('childList mutations inside .bt-bubble and .bt-md short-circuit with zero descendant scans while keeping syncCover intact', async () => {
  const env = loadAdapterEnv(`<!doctype html><body>
    <div class="x_centerCol" id="center">
      <div data-conversation-scroll id="scroll">
        <div data-chat-flow id="flow">
          <div class="bt-bubble" id="bubble">
            <div class="bt-md" id="md"><ul id="list"></ul></div>
          </div>
        </div>
      </div>
    </div>
  </body>`)
  const { document, Element } = env.dom.window
  let setCovered
  const stop = env.exports.installDshAdapter(document, (sync) => {
    setCovered = sync
    return () => { setCovered = undefined }
  })
  const counts = { matches: 0, querySelector: 0, querySelectorAll: 0 }
  const orig = {}
  for (const fn of Object.keys(counts)) {
    orig[fn] = Element.prototype[fn]
    Element.prototype[fn] = function (...args) {
      counts[fn] += 1
      return orig[fn].apply(this, args)
    }
  }
  try {
    const bubble = document.getElementById('bubble')
    const md = document.getElementById('md')
    const list = document.getElementById('list')

    const block = document.createElement('p')
    block.innerHTML = '<strong>hello</strong><code>world</code>'
    md.appendChild(block)

    const item = document.createElement('li')
    item.innerHTML = '<span>nested</span>'
    list.appendChild(item)

    const foldNote = document.createElement('div')
    foldNote.innerHTML = '<span>folded</span>'
    bubble.appendChild(foldNote)

    await flushMicrotasks()
    assert.equal(counts.matches, 0, 'no matches() inside .bt-bubble / .bt-md childList mutations')
    assert.equal(counts.querySelector, 0, 'no querySelector() inside .bt-bubble / .bt-md childList mutations')
    assert.equal(counts.querySelectorAll, 0, 'no querySelectorAll() inside .bt-bubble / .bt-md childList mutations')

    // Cover state still isolates the center column even when mutations happen inside .bt-md.
    setCovered(true)
    assert.equal(document.getElementById('center').inert, true)
    const block2 = document.createElement('p')
    block2.innerHTML = '<span>more</span>'
    md.appendChild(block2)
    await flushMicrotasks()
    assert.equal(document.getElementById('center').inert, true)
    assert.equal(document.getElementById('center').getAttribute('aria-hidden'), 'true')
  } finally {
    for (const fn of Object.keys(counts)) Element.prototype[fn] = orig[fn]
    stop()
  }
})

test('class mutations track _toBottomSlot via knownToBottomSlots and skip queries on unrelated classes', async () => {
  const env = loadAdapterEnv(`<!doctype html><body>
    <div data-conversation-scroll id="scroll">
      <div class="pre_toBottomSlot" id="preSlot"><button id="preBtn">v</button></div>
      <div class="plain" id="dynSlot"><button id="dynBtn">v</button></div>
      <div class="item" id="unrelated"><span>text</span></div>
    </div>
  </body>`)
  const { document, Element } = env.dom.window
  const stop = env.exports.installDshAdapter(document)
  const counts = { matches: 0, querySelector: 0 }
  const origMatches = Element.prototype.matches
  const origQs = Element.prototype.querySelector
  Element.prototype.matches = function (...args) {
    counts.matches += 1
    return origMatches.apply(this, args)
  }
  Element.prototype.querySelector = function (...args) {
    counts.querySelector += 1
    return origQs.apply(this, args)
  }
  try {
    const scroll = document.getElementById('scroll')
    const preSlot = document.getElementById('preSlot')
    const preBtn = document.getElementById('preBtn')
    const dynSlot = document.getElementById('dynSlot')
    const dynBtn = document.getElementById('dynBtn')
    const unrelated = document.getElementById('unrelated')

    assert.equal(preBtn.hasAttribute('data-bt-to-bottom'), true, 'pre-existing _toBottomSlot button is stamped on init')
    assert.equal(scroll.getAttribute('data-bt-following-tail'), 'false')

    // 1. Unrelated class toggles must perform zero matches() and zero :scope > button querySelector() calls.
    counts.matches = 0
    counts.querySelector = 0
    for (let i = 0; i < 20; i++) unrelated.className = i % 2 === 0 ? 'item active' : 'item'
    await flushMicrotasks()
    assert.equal(counts.matches, 0, 'unrelated class toggles must not run matches()')
    assert.equal(counts.querySelector, 0, 'unrelated class toggles must not run querySelector(:scope > button)')

    // 2. Removing _toBottomSlot from a pre-existing slot clears data-bt-to-bottom via knownToBottomSlots.
    preSlot.className = 'plain'
    await flushMicrotasks()
    assert.equal(preBtn.hasAttribute('data-bt-to-bottom'), false, 'pre-existing _toBottomSlot removal clears data-bt-to-bottom')
    assert.equal(scroll.getAttribute('data-bt-following-tail'), 'true', 'scroller returns to pinned')

    // 3. Adding then removing _toBottomSlot dynamically stamps and clears cleanly.
    dynSlot.className = 'dyn_toBottomSlot'
    await flushMicrotasks()
    assert.equal(dynBtn.hasAttribute('data-bt-to-bottom'), true)
    assert.equal(scroll.getAttribute('data-bt-following-tail'), 'false')

    dynSlot.className = 'plain'
    await flushMicrotasks()
    assert.equal(dynBtn.hasAttribute('data-bt-to-bottom'), false)
    assert.equal(scroll.getAttribute('data-bt-following-tail'), 'true')

    // 4. Subsequent unrelated toggle on former slot must not re-query once removed from knownToBottomSlots.
    counts.matches = 0
    counts.querySelector = 0
    dynSlot.className = 'plain hovered'
    await flushMicrotasks()
    assert.equal(counts.matches, 0)
    assert.equal(counts.querySelector, 0)
  } finally {
    Element.prototype.matches = origMatches
    Element.prototype.querySelector = origQs
    stop()
  }
})

test('non-leaf DSH addedNodes stamp all data-bt-* flags and update tail state in a single subtree scan', async () => {
  const env = loadAdapterEnv(`<!doctype html><body>
    <div id="host">
      <div data-conversation-scroll id="scroll">
        <div data-chat-flow id="flow"></div>
      </div>
    </div>
  </body>`)
  const { document, Element } = env.dom.window
  const stop = env.exports.installDshAdapter(document)
  const counts = { querySelector: 0, querySelectorAll: 0 }
  const origQs = Element.prototype.querySelector
  const origQsa = Element.prototype.querySelectorAll
  Element.prototype.querySelector = function (...args) {
    counts.querySelector += 1
    return origQs.apply(this, args)
  }
  Element.prototype.querySelectorAll = function (...args) {
    counts.querySelectorAll += 1
    return origQsa.apply(this, args)
  }
  try {
    const scroll = document.getElementById('scroll')
    const flow = document.getElementById('flow')
    assert.equal(scroll.getAttribute('data-bt-following-tail'), 'true')

    // 1. Mount a non-leaf DSH subtree without tail nodes: single querySelectorAll, zero touchesTailNode querySelector.
    const batch = document.createElement('div')
    batch.innerHTML = `
      <div class="dshDesktopConversationSurface" id="surface">
        <div class="m_column" id="col" data-chat-flow-key="fk" data-chat-flow-kind="assistant" data-chat-group-key="gk" data-slot="s1">
          <div data-chat-running id="run"></div>
        </div>
        <div data-composer-card data-composer-composing id="card">
          <div data-composer-input id="inp"></div>
        </div>
      </div>
    `
    counts.querySelector = 0
    counts.querySelectorAll = 0
    flow.appendChild(batch)
    await flushMicrotasks()
    assert.equal(counts.querySelectorAll, 1, 'non-leaf added node must scan descendants in a single querySelectorAll')
    assert.equal(counts.querySelector, 0, 'non-leaf added node must not run a second querySelector(TAIL_DESCENDANT_SELECTOR)')
    assert.equal(document.getElementById('surface').hasAttribute('data-bt-center'), true)
    assert.equal(document.getElementById('col').hasAttribute('data-bt-column'), true)
    assert.equal(document.getElementById('col').getAttribute('data-bt-flow-key'), 'fk')
    assert.equal(document.getElementById('col').getAttribute('data-bt-flow-kind'), 'assistant')
    assert.equal(document.getElementById('col').getAttribute('data-bt-group-key'), 'gk')
    assert.equal(document.getElementById('col').getAttribute('data-bt-slot'), 's1')
    assert.equal(document.getElementById('run').hasAttribute('data-bt-running'), true)
    assert.equal(document.getElementById('card').hasAttribute('data-bt-composer'), true)
    assert.equal(document.getElementById('card').hasAttribute('data-bt-composing'), true)
    assert.equal(document.getElementById('inp').hasAttribute('data-bt-composer-input'), true)

    // 2. Mount a non-leaf wrapper containing _toBottomSlot > button: stamps data-bt-to-bottom AND flips scroller in single scan.
    const tailWrap = document.createElement('div')
    tailWrap.innerHTML = '<div class="x_toBottomSlot" id="slot"><button id="btn">v</button></div>'
    counts.querySelectorAll = 0
    scroll.appendChild(tailWrap)
    await flushMicrotasks()
    assert.equal(counts.querySelectorAll, 1)
    assert.equal(document.getElementById('btn').hasAttribute('data-bt-to-bottom'), true)
    assert.equal(scroll.getAttribute('data-bt-following-tail'), 'false')
  } finally {
    Element.prototype.querySelector = origQs
    Element.prototype.querySelectorAll = origQsa
    stop()
  }
})

test('all data-bt-* flags and mirrors clear cleanly when source classes or attributes are removed', async () => {
  const env = loadAdapterEnv(`<!doctype html><body>
    <div class="dshDesktopConversationSurface" id="surface">
      <div data-conversation-scroll id="scroll">
        <div class="a_column" id="col">
          <div data-chat-flow data-chat-running data-chat-flow-key="k1" data-chat-flow-kind="bot" data-chat-group-key="g1" data-slot="slot1" id="flow"></div>
        </div>
        <div class="a_toBottomSlot" id="slot"><button id="btn">v</button></div>
      </div>
      <div data-composer-card data-composer-composing id="card">
        <div data-composer-input id="directInput"></div>
        <div role="textbox" contenteditable="true" id="tbInput"></div>
      </div>
    </div>
  </body>`)
  const { document } = env.dom.window
  const { installDshAdapter, syncDshNode } = env.exports
  const stop = installDshAdapter(document)
  try {
    const surface = document.getElementById('surface')
    const scroll = document.getElementById('scroll')
    const col = document.getElementById('col')
    const flow = document.getElementById('flow')
    const slot = document.getElementById('slot')
    const btn = document.getElementById('btn')
    const card = document.getElementById('card')
    const directInput = document.getElementById('directInput')
    const tbInput = document.getElementById('tbInput')

    // Verify all initial stamps.
    assert.equal(surface.hasAttribute('data-bt-center'), true)
    assert.equal(scroll.hasAttribute('data-bt-scroll'), true)
    assert.equal(col.hasAttribute('data-bt-column'), true)
    assert.equal(flow.hasAttribute('data-bt-flow'), true)
    assert.equal(flow.hasAttribute('data-bt-running'), true)
    assert.equal(flow.getAttribute('data-bt-flow-key'), 'k1')
    assert.equal(flow.getAttribute('data-bt-flow-kind'), 'bot')
    assert.equal(flow.getAttribute('data-bt-group-key'), 'g1')
    assert.equal(flow.getAttribute('data-bt-slot'), 'slot1')
    assert.equal(btn.hasAttribute('data-bt-to-bottom'), true)
    assert.equal(card.hasAttribute('data-bt-composer'), true)
    assert.equal(card.hasAttribute('data-bt-composing'), true)
    assert.equal(directInput.hasAttribute('data-bt-composer-input'), true)
    assert.equal(tbInput.hasAttribute('data-bt-composer-input'), true)

    // Remove every source class and attribute via MO.
    surface.className = 'plain'
    col.className = 'plain'
    slot.className = 'plain'
    flow.removeAttribute('data-chat-flow')
    flow.removeAttribute('data-chat-running')
    flow.removeAttribute('data-chat-flow-key')
    flow.removeAttribute('data-chat-flow-kind')
    flow.removeAttribute('data-chat-group-key')
    flow.removeAttribute('data-slot')
    scroll.removeAttribute('data-conversation-scroll')
    card.removeAttribute('data-composer-composing')
    directInput.removeAttribute('data-composer-input')
    tbInput.removeAttribute('role')
    card.removeAttribute('data-composer-card')
    await flushMicrotasks()

    assert.equal(surface.hasAttribute('data-bt-center'), false)
    assert.equal(scroll.hasAttribute('data-bt-scroll'), false)
    assert.equal(scroll.hasAttribute('data-bt-following-tail'), false)
    assert.equal(col.hasAttribute('data-bt-column'), false)
    assert.equal(flow.hasAttribute('data-bt-flow'), false)
    assert.equal(flow.hasAttribute('data-bt-running'), false)
    assert.equal(flow.hasAttribute('data-bt-flow-key'), false)
    assert.equal(flow.hasAttribute('data-bt-flow-kind'), false)
    assert.equal(flow.hasAttribute('data-bt-group-key'), false)
    assert.equal(flow.hasAttribute('data-bt-slot'), false)
    assert.equal(btn.hasAttribute('data-bt-to-bottom'), false)
    assert.equal(card.hasAttribute('data-bt-composer'), false)
    assert.equal(card.hasAttribute('data-bt-composing'), false)
    assert.equal(directInput.hasAttribute('data-bt-composer-input'), false)
    assert.equal(tbInput.hasAttribute('data-bt-composer-input'), false)

    // Also verify direct syncDshNode / stampOne clears stale flags when called on modified elements.
    surface.setAttribute('data-bt-center', '')
    col.setAttribute('data-bt-column', '')
    btn.setAttribute('data-bt-to-bottom', '')
    directInput.setAttribute('data-bt-composer-input', '')
    syncDshNode(surface)
    syncDshNode(col)
    syncDshNode(btn)
    syncDshNode(directInput)
    assert.equal(surface.hasAttribute('data-bt-center'), false)
    assert.equal(col.hasAttribute('data-bt-column'), false)
    assert.equal(btn.hasAttribute('data-bt-to-bottom'), false)
    assert.equal(directInput.hasAttribute('data-bt-composer-input'), false)
  } finally {
    stop()
  }
})
