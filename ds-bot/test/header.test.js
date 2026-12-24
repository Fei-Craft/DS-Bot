import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import React, { act, createElement as h } from 'react'
import ReactDOM from 'react-dom'
import { createRoot } from 'react-dom/client'
import { build } from 'esbuild'
import { headerNavigation, installHeaderNavigation } from '../src/client/header-navigation.js'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, '..', 'deepseek-harness'), 'package.json'))('jsdom')

const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../src/client/header.js', import.meta.url))],
  bundle: true, format: 'cjs', platform: 'node', write: false,
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const effects = []
const module = { exports: {} }
runInNewContext(bundle.outputFiles[0].text, {
  module, exports: module.exports, URL, URLSearchParams, setTimeout, clearTimeout,
  require: (name) => {
    const platform = {
      react: { Component: class {}, createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx }, useContext: ctx => ctx.value, useId: () => 'dv-id', useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }), useState: initial => [initial, () => {}], useEffect: fn => { effects.push(fn) }, useRef: current => ({ current }), useLayoutEffect: () => {}, useMemo: make => make(), useCallback: fn => fn, Fragment: 'fragment' },
      'react-dom': { createPortal: node => node },
      '@deepseek-ai/dsh-client-ui-primitives': { MarkdownText: () => null },
    }
    if (!(name in platform)) throw new Error(`no platform module ${name}`)
    return platform[name]
  },
})
const { HeaderPill } = module.exports

const roster = { byId: { a: { id: 'a', name: 'Chief', sessionId: 'a' } }, roomsById: {}, bots: [], exchangeTurns: {}, questions: {} }
const hook = value => select => select(value)
const header = (actions, navigation = {}) => HeaderPill({
  sessionId: 'a',
  useRoster: hook(roster),
  useSessions: hook({ byId: {} }),
  useSessionStatus: hook(new Map()),
  useSession: hook({}),
  useActivity: hook({}),
  useMemoryNews: hook({}),
  useTurnClock: hook({}),
  useUi: hook({}),
  useLive: hook({}),
  actions,
  ...navigation,
})
const sideButton = (node) => {
  if (node === null || typeof node !== 'object') return null
  if (node.props?.['data-bt-right-sidebar'] !== undefined) return node
  for (const child of node.children ?? []) {
    const found = sideButton(child)
    if (found) return found
  }
  return null
}

// 公开#456: the Bot header carries no right-sidebar toggle — the drawer and the
// column never share the window, and the way in sits in the drawer instead.
test('the Bot header has no right sidebar button', () => {
  assert.equal(sideButton(header({ hasRightSidebar: () => true, toggleRightSidebar: () => {} })), null)
  assert.equal(sideButton(header({})), null)
})

test('a Bot in another Conversation View can return to chat without changing its draft', () => {
  const state = { view: 'study-workspace', draft: 'Keep this draft', viewRequest: null }
  const views = [{ id: 'chat' }, { id: 'study-workspace' }]
  let details = 0
  const navigation = {
    useStore: hook(state), useConversationViews: hook(views),
    selectView: view => { state.view = view },
  }
  const actions = { toggleDetails: () => { details += 1 } }
  const pill = header(actions, navigation).children[0]
  assert.equal(pill.props['aria-label'], 'Back to chat')
  assert.equal(pill.props['aria-expanded'], undefined)
  assert.equal(pill.props.title, 'Chief')
  pill.props.onClick()
  assert.equal(state.view, 'chat')
  assert.equal(state.draft, 'Keep this draft')
  assert.equal(details, 0)
  const restored = header(actions, navigation).children[0]
  assert.equal(restored.props['aria-label'], 'View conversation details')
  restored.props.onClick()
  assert.equal(details, 1)
})

test('a missing View or navigation face keeps the ordinary Bot header', () => {
  const views = [{ id: 'chat' }, { id: 'trajectory' }]
  for (const view of [null, 'chat', 'uninstalled-plugin']) {
    const pill = header({}, { useStore: hook({ view }), useConversationViews: hook(views), selectView() {} }).children[0]
    assert.equal(pill.props['aria-label'], 'View conversation details')
  }
  assert.equal(header({}).children[0].props['aria-label'], 'View conversation details')
})

test('stock DSH inlines clean-part history in the chat panel instead of mounting a button beside the header pill', () => {
  const oldBot = { id: 'a', name: 'Chief', sessionId: 'latest', parts: ['a', 'clean'], cleanParts: ['a'] }
  const room = { id: 'room-old', name: 'Team', members: [], sessionId: 'room-clean', ownParts: ['room-old'], cleanParts: ['other-member', 'room-old'] }
  const indexed = {
    ...roster,
    byId: { a: oldBot, clean: oldBot, latest: oldBot, task: oldBot },
    roomsById: { 'room-old': room, 'room-clean': room },
  }
  const treeFor = (sessionId, more = {}, actions = { earlier() {} }) => header(actions, {
    sessionId, useRoster: hook(indexed), inlineCleanHistory: true, ...more,
  })
  const history = (sessionId, more = {}, actions = { earlier() {} }) => treeFor(sessionId, more, actions).children[1]
  assert.equal(history('clean').type.name, 'InlineCleanHistory')
  assert.equal(history('clean').props.sessionId, 'clean')
  assert.equal(history('clean').props.key, 'clean-history:clean')
  assert.equal(history('room-clean').props.sessionId, 'room-clean')
  assert.equal(history('room-clean').props.key, 'clean-history:room-clean')
  // Distinct key from NewMessagePills so repeated /new-part never piles up duplicate children (#3436).
  const newPills = treeFor('clean').children.find(child => child?.type?.name === 'NewMessagePills')
  assert.notEqual(history('clean').props.key, newPills?.props?.key)
  for (const id of ['a', 'latest', 'task', 'room-old', 'not-a-bot']) assert.equal(history(id), null)
  assert.equal(history('clean', { inlineCleanHistory: false }), null)
  assert.equal(history('clean', {}, {}), null)
  assert.equal(history('clean', { useRoster: hook(roster) }), null)
})

test('HeaderPill + InlineCleanHistory real DOM lifecycle: isolates centers, tracks late/replaced centers, syncs --bt-first-sep, preserves scroll, and survives repeated /new-part', async (t) => {
  const dom = new JSDOM(`<!doctype html><html><body>
    <div id="stale-center" data-bt-center>
      <div class="stale-scroll" data-bt-scroll style="overflow-y: auto">
        <div data-bt-column id="stale-col"><div data-bt-flow id="stale-flow"></div></div>
      </div>
    </div>
    <div id="active-center">
      <div id="head-mount"></div>
      <div id="active-scroll" data-bt-scroll style="overflow-y: auto">
        <div data-bt-column id="active-col"><div data-bt-flow id="active-flow"><div class="cur-msg">Current part</div></div></div>
      </div>
    </div>
  </body></html>`, { url: 'http://localhost/' })
  const win = dom.window
  const { document } = win
  win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  win.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  const intersectionObservers = []
  win.IntersectionObserver = class {
    constructor(cb, options = {}) {
      this.cb = cb
      this.root = options.root ?? null
      this.targets = []
      this.disconnected = false
      intersectionObservers.push(this)
    }
    observe(target) { this.targets.push(target) }
    unobserve(target) { this.targets = this.targets.filter(t => t !== target) }
    disconnect() { this.disconnected = true; this.targets = [] }
    trigger(isIntersecting = true) {
      if (this.disconnected) return
      this.cb(this.targets.map(target => ({ target, isIntersecting })))
    }
  }
  const rafTimers = new Set()
  win.requestAnimationFrame = (fn) => {
    const id = setTimeout(() => { rafTimers.delete(id); fn(performance.now()) }, 0)
    rafTimers.add(id)
    return id
  }
  win.cancelAnimationFrame = (id) => { rafTimers.delete(id); clearTimeout(id) }

  const globalKeys = [
    'window', 'document', 'navigator', 'Element', 'HTMLElement', 'SVGElement', 'Node',
    'MutationObserver', 'ResizeObserver', 'IntersectionObserver', 'Event', 'MouseEvent', 'KeyboardEvent',
    'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT',
  ]
  const saved = new Map(globalKeys.map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]))
  const installed = {
    window: win,
    document,
    navigator: win.navigator,
    Element: win.Element,
    HTMLElement: win.HTMLElement,
    SVGElement: win.SVGElement,
    Node: win.Node,
    MutationObserver: win.MutationObserver,
    ResizeObserver: win.ResizeObserver,
    IntersectionObserver: win.IntersectionObserver,
    Event: win.Event,
    MouseEvent: win.MouseEvent,
    KeyboardEvent: win.KeyboardEvent,
    getComputedStyle: win.getComputedStyle.bind(win),
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [k, value] of Object.entries(installed)) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value })
  }
  let root = null
  t.after(async () => {
    if (root) {
      await act(async () => { root.unmount() })
    }
    for (const id of rafTimers) clearTimeout(id)
    rafTimers.clear()
    for (const [k, desc] of saved) {
      if (desc === undefined) delete globalThis[k]
      else Object.defineProperty(globalThis, k, desc)
    }
    dom.window.close()
  })

  const localMod = { exports: {} }
  runInNewContext(bundle.outputFiles[0].text, {
    module: localMod,
    exports: localMod.exports,
    window: win,
    document,
    navigator: win.navigator,
    Element: win.Element,
    HTMLElement: win.HTMLElement,
    SVGElement: win.SVGElement,
    Node: win.Node,
    MutationObserver: win.MutationObserver,
    ResizeObserver: win.ResizeObserver,
    IntersectionObserver: win.IntersectionObserver,
    getComputedStyle: win.getComputedStyle.bind(win),
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    performance,
    Promise,
    console,
    require: (name) => {
      if (name === 'react') return React
      if (name === 'react-dom') return ReactDOM
      if (name === '@deepseek-ai/dsh-client-ui-primitives') {
        return { MarkdownText: ({ children, text }) => h('span', null, children ?? text ?? '') }
      }
      throw new Error(`unexpected module: ${name}`)
    },
  })
  const { HeaderPill: RealHeaderPill } = localMod.exports

  const bot = { id: 'bot-a', name: 'Chief', sessionId: 'p4', parts: ['p1', 'p2', 'p3'], cleanParts: ['p1', 'p2', 'p3'] }
  const other = { id: 'bot-b', name: 'Scout', sessionId: 'other-bot', parts: [], cleanParts: [] }
  const testRoster = {
    byId: { 'bot-a': bot, p1: bot, p2: bot, p3: bot, p4: bot, 'bot-b': other, 'other-bot': other },
    roomsById: {},
    bots: [bot, other],
    exchangeTurns: {},
    questions: {},
  }
  const openingAt = Date.now() - 60_000
  const sessionsState = {
    byId: {
      p2: { projectionValues: { turnOutline: [{ turn: 1 }] } },
      p3: { projectionValues: { turnOutline: [{ turn: 1 }] } },
      p4: { projectionValues: { turnOutline: [{ turn: 1 }] } },
      'other-bot': { projectionValues: { turnOutline: [{ turn: 1 }] } },
    },
  }
  const clockState = {
    p2: { 1: { start: openingAt, first: openingAt + 1000 } },
    p3: { 1: { start: openingAt, first: openingAt + 1000 } },
    p4: { 1: { start: openingAt, first: openingAt + 1000 } },
    'other-bot': { 1: { start: openingAt, first: openingAt + 1000 } },
  }

  // Track dynamic scrollHeight on active-scroll so we can assert EarlierParts scroll anchoring.
  const activeScroll = document.getElementById('active-scroll')
  Object.defineProperty(activeScroll, 'scrollHeight', {
    configurable: true,
    get() {
      const earlierRows = activeScroll.querySelectorAll('.bt-earlier .bt-turn, .bt-earlier .bt-user, .bt-earlier .bt-bubble').length
      return 600 + earlierRows * 120
    },
  })
  activeScroll.scrollTop = 200

  const deferred = new Map()
  const earlierCalls = []
  const actions = {
    beginVisit() {},
    endVisit() {},
    clearLive() {},
    earlier: (sid, cursor) => {
      earlierCalls.push(cursor ? `${sid}:${cursor.before}` : sid)
      return new Promise((resolve) => { deferred.set(cursor ? `${sid}:${cursor.before}` : sid, resolve) })
    },
  }

  const flush = async () => {
    await act(async () => { await delay(25) })
  }
  const renderSession = async (sessionId) => {
    await act(async () => {
      root.render(h(RealHeaderPill, {
        sessionId,
        useRoster: hook(testRoster),
        useSessions: hook(sessionsState),
        useSessionStatus: hook(new Map()),
        useSession: hook({}),
        useActivity: hook({}),
        useMemoryNews: hook({}),
        useTurnClock: hook(clockState),
        useUi: hook({}),
        useLive: hook({}),
        actions,
        inlineCleanHistory: true,
      }))
    })
  }

  const headMount = document.getElementById('head-mount')
  const staleCenter = document.getElementById('stale-center')
  const activeCenter = document.getElementById('active-center')
  root = createRoot(headMount)

  // 1. Before active-center receives `data-bt-center`, InlineCleanHistory must NOT hijack stale-center,
  //    and `--bt-first-sep` must remain set because clean history is not actually mounted yet.
  await renderSession('p2')
  await flush()
  assert.equal(staleCenter.querySelector('[data-bt-clean-earlier]'), null, 'must never mount into another session center')
  assert.equal(activeCenter.querySelector('[data-bt-clean-earlier]'), null, 'waits until own center has data-bt-center')
  assert.notEqual(document.body.style.getPropertyValue('--bt-first-sep'), '', '--bt-first-sep stays set when not mounted')
  assert.equal(headMount.querySelectorAll('.bt-head button').length, 1, 'header contains only the main pill button')

  // 2. Late `data-bt-center` stamp attaches InlineCleanHistory inside active-center right before [data-bt-flow],
  //    clears `--bt-first-sep`, loads earlier history asynchronously, and preserves scroll offset from bottom.
  activeCenter.setAttribute('data-bt-center', '')
  await flush()
  const anchor1 = activeCenter.querySelector('[data-bt-clean-earlier]')
  assert.ok(anchor1, 'mounts inside own center once data-bt-center arrives')
  assert.equal(anchor1.nextSibling, document.getElementById('active-flow'), 'sits directly before [data-bt-flow]')
  assert.equal(staleCenter.querySelector('[data-bt-clean-earlier]'), null, 'stale center stays untouched')
  assert.equal(document.body.style.getPropertyValue('--bt-first-sep'), '', '--bt-first-sep clears once mounted')
  assert.deepEqual(earlierCalls, ['p2'])

  const heightBefore = activeScroll.scrollHeight
  const fromEndBefore = heightBefore - activeScroll.scrollTop
  await act(async () => {
    deferred.get('p2')({
      items: [
        { kind: 'user', seq: 1, text: 'Earlier question from p1', time: openingAt - 120_000 },
        { kind: 'bot', seq: 2, text: 'Earlier answer from p1', time: openingAt - 110_000 },
      ],
      cursor: { part: 0, before: 1 },
      startedAt: openingAt,
    })
    await delay(10)
  })
  assert.ok(anchor1.textContent.includes('Earlier question from p1'), 'renders earlier user message inline')
  assert.ok(anchor1.textContent.includes('Earlier answer from p1'), 'renders earlier bot reply inline')
  assert.ok(anchor1.querySelector('.bt-part-line'), 'renders clean-part divider line inline')
  assert.ok(activeScroll.scrollHeight > heightBefore, 'scrollHeight grew after earlier rows mounted')
  assert.equal(activeScroll.scrollHeight - activeScroll.scrollTop, fromEndBefore, 'preserves scroll position from bottom after async prepend')
  const observerOnOldScroll = intersectionObservers.at(-1)
  assert.equal(observerOnOldScroll?.root, activeScroll, 'auto-pagination binds IntersectionObserver to current scroller')

  // 3. If DSH replaces the center wrapper while HeaderPill stays mounted, the observer tracks the new center
  //    AND EarlierParts rebinds its IntersectionObserver to the replacement scroll container for auto-pagination.
  const replacementCenter = document.createElement('div')
  replacementCenter.id = 'active-center-v2'
  replacementCenter.setAttribute('data-bt-center', '')
  const replacementScroll = document.createElement('div')
  replacementScroll.setAttribute('data-bt-scroll', '')
  replacementScroll.style.overflowY = 'auto'
  const replacementCol = document.createElement('div')
  replacementCol.setAttribute('data-bt-column', '')
  const replacementFlow = document.createElement('div')
  replacementFlow.setAttribute('data-bt-flow', '')
  replacementCol.appendChild(replacementFlow)
  replacementScroll.appendChild(replacementCol)
  replacementCenter.appendChild(headMount)
  replacementCenter.appendChild(replacementScroll)
  document.body.appendChild(replacementCenter)
  activeCenter.remove()
  await flush()
  const anchor2 = replacementCenter.querySelector('[data-bt-clean-earlier]')
  assert.ok(anchor2, 're-attaches to replaced center')
  assert.equal(anchor2.nextSibling, replacementFlow, 'sits directly before new [data-bt-flow]')
  assert.equal(staleCenter.querySelector('[data-bt-clean-earlier]'), null)
  assert.equal(observerOnOldScroll.disconnected, true, 'old scroller IntersectionObserver disconnects on reparent')
  const observerOnNewScroll = intersectionObservers.at(-1)
  assert.equal(observerOnNewScroll?.root, replacementScroll, 'auto-pagination rebinds to replacement scroller')
  await act(async () => {
    observerOnNewScroll.trigger(true)
    await delay(10)
  })
  assert.deepEqual(earlierCalls, ['p2', 'p2:1'], 'scrolling top inside replacement scroller auto-loads next page')
  await act(async () => {
    deferred.get('p2:1')({
      items: [{ kind: 'user', seq: 0, text: 'Older page message', time: openingAt - 240_000 }],
      cursor: null,
      startedAt: openingAt,
    })
    await delay(10)
  })
  assert.ok(anchor2.textContent.includes('Older page message'), 'next auto-loaded earlier page renders inside replacement center')

  // 4. A foreign `.bt-earlier` inside [data-bt-flow] removes the portal and restores `--bt-first-sep`.
  const foreign = document.createElement('div')
  foreign.className = 'bt-earlier'
  replacementFlow.appendChild(foreign)
  await flush()
  assert.equal(replacementCenter.querySelector('[data-bt-clean-earlier]'), null, 'unmounts when handoff .bt-earlier exists')
  assert.notEqual(document.body.style.getPropertyValue('--bt-first-sep'), '', '--bt-first-sep restores when unmounted')
  foreign.remove()
  await flush()
  assert.ok(replacementCenter.querySelector('[data-bt-clean-earlier]'), 're-mounts once foreign .bt-earlier is gone')
  assert.equal(document.body.style.getPropertyValue('--bt-first-sep'), '')

  // 5. Repeated `/new-part` transitions (`p2 -> p3 -> p4`) never pile up header buttons or duplicate portals (#3436).
  for (const sid of ['p3', 'p4']) {
    await renderSession(sid)
    await flush()
    assert.equal(replacementCenter.querySelectorAll('[data-bt-clean-earlier]').length, 1, `exactly one inline host for ${sid}`)
    assert.equal(headMount.querySelectorAll('.bt-head button').length, 1, `no extra header button for ${sid}`)
  }
  // Initial p2 mount, auto-paginated p2:1 after scroller replacement, p2 remount after foreign .bt-earlier removal, then p3 and p4.
  assert.deepEqual(earlierCalls, ['p2', 'p2:1', 'p2', 'p3', 'p4'])

  // DSH can render a fresh part without a chat flow or column.
  replacementCol.remove()
  await flush()
  assert.equal(replacementScroll.firstElementChild?.hasAttribute('data-bt-clean-earlier'), true)

  // 6. Switching to another session without clean parts unmounts inline history and restores `--bt-first-sep`.
  await renderSession('other-bot')
  await flush()
  assert.equal(replacementCenter.querySelector('[data-bt-clean-earlier]'), null)
  assert.notEqual(document.body.style.getPropertyValue('--bt-first-sep'), '')

  // 7. Desktop mode (`data-dsb-desktop`) never mounts the plugin portal.
  document.documentElement.setAttribute('data-dsb-desktop', '')
  await renderSession('p3')
  await flush()
  assert.equal(replacementCenter.querySelector('[data-bt-clean-earlier]'), null)
  document.documentElement.removeAttribute('data-dsb-desktop')

  // 8. Unmounting cleans up completely.
  await renderSession('p4')
  await flush()
  assert.ok(replacementCenter.querySelector('[data-bt-clean-earlier]'))
  await act(async () => { root.unmount(); root = null })
  assert.equal(replacementCenter.querySelector('[data-bt-clean-earlier]'), null)
})

test('the replacement header shares DSH\'s store and navigation injection without declaring its children again', () => {
  const store = {}
  const views = { getSnapshot: () => [{ id: 'chat' }] }
  const roster = {}
  const picked = []
  const bound = { setView: view => picked.push(view) }
  const source = { options: {},
    store,
    children: { 'conversation.session.header.actions': { kind: 'list', scope: 'session' } },
    inject: (sessionId, actions) => ({ hooks: { conversationViews: views }, selectView: view => { assert.equal(sessionId, 'a'); actions.setView(view) } }),
  }
  const own = { actions: { openMemory() {} }, hooks: { roster } }
  const options = headerNavigation([{ options: {} }, source], () => own)
  assert.equal(options.store, store)
  assert.equal(options.children, undefined)
  const injected = options.inject('a', bound)
  assert.equal(injected.hooks.conversationViews, views)
  assert.equal(injected.hooks.roster, roster)
  assert.equal(injected.actions, own.actions)
  injected.selectView('chat')
  assert.deepEqual(picked, ['chat'])
  const absent = headerNavigation([], () => own)
  assert.equal(absent.store, undefined)
  assert.deepEqual(absent.inject('a'), own)
})

test('the Bot header follows a later host header registration and releases its subscription', () => {
  const entries = []
  const listeners = new Set()
  let registrations = 0
  const slots = {
    entries: () => entries,
    subscribe: (_name, listener) => { listeners.add(listener); return () => listeners.delete(listener) },
    register: ({ priority, store, inject }, component) => {
      registrations += 1
      const entry = { options: { priority }, store, inject, component }
      entries.push(entry)
      return () => { const at = entries.indexOf(entry); if (at !== -1) entries.splice(at, 1) }
    },
  }
  const changed = () => { for (const listener of listeners) listener() }
  const own = { hooks: {}, actions: {} }
  const stop = installHeaderNavigation(slots, () => own, HeaderPill, -100)
  assert.equal(entries[0].store, undefined)
  const store = {}
  const host = { options: { priority: 0 }, component() {}, store, inject: () => ({ selectView() {} }) }
  entries.push(host)
  changed()
  assert.equal(entries.find(entry => entry.component === HeaderPill).store, store)
  assert.equal(registrations, 2)
  changed()
  assert.equal(registrations, 2, 'the replacement does not react to its own registration')
  entries.splice(entries.indexOf(host), 1)
  changed()
  assert.equal(entries[0].store, undefined, 'a removed host releases its old navigation face')
  stop()
  assert.equal(entries.length, 0)
  assert.equal(listeners.size, 0)
})

test('installHeaderNavigation guards synchronous re-entrancy and trips circuit breaker on competing-slot storms', async () => {
  // 1. Synchronous subscriber notification inside slots.register/dispose must not recurse or over-register.
  {
    const entries = []
    const listeners = new Set()
    let registrations = 0
    const notify = () => { for (const listener of listeners) listener() }
    const slots = {
      entries: () => entries,
      subscribe: (_name, listener) => { listeners.add(listener); return () => listeners.delete(listener) },
      register: ({ priority, store, inject }, component) => {
        registrations += 1
        const entry = { options: { priority }, store, inject, component }
        entries.push(entry)
        notify()
        return () => {
          const at = entries.indexOf(entry)
          if (at !== -1) entries.splice(at, 1)
          notify()
        }
      },
    }
    const stop = installHeaderNavigation(slots, () => ({ hooks: {}, actions: {} }), HeaderPill, -100)
    assert.equal(registrations, 1, 'self-registration notification does not recurse or re-register')
    stop()
    assert.equal(entries.length, 0)
    assert.equal(listeners.size, 0)
  }

  // 2. Infinite slot-competition loop (microtask ping-pong) trips the sliding-window breaker without throwing.
  {
    const entries = []
    const listeners = new Set()
    const warnings = []
    let registrations = 0
    let rivalSeq = 0
    let clock = 1000
    const rivalComponent = function RivalHeader() {}
    const notify = () => { for (const listener of listeners) listener() }
    const slots = {
      entries: () => entries,
      subscribe: (_name, listener) => { listeners.add(listener); return () => listeners.delete(listener) },
      register: ({ priority, store, inject }, component) => {
        registrations += 1
        const entry = { options: { priority }, store, inject, component }
        entries.push(entry)
        // Simulate a competing plugin replacing its navigation entry on every slot mutation via microtask.
        queueMicrotask(() => {
          const idx = entries.findIndex(item => item.component === rivalComponent)
          if (idx !== -1) entries.splice(idx, 1)
          rivalSeq += 1
          entries.push({
            options: { priority: -10 },
            component: rivalComponent,
            store: { seq: rivalSeq },
            inject: () => ({ selectView() {} }),
          })
          clock += 5
          notify()
        })
        return () => {
          const at = entries.indexOf(entry)
          if (at !== -1) entries.splice(at, 1)
        }
      },
    }
    const stop = installHeaderNavigation(slots, () => ({ hooks: {}, actions: {} }), HeaderPill, -100, {
      windowMs: 1000,
      maxRegistrations: 10,
      now: () => clock,
      warn: msg => warnings.push(msg),
    })
    for (let i = 0; i < 30; i += 1) await Promise.resolve()
    // 1 initial registration + 10 re-registrations within 1000ms; the 11th trips the breaker.
    assert.equal(registrations, 11, 'breaker stops infinite microtask storm after maxRegistrations')
    assert.equal(warnings.length, 1, 'breaker logs a single warning')
    assert.match(warnings[0], /circuit breaker tripped/)
    assert.ok(entries.some(entry => entry.component === HeaderPill), 'existing registration stays mounted')
    // Further notifications stay blocked while tripped.
    notify()
    assert.equal(registrations, 11)
    assert.equal(warnings.length, 1)
    stop()
    assert.equal(entries.some(entry => entry.component === HeaderPill), false, 'cleanup removes registration')
    assert.equal(listeners.size, 0)
  }

  // 3. Legitimate slow reloads outside the sliding window do not trip the breaker, and reinstall starts clean.
  {
    const entries = []
    const listeners = new Set()
    const warnings = []
    let registrations = 0
    let clock = 0
    const slots = {
      entries: () => entries,
      subscribe: (_name, listener) => { listeners.add(listener); return () => listeners.delete(listener) },
      register: ({ priority, store, inject }, component) => {
        registrations += 1
        const entry = { options: { priority }, store, inject, component }
        entries.push(entry)
        return () => { const at = entries.indexOf(entry); if (at !== -1) entries.splice(at, 1) }
      },
    }
    const notify = () => { for (const listener of listeners) listener() }
    const stop = installHeaderNavigation(slots, () => ({ hooks: {}, actions: {} }), HeaderPill, -100, {
      windowMs: 1000,
      maxRegistrations: 3,
      now: () => clock,
      warn: msg => warnings.push(msg),
    })
    for (let i = 1; i <= 6; i += 1) {
      clock += 500
      entries.splice(0, entries.length, ...entries.filter(e => e.component === HeaderPill))
      entries.push({ options: { priority: 0 }, component() {}, store: { reload: i }, inject: () => ({}) })
      notify()
    }
    assert.equal(warnings.length, 0, 'slow reloads outside window never trip the breaker')
    assert.equal(registrations, 7)
    stop()
  }
})

test('a group chat header mounts the approval bar in the top island and answers tool and computer approvals in place (#1623)', () => {
  const room = { id: 'r1', name: 'Ops', members: ['a', 'b'] }
  const groupRoster = {
    byId: { a: { id: 'a', name: 'Chief', sessionId: 'a' }, b: { id: 'b', name: 'Scout', sessionId: 'b' } },
    roomsById: { r1: room },
    bots: [], exchangeTurns: {}, questions: {},
  }
  const work = {
    rooms: {},
    approvals: [{ id: 'ap1', botId: 'a', roomId: 'r1', answerable: true, tool: 'bash', reason: 'Run check', detail: { code: 'npm test' }, at: 100 }],
  }
  const computer = {
    asks: { ca1: { id: 'ca1', botId: 'b', roomId: 'r1', sessionId: 'r1-b', appName: 'Notes', at: 200 } },
  }
  const expand = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map(expand)
    if (typeof node.type === 'function') return expand(node.type({ ...node.props, children: node.children }))
    return { ...node, children: (node.children ?? []).map(expand) }
  }
  const findAll = (node, match, out = []) => {
    if (node === null || node === undefined || typeof node !== 'object') return out
    if (Array.isArray(node)) { node.forEach(item => findAll(item, match, out)); return out }
    if (match(node)) out.push(node)
    for (const child of node.children ?? []) findAll(child, match, out)
    return out
  }
  const calls = []
  const actions = {
    beginVisit() {}, endVisit() {},
    toggleApproval: id => calls.push(['toggleApproval', id]),
    answerApproval: (id, choice) => { calls.push(['answerApproval', id, choice]); return Promise.resolve() },
    computerAppAnswer: (id, choice) => { calls.push(['computerAppAnswer', id, choice]); return Promise.resolve() },
  }
  const renderRoom = (uiState) => expand(HeaderPill({
    sessionId: 'r1',
    useRoster: hook(groupRoster),
    useSessions: hook({ byId: {} }),
    useSessionStatus: hook(new Map()),
    useSession: hook({}),
    useActivity: hook({}),
    useMemoryNews: hook({}),
    useTurnClock: hook({}),
    useUi: hook(uiState),
    useLive: hook({}),
    useWork: hook(work),
    useComputer: hook(computer),
    actions,
  }))

  // Closed island shows the approval bar even without a Goal.
  const closed = renderRoom({ approvalOpen: null })
  const bars = findAll(closed, node => node.props?.className === 'bt-apv-bar')
  assert.equal(bars.length, 1)
  bars[0].props.onClick()
  assert.deepEqual(calls, [['toggleApproval', 'r1']])

  // Open island renders both the DSH tool approval card and the computer-use consent card in place.
  calls.length = 0
  const opened = renderRoom({ approvalOpen: 'r1' })
  const panels = findAll(opened, node => node.props?.className === 'bt-apv-panel')
  assert.equal(panels.length, 1)
  const btnText = (node) => {
    if (node == null || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(btnText).join('')
    return btnText(node.children ?? node.props?.children)
  }
  const btns = findAll(panels[0], node => node.type === 'button')
  const byLabel = text => btns.find(btn => btnText(btn) === text)
  byLabel('Allow once').props.onClick()
  byLabel('This time').props.onClick()
  assert.deepEqual(calls, [
    ['answerApproval', 'ap1', 'allow'],
    ['computerAppAnswer', 'ca1', 'once'],
  ])

  // When all approvals finish while approvalOpen is still set, HeaderPill closes approvalOpen.
  const closedCalls = []
  const emptyWork = { rooms: {}, approvals: [] }
  const emptyComputer = { asks: {} }
  effects.length = 0
  expand(HeaderPill({
    sessionId: 'r1',
    useRoster: hook(groupRoster),
    useSessions: hook({ byId: {} }),
    useSessionStatus: hook(new Map()),
    useSession: hook({}),
    useActivity: hook({}),
    useMemoryNews: hook({}),
    useTurnClock: hook({}),
    useUi: hook({ approvalOpen: 'r1' }),
    useLive: hook({}),
    useWork: hook(emptyWork),
    useComputer: hook(emptyComputer),
    actions: { ...actions, closeApproval: () => closedCalls.push('closeApproval') },
  }))
  const cleanups = []
  for (const run of effects) {
    try {
      const clean = run()
      if (typeof clean === 'function') cleanups.push(clean)
    } catch { /* DOM-only effects are ignored in this node harness */ }
  }
  for (const clean of cleanups) { try { clean() } catch {} }
  assert.deepEqual(closedCalls, ['closeApproval'])

  // A Bot's own chat header also mounts the approval island for background-task approvals (#783).
  calls.length = 0
  const taskWork = {
    rooms: {},
    approvals: [{ id: 'ap-task', botId: 'a', taskId: 'k_1', taskTitle: 'Deploy check', tool: 'bash', reason: 'Run deploy script', answerable: true, at: 100 }],
  }
  const renderBot = (uiState) => expand(HeaderPill({
    sessionId: 'a',
    useRoster: hook(groupRoster),
    useSessions: hook({ byId: {} }),
    useSessionStatus: hook(new Map()),
    useSession: hook({}),
    useActivity: hook({}),
    useMemoryNews: hook({}),
    useTurnClock: hook({}),
    useUi: hook(uiState),
    useLive: hook({}),
    useWork: hook(taskWork),
    useComputer: hook(emptyComputer),
    actions,
  }))
  const botClosed = renderBot({ approvalOpen: null })
  const botBars = findAll(botClosed, node => node.props?.className === 'bt-apv-bar')
  assert.equal(botBars.length, 1)
  botBars[0].props.onClick()
  assert.deepEqual(calls, [['toggleApproval', 'a']])

  calls.length = 0
  const botOpened = renderBot({ approvalOpen: 'a' })
  const botPanels = findAll(botOpened, node => node.props?.className === 'bt-apv-panel')
  assert.equal(botPanels.length, 1)
  const botBtns = findAll(botPanels[0], node => node.type === 'button')
  botBtns.find(btn => btnText(btn) === 'Allow once').props.onClick()
  // One answer at a time per card: a fresh card answers the next choice.
  const againBtns = findAll(findAll(renderBot({ approvalOpen: 'a' }), node => node.props?.className === 'bt-apv-panel')[0], node => node.type === 'button')
  againBtns.find(btn => btnText(btn) === 'Reject').props.onClick()
  assert.deepEqual(calls, [
    ['answerApproval', 'ap-task', 'allow'],
    ['answerApproval', 'ap-task', 'reject'],
  ])

  // A foreground model-review request has no task id. It stays visible both without
  // background work and alongside the active-task deck, without appearing in both.
  taskWork.approvals = [
    { id: 'ap-front', botId: 'a', sessionId: 'a', tool: 'bash', reason: 'Run check', answerable: true, at: 200 },
    { id: 'ap-group', botId: 'a', sessionId: 'g', roomId: 'r1', tool: 'bash', reason: 'Group action', answerable: true, at: 210 },
  ]
  const foregroundOnly = renderBot({ approvalOpen: 'a' })
  const foregroundPanels = findAll(foregroundOnly, node => node.props?.className === 'bt-apv-panel')
  assert.equal(foregroundPanels.length, 1)
  assert.equal(findAll(foregroundPanels[0], node => String(node.props?.className ?? '').split(' ').includes('bt-approval')).length, 1, 'the group request stays out of the direct chat')
  const foregroundButtons = findAll(foregroundPanels[0], node => node.type === 'button')
  assert.ok(foregroundButtons.some(btn => btnText(btn) === 'Allow once'))

  // When a foreground approval is already drawn inline in the transcript (including under
  // a rolled-over currentPart(bot)), HeaderPill stays quiet so plugin/mobile mode never
  // shows the same approval twice.
  const rolledRoster = {
    ...groupRoster,
    byId: {
      ...groupRoster.byId,
      a: { ...groupRoster.byId.a, sessionId: 'a-part-2' },
    },
  }
  const inlineHidden = expand(HeaderPill({
    sessionId: 'a',
    useRoster: hook(rolledRoster),
    useSessions: hook({ byId: {} }),
    useSessionStatus: hook(new Map()),
    useSession: hook({}),
    useActivity: hook({}),
    useMemoryNews: hook({}),
    useTurnClock: hook({}),
    useUi: hook({ approvalOpen: 'a' }),
    useLive: hook({}),
    useWork: hook(taskWork),
    useCards: hook({ 'a-part-2': { 'approval:id:ap-front': 1 } }),
    useBrowserHolds: hook({}),
    useComputer: hook(emptyComputer),
    actions,
  }))
  assert.equal(findAll(inlineHidden, node => node.props?.className === 'bt-apv-panel').length, 0)

  groupRoster.byId.a.tasks = [{ id: 'k_1', sessionId: 'task-a', title: 'Deploy check', status: 'running' }]
  taskWork.approvals.push({ id: 'ap-task', botId: 'a', taskId: 'k_1', taskTitle: 'Deploy check', tool: 'bash', answerable: true, at: 100 })
  const withBackground = renderBot({ approvalOpen: 'a' })
  assert.equal(findAll(withBackground, node => node.props?.className === 'bt-apv-bar').length, 1)
  const withBackgroundPanels = findAll(withBackground, node => node.props?.className === 'bt-apv-panel')
  assert.equal(withBackgroundPanels.length, 1)
  const labels = findAll(withBackgroundPanels[0], node => node.type === 'button').map(btn => btnText(btn))
  assert.ok(labels.includes('Allow once'))
  assert.ok(labels.includes('Reject'))
  const taskCards = findAll(withBackground, node => node.props?.className === 'bt-task-focus-card')
  assert.ok(taskCards.every(card => !JSON.stringify(card).includes('ap-front')), 'the foreground request is not duplicated in the task deck')
})

test('HeaderPill mounts MemberWorkIslandPod inside DynamicIsland for Bot away work and group members without duplicating approvals', () => {
  const expand = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map(expand)
    if (typeof node.type === 'function') return expand(node.type({ ...(node.props ?? {}), children: node.children }))
    return { ...node, children: (node.children ?? []).map(expand) }
  }
  const findAll = (node, pred, out = []) => {
    if (node === null || node === undefined || typeof node !== 'object') return out
    if (Array.isArray(node)) { for (const child of node) findAll(child, pred, out); return out }
    if (pred(node)) out.push(node)
    for (const child of node.children ?? []) findAll(child, pred, out)
    return out
  }
  const teamRoster = {
    byId: {
      a: { id: 'a', name: 'agy1', sessionId: 'a' },
      b: { id: 'b', name: 'Builder-3', sessionId: 'b' },
    },
    roomsById: {
      r1: { id: 'r1', name: '#日常缺陷池', members: ['a', 'b'] },
    },
    bots: [],
    exchangeTurns: {},
    questions: {},
  }
  const calls = []
  const actions = {
    beginVisit() {},
    endVisit() {},
    openSession: id => calls.push(['openSession', id]),
    openGroupActivity: (...args) => calls.push(['openGroupActivity', ...args]),
    showDetails: id => calls.push(['showDetails', id]),
    toggleApproval: id => calls.push(['toggleApproval', id]),
  }
  const render = (sessionId, work) => expand(HeaderPill({
    sessionId,
    useRoster: hook(teamRoster),
    useSessions: hook({ byId: {} }),
    useSessionStatus: hook(new Map()),
    useSession: hook({}),
    useActivity: hook({}),
    useMemoryNews: hook({}),
    useTurnClock: hook({}),
    useUi: hook({}),
    useLive: hook({}),
    useWork: hook(work),
    useComputer: hook({ asks: {} }),
    actions,
  }))

  // 1. Bot DM: working in a group renders MemberWorkIslandPod inside DynamicIsland (no composer pill).
  const dmTree = render('a', {
    bots: { a: { since: 100, roomId: 'r1' } },
    rooms: { r1: [{ botId: 'a', since: 100 }] },
    approvals: [],
  })
  const dmBars = findAll(dmTree, node => String(node.props?.className ?? '').includes('bt-mw-island-bar'))
  assert.equal(dmBars.length, 1)
  assert.equal(dmBars[0].props['data-member-island'], 'dm')
  assert.equal(dmBars[0].props['aria-label'], 'in #日常缺陷池 · Thinking about it…')
  dmBars[0].props.onClick()
  assert.deepEqual(calls, [['openSession', 'r1']])

  // 2. Bot DM: running its own DM hides the away-work pod.
  const dmBusyTree = render('a', {
    bots: { a: { since: 200 } },
    rooms: { r1: [{ botId: 'a', since: 100 }] },
    approvals: [],
  })
  assert.equal(findAll(dmBusyTree, node => String(node.props?.className ?? '').includes('bt-mw-island-bar')).length, 0)

  // 3. Group chat: approval stays above member work in DynamicIsland and is never duplicated.
  calls.length = 0
  const roomTree = render('r1', {
    bots: {},
    rooms: { r1: [{ botId: 'b', since: 300, tool: 'edit' }] },
    approvals: [{ id: 'ap-1', botId: 'a', roomId: 'r1', tool: 'bash', answerable: true, at: 250 }],
  })
  const podBars = findAll(roomTree, node => {
    const cls = String(node.props?.className ?? '')
    return cls === 'bt-apv-bar' || cls.includes('bt-mw-island-bar')
  })
  assert.equal(podBars.length, 2)
  assert.equal(podBars[0].props.className, 'bt-apv-bar', 'approvals sit above member work in DynamicIsland')
  assert.ok(podBars[1].props.className.includes('bt-mw-island-bar'))
  assert.equal(podBars[1].props['aria-label'], 'Builder-3 · Writing changes…')
  podBars[1].props.onClick()
  assert.deepEqual(calls, [['openGroupActivity', 'r1', 'b', 300, false]])
})

test('useTranscriptView skips pinned streaming layout reads, caches --bt-composer-inset, and refreshes on resize, pin change, scroller swap, and unread dividers', async (t) => {
  const dom = new JSDOM(`<!doctype html><html><body>
    <div id="head" class="bt-head"></div>
    <div id="scroll-1" data-bt-scroll data-bt-following-tail="true">
      <div data-bt-flow id="flow-1"><div class="msg">Hello</div></div>
      <div id="composer-1" data-bt-composer></div>
    </div>
  </body></html>`, { url: 'http://localhost/' })
  const win = dom.window
  const { document } = win
  win.innerHeight = 800
  const head = document.getElementById('head')
  const scroll1 = document.getElementById('scroll-1')
  const flow1 = document.getElementById('flow-1')
  head.getBoundingClientRect = () => ({ top: 0, bottom: 48, left: 100, right: 900, width: 800, height: 48 })
  let scroll1RectReads = 0
  scroll1.getBoundingClientRect = () => {
    scroll1RectReads += 1
    return { top: 0, bottom: 800, left: 100, right: 900, width: 800, height: 800 }
  }
  scroll1.style.setProperty('--bt-composer-inset', '140px')

  let roCallback = null
  const roObserved = new Set()
  win.ResizeObserver = class {
    constructor(cb) { roCallback = cb }
    observe(target) { roObserved.add(target) }
    unobserve(target) { roObserved.delete(target) }
    disconnect() { roObserved.clear() }
  }
  const rafQueue = new Map()
  let rafSeq = 0
  let rafScheduled = 0
  win.requestAnimationFrame = (cb) => {
    rafScheduled += 1
    const id = ++rafSeq
    rafQueue.set(id, cb)
    return id
  }
  win.cancelAnimationFrame = (id) => { rafQueue.delete(id) }
  const flushRafs = async () => {
    await act(async () => {
      const pending = [...rafQueue.values()]
      rafQueue.clear()
      for (const cb of pending) cb(performance.now())
    })
  }
  let computedStyleCalls = 0
  const origGetComputedStyle = win.getComputedStyle.bind(win)
  const trackedGetComputedStyle = (node) => {
    computedStyleCalls += 1
    return origGetComputedStyle(node)
  }

  const globalKeys = [
    'window', 'document', 'navigator', 'Element', 'HTMLElement', 'SVGElement', 'Node',
    'MutationObserver', 'ResizeObserver', 'Event', 'getComputedStyle', 'requestAnimationFrame',
    'cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT',
  ]
  const saved = new Map(globalKeys.map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]))
  const installed = {
    window: win, document, navigator: win.navigator, Element: win.Element, HTMLElement: win.HTMLElement,
    SVGElement: win.SVGElement, Node: win.Node, MutationObserver: win.MutationObserver,
    ResizeObserver: win.ResizeObserver, Event: win.Event, getComputedStyle: trackedGetComputedStyle,
    requestAnimationFrame: win.requestAnimationFrame, cancelAnimationFrame: win.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [k, value] of Object.entries(installed)) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value })
  }
  let root = null
  t.after(async () => {
    if (root) await act(async () => { root.unmount() })
    for (const [k, desc] of saved) {
      if (desc === undefined) delete globalThis[k]
      else Object.defineProperty(globalThis, k, desc)
    }
    dom.window.close()
  })

  const combinedBundle = await build({
    stdin: {
      contents: [
        "export { useTranscriptView } from './src/client/header.js'",
        "export { NewDivider } from './src/client/cells.js'",
      ].join('\n'),
      resolveDir: PLUGIN,
    },
    bundle: true, format: 'cjs', platform: 'node', write: false, logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const localMod = { exports: {} }
  runInNewContext(combinedBundle.outputFiles[0].text, {
    module: localMod, exports: localMod.exports, window: win, document, navigator: win.navigator,
    Element: win.Element, HTMLElement: win.HTMLElement, SVGElement: win.SVGElement, Node: win.Node,
    MutationObserver: win.MutationObserver, ResizeObserver: win.ResizeObserver,
    getComputedStyle: trackedGetComputedStyle, requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame, URL, URLSearchParams, setTimeout, clearTimeout,
    queueMicrotask, performance, Promise, console,
    require: (name) => {
      if (name === 'react') return React
      if (name === 'react-dom') return ReactDOM
      if (name === '@deepseek-ai/dsh-client-ui-primitives') return { MarkdownText: () => null }
      throw new Error(`unexpected module: ${name}`)
    },
  })
  const { useTranscriptView: RealUseTranscriptView, NewDivider } = localMod.exports

  let latestView = null
  const headRef = { current: head }
  function Harness({ showDivider = false }) {
    latestView = RealUseTranscriptView(headRef)
    return showDivider ? ReactDOM.createPortal(h(NewDivider), flow1) : null
  }
  const mountNode = document.createElement('div')
  document.body.appendChild(mountNode)
  root = createRoot(mountNode)

  await act(async () => { root.render(h(Harness, { showDivider: false })) })
  await flushRafs()
  assert.equal(latestView?.unpinned, false)
  assert.equal(latestView?.divider, null)
  assert.equal(latestView?.bottom, 148)
  assert.equal(scroll1RectReads, 1)
  assert.equal(computedStyleCalls, 1)

  // 1. Streaming childList mutations while pinned with no unread divider must skip layout & style reads.
  scroll1RectReads = 0
  computedStyleCalls = 0
  rafScheduled = 0
  for (let i = 0; i < 6; i += 1) {
    const p = document.createElement('p')
    p.textContent = `chunk ${i}`
    flow1.appendChild(p)
  }
  await delay(5)
  assert.equal(rafScheduled, 0, 'pinned streaming mutations must not schedule measure()')
  assert.equal(scroll1RectReads, 0, 'pinned streaming mutations must not call getBoundingClientRect()')
  assert.equal(computedStyleCalls, 0, 'pinned streaming mutations must not call getComputedStyle()')

  // 2. While pinned with an unread divider mounted, mutations DO measure divider position without re-reading composer inset.
  await act(async () => { root.render(h(Harness, { showDivider: true })) })
  const sep = flow1.querySelector('.bt-new-sep')
  assert.ok(sep)
  sep.getBoundingClientRect = () => ({ top: 10, bottom: 20 })
  const chunkWithDivider = document.createElement('p')
  chunkWithDivider.textContent = 'chunk while unread divider exists'
  flow1.appendChild(chunkWithDivider)
  await delay(5)
  assert.ok(rafScheduled > 0, 'mutations with an unread divider must schedule measure()')
  await flushRafs()
  assert.equal(latestView?.divider, 'above')
  assert.equal(computedStyleCalls, 0, 'cached --bt-composer-inset must not be re-read on divider mutation')

  // Removing the unread divider clears view.divider back to null.
  await act(async () => { root.render(h(Harness, { showDivider: false })) })
  await delay(5)
  await flushRafs()
  assert.equal(latestView?.divider, null)

  // 3. Changing data-bt-following-tail to "false" triggers measure() without re-reading composer inset.
  scroll1RectReads = 0
  computedStyleCalls = 0
  scroll1.setAttribute('data-bt-following-tail', 'false')
  await delay(5)
  await flushRafs()
  assert.equal(latestView?.unpinned, true)
  assert.equal(scroll1RectReads, 1)
  assert.equal(computedStyleCalls, 0, 'pin toggle must reuse cached --bt-composer-inset')

  // Scroll events also reuse cached --bt-composer-inset.
  scroll1.dispatchEvent(new win.Event('scroll'))
  await flushRafs()
  assert.equal(scroll1RectReads, 2)
  assert.equal(computedStyleCalls, 0, 'scroll must reuse cached --bt-composer-inset')

  // 4. Resize events, floating composer resizes, and inline style changes refresh cached --bt-composer-inset.
  const composer1 = document.getElementById('composer-1')
  assert.equal(roObserved.has(scroll1), true, 'ResizeObserver must observe the scroller')
  assert.equal(roObserved.has(composer1), true, 'ResizeObserver must observe the floating composer')

  scroll1.style.setProperty('--bt-composer-inset', '220px')
  win.dispatchEvent(new win.Event('resize'))
  await flushRafs()
  assert.equal(computedStyleCalls, 1, 'window resize must refresh cached --bt-composer-inset')
  assert.equal(latestView?.bottom, 228)

  scroll1.style.setProperty('--bt-composer-inset', '180px')
  roCallback([{ target: composer1 }])
  await flushRafs()
  assert.equal(computedStyleCalls, 2, 'ResizeObserver on composer must refresh cached --bt-composer-inset')
  assert.equal(latestView?.bottom, 188)

  scroll1.style.setProperty('--bt-composer-inset', '200px')
  await delay(5)
  await flushRafs()
  assert.equal(computedStyleCalls, 3, 'inline style mutation on scroller must refresh cached --bt-composer-inset')
  assert.equal(latestView?.bottom, 208)

  // 5. Scroller swap refreshes cached --bt-composer-inset for the new scroller.
  const scroll2 = document.createElement('div')
  scroll2.setAttribute('data-bt-scroll', '')
  scroll2.setAttribute('data-bt-following-tail', 'true')
  scroll2.style.setProperty('--bt-composer-inset', '96px')
  scroll2.getBoundingClientRect = () => ({ top: 0, bottom: 800, left: 100, right: 900, width: 800, height: 800 })
  document.body.appendChild(scroll2)
  scroll1.remove()
  scroll2.dispatchEvent(new win.Event('scroll'))
  await flushRafs()
  assert.equal(computedStyleCalls, 4, 'scroller swap must refresh cached --bt-composer-inset')
  assert.equal(latestView?.bottom, 104)
  assert.equal(latestView?.unpinned, false)
})

test('useTranscriptView recovers when [data-bt-scroll] mounts late, detects removal from parent, and re-attaches on remount', async (t) => {
  const dom = new JSDOM(`<!doctype html><html><body>
    <div id="sidebar"><div id="sidebar-item">Nav</div></div>
    <div id="head"></div>
    <div id="stage"></div>
  </body></html>`, { url: 'http://127.0.0.1/' })
  const win = dom.window
  const document = win.document
  Object.defineProperty(win, 'innerHeight', { configurable: true, value: 800 })
  const head = document.getElementById('head')
  head.getBoundingClientRect = () => ({ top: 0, bottom: 50, left: 0, right: 1000, width: 1000, height: 50 })

  const roObserved = new Set()
  win.ResizeObserver = class MockResizeObserver {
    observe(target) { roObserved.add(target) }
    unobserve(target) { roObserved.delete(target) }
    disconnect() { roObserved.clear() }
  }
  let rafId = 0
  const rafQueue = new Map()
  win.requestAnimationFrame = (cb) => {
    const id = ++rafId
    rafQueue.set(id, cb)
    return id
  }
  win.cancelAnimationFrame = (id) => { rafQueue.delete(id) }
  const flushRafs = async () => {
    await act(async () => {
      const pending = [...rafQueue.values()]
      rafQueue.clear()
      for (const cb of pending) cb(performance.now())
    })
  }

  const globalKeys = [
    'window', 'document', 'navigator', 'Element', 'HTMLElement', 'SVGElement', 'Node',
    'MutationObserver', 'ResizeObserver', 'Event', 'getComputedStyle', 'requestAnimationFrame',
    'cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT',
  ]
  const saved = new Map(globalKeys.map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]))
  const installed = {
    window: win, document, navigator: win.navigator, Element: win.Element, HTMLElement: win.HTMLElement,
    SVGElement: win.SVGElement, Node: win.Node, MutationObserver: win.MutationObserver,
    ResizeObserver: win.ResizeObserver, Event: win.Event, getComputedStyle: win.getComputedStyle.bind(win),
    requestAnimationFrame: win.requestAnimationFrame, cancelAnimationFrame: win.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [k, value] of Object.entries(installed)) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value })
  }
  let root = null
  t.after(async () => {
    if (root) await act(async () => { root.unmount() })
    for (const [k, desc] of saved) {
      if (desc === undefined) delete globalThis[k]
      else Object.defineProperty(globalThis, k, desc)
    }
    dom.window.close()
  })

  const bundle = await build({
    stdin: { contents: "export { useTranscriptView } from './src/client/header.js'", resolveDir: PLUGIN },
    bundle: true, format: 'cjs', platform: 'node', write: false, logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const localMod = { exports: {} }
  runInNewContext(bundle.outputFiles[0].text, {
    module: localMod, exports: localMod.exports, window: win, document, navigator: win.navigator,
    Element: win.Element, HTMLElement: win.HTMLElement, SVGElement: win.SVGElement, Node: win.Node,
    MutationObserver: win.MutationObserver, ResizeObserver: win.ResizeObserver,
    getComputedStyle: win.getComputedStyle.bind(win), requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame, URL, URLSearchParams, setTimeout, clearTimeout,
    queueMicrotask, performance, Promise, console,
    require: (name) => {
      if (name === 'react') return React
      if (name === 'react-dom') return ReactDOM
      if (name === '@deepseek-ai/dsh-client-ui-primitives') return { MarkdownText: () => null }
      throw new Error(`unexpected module: ${name}`)
    },
  })
  const { useTranscriptView: RealUseTranscriptView } = localMod.exports

  let latestView = 'unset'
  const headRef = { current: head }
  function Harness() {
    latestView = RealUseTranscriptView(headRef)
    return null
  }
  const mountNode = document.createElement('div')
  document.body.appendChild(mountNode)
  root = createRoot(mountNode)

  // 1. Initial mount with NO [data-bt-scroll] in DOM -> view is null, fallback observer active.
  await act(async () => { root.render(h(Harness)) })
  await flushRafs()
  assert.equal(latestView, null, 'view starts null when scroller is absent')

  // Unrelated sidebar mutation while absent does not break anything.
  document.getElementById('sidebar-item').textContent = 'Nav Updated'
  await delay(5)
  await flushRafs()
  assert.equal(latestView, null)

  // 2. Late mount of [data-bt-scroll] inside #stage (without any scroll/resize event) -> recovers automatically!
  const stage = document.getElementById('stage')
  const wrap1 = document.createElement('div')
  const scroll1 = document.createElement('div')
  scroll1.setAttribute('data-bt-scroll', '')
  scroll1.setAttribute('data-bt-following-tail', 'false')
  scroll1.style.setProperty('--bt-composer-inset', '110px')
  scroll1.getBoundingClientRect = () => ({ top: 0, bottom: 800, left: 100, right: 900, width: 800, height: 800 })
  wrap1.appendChild(scroll1)
  stage.appendChild(wrap1)
  await delay(5)
  await flushRafs()
  assert.equal(latestView?.unpinned, true, 'late-mounted scroller is detected automatically without scroll events')
  assert.equal(latestView?.bottom, 118)
  assert.equal(roObserved.has(scroll1), true)

  // 3. Removing an ancestor of scroller (e.g. away === true unmounting transcript container) clears view back to null!
  wrap1.remove()
  await delay(5)
  await flushRafs()
  assert.equal(latestView, null, 'removing scroller ancestor clears view to null and restores fallback observer')
  assert.equal(roObserved.has(scroll1), false)

  // 4. Re-mounting a fresh [data-bt-scroll] later recovers automatically again!
  const scroll2 = document.createElement('div')
  scroll2.setAttribute('data-bt-scroll', '')
  scroll2.setAttribute('data-bt-following-tail', 'true')
  scroll2.style.setProperty('--bt-composer-inset', '72px')
  scroll2.getBoundingClientRect = () => ({ top: 0, bottom: 800, left: 100, right: 900, width: 800, height: 800 })
  stage.appendChild(scroll2)
  await delay(5)
  await flushRafs()
  assert.equal(latestView?.unpinned, false, 're-mounted scroller is detected automatically')
  assert.equal(latestView?.bottom, 80)
  assert.equal(roObserved.has(scroll2), true)

  // 5. Fallback pinWatch: when scroller lacks data-bt-following-tail, adding/removing a sibling
  //    [data-bt-to-bottom] button in scroller.parentElement schedules measure() and updates unpinned.
  scroll2.removeAttribute('data-bt-following-tail')
  await delay(5)
  await flushRafs()
  assert.equal(latestView?.unpinned, false, 'without [data-bt-to-bottom] fallback reports pinned')
  const backBtn = document.createElement('button')
  backBtn.setAttribute('data-bt-to-bottom', '')
  backBtn.getBoundingClientRect = () => ({ width: 32, height: 32, top: 700, bottom: 732, left: 480, right: 512 })
  stage.appendChild(backBtn)
  await delay(5)
  await flushRafs()
  assert.equal(latestView?.unpinned, true, 'adding sibling [data-bt-to-bottom] flips unpinned true without scroll event')
  backBtn.remove()
  await delay(5)
  await flushRafs()
  assert.equal(latestView?.unpinned, false, 'removing sibling [data-bt-to-bottom] flips unpinned back to false')
})

test('InlineCleanHistory observes [data-bt-center] when connected, ignores deep streaming mutations, falls back when host disconnects, and re-syncs on foreign .bt-earlier', async (t) => {
  const dom = new JSDOM(`<!doctype html><html><body>
    <div id="sidebar"><div id="sidebar-item">Nav</div></div>
    <div id="center" data-bt-center>
      <div id="head-mount"><div class="bt-head"></div></div>
      <div id="scroll" data-bt-scroll style="overflow-y: auto">
        <div id="col" data-bt-column>
          <div id="flow" data-bt-flow>
            <div class="msg"><div class="bt-bubble" id="bubble"><p>Initial</p></div></div>
          </div>
        </div>
      </div>
    </div>
  </body></html>`, { url: 'http://localhost/' })
  const win = dom.window
  const { document } = win
  win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  win.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  win.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} }

  const observeCalls = []
  const OrigMO = win.MutationObserver
  class TrackedMutationObserver extends OrigMO {
    observe(target, options) {
      observeCalls.push({ target, options })
      return super.observe(target, options)
    }
  }
  const rafQueue = new Map()
  let rafSeq = 0
  let rafScheduled = 0
  win.requestAnimationFrame = (cb) => {
    rafScheduled += 1
    const id = ++rafSeq
    rafQueue.set(id, cb)
    return id
  }
  win.cancelAnimationFrame = (id) => { rafQueue.delete(id) }
  const flushRafs = async () => {
    await act(async () => {
      const pending = [...rafQueue.values()]
      rafQueue.clear()
      for (const cb of pending) cb(performance.now())
    })
  }

  const globalKeys = [
    'window', 'document', 'navigator', 'Element', 'HTMLElement', 'SVGElement', 'Node',
    'MutationObserver', 'ResizeObserver', 'IntersectionObserver', 'Event', 'getComputedStyle',
    'requestAnimationFrame', 'cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT',
  ]
  const saved = new Map(globalKeys.map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]))
  const installed = {
    window: win, document, navigator: win.navigator, Element: win.Element, HTMLElement: win.HTMLElement,
    SVGElement: win.SVGElement, Node: win.Node, MutationObserver: TrackedMutationObserver,
    ResizeObserver: win.ResizeObserver, IntersectionObserver: win.IntersectionObserver, Event: win.Event,
    getComputedStyle: win.getComputedStyle.bind(win), requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame, IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [k, value] of Object.entries(installed)) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value })
  }
  let root = null
  t.after(async () => {
    if (root) await act(async () => { root.unmount() })
    for (const [k, desc] of saved) {
      if (desc === undefined) delete globalThis[k]
      else Object.defineProperty(globalThis, k, desc)
    }
    dom.window.close()
  })

  const localMod = { exports: {} }
  runInNewContext(bundle.outputFiles[0].text, {
    module: localMod, exports: localMod.exports, window: win, document, navigator: win.navigator,
    Element: win.Element, HTMLElement: win.HTMLElement, SVGElement: win.SVGElement, Node: win.Node,
    MutationObserver: TrackedMutationObserver, ResizeObserver: win.ResizeObserver,
    IntersectionObserver: win.IntersectionObserver, getComputedStyle: win.getComputedStyle.bind(win),
    requestAnimationFrame: win.requestAnimationFrame, cancelAnimationFrame: win.cancelAnimationFrame,
    URL, URLSearchParams, setTimeout, clearTimeout, queueMicrotask, performance, Promise, console,
    require: (name) => {
      if (name === 'react') return React
      if (name === 'react-dom') return ReactDOM
      if (name === '@deepseek-ai/dsh-client-ui-primitives') return { MarkdownText: () => null }
      throw new Error(`unexpected module: ${name}`)
    },
  })
  const { InlineCleanHistory } = localMod.exports

  const center = document.getElementById('center')
  const flow = document.getElementById('flow')
  const bubble = document.getElementById('bubble')
  const sidebarItem = document.getElementById('sidebar-item')
  const headRef = { current: document.querySelector('.bt-head') }
  const mountNode = document.createElement('div')
  document.body.appendChild(mountNode)
  root = createRoot(mountNode)

  await act(async () => {
    root.render(h(InlineCleanHistory, {
      sessionId: 'p2',
      headRef,
      roster: { byId: {}, roomsById: {}, bots: [], exchangeTurns: {}, questions: {} },
      actions: { earlier: () => new Promise(() => {}) },
      useUi: hook({}),
    }))
  })

  // 1. When [data-bt-center] is connected, InlineCleanHistory observes [data-bt-center] instead of document.body subtree.
  assert.ok(center.querySelector('[data-bt-clean-earlier]'), 'clean-history host mounts inside [data-bt-center]')
  assert.ok(observeCalls.some(call => call.target === center && call.options?.subtree === true), 'observes [data-bt-center] subtree')
  assert.equal(observeCalls.some(call => call.target === document.body && call.options?.subtree === true), false, 'does not observe document.body subtree while mounted in [data-bt-center]')

  // 2. Deep streaming mutations inside message bodies and unrelated sidebar mutations must NOT call schedule().
  rafScheduled = 0
  for (let i = 0; i < 8; i += 1) {
    const span = document.createElement('span')
    span.textContent = `token-${i}`
    bubble.appendChild(span)
  }
  const newMsg = document.createElement('div')
  newMsg.className = 'msg'
  newMsg.textContent = 'New streamed paragraph'
  flow.appendChild(newMsg)
  sidebarItem.appendChild(document.createElement('span'))
  await delay(5)
  assert.equal(rafScheduled, 0, 'deep streaming mutations must not schedule InlineCleanHistory sync')

  // 3. Adding a foreign .bt-earlier node triggers sync, unmounts host, and falls back to observing document.body.
  observeCalls.length = 0
  const foreign = document.createElement('div')
  foreign.className = 'bt-earlier'
  flow.appendChild(foreign)
  await delay(5)
  assert.equal(rafScheduled, 1, 'foreign .bt-earlier insertion must schedule sync')
  await flushRafs()
  assert.equal(center.querySelector('[data-bt-clean-earlier]'), null, 'host unmounts when foreign .bt-earlier appears')
  assert.ok(observeCalls.some(call => call.target === document.body && call.options?.subtree === true), 'falls back to observing document.body when host disconnects')

  // 4. Removing the foreign .bt-earlier re-mounts host and narrows observation back to [data-bt-center].
  observeCalls.length = 0
  rafScheduled = 0
  foreign.remove()
  await delay(5)
  assert.equal(rafScheduled, 1, 'foreign .bt-earlier removal must schedule sync')
  await flushRafs()
  assert.ok(center.querySelector('[data-bt-clean-earlier]'), 'host re-mounts once foreign .bt-earlier is removed')
  assert.ok(observeCalls.some(call => call.target === center && call.options?.subtree === true), 'narrows observation back to [data-bt-center]')

  // 5. Removing scope.parentNode (or higher ancestor) triggers fallback to observing document.body.
  const parentWrapper = document.createElement('div')
  center.parentNode.insertBefore(parentWrapper, center)
  parentWrapper.appendChild(center)
  await delay(5)
  await flushRafs()
  observeCalls.length = 0
  rafScheduled = 0
  parentWrapper.remove()
  await delay(5)
  assert.ok(rafScheduled >= 1, 'removing scope.parentNode must schedule sync')
  await flushRafs()
  assert.ok(observeCalls.some(call => call.target === document.body && call.options?.subtree === true), 'falls back to observing document.body when scope.parentNode is removed')
})
