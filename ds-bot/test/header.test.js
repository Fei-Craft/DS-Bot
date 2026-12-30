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
  const pill = header(actions, navigation).children[0].children[0]
  assert.equal(pill.props['aria-label'], 'Back to chat')
  assert.equal(pill.props['aria-expanded'], undefined)
  assert.equal(pill.props.title, 'Chief')
  pill.props.onClick()
  assert.equal(state.view, 'chat')
  assert.equal(state.draft, 'Keep this draft')
  assert.equal(details, 0)
  const restored = header(actions, navigation).children[0].children[0]
  assert.equal(restored.props['aria-label'], 'View conversation details')
  restored.props.onClick()
  assert.equal(details, 1)
})

test('a missing View or navigation face keeps the ordinary Bot header', () => {
  const views = [{ id: 'chat' }, { id: 'trajectory' }]
  for (const view of [null, 'chat', 'uninstalled-plugin']) {
    const pill = header({}, { useStore: hook({ view }), useConversationViews: hook(views), selectView() {} }).children[0].children[0]
    assert.equal(pill.props['aria-label'], 'View conversation details')
  }
  assert.equal(header({}).children[0].children[0].props['aria-label'], 'View conversation details')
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
    sessionId, useRoster: hook(indexed), CleanHistory: module.exports.InlineCleanHistory, ...more,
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
  assert.equal(history('clean', { CleanHistory: undefined }), null)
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
        CleanHistory: localMod.exports.InlineCleanHistory,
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

test('HeaderPill splits MemoryNotice into its own click target and keeps main pill opening details during MEMORY_NOTICE_MS', async (t) => {
  const dom = new JSDOM('<!doctype html><html><body><div id="mount"></div></body></html>', { url: 'http://localhost/' })
  const win = dom.window
  const { document } = win
  win.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} })
  win.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  const timeouts = new Set()
  const intervals = new Set()
  const trackTimeout = (fn, ms) => { const id = setTimeout(() => { timeouts.delete(id); fn() }, ms); timeouts.add(id); return id }
  const untrackTimeout = (id) => { timeouts.delete(id); clearTimeout(id) }
  const trackInterval = (fn, ms) => { const id = setInterval(fn, ms); intervals.add(id); return id }
  const untrackInterval = (id) => { intervals.delete(id); clearInterval(id) }
  win.requestAnimationFrame = (fn) => trackTimeout(() => fn(performance.now()), 0)
  win.cancelAnimationFrame = (id) => untrackTimeout(id)
  const globalKeys = ['window', 'document', 'navigator', 'Element', 'HTMLElement', 'SVGElement', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'MutationObserver', 'ResizeObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle', 'IS_REACT_ACT_ENVIRONMENT']
  const saved = new Map(globalKeys.map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]))
  for (const [k, value] of Object.entries({
    window: win, document, navigator: win.navigator, Element: win.Element, HTMLElement: win.HTMLElement,
    SVGElement: win.SVGElement, Node: win.Node, Event: win.Event, MouseEvent: win.MouseEvent,
    KeyboardEvent: win.KeyboardEvent, MutationObserver: win.MutationObserver, ResizeObserver: win.ResizeObserver,
    requestAnimationFrame: win.requestAnimationFrame, cancelAnimationFrame: win.cancelAnimationFrame,
    getComputedStyle: win.getComputedStyle.bind(win), IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value })
  }
  let root = null
  t.after(async () => {
    if (root) await act(async () => { root.unmount() })
    for (const id of timeouts) clearTimeout(id)
    timeouts.clear()
    for (const id of intervals) clearInterval(id)
    intervals.clear()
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
    MutationObserver: win.MutationObserver, ResizeObserver: win.ResizeObserver,
    requestAnimationFrame: win.requestAnimationFrame, cancelAnimationFrame: win.cancelAnimationFrame,
    getComputedStyle: win.getComputedStyle.bind(win),
    URL, URLSearchParams, setTimeout: trackTimeout, clearTimeout: untrackTimeout, setInterval: trackInterval, clearInterval: untrackInterval, queueMicrotask, performance, Promise, console,
    require: (name) => {
      if (name === 'react') return React
      if (name === 'react-dom') return ReactDOM
      if (name === '@deepseek-ai/dsh-client-ui-primitives') return { MarkdownText: () => null }
      throw new Error(`unexpected module: ${name}`)
    },
  })
  const { HeaderPill: RealHeaderPill } = localMod.exports
  const calls = []
  const now = Date.now()
  const memRoster = {
    byId: { a: { id: 'a', name: 'Chief', sessionId: 'a' } },
    roomsById: {}, bots: [], exchangeTurns: {}, questions: {},
  }
  const actions = {
    beginVisit() {}, endVisit() {}, clearLive() {},
    toggleDetails: id => calls.push(['toggleDetails', id]),
    openMemory: id => calls.push(['openMemory', id]),
  }
  const baseProps = (news) => ({
    sessionId: 'a',
    useRoster: hook(memRoster),
    useSessions: hook({ byId: {} }),
    useSessionStatus: hook(new Map()),
    useSession: hook({}),
    useActivity: hook({}),
    useMemoryNews: hook(news),
    useTurnClock: hook({}),
    useUi: hook({}),
    useLive: hook({}),
    actions,
  })
  root = createRoot(document.getElementById('mount'))
  await act(async () => { root.render(h(RealHeaderPill, baseProps({}))) })
  const mainPill = document.querySelector('button.bt-pill')
  assert.ok(mainPill, 'primary conversation button renders')
  assert.equal(document.querySelector('.bt-pill-shell')?.hasAttribute('data-memory'), false, 'shell stays unstyled before memory notice')
  mainPill.focus()
  assert.equal(document.activeElement, mainPill, 'primary pill holds focus before memory notice')

  await act(async () => { root.render(h(RealHeaderPill, baseProps({ a: { seen: now, changed: now } }))) })
  const pillDuringNotice = document.querySelector('button.bt-pill')
  const memBtn = document.querySelector('button.bt-pill-mem-btn')
  assert.equal(pillDuringNotice, mainPill, 'primary pill button is not remounted when memory notice appears')
  assert.equal(document.activeElement, mainPill, 'primary pill keeps keyboard focus when memory notice appears')
  assert.equal(document.querySelector('.bt-pill-shell')?.hasAttribute('data-memory'), false, 'shell relies on :has(>.bt-pill-mem-btn) rather than data-memory attribute')
  assert.ok(memBtn, 'independent Memory updated button renders')
  assert.equal(mainPill.contains(memBtn), false, 'Memory updated button is not nested inside primary pill button')
  assert.equal(mainPill.getAttribute('aria-label'), 'View conversation details')
  assert.equal(memBtn.textContent, 'Memory updated')

  await act(async () => { mainPill.click() })
  await act(async () => { memBtn.click() })
  assert.deepEqual(calls, [
    ['toggleDetails', 'a'],
    ['openMemory', 'a'],
  ])

  // Focusing the memory button pauses expiry so keyboard users never lose focus
  // mid-interaction; blurring after expiry lets it dismiss cleanly.
  const nearlyExpired = Date.now() - 3_140
  await act(async () => { root.render(h(RealHeaderPill, baseProps({ a: { seen: nearlyExpired, changed: nearlyExpired } }))) })
  const focusedMemBtn = document.querySelector('button.bt-pill-mem-btn')
  assert.ok(focusedMemBtn, 'memory button is rendered near expiry')
  await act(async () => { focusedMemBtn.focus() })
  assert.equal(document.activeElement, focusedMemBtn, 'memory button holds keyboard focus')
  await act(async () => { await delay(100) })
  assert.equal(document.querySelector('button.bt-pill-mem-btn'), focusedMemBtn, 'focused memory button stays mounted past expiry')
  assert.equal(document.activeElement, focusedMemBtn, 'keyboard focus stays on memory button past expiry')
  await act(async () => { mainPill.focus() })
  assert.equal(document.querySelector('button.bt-pill-mem-btn'), null, 'memory button dismisses once blurred after expiry')
  assert.equal(document.activeElement, mainPill, 'focus stays on newly focused element after blur')

  // If the memory notice clears while the memory button still holds focus (e.g. memory disabled or navigating away),
  // focus is handed back to the adjacent primary .bt-pill instead of dropping to document.body.
  const freshNow = Date.now()
  await act(async () => { root.render(h(RealHeaderPill, baseProps({ a: { seen: freshNow, changed: freshNow } }))) })
  const awayMemBtn = document.querySelector('button.bt-pill-mem-btn')
  assert.ok(awayMemBtn, 'memory button renders for focus-restore check')
  await act(async () => { awayMemBtn.focus() })
  assert.equal(document.activeElement, awayMemBtn)
  await act(async () => {
    root.render(h(RealHeaderPill, {
      ...baseProps({ a: { seen: freshNow, changed: freshNow } }),
      useRoster: hook({ ...memRoster, memory: false }),
    }))
  })
  assert.equal(document.querySelector('button.bt-pill-mem-btn'), null, 'memory button unmounts when memory notice clears')
  assert.equal(document.activeElement, mainPill, 'focus restores to primary .bt-pill instead of dropping to body')

  await act(async () => { root.render(h(RealHeaderPill, baseProps({}))) })
  assert.equal(document.querySelector('button.bt-pill'), mainPill, 'primary pill button is not remounted when memory notice disappears')
  assert.equal(document.activeElement, mainPill, 'primary pill keeps keyboard focus when memory notice disappears')
  assert.equal(document.querySelector('button.bt-pill-mem-btn'), null, 'memory chip unmounts after notice clears')
  assert.equal(document.querySelector('.bt-pill-shell')?.hasAttribute('data-memory'), false, 'shell has no data-memory after notice clears')

  // Hovering (without focusing) pauses expiry, but unmounting via notice clear
  // without firing mouseleave must reset hovered so subsequent notices in the
  // same session still auto-dismiss.
  const hoverUnmountedNow = Date.now()
  await act(async () => { root.render(h(RealHeaderPill, baseProps({ a: { seen: hoverUnmountedNow, changed: hoverUnmountedNow } }))) })
  const hoveredMemBtn = document.querySelector('button.bt-pill-mem-btn')
  assert.ok(hoveredMemBtn, 'memory button renders for hover-unmount check')
  await act(async () => { hoveredMemBtn.dispatchEvent(new win.MouseEvent('mouseover', { bubbles: true })) })
  await act(async () => {
    root.render(h(RealHeaderPill, {
      ...baseProps({ a: { seen: hoverUnmountedNow, changed: hoverUnmountedNow } }),
      useRoster: hook({ ...memRoster, memory: false }),
    }))
  })
  assert.equal(document.querySelector('button.bt-pill-mem-btn'), null, 'hovered memory button unmounts when notice clears')
  const nextNearlyExpired = Date.now() - 3_140
  await act(async () => { root.render(h(RealHeaderPill, baseProps({ a: { seen: nextNearlyExpired, changed: nextNearlyExpired } }))) })
  assert.ok(document.querySelector('button.bt-pill-mem-btn'), 'subsequent memory notice renders')
  await act(async () => { await delay(100) })
  assert.equal(document.querySelector('button.bt-pill-mem-btn'), null, 'subsequent memory notice auto-dismisses after hovered unmount')

  // Switching showIsland (remounting between .bt-pill-shell and GoalIsland) while
  // hovered without firing mouseleave must also clear hovered so expiry resumes.
  const islandSwitchNow = Date.now() - 3_140
  await act(async () => { root.render(h(RealHeaderPill, baseProps({ a: { seen: islandSwitchNow, changed: islandSwitchNow } }))) })
  const shellHoverBtn = document.querySelector('button.bt-pill-mem-btn')
  assert.ok(shellHoverBtn, 'memory button renders in .bt-pill-shell')
  await act(async () => { shellHoverBtn.dispatchEvent(new win.MouseEvent('mouseover', { bubbles: true })) })
  await act(async () => {
    root.render(h(RealHeaderPill, {
      ...baseProps({ a: { seen: islandSwitchNow, changed: islandSwitchNow } }),
      useConnection: hook({ status: 'reconnecting' }),
    }))
  })
  await act(async () => { await delay(100) })
  assert.equal(document.querySelector('button.bt-pill-mem-btn'), null, 'memory notice auto-dismisses after showIsland remount clears hovered')

  // Switching sessions while hovered and returning to the original session must
  // not retain stale hovered state.
  const sessionHoverNow = Date.now()
  await act(async () => { root.render(h(RealHeaderPill, baseProps({ a: { seen: sessionHoverNow, changed: sessionHoverNow } }))) })
  const sessHoverBtn = document.querySelector('button.bt-pill-mem-btn')
  assert.ok(sessHoverBtn, 'memory button renders before session switch')
  await act(async () => { sessHoverBtn.dispatchEvent(new win.MouseEvent('mouseover', { bubbles: true })) })
  await act(async () => { root.render(h(RealHeaderPill, { ...baseProps({}), sessionId: 'b' })) })
  const returnNearlyExpired = Date.now() - 3_140
  await act(async () => { root.render(h(RealHeaderPill, baseProps({ a: { seen: returnNearlyExpired, changed: returnNearlyExpired } }))) })
  assert.ok(document.querySelector('button.bt-pill-mem-btn'), 'memory notice renders on return to session a')
  await act(async () => { await delay(100) })
  assert.equal(document.querySelector('button.bt-pill-mem-btn'), null, 'memory notice auto-dismisses on return to session a')
})

test('HeaderPill ranks active pods by urgency, caps collapsed rows to 2 with overflow tray, and publishes --bt-island-height via ResizeObserver ignoring open panels', async (t) => {
  const dom = new JSDOM('<!doctype html><html><body><div id="mount"></div></body></html>', { url: 'http://localhost/' })
  const win = dom.window
  const { document } = win
  win.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} })
  win.Element.prototype.getAnimations = () => []
  win.Element.prototype.animate = () => ({ cancel() {}, finished: Promise.resolve(), onfinish: null })
  const roInstances = []
  win.ResizeObserver = class {
    constructor(cb) { this.cb = cb; this.targets = []; roInstances.push(this) }
    observe(el) { this.targets.push(el) }
    unobserve(el) { this.targets = this.targets.filter(t => t !== el) }
    disconnect() { this.targets = [] }
    trigger() {
      if (this.targets.length === 0) return
      this.cb(this.targets.map(target => ({
        target,
        borderBoxSize: [{ blockSize: target.getBoundingClientRect?.().height ?? 0, inlineSize: 380 }],
      })))
    }
  }
  const timeouts = new Set()
  const intervals = new Set()
  const trackTimeout = (fn, ms) => { const id = setTimeout(() => { timeouts.delete(id); fn() }, ms); timeouts.add(id); return id }
  const untrackTimeout = (id) => { timeouts.delete(id); clearTimeout(id) }
  const trackInterval = (fn, ms) => { const id = setInterval(fn, ms); intervals.add(id); return id }
  const untrackInterval = (id) => { intervals.delete(id); clearInterval(id) }
  win.requestAnimationFrame = (fn) => trackTimeout(() => fn(performance.now()), 0)
  win.cancelAnimationFrame = (id) => untrackTimeout(id)
  const globalKeys = ['window', 'document', 'navigator', 'Element', 'HTMLElement', 'SVGElement', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'PointerEvent', 'MutationObserver', 'ResizeObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle', 'IS_REACT_ACT_ENVIRONMENT']
  const saved = new Map(globalKeys.map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]))
  for (const [k, value] of Object.entries({
    window: win, document, navigator: win.navigator, Element: win.Element, HTMLElement: win.HTMLElement,
    SVGElement: win.SVGElement, Node: win.Node, Event: win.Event, MouseEvent: win.MouseEvent,
    KeyboardEvent: win.KeyboardEvent, PointerEvent: win.MouseEvent, MutationObserver: win.MutationObserver,
    ResizeObserver: win.ResizeObserver, requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame,
    getComputedStyle: win.getComputedStyle.bind(win), IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value })
  }
  let root = null
  t.after(async () => {
    if (root) await act(async () => { root.unmount() })
    for (const id of timeouts) clearTimeout(id)
    timeouts.clear()
    for (const id of intervals) clearInterval(id)
    intervals.clear()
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
    Event: win.Event, MouseEvent: win.MouseEvent, KeyboardEvent: win.KeyboardEvent,
    MutationObserver: win.MutationObserver, ResizeObserver: win.ResizeObserver,
    requestAnimationFrame: win.requestAnimationFrame, cancelAnimationFrame: win.cancelAnimationFrame,
    getComputedStyle: win.getComputedStyle.bind(win),
    URL, URLSearchParams, setTimeout: trackTimeout, clearTimeout: untrackTimeout, setInterval: trackInterval, clearInterval: untrackInterval, queueMicrotask, performance, Promise, console,
    require: (name) => {
      if (name === 'react') return React
      if (name === 'react-dom') return ReactDOM
      if (name === '@deepseek-ai/dsh-client-ui-primitives') return { MarkdownText: () => null }
      throw new Error(`unexpected module: ${name}`)
    },
  })
  const { HeaderPill: RealHeaderPill } = localMod.exports
  const room = {
    id: 'r1',
    name: 'Product Launch Team',
    members: ['a', 'b'],
    admin: 'a',
    goal: {
      id: 'g1', status: 'active', title: 'Ship v2.4 Release', current: 1,
      stages: [
        { title: 'Build', status: 'passed', tasks: [] },
        { title: 'Verify', status: 'active', tasks: [{ botId: 'a', task: 'check', status: 'working' }] },
        { title: 'Release', status: 'pending', tasks: [] },
      ],
    },
  }
  const teamRoster = {
    byId: { a: { id: 'a', name: 'Atlas', sessionId: 'a' }, b: { id: 'b', name: 'Nova', sessionId: 'b' } },
    roomsById: { r1: room },
    bots: [], exchangeTurns: {}, questions: {},
    learning: {
      pending: [{ id: 'lp1', sessionId: 'r1', botId: 'a', title: 'Remember release flow', body: 'Always tag rc first' }],
    },
  }
  const closedCalls = []
  const actions = {
    beginVisit() {}, endVisit() {}, clearLive() {},
    toggleDetails() {},
    toggleApproval() {},
    toggleGoal() {},
    closeApproval: () => closedCalls.push('closeApproval'),
    closeGoal: () => closedCalls.push('closeGoal'),
  }
  const props = (uiState = {}) => ({
    sessionId: 'r1',
    useRoster: hook(teamRoster),
    useSessions: hook({ byId: {} }),
    useSessionStatus: hook(new Map()),
    useSession: hook({}),
    useActivity: hook({}),
    useMemoryNews: hook({}),
    useTurnClock: hook({}),
    useUi: hook(uiState),
    useLive: hook({}),
    useConnection: hook({ status: 'reconnecting' }),
    useWork: hook({
      bots: {},
      rooms: { r1: [{ botId: 'b', since: 300, tool: 'edit' }] },
      approvals: [{ id: 'ap1', botId: 'a', roomId: 'r1', tool: 'bash', answerable: true, at: 100 }],
    }),
    useComputer: hook({
      asks: {},
      leases: [{ id: 'c1', botId: 'a', appName: 'Terminal' }],
    }),
    PendingLearning: () => null,
    actions,
  })

  root = createRoot(document.getElementById('mount'))
  await act(async () => { root.render(h(RealHeaderPill, props({ approvalOpen: 'r1' }))) })

  // 5 active room pods (connection, approvals, goal, computer, member-work):
  // Top 2 urgency rows are connection (0) and approvals (1); remaining 3 sit in overflow (hidden in-place, never unmounted).
  const island = document.querySelector('.bt-island')
  assert.ok(island)
  assert.equal(document.querySelector('.bt-pill-name')?.textContent, 'Product Launch Team')
  const moreBtn = document.querySelector('button.bt-island-more')
  assert.ok(moreBtn, 'overflow +N more button renders')
  assert.equal(moreBtn.textContent, '+3 more')
  assert.equal(document.querySelector('.bt-goal-pod[data-overflow-open]'), null)
  // Primary rows show connection alert and approval bar; overflow pods stay mounted but hidden.
  assert.ok(document.querySelector('.bt-island-pod-item:not([hidden]) [data-tone="warn"]'), 'connection alert is rank 1')
  assert.ok(document.querySelector('.bt-island-pod-item:not([hidden]) .bt-apv-bar'), 'approvals is rank 2')
  const hiddenGoalItem = document.querySelector('.bt-island-pod-item[data-pod-id="goal"]')
  assert.ok(hiddenGoalItem, 'goal pod remains mounted in stable slot')
  assert.equal(hiddenGoalItem.hidden, true, 'goal is hidden in overflow while connection + approvals are top 2')
  // Production pods populate per-pod keyed live regions on DynamicIsland even while hidden in overflow.
  const liveTextOf = podId => island.querySelector(`.bt-sr[data-pod-id="${podId}"][aria-live="polite"]`)?.textContent ?? ''
  assert.match(liveTextOf('connection'), /Reconnecting…/, 'connection pod announces polite status')
  assert.match(liveTextOf('approvals'), /Waiting for your approval · 1/, 'approvals pod announces pending count')
  assert.match(liveTextOf('goal'), /Ship v2\.4 Release/, 'hidden overflow goal pod announces its title')
  assert.match(liveTextOf('computer'), /Computer use · 1/, 'hidden overflow computer pod announces active leases')
  assert.match(liveTextOf('member-work'), /Nova/, 'hidden overflow member-work pod announces member activity')
  // ConnectionIslandPod omits duplicate role/aria-live on its bar inside HeaderPill so
  // screen readers only hear DynamicIsland's persistent .bt-sr live region once.
  const connBar = island.querySelector('[data-tone="warn"]')
  assert.ok(connBar, 'connection bar renders')
  assert.equal(connBar.getAttribute('role'), null, 'connection bar omits duplicate role inside DynamicIsland')
  assert.equal(connBar.getAttribute('aria-live'), null, 'connection bar omits duplicate aria-live inside DynamicIsland')
  assert.equal(island.querySelectorAll('.bt-sr[data-pod-id="connection"]').length, 1, 'only one live region exists for connection pod')

  // Verify error connection state uses assertive .bt-sr without duplicating role="alert" on the bar,
  // and that workers pod ranks ahead of computer/member-work with polite live announcement.
  const workerRoom = {
    ...room,
    workers: [
      { id: 'w1', botId: 'a', roomId: 'r1', title: 'Run release checks', status: 'running', updatedAt: 100 },
      { id: 'w2', botId: 'b', roomId: 'r1', title: 'Verify bundle diff', status: 'running', updatedAt: 200 },
    ],
  }
  const workerRoster = { ...teamRoster, roomsById: { r1: workerRoom } }
  await act(async () => {
    root.render(h(RealHeaderPill, {
      ...props({}),
      useRoster: hook(workerRoster),
      useConnection: hook({ status: 'error' }),
      useWork: hook({
        bots: {},
        rooms: { r1: [{ botId: 'b', since: 300, tool: 'edit' }] },
        approvals: [],
      }),
    }))
  })
  const errorBar = island.querySelector('[data-tone="error"]')
  assert.ok(errorBar, 'error connection bar renders')
  assert.equal(errorBar.getAttribute('role'), null, 'error connection bar omits duplicate alert role inside DynamicIsland')
  assert.equal(errorBar.getAttribute('aria-live'), null, 'error connection bar omits duplicate assertive aria-live inside DynamicIsland')
  assert.equal(island.querySelectorAll('[aria-live="assertive"]').length, 1, 'only one assertive live region exists in island')
  assert.match(island.querySelector('.bt-sr[data-pod-id="connection"][aria-live="assertive"]')?.textContent ?? '', /Live updates paused: message too large/)
  assert.match(liveTextOf('workers'), /Workers · 2/, 'workers pod announces active count')

  // Without connection/approvals, goal (rank 3) and workers (rank 5) take the top 2 primary slots
  // ahead of computer (rank 6) and member-work (rank 9).
  await act(async () => {
    root.render(h(RealHeaderPill, {
      ...props({}),
      useRoster: hook(workerRoster),
      useConnection: hook({ status: 'connected' }),
      useWork: hook({
        bots: {},
        rooms: { r1: [{ botId: 'b', since: 300, tool: 'edit' }] },
        approvals: [],
      }),
    }))
  })
  assert.equal(document.querySelector('.bt-island-pod-item[data-pod-id="goal"]')?.hidden, false, 'goal stays in primary rows')
  assert.equal(document.querySelector('.bt-island-pod-item[data-pod-id="workers"]')?.hidden, false, 'workers ranks ahead of computer and member-work into primary rows')
  assert.equal(document.querySelector('.bt-island-pod-item[data-pod-id="computer"]')?.hidden, true, 'computer overflows behind workers')
  assert.equal(document.querySelector('.bt-island-pod-item[data-pod-id="member-work"]')?.hidden, true, 'member-work overflows behind workers')

  // Opening workers pod sets data-open; if workersList disappears while other pods remain,
  // workerOpen must clear so data-open drops and height measurement resumes.
  const workerBarBtn = document.querySelector('.bt-island-pod-item[data-pod-id="workers"] button')
  assert.ok(workerBarBtn, 'workers pod toggle button renders')
  await act(async () => { workerBarBtn.click() })
  assert.equal(island.hasAttribute('data-open'), true, 'opening workers pod sets data-open on island')
  await act(async () => {
    root.render(h(RealHeaderPill, {
      ...props({}),
      useRoster: hook(teamRoster),
      useConnection: hook({ status: 'connected' }),
      useWork: hook({
        bots: {},
        rooms: { r1: [{ botId: 'b', since: 300, tool: 'edit' }] },
        approvals: [],
      }),
    }))
  })
  assert.equal(island.hasAttribute('data-open'), false, 'island clears data-open when workersList disappears')
  island.getBoundingClientRect = () => ({ height: 84 })
  await act(async () => { roInstances.forEach(ro => ro.trigger()) })
  assert.equal(document.body.style.getPropertyValue('--bt-island-height'), '84px', 'height measurement resumes after workersList disappears')

  // Restore original 5-pod state (connection + approvals + goal + computer + member-work) for overflow interaction checks.
  await act(async () => { root.render(h(RealHeaderPill, props({ approvalOpen: 'r1' }))) })

  // Clicking +3 more closes open approval panel and reveals hidden pods in-place inside .bt-goal-pod.
  await act(async () => { document.querySelector('button.bt-island-more').click() })
  assert.deepEqual(closedCalls, ['closeApproval'])
  // Re-render with approvalOpen cleared (as host UI store does when closeApproval fires).
  await act(async () => { root.render(h(RealHeaderPill, props({ approvalOpen: null }))) })
  const overflowPod = document.querySelector('.bt-goal-pod[data-overflow-open]')
  assert.ok(overflowPod, 'overflow tray opens in-place')
  assert.equal(document.querySelector('.bt-island-pod-item[data-pod-id="goal"]')?.hidden, false, 'goal pod becomes visible in overflow tray')
  assert.equal(document.querySelector('.bt-island-pod-item[data-pod-id="member-work"]')?.hidden, false, 'member-work pod becomes visible in overflow tray')
  assert.ok(overflowPod.querySelector('.bt-goal-bar'), 'goal pod renders inside overflow tray')
  assert.ok(overflowPod.querySelector('.bt-mw-island-bar'), 'member-work pod renders inside overflow tray')

  // Pressing Escape while focus is inside an overflow pod closes the tray and returns focus to +N more.
  const overflowGoalBtn = document.querySelector('.bt-island-pod-item[data-pod-id="goal"] button')
  assert.ok(overflowGoalBtn, 'overflow goal pod contains a focusable button')
  overflowGoalBtn.focus()
  assert.equal(document.activeElement, overflowGoalBtn, 'focus enters overflow pod button')
  await act(async () => {
    document.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
  assert.equal(document.querySelector('.bt-goal-pod[data-overflow-open]'), null, 'Escape closes overflow tray')
  assert.equal(document.querySelector('.bt-island-pod-item[data-pod-id="goal"]')?.hidden, true, 'goal pod returns to hidden state')
  assert.equal(document.activeElement, document.querySelector('button.bt-island-more'), 'Escape returns focus to +N more trigger button')

  // Clicking +N more to collapse while focus is inside an overflow pod also returns focus to +N more.
  await act(async () => { document.querySelector('button.bt-island-more').click() })
  assert.ok(document.querySelector('.bt-goal-pod[data-overflow-open]'))
  overflowGoalBtn.focus()
  assert.equal(document.activeElement, overflowGoalBtn)
  await act(async () => { document.querySelector('button.bt-island-more').click() })
  assert.equal(document.querySelector('.bt-goal-pod[data-overflow-open]'), null, 'clicking +N more closes overflow tray')
  assert.equal(document.activeElement, document.querySelector('button.bt-island-more'), 'toggleOverflow returns focus to +N more trigger button')

  // Opening again and clicking outside closes the overflow tray without hijacking focus to +N more.
  await act(async () => { document.querySelector('button.bt-island-more').click() })
  assert.ok(document.querySelector('.bt-goal-pod[data-overflow-open]'))
  overflowGoalBtn.focus()
  await act(async () => {
    document.body.dispatchEvent(new win.MouseEvent('pointerdown', { bubbles: true }))
  })
  assert.equal(document.querySelector('.bt-goal-pod[data-overflow-open]'), null, 'outside pointerdown closes overflow tray')
  assert.notEqual(document.activeElement, document.querySelector('button.bt-island-more'), 'outside pointerdown does not steal focus back to +N more')

  // ResizeObserver publishes --bt-island-height when collapsed, ignores taller .bt-head siblings,
  // and ignores open expansions.
  const head = document.querySelector('.bt-head')
  let mockHeight = 108
  head.getBoundingClientRect = () => ({ height: 180 })
  island.getBoundingClientRect = () => ({ height: mockHeight })
  await act(async () => { roInstances.forEach(ro => ro.trigger()) })
  assert.equal(document.body.style.getPropertyValue('--bt-island-height'), '108px', 'measures island height rather than inflated .bt-head height')

  // Open the overflow tray (sets data-open) and grow mockHeight -> must NOT overwrite --bt-island-height.
  await act(async () => { document.querySelector('button.bt-island-more').click() })
  assert.equal(island.hasAttribute('data-open'), true)
  mockHeight = 420
  await act(async () => { roInstances.forEach(ro => ro.trigger()) })
  assert.equal(document.body.style.getPropertyValue('--bt-island-height'), '108px', 'open panel height must not shift --bt-island-height')

  // While closing (data-morph + [data-closing] slot), height changes are ignored;
  // once data-open, data-morph, and [data-closing] clear, MutationObserver re-measures
  // even without another ResizeObserver callback (since height:0 closing slots unmount silently).
  mockHeight = 76
  island.setAttribute('data-morph', '')
  const closingSlot = document.createElement('div')
  closingSlot.className = 'bt-island-slot'
  closingSlot.setAttribute('data-closing', '')
  island.appendChild(closingSlot)
  await act(async () => { document.querySelector('button.bt-island-more').click() })
  assert.equal(island.hasAttribute('data-open'), false)
  assert.equal(document.body.style.getPropertyValue('--bt-island-height'), '108px', 'waits while data-morph and [data-closing] remain')
  await act(async () => { island.removeAttribute('data-morph'); await delay(0) })
  assert.equal(document.body.style.getPropertyValue('--bt-island-height'), '108px', 'still waits while [data-closing] remains')
  await act(async () => { closingSlot.remove(); await delay(0) })
  assert.equal(document.body.style.getPropertyValue('--bt-island-height'), '76px', 're-measures collapsed height once exit markers clear')

  // When GoalBar is open while higher-priority pods (connection + approvals) are present,
  // connection and approvals remain visible in primary rows (not displaced) and the open
  // GoalBar is revealed in-place via the overflow panel without remounting.
  await act(async () => { root.render(h(RealHeaderPill, props({ goalOpen: 'r1' }))) })
  const openGoalItem = document.querySelector('.bt-island-pod-item[data-pod-id="goal"]')
  assert.ok(document.querySelector('.bt-goal-pod[data-overflow-open]'), 'open overflow pod expands overflow area')
  assert.equal(document.querySelector('.bt-island-pod-item[data-pod-id="connection"]')?.hidden, false, 'connection remains visible in primary rows')
  assert.equal(document.querySelector('.bt-island-pod-item[data-pod-id="approvals"]')?.hidden, false, 'approvals remains visible in primary rows and is not displaced')
  assert.ok(openGoalItem && openGoalItem.hidden === false, 'open GoalBar is visible in-place')
  assert.ok(openGoalItem.querySelector('.bt-goal-bar'), 'open GoalBar remains mounted')

  // GoalCompose draft text survives when connection + approvals arrive while typing.
  const noGoalRoom = { ...room, goal: undefined }
  const noGoalRoster = { ...teamRoster, roomsById: { r1: noGoalRoom } }
  const composeProps = (withConn) => ({
    ...props({ goalCompose: 'r1' }),
    useRoster: hook(noGoalRoster),
    useConnection: hook(withConn ? { status: 'reconnecting' } : { status: 'connected' }),
  })
  await act(async () => { root.render(h(RealHeaderPill, composeProps(false))) })
  const briefBox = document.querySelector('#bt-goal-brief')
  assert.ok(briefBox, 'GoalCompose textarea renders')
  const propsKey = Object.keys(briefBox).find(k => k.startsWith('__reactProps$'))
  assert.ok(propsKey, 'GoalCompose textarea has React props fiber')
  await act(async () => {
    briefBox[propsKey].onChange({ target: { value: 'Draft release plan' }, currentTarget: briefBox })
  })
  assert.equal(document.querySelector('#bt-goal-brief')?.value, 'Draft release plan')
  assert.equal(document.querySelector('.bt-goal-compose button.bt-send')?.disabled, false, 'Start button enables when brief is non-empty')
  await act(async () => { root.render(h(RealHeaderPill, composeProps(true))) })
  const briefBoxAfter = document.querySelector('#bt-goal-brief')
  assert.ok(briefBoxAfter === briefBox, 'GoalCompose textarea DOM node is not remounted when connection arrives')
  assert.equal(briefBoxAfter.value, 'Draft release plan', 'GoalCompose draft text is preserved')
  assert.equal(document.querySelector('.bt-goal-compose button.bt-send')?.disabled, false, 'Start button stays enabled with preserved draft')

  // Transitioning from plain .bt-pill (no island) directly into an open island (goalCompose)
  // must NOT leave stale 40px inline --bt-island-height or data-bt-island-measured overriding body[data-bt-goal].
  const plainProps = {
    ...props({}),
    useRoster: hook({ ...noGoalRoster, learning: { pending: [] } }),
    useConnection: hook({ status: 'connected' }),
    useWork: hook({ bots: {}, rooms: {}, approvals: [] }),
    useComputer: hook({ asks: {}, leases: [] }),
  }
  const roCountBeforePlain = roInstances.length
  await act(async () => { root.render(h(RealHeaderPill, plainProps)) })
  assert.ok(document.querySelector('.bt-island') === null, 'plain pill renders without .bt-island')
  assert.equal(roInstances.length, roCountBeforePlain, 'no ResizeObserver created when showIsland is false')
  assert.equal(roInstances.every(ro => ro.targets.length === 0), true, 'prior ResizeObservers are disconnected when showIsland is false')
  assert.equal(document.body.style.getPropertyValue('--bt-island-height'), '', 'plain pill does not stamp inline --bt-island-height')
  assert.equal(document.body.hasAttribute('data-bt-island-measured'), false, 'plain pill does not set data-bt-island-measured')
  await act(async () => {
    root.render(h(RealHeaderPill, { ...plainProps, useUi: hook({ goalCompose: 'r1' }) }))
  })
  assert.ok(document.querySelector('.bt-island[data-open]'), 'island mounts directly in open state')
  assert.equal(document.body.hasAttribute('data-bt-goal'), true, 'body[data-bt-goal] fallback attribute is active')
  assert.equal(document.body.style.getPropertyValue('--bt-island-height'), '', 'open-on-mount island leaves --bt-island-height unset so CSS fallback applies')
  assert.equal(document.body.hasAttribute('data-bt-island-measured'), false, 'open-on-mount island does not set data-bt-island-measured')

  // Zero-height .bt-island transient rect must NOT fall back to 40px .bt-head height.
  await act(async () => { root.render(h(RealHeaderPill, props({}))) })
  const headForZero = document.querySelector('.bt-head')
  const islandForZero = document.querySelector('.bt-island')
  document.body.style.removeProperty('--bt-island-height')
  delete document.body.dataset.btIslandMeasured
  headForZero.getBoundingClientRect = () => ({ height: 40, width: 640 })
  islandForZero.getBoundingClientRect = () => ({ height: 0, width: 380 })
  roInstances.at(-1).trigger()
  assert.equal(document.body.style.getPropertyValue('--bt-island-height'), '', '0px island rect does not fall back to 40px .bt-head height')
  assert.equal(document.body.hasAttribute('data-bt-island-measured'), false, '0px island rect does not stamp data-bt-island-measured')

  // Empty visible .bt-island-pod-item (lazy pod chunk still suspended) must NOT stamp
  // top-only 42px height; once its child mounts, MutationObserver re-measures real height.
  const firstVisiblePodItem = islandForZero.querySelector('.bt-island-pod-item:not([hidden])')
  const savedPodChildren = Array.from(firstVisiblePodItem.childNodes)
  firstVisiblePodItem.replaceChildren()
  islandForZero.getBoundingClientRect = () => ({ height: 42, width: 380 })
  roInstances.at(-1).trigger()
  assert.equal(document.body.style.getPropertyValue('--bt-island-height'), '', 'empty suspended pod item does not stamp 42px partial height')
  assert.equal(document.body.hasAttribute('data-bt-island-measured'), false, 'empty suspended pod item keeps body[data-bt-goal] fallback active')
  islandForZero.getBoundingClientRect = () => ({ height: 74, width: 380 })
  firstVisiblePodItem.replaceChildren(...savedPodChildren)
  await act(async () => { await Promise.resolve() })
  assert.equal(document.body.style.getPropertyValue('--bt-island-height'), '74px', 're-measures real height once suspended pod child mounts')
  assert.equal(document.body.hasAttribute('data-bt-island-measured'), true, 'marks measured once pod child renders')

  // While a panel is open, a background podRows change (1 -> 2) must keep the last measured
  // --bt-island-height instead of clearing to body[data-bt-goal] fallback; once the panel
  // closes, MutationObserver re-measures the new 2-row collapsed height.
  const onePodProps = (uiState) => ({
    ...props(uiState),
    useConnection: hook({ status: 'connected' }),
    useWork: hook({ bots: {}, rooms: {}, approvals: [] }),
    useComputer: hook({ asks: {}, leases: [] }),
  })
  await act(async () => { root.render(h(RealHeaderPill, onePodProps({}))) })
  const onePodIsland = document.querySelector('.bt-island')
  let bgHeight = 76
  onePodIsland.getBoundingClientRect = () => ({ height: bgHeight })
  await act(async () => { roInstances.forEach(ro => ro.trigger()) })
  assert.equal(document.body.style.getPropertyValue('--bt-island-height'), '76px', 'measures 1-row collapsed height')
  assert.equal(document.body.hasAttribute('data-bt-island-measured'), true)
  // Open goal panel, then add a second pod (connection) in the background (podRows 1 -> 2).
  await act(async () => { root.render(h(RealHeaderPill, onePodProps({ goalOpen: 'r1' }))) })
  bgHeight = 360
  await act(async () => {
    root.render(h(RealHeaderPill, {
      ...onePodProps({ goalOpen: 'r1' }),
      useConnection: hook({ status: 'reconnecting' }),
    }))
  })
  assert.equal(onePodIsland.hasAttribute('data-open'), true, 'island remains open during background podRows change')
  assert.equal(document.body.style.getPropertyValue('--bt-island-height'), '76px', 'preserves last measured height while panel is open even when podRows changes')
  assert.equal(document.body.hasAttribute('data-bt-island-measured'), true, 'keeps data-bt-island-measured while panel is open')
  // Close panel -> re-measures 2-row collapsed height without padding jump while open.
  bgHeight = 108
  await act(async () => {
    root.render(h(RealHeaderPill, {
      ...onePodProps({}),
      useConnection: hook({ status: 'reconnecting' }),
    }))
    await delay(0)
  })
  assert.equal(onePodIsland.hasAttribute('data-open'), false)
  assert.equal(document.body.style.getPropertyValue('--bt-island-height'), '108px', 're-measures updated 2-row collapsed height once panel closes')

  // Switching directly to a DIFFERENT session (r1 -> r2) where the destination island mounts
  // already expanded (data-open) must clear session r1's stale 108px inline --bt-island-height
  // so r2's body[data-bt-goal] fallback takes over cleanly until r2 collapses.
  const room2Roster = {
    ...teamRoster,
    roomsById: {
      ...teamRoster.roomsById,
      r2: { ...room, id: 'r2', name: 'Launch Room 2' },
    },
  }
  await act(async () => {
    root.render(h(RealHeaderPill, {
      ...onePodProps({ goalOpen: 'r2' }),
      sessionId: 'r2',
      useRoster: hook(room2Roster),
    }))
  })
  assert.ok(document.querySelector('.bt-island[data-open]'), 'destination session r2 mounts expanded')
  assert.equal(document.body.style.getPropertyValue('--bt-island-height'), '', 'switching sessions into an expanded island clears previous session inline height')
  assert.equal(document.body.hasAttribute('data-bt-island-measured'), false, 'switching sessions into an expanded island clears data-bt-island-measured')
  // Once r2 collapses, it measures its own 1-row height cleanly.
  const r2Island = document.querySelector('.bt-island')
  r2Island.getBoundingClientRect = () => ({ height: 74 })
  await act(async () => {
    root.render(h(RealHeaderPill, {
      ...onePodProps({}),
      sessionId: 'r2',
      useRoster: hook(room2Roster),
    }))
    await delay(0)
  })
  assert.equal(document.body.style.getPropertyValue('--bt-island-height'), '74px', 'destination session r2 measures its own collapsed height after closing')
  assert.equal(document.body.hasAttribute('data-bt-island-measured'), true)

  // Narrow .bt-head width tracking sets data-bt-head-width only while memoryNotice is active.
  let headWidth = 520
  headForZero.getBoundingClientRect = () => ({ height: 40, width: headWidth })
  assert.equal(headForZero.dataset.btHeadWidth, undefined, 'no data-bt-head-width when memoryNotice is inactive')
  await act(async () => {
    root.render(h(RealHeaderPill, {
      ...props({}),
      useMemoryNews: hook({ a: { seen: Date.now() } }),
    }))
  })
  assert.equal(headForZero.dataset.btHeadWidth, 'sm', '520px .bt-head sets data-bt-head-width=sm while MemoryNotice is active')
  headWidth = 390
  for (const ro of roInstances) if (ro.targets.includes(headForZero)) ro.trigger()
  assert.equal(headForZero.dataset.btHeadWidth, 'xs', '390px .bt-head sets data-bt-head-width=xs')
  headWidth = 720
  for (const ro of roInstances) if (ro.targets.includes(headForZero)) ro.trigger()
  assert.equal(headForZero.dataset.btHeadWidth, undefined, 'wide .bt-head clears data-bt-head-width')
})

test('DynamicIsland defaults to uncapped rows, preserves mounted pod instances across overflow transitions, springs width, and announces overflow pods via persistent live regions', async (t) => {
  const islandBundle = await build({
    entryPoints: [fileURLToPath(new URL('../src/client/ui/island.js', import.meta.url))],
    bundle: true, format: 'cjs', platform: 'node', write: false,
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const dom = new JSDOM('<!doctype html><html><body><div id="mount"></div></body></html>', { url: 'http://localhost/' })
  const win = dom.window
  const { document } = win
  win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  const animateCalls = []
  win.Element.prototype.getAnimations = () => []
  win.Element.prototype.animate = function animate(keyframes, options) {
    animateCalls.push({ target: this, keyframes, options })
    return { cancel() {}, finished: Promise.resolve(), onfinish: null }
  }
  win.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  const globalKeys = ['window', 'document', 'navigator', 'Element', 'HTMLElement', 'SVGElement', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'MutationObserver', 'ResizeObserver', 'getComputedStyle', 'IS_REACT_ACT_ENVIRONMENT']
  const saved = new Map(globalKeys.map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]))
  for (const [k, value] of Object.entries({
    window: win, document, navigator: win.navigator, Element: win.Element, HTMLElement: win.HTMLElement,
    SVGElement: win.SVGElement, Node: win.Node, Event: win.Event, MouseEvent: win.MouseEvent,
    KeyboardEvent: win.KeyboardEvent, MutationObserver: win.MutationObserver, ResizeObserver: win.ResizeObserver,
    getComputedStyle: win.getComputedStyle.bind(win), IS_REACT_ACT_ENVIRONMENT: true,
  })) {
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
  runInNewContext(islandBundle.outputFiles[0].text, {
    module: localMod, exports: localMod.exports, window: win, document, navigator: win.navigator,
    Element: win.Element, HTMLElement: win.HTMLElement, SVGElement: win.SVGElement, Node: win.Node,
    MutationObserver: win.MutationObserver, ResizeObserver: win.ResizeObserver,
    getComputedStyle: win.getComputedStyle.bind(win),
    URL, URLSearchParams, setTimeout, clearTimeout, queueMicrotask, performance, Promise, console,
    require: (name) => {
      if (name === 'react') return React
      if (name === 'react-dom') return ReactDOM
      throw new Error(`unexpected module: ${name}`)
    },
  })
  const { DynamicIsland } = localMod.exports
  let voiceMounts = 0
  let voiceUnmounts = 0
  function StatefulVoicePod() {
    React.useEffect(() => {
      voiceMounts += 1
      return () => { voiceUnmounts += 1 }
    }, [])
    return h('div', { className: 'p-voice' }, 'Live voice')
  }
  const pods = [
    { id: 'p1', node: h('div', { className: 'p1' }, 'Primary 1'), announcement: 'Primary status' },
    { id: 'p2', node: h('div', { className: 'p2' }, 'Primary 2') },
    { id: 'p3', node: h('div', { className: 'p3' }, 'Overflow 1'), announcement: 'Overflow polite update' },
    { id: 'p4', node: h('div', { className: 'p4' }, 'Overflow 2'), announcement: 'Overflow critical alert', live: 'assertive' },
  ]
  root = createRoot(document.getElementById('mount'))
  let islandWidth = 380

  // 0. Default maxVisiblePods is 0 (uncapped) so Classic StandaloneIsland keeps all 3 pods visible.
  await act(async () => {
    root.render(h(DynamicIsland, {
      pill: null,
      pods: pods.slice(0, 3),
      morphKey: 'classic',
    }))
  })
  assert.equal(document.querySelector('button.bt-island-more'), null, 'uncapped by default (no +N more chip)')
  assert.equal(document.querySelectorAll('.bt-island-pod-item:not([hidden])').length, 3, 'all 3 pods visible by default')

  await act(async () => {
    root.render(h(DynamicIsland, {
      pill: h('button', { type: 'button', className: 'bt-pill' }, 'Team'),
      pods: pods.slice(0, 2),
      maxVisiblePods: 2,
      morphKey: 'closed',
    }))
  })
  const island = document.querySelector('.bt-island')
  Object.defineProperty(island, 'offsetWidth', { configurable: true, get: () => islandWidth })
  Object.defineProperty(island, 'offsetHeight', { configurable: true, get: () => 104 })

  // 1. Appearing topActions (e.g. Memory updated) triggers useMorph width spring.
  animateCalls.length = 0
  islandWidth = 460
  await act(async () => {
    root.render(h(DynamicIsland, {
      pill: h('button', { type: 'button', className: 'bt-pill' }, 'Team'),
      topActions: h('button', { type: 'button', className: 'bt-pill-mem-btn' }, 'Memory updated'),
      pods: pods.slice(0, 2),
      maxVisiblePods: 2,
      morphKey: 'closed',
    }))
  })
  assert.ok(animateCalls.length >= 1, 'topActions appearance triggers spring morph animation')

  // 2. Disappearing topActions triggers useMorph width spring back to 380.
  animateCalls.length = 0
  islandWidth = 380
  await act(async () => {
    root.render(h(DynamicIsland, {
      pill: h('button', { type: 'button', className: 'bt-pill' }, 'Team'),
      pods: pods.slice(0, 2),
      maxVisiblePods: 2,
      morphKey: 'closed',
    }))
  })
  assert.ok(animateCalls.length >= 1, 'topActions dismissal triggers spring morph animation')

  // 3. Adding overflow pods triggers useMorph (380 -> 460), keeps overflow DOM mounted-but-hidden,
  //    and announces overflow pods via persistent live regions.
  animateCalls.length = 0
  islandWidth = 460
  await act(async () => {
    root.render(h(DynamicIsland, {
      pill: h('button', { type: 'button', className: 'bt-pill' }, 'Team'),
      pods,
      maxVisiblePods: 2,
      morphKey: 'closed',
    }))
  })
  assert.ok(animateCalls.length >= 1, 'hasOverflow change triggers spring morph animation')
  const p3Slot = document.querySelector('.bt-island-pod-item[data-pod-id="p3"]')
  assert.ok(p3Slot, 'overflow pod remains mounted in stable slot')
  assert.equal(p3Slot.hidden, true, 'overflow pod is hidden while collapsed')
  const politeLives = Array.from(island.querySelectorAll('.bt-sr[aria-live="polite"]'))
  const assertiveLives = Array.from(island.querySelectorAll('.bt-sr[aria-live="assertive"]'))
  assert.deepEqual(politeLives.map(el => el.dataset.podId), ['p1', 'p3'], 'each polite pod has its own keyed live region')
  assert.deepEqual(politeLives.map(el => el.textContent), ['Primary status', 'Overflow polite update'])
  assert.deepEqual(assertiveLives.map(el => el.dataset.podId), ['p4'])
  assert.deepEqual(assertiveLives.map(el => el.textContent), ['Overflow critical alert'])
  const p1LiveNode = politeLives[0]
  const p3LiveNode = politeLives[1]
  // Updating only p3 updates p3's live region without changing p1's live region node or text.
  await act(async () => {
    root.render(h(DynamicIsland, {
      pill: h('button', { type: 'button', className: 'bt-pill' }, 'Team'),
      pods: [pods[0], pods[1], { ...pods[2], announcement: 'Overflow polite updated' }, pods[3]],
      maxVisiblePods: 2,
      morphKey: 'closed',
    }))
  })
  assert.equal(island.querySelector('.bt-sr[data-pod-id="p1"]'), p1LiveNode, 'unrelated polite live region node is preserved')
  assert.equal(p1LiveNode.textContent, 'Primary status', 'unrelated polite live region text is unchanged')
  assert.equal(island.querySelector('.bt-sr[data-pod-id="p3"]'), p3LiveNode, 'updated polite live region node is preserved')
  assert.equal(p3LiveNode.textContent, 'Overflow polite updated', 'updated polite live region reflects new announcement')

  // 3b. Switching resetKey (e.g. sessionId) resets overflowOpen synchronously on the first commit
  //     even while hasOverflow stays true (no 1-frame expanded flash).
  const layoutOverflowStates = []
  function LayoutProbe({ session }) {
    React.useLayoutEffect(() => {
      layoutOverflowStates.push({
        session,
        expanded: document.querySelector('button.bt-island-more')?.getAttribute('aria-expanded'),
        overflowAttr: document.querySelector('.bt-goal-pod')?.hasAttribute('data-overflow-open'),
      })
    }, [session])
    return h('div', { className: 'p1' }, `Primary ${session}`)
  }
  const keyedPods = (session) => [
    { id: 'p1', node: h(LayoutProbe, { session }), announcement: 'Primary status' },
    pods[1],
    pods[2],
    pods[3],
  ]
  await act(async () => {
    root.render(h(DynamicIsland, {
      pill: h('button', { type: 'button', className: 'bt-pill' }, 'Session A'),
      pods: keyedPods('session-a'),
      maxVisiblePods: 2,
      morphKey: 'closed',
      resetKey: 'session-a',
    }))
  })
  await act(async () => { document.querySelector('button.bt-island-more').click() })
  assert.equal(document.querySelector('button.bt-island-more')?.getAttribute('aria-expanded'), 'true', 'overflow opened in session A')
  layoutOverflowStates.length = 0
  await act(async () => {
    root.render(h(DynamicIsland, {
      pill: h('button', { type: 'button', className: 'bt-pill' }, 'Session B'),
      pods: keyedPods('session-b'),
      maxVisiblePods: 2,
      morphKey: 'closed',
      resetKey: 'session-b',
    }))
  })
  assert.equal(document.querySelector('button.bt-island-more')?.getAttribute('aria-expanded'), 'false', 'overflow resets to collapsed on sessionId/resetKey switch')
  assert.equal(layoutOverflowStates[0]?.session, 'session-b')
  assert.equal(layoutOverflowStates[0]?.expanded, 'false', 'first layout commit of session B already has aria-expanded=false')
  assert.equal(layoutOverflowStates[0]?.overflowAttr, false, 'first layout commit of session B does not flash data-overflow-open')

  // 4. Stateful pod (e.g. LiveVoicePod) never unmounts when pushed into overflow, and
  //    strict urgency order keeps higher-priority rows (e.g. connection + approvals) visible.
  voiceMounts = 0
  voiceUnmounts = 0
  const voicePod = { id: 'live-voice', node: h(StatefulVoicePod), open: false }
  await act(async () => {
    root.render(h(DynamicIsland, {
      pill: h('button', { type: 'button', className: 'bt-pill' }, 'Bot'),
      pods: [pods[1], voicePod],
      maxVisiblePods: 2,
      morphKey: 'voice',
    }))
  })
  assert.equal(voiceMounts, 1)
  assert.equal(voiceUnmounts, 0)
  // Higher-priority pods (p1=connection, p2=approvals) arrive -> p1 and p2 stay visible,
  // while live-voice hides in-place in overflow without unmounting or resetting its session.
  await act(async () => {
    root.render(h(DynamicIsland, {
      pill: h('button', { type: 'button', className: 'bt-pill' }, 'Bot'),
      pods: [pods[0], pods[1], voicePod],
      maxVisiblePods: 2,
      morphKey: 'voice',
    }))
  })
  assert.equal(voiceMounts, 1, 'live-voice does not remount when moved to overflow')
  assert.equal(voiceUnmounts, 0, 'live-voice does not unmount when moved to overflow')
  assert.equal(document.querySelector('.bt-island-pod-item[data-pod-id="p1"]')?.hidden, false, 'rank-1 pod stays visible')
  assert.equal(document.querySelector('.bt-island-pod-item[data-pod-id="p2"]')?.hidden, false, 'rank-2 pod (e.g. approvals) stays visible and is not displaced by live-voice')
  assert.equal(document.querySelector('.bt-island-pod-item[data-pod-id="live-voice"]')?.hidden, true, 'live-voice hides in-place in overflow')
  // Expanding +1 more reveals live-voice in-place without remounting.
  await act(async () => { document.querySelector('button.bt-island-more').click() })
  assert.equal(voiceMounts, 1, 'revealing overflow pod does not remount it')
  assert.equal(voiceUnmounts, 0, 'revealing overflow pod does not unmount it')
  assert.equal(document.querySelector('.bt-island-pod-item[data-pod-id="live-voice"]')?.hidden, false, 'live-voice becomes visible when overflow opens')
})

test('ConnectionIslandPod retains ARIA live attrs by default and widened collapsed island preserves 120px side clearance', async () => {
  const { ConnectionIslandPod } = module.exports
  const warnPod = ConnectionIslandPod({ status: 'reconnecting' })
  assert.equal(warnPod.props.barAttrs.role, 'status')
  assert.equal(warnPod.props.barAttrs['aria-live'], 'polite')
  const errPod = ConnectionIslandPod({ status: 'error' })
  assert.equal(errPod.props.barAttrs.role, 'alert')
  assert.equal(errPod.props.barAttrs['aria-live'], 'assertive')
  const silentPod = ConnectionIslandPod({ status: 'error', announce: false })
  assert.equal(silentPod.props.barAttrs.role, undefined)
  assert.equal(silentPod.props.barAttrs['aria-live'], undefined)
  assert.equal(silentPod.props.barAttrs['data-tone'], 'error')

  const { GOAL_CSS, POD_PRIORITY } = await import('../src/client/goal.js')
  const { ISLAND_CSS } = await import('../src/client/ui/island.js')
  const { SHELL_CSS } = await import('../src/client/styles.js')
  assert.equal(typeof POD_PRIORITY.workers, 'number', 'workers is registered in POD_PRIORITY')
  assert.ok(POD_PRIORITY.workers < POD_PRIORITY.computer, 'workers ranks ahead of computer')
  assert.ok(POD_PRIORITY.workers < POD_PRIORITY.todo, 'workers ranks ahead of todo')
  assert.ok(POD_PRIORITY.workers < POD_PRIORITY['member-work'], 'workers ranks ahead of member-work')
  assert.match(GOAL_CSS, /\.bt-island:has\(\.bt-pill-mem-btn,\.bt-island-more\)\{width:min\(460px,calc\(100% - 120px\)\)\}/)
  assert.match(GOAL_CSS, /\.bt-goal-label>\.bt-goal-stage\{/, 'GoalBar .bt-goal-stage rule is scoped to .bt-goal-label')
  assert.match(GOAL_CSS, /\.bt-goal-label>\.bt-goal-stage::before\{/, 'GoalBar .bt-goal-stage::before rule is scoped to .bt-goal-label')
  assert.doesNotMatch(GOAL_CSS, /\n\.bt-goal-stage(?:\{|::before)/, 'no unscoped .bt-goal-stage rule collides with GoalPanel rows')
  assert.doesNotMatch(SHELL_CSS, /\.bt-head\{[^}]*container-type:/, '.bt-head must not set container-type (would trap .bt-island underneath DSH headerLeading)')
  assert.match(SHELL_CSS, /\.bt-pill-shell:has\(>\.bt-pill-mem-btn\)\{[^}]*overflow:hidden/, '.bt-pill-shell:has(>.bt-pill-mem-btn) clips overflow cleanly only when chip is mounted')
  assert.doesNotMatch(SHELL_CSS, /\.bt-pill-shell\[data-memory\]/, '.bt-pill-shell chrome does not depend on data-memory before lazy IslandNotice mounts')
  assert.match(SHELL_CSS, /\.bt-head\[data-bt-head-width=xs\] \.bt-pill-shell \.bt-pill-mem-btn\{width:28px;padding:0\}/, 'narrow header width compacts MemoryNotice chip inside .bt-pill-shell')
  assert.match(SHELL_CSS, /@media \(max-width:420px\)\{\.bt-pill-shell \.bt-pill-mem-btn\{width:28px;padding:0\}\.bt-pill-shell \.bt-pill-mem-lbl\{display:none\}\}/, 'narrow viewport fallback compacts MemoryNotice chip inside .bt-pill-shell')
  assert.match(GOAL_CSS, /\.bt-head:is\(\[data-bt-head-width=sm\],\[data-bt-head-width=xs\]\) \.bt-island:has\(\.bt-island-more\) \.bt-pill-mem-btn/, 'narrow header width compacts MemoryNotice chip so +N more stays unclipped')
  assert.match(GOAL_CSS, /@media \(max-width:560px\)\{\.bt-island:has\(\.bt-island-more\) \.bt-pill-mem-btn\{width:28px;padding:0\}/, 'narrow viewport fallback compacts MemoryNotice chip when +N more is shown')
  assert.match(GOAL_CSS, /@media \(max-width:420px\)\{\.bt-island \.bt-pill-mem-btn\{width:28px;padding:0\}/, 'very narrow viewport fallback compacts MemoryNotice chip')
  assert.match(ISLAND_CSS, /:where\(\.bt-island-pod-item:has\(~ \.bt-island-pod-item:not\(\[hidden\]\)\)>\.bt-island-slot\[data-closing\]\)\{display:none\}/, 'closing slot hidden when followed by a visible sibling pod item')
  assert.match(GOAL_CSS, /\.bt-goal-pod:not\(:has\(>\.bt-island-slot:last-child:not\(\[data-closing\]\),>\.bt-island-pod-item\[data-last-visible\]>\.bt-island-slot:last-child:not\(\[data-closing\]\)\)\)\{padding-bottom:4px\}/, 'GOAL_CSS drops padding-bottom when last visible pod item has an open slot')
  assert.match(GOAL_CSS, /\.bt-goal-pod>\.bt-island-slot:not\(\[data-closing\]\),\.bt-goal-pod>\.bt-island-pod-item>\.bt-island-slot:not\(\[data-closing\]\)\{margin-top:4px\}/, 'GOAL_CSS keeps 4px margin-top for open slots inside .bt-island-pod-item')
})

test('DynamicIsland marks data-last-visible and GoalIsland useIslandStretch observes .bt-island-top', async (t) => {
  const dom = new JSDOM('<!doctype html><html><body><div id="mount"></div></body></html>', { url: 'http://localhost/' })
  const win = dom.window
  const { document } = win
  win.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} })
  win.Element.prototype.getAnimations = () => []
  win.Element.prototype.animate = () => ({ cancel() {}, finished: Promise.resolve(), onfinish: null })
  const roInstances = []
  win.ResizeObserver = class {
    constructor(cb) { this.cb = cb; this.targets = []; roInstances.push(this) }
    observe(el) { this.targets.push(el) }
    unobserve(el) { this.targets = this.targets.filter(item => item !== el) }
    disconnect() { this.targets = [] }
    trigger() { this.cb(this.targets.map(target => ({ target }))) }
  }
  const globalKeys = ['window', 'document', 'navigator', 'Element', 'HTMLElement', 'SVGElement', 'Node', 'Event', 'MouseEvent', 'ResizeObserver', 'getComputedStyle', 'IS_REACT_ACT_ENVIRONMENT']
  const saved = new Map(globalKeys.map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]))
  for (const [k, value] of Object.entries({
    window: win, document, navigator: win.navigator, Element: win.Element, HTMLElement: win.HTMLElement,
    SVGElement: win.SVGElement, Node: win.Node, Event: win.Event, MouseEvent: win.MouseEvent,
    ResizeObserver: win.ResizeObserver, getComputedStyle: win.getComputedStyle.bind(win), IS_REACT_ACT_ENVIRONMENT: true,
  })) {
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
  const goalBundle = await build({
    entryPoints: [fileURLToPath(new URL('../src/client/goal.js', import.meta.url))],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'browser',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const islandBundle = await build({
    entryPoints: [fileURLToPath(new URL('../src/client/ui/island.js', import.meta.url))],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'browser',
    external: ['react', 'react-dom'],
  })
  const goalMod = { exports: {} }
  const islandMod = { exports: {} }
  const ctx = {
    window: win, document, navigator: win.navigator, Element: win.Element, HTMLElement: win.HTMLElement,
    SVGElement: win.SVGElement, Node: win.Node, ResizeObserver: win.ResizeObserver,
    getComputedStyle: win.getComputedStyle.bind(win), URL, URLSearchParams,
    setTimeout, clearTimeout, queueMicrotask, performance, Promise, console,
    require: (name) => {
      if (name === 'react') return React
      if (name === 'react-dom') return ReactDOM
      if (name === '@deepseek-ai/dsh-client-ui-primitives') return { MarkdownText: () => null }
      throw new Error(`unexpected module: ${name}`)
    },
  }
  runInNewContext(goalBundle.outputFiles[0].text, { ...ctx, module: goalMod, exports: goalMod.exports })
  runInNewContext(islandBundle.outputFiles[0].text, { ...ctx, module: islandMod, exports: islandMod.exports })
  const { GoalIsland } = goalMod.exports
  const { DynamicIsland } = islandMod.exports

  root = createRoot(document.getElementById('mount'))
  const pods = [
    { id: 'p1', node: h('div', null, 'One') },
    { id: 'p2', node: h('div', null, 'Two') },
    { id: 'p3', node: h('div', null, 'Three') },
  ]
  await act(async () => {
    root.render(h(DynamicIsland, {
      pill: h('button', { type: 'button', className: 'bt-pill' }, 'Room'),
      pods,
      maxVisiblePods: 2,
      morphKey: 'closed',
    }))
  })
  assert.equal(document.querySelector('.bt-island-pod-item[data-pod-id="p2"]')?.hasAttribute('data-last-visible'), true, 'second pod is marked data-last-visible when collapsed with overflow')
  assert.equal(document.querySelector('.bt-island-pod-item[data-pod-id="p3"]')?.hasAttribute('data-last-visible'), false, 'hidden overflow pod is not marked data-last-visible')
  await act(async () => { document.querySelector('button.bt-island-more').click() })
  assert.equal(document.querySelector('.bt-island-pod-item[data-pod-id="p2"]')?.hasAttribute('data-last-visible'), false, 'second pod clears data-last-visible when overflow expands')
  assert.equal(document.querySelector('.bt-island-pod-item[data-pod-id="p3"]')?.hasAttribute('data-last-visible'), true, 'last overflow pod gets data-last-visible when overflow expands')

  // Single inline pod observes .bt-island-top so transient topActions (MemoryNotice)
  // immediately recalculate --bt-fit-w.
  roInstances.length = 0
  await act(async () => {
    root.render(h('div', { className: 'bt-head' },
      h(GoalIsland, {
        room: null,
        goal: null,
        view: null,
        open: false,
        composing: false,
        approvalPod: h('button', { type: 'button', className: 'bt-apv-bar' },
          h('span', { className: 'bt-apv-label' }, h('span', { className: 'bt-island-fit' }, 'Waiting for approval'))),
        approvalOpen: false,
        approvalsCount: 1,
        roster: { byId: {}, roomsById: {}, bots: [] },
        actions: {},
        pill: h('button', { type: 'button', className: 'bt-pill' }, 'Chief'),
      })))
  })
  const head = document.querySelector('.bt-head')
  const island = document.querySelector('.bt-island')
  const top = document.querySelector('.bt-island-top')
  const bar = document.querySelector('.bt-apv-bar')
  const label = document.querySelector('.bt-apv-label')
  const text = document.querySelector('.bt-island-fit')
  assert.ok(island?.hasAttribute('data-inline'), 'single inline pod enables data-inline')
  const stretchRo = roInstances.find(ro => ro.targets.includes(text))
  assert.ok(stretchRo, 'useIslandStretch creates ResizeObserver')
  assert.ok(stretchRo.targets.includes(top), 'useIslandStretch observes .bt-island-top')
  let topWidth = 140
  Object.defineProperty(head, 'clientWidth', { configurable: true, get: () => 500 })
  Object.defineProperty(top, 'offsetWidth', { configurable: true, get: () => topWidth })
  Object.defineProperty(bar, 'offsetWidth', { configurable: true, get: () => 30 })
  Object.defineProperty(label, 'offsetWidth', { configurable: true, get: () => 0 })
  Object.defineProperty(text, 'offsetWidth', { configurable: true, get: () => 180 })
  stretchRo.trigger()
  assert.equal(island.style.getPropertyValue('--bt-fit-w'), '109px', 'initial --bt-fit-w uses narrow top width')
  topWidth = 260
  stretchRo.trigger()
  assert.equal(island.style.getPropertyValue('--bt-fit-w'), '49px', '--bt-fit-w shrinks when .bt-island-top widens for MemoryNotice')
})

test('HeaderPill restores focus to .bt-pill across lazy GoalIsland Suspense fallback-to-island swap', async (t) => {
  let resolveGoal = null
  const goalReady = new Promise((resolveFn) => { resolveGoal = resolveFn })
  const lazyGoalPlugin = {
    name: 'lazy-goal-stub',
    setup(build) {
      build.onResolve({ filter: /^\.\/goal\.js$/ }, () => ({ path: 'virtual:lazy-goal', namespace: 'lazy-goal' }))
      build.onLoad({ filter: /.*/, namespace: 'lazy-goal' }, () => ({
        contents: `
          import { createElement as h, lazy, Suspense } from 'react'
          export const goalView = () => null
          const LazyInner = lazy(() => __testLazyGoalPromise)
          export function GoalIsland(props) {
            return h(Suspense, { fallback: props.pill ?? null }, h(LazyInner, props))
          }
        `,
        loader: 'js',
      }))
    },
  }
  const lazyHeaderBundle = await build({
    entryPoints: [fileURLToPath(new URL('../src/client/header.js', import.meta.url))],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'browser',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
    plugins: [lazyGoalPlugin],
  })
  const dom = new JSDOM('<!doctype html><html><body><div id="mount"></div><button id="other" type="button">Other</button></body></html>', { url: 'http://localhost/' })
  const win = dom.window
  const { document } = win
  win.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} })
  win.Element.prototype.getAnimations = () => []
  win.Element.prototype.animate = () => ({ cancel() {}, finished: Promise.resolve(), onfinish: null })
  win.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  const timeouts = new Set()
  const trackTimeout = (fn, ms) => { const id = setTimeout(() => { timeouts.delete(id); fn() }, ms); timeouts.add(id); return id }
  const untrackTimeout = (id) => { timeouts.delete(id); clearTimeout(id) }
  win.requestAnimationFrame = (fn) => trackTimeout(() => fn(performance.now()), 0)
  win.cancelAnimationFrame = (id) => untrackTimeout(id)
  const globalKeys = ['window', 'document', 'navigator', 'Element', 'HTMLElement', 'SVGElement', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'MutationObserver', 'ResizeObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle', 'IS_REACT_ACT_ENVIRONMENT']
  const saved = new Map(globalKeys.map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]))
  for (const [k, value] of Object.entries({
    window: win, document, navigator: win.navigator, Element: win.Element, HTMLElement: win.HTMLElement,
    SVGElement: win.SVGElement, Node: win.Node, Event: win.Event, MouseEvent: win.MouseEvent,
    KeyboardEvent: win.KeyboardEvent, MutationObserver: win.MutationObserver, ResizeObserver: win.ResizeObserver,
    requestAnimationFrame: win.requestAnimationFrame, cancelAnimationFrame: win.cancelAnimationFrame,
    getComputedStyle: win.getComputedStyle.bind(win), IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value })
  }
  let root = null
  t.after(async () => {
    if (root) await act(async () => { root.unmount() })
    for (const id of timeouts) clearTimeout(id)
    timeouts.clear()
    for (const [k, desc] of saved) {
      if (desc === undefined) delete globalThis[k]
      else Object.defineProperty(globalThis, k, desc)
    }
    dom.window.close()
  })
  const localMod = { exports: {} }
  runInNewContext(lazyHeaderBundle.outputFiles[0].text, {
    module: localMod, exports: localMod.exports, window: win, document, navigator: win.navigator,
    Element: win.Element, HTMLElement: win.HTMLElement, SVGElement: win.SVGElement, Node: win.Node,
    MutationObserver: win.MutationObserver, ResizeObserver: win.ResizeObserver,
    requestAnimationFrame: win.requestAnimationFrame, cancelAnimationFrame: win.cancelAnimationFrame,
    getComputedStyle: win.getComputedStyle.bind(win), __testLazyGoalPromise: goalReady,
    URL, URLSearchParams, setTimeout: trackTimeout, clearTimeout: untrackTimeout, queueMicrotask, performance, Promise, console,
    require: (name) => {
      if (name === 'react') return React
      if (name === 'react-dom') return ReactDOM
      if (name === '@deepseek-ai/dsh-client-ui-primitives') return { MarkdownText: () => null }
      throw new Error(`unexpected module: ${name}`)
    },
  })
  const { HeaderPill: LazyHeaderPill } = localMod.exports
  const now = Date.now()
  const props = (conn) => ({
    sessionId: 'a',
    useRoster: hook({ byId: { a: { id: 'a', name: 'Chief', sessionId: 'a' } }, roomsById: {}, bots: [], exchangeTurns: {}, questions: {} }),
    useSessions: hook({ byId: {} }),
    useSessionStatus: hook(new Map()),
    useSession: hook({}),
    useActivity: hook({}),
    useMemoryNews: hook({ a: { seen: now, changed: now } }),
    useTurnClock: hook({}),
    useUi: hook({}),
    useLive: hook({}),
    useConnection: hook(conn),
    actions: { beginVisit() {}, endVisit() {}, clearLive() {}, toggleDetails() {}, openMemory() {} },
  })
  root = createRoot(document.getElementById('mount'))
  await act(async () => { root.render(h(LazyHeaderPill, props(null))) })
  const memBtn = document.querySelector('button.bt-pill-mem-btn')
  assert.ok(memBtn, 'memory button renders inside .bt-pill-shell')
  await act(async () => { memBtn.focus() })
  assert.equal(document.activeElement, memBtn)

  // Pod arrives while GoalIsland lazy chunk is still suspended -> Suspense renders fallback pill.
  await act(async () => { root.render(h(LazyHeaderPill, props({ status: 'reconnecting' }))) })
  const fallbackPill = document.querySelector('button.bt-pill')
  assert.ok(fallbackPill, 'Suspense fallback pill renders')
  assert.equal(document.querySelector('.bt-island'), null, 'island is still suspended')
  assert.equal(document.activeElement, fallbackPill, 'focus moves to fallback pill immediately')

  // Lazy chunk resolves -> Suspense unmounts fallback pill and mounts .bt-island with new pill.
  await act(async () => {
    resolveGoal({
      default: ({ pill, topActions }) => h('div', { className: 'bt-island' },
        h('div', { className: 'bt-island-top' }, pill, topActions)),
    })
    await goalReady
  })
  const islandPill = document.querySelector('.bt-island button.bt-pill')
  assert.ok(islandPill, 'resolved island renders new pill button')
  assert.notEqual(islandPill, fallbackPill, 'resolved island mounted a distinct button element')
  assert.equal(document.activeElement, islandPill, 'focus restores to resolved island .bt-pill instead of dropping to body')
})

test('HeaderPill collapses DynamicIsland overflow tray when clicking a single-action overflow pod and wraps untitled GoalBar detail in .bt-goal-title', async (t) => {
  const dom = new JSDOM('<!doctype html><html><body><div id="mount"></div></body></html>', { url: 'http://localhost/' })
  const win = dom.window
  const { document } = win
  win.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} })
  win.Element.prototype.getAnimations = () => []
  win.Element.prototype.animate = () => ({ cancel() {}, finished: Promise.resolve(), onfinish: null })
  win.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  const timeouts = new Set()
  const intervals = new Set()
  const trackTimeout = (fn, ms) => { const id = setTimeout(() => { timeouts.delete(id); fn() }, ms); timeouts.add(id); return id }
  const untrackTimeout = (id) => { timeouts.delete(id); clearTimeout(id) }
  const trackInterval = (fn, ms) => { const id = setInterval(fn, ms); intervals.add(id); return id }
  const untrackInterval = (id) => { intervals.delete(id); clearInterval(id) }
  win.requestAnimationFrame = (fn) => trackTimeout(() => fn(performance.now()), 0)
  win.cancelAnimationFrame = (id) => untrackTimeout(id)
  const globalKeys = ['window', 'document', 'navigator', 'Element', 'HTMLElement', 'SVGElement', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'PointerEvent', 'MutationObserver', 'ResizeObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle', 'IS_REACT_ACT_ENVIRONMENT']
  const saved = new Map(globalKeys.map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]))
  for (const [k, value] of Object.entries({
    window: win, document, navigator: win.navigator, Element: win.Element, HTMLElement: win.HTMLElement,
    SVGElement: win.SVGElement, Node: win.Node, Event: win.Event, MouseEvent: win.MouseEvent,
    KeyboardEvent: win.KeyboardEvent, PointerEvent: win.MouseEvent, MutationObserver: win.MutationObserver,
    ResizeObserver: win.ResizeObserver, requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame,
    getComputedStyle: win.getComputedStyle.bind(win), IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value })
  }
  let root = null
  t.after(async () => {
    if (root) await act(async () => { root.unmount() })
    for (const id of timeouts) clearTimeout(id)
    timeouts.clear()
    for (const id of intervals) clearInterval(id)
    intervals.clear()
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
    Event: win.Event, MouseEvent: win.MouseEvent, KeyboardEvent: win.KeyboardEvent,
    MutationObserver: win.MutationObserver, ResizeObserver: win.ResizeObserver,
    requestAnimationFrame: win.requestAnimationFrame, cancelAnimationFrame: win.cancelAnimationFrame,
    getComputedStyle: win.getComputedStyle.bind(win),
    URL, URLSearchParams, setTimeout: trackTimeout, clearTimeout: untrackTimeout, setInterval: trackInterval, clearInterval: untrackInterval, queueMicrotask, performance, Promise, console,
    require: (name) => {
      if (name === 'react') return React
      if (name === 'react-dom') return ReactDOM
      if (name === '@deepseek-ai/dsh-client-ui-primitives') return { MarkdownText: () => null }
      throw new Error(`unexpected module: ${name}`)
    },
  })
  const { HeaderPill: RealHeaderPill } = localMod.exports
  const openedWorkers = []
  const openedActivities = []
  const room = {
    id: 'r1',
    name: 'Product Launch Team',
    members: ['a', 'b'],
    admin: 'a',
    workers: [{ id: 'w1', botId: 'a', roomId: 'r1', title: 'Audit release bundle', status: 'running', startedAt: Date.now() - 1000 }],
    // Untitled goal verifies GoalBar wraps detailLabel in .bt-goal-title instead of a bare text node.
    goal: {
      id: 'g1', status: 'active', title: '', current: 0,
      stages: [{ title: 'Verify all release artifacts before tagging', status: 'active', tasks: [] }],
    },
  }
  const teamRoster = {
    byId: { a: { id: 'a', name: 'Atlas', sessionId: 'a' }, b: { id: 'b', name: 'Nova', sessionId: 'b' } },
    roomsById: { r1: room },
    bots: [], exchangeTurns: {}, questions: {},
  }
  const actions = {
    beginVisit() {}, endVisit() {}, clearLive() {},
    toggleDetails() {},
    toggleApproval() {},
    toggleGoal() {},
    openWorker: (sid, worker) => openedWorkers.push({ sid, workerId: worker.id }),
    openGroupActivity: (rid, botId) => openedActivities.push({ rid, botId }),
  }
  const props = {
    sessionId: 'r1',
    useRoster: hook(teamRoster),
    useSessions: hook({ byId: {} }),
    useSessionStatus: hook(new Map()),
    useSession: hook({}),
    useActivity: hook({}),
    useMemoryNews: hook({}),
    useTurnClock: hook({}),
    useUi: hook({}),
    useLive: hook({}),
    useConnection: hook({ status: 'reconnecting' }),
    useWork: hook({
      bots: {},
      workers: { w1: { tool: 'bash' } },
      rooms: { r1: [{ botId: 'b', since: 300, tool: 'edit' }] },
      approvals: [{ id: 'ap1', botId: 'a', roomId: 'r1', tool: 'bash', answerable: true, at: 100 }],
    }),
    actions,
  }

  root = createRoot(document.getElementById('mount'))
  await act(async () => { root.render(h(RealHeaderPill, props)) })

  // Open +N more overflow tray (goal, workers, member-work are in overflow behind connection + approvals).
  const moreBtn = document.querySelector('button.bt-island-more')
  assert.ok(moreBtn, '+N more button renders when 5 pods are active')
  await act(async () => { moreBtn.click() })
  assert.equal(moreBtn.getAttribute('aria-expanded'), 'true', 'overflow tray opens on +N more click')

  // Untitled GoalBar must wrap detailLabel inside .bt-goal-title span (no bare text node in .bt-goal-label).
  const goalLabel = document.querySelector('.bt-goal-label')
  assert.ok(goalLabel, 'GoalBar renders .bt-goal-label')
  const bareTextNodes = Array.from(goalLabel.childNodes).filter(n => n.nodeType === win.Node.TEXT_NODE && n.textContent.trim().length > 0)
  assert.equal(bareTextNodes.length, 0, 'untitled GoalBar must not place bare text nodes directly inside inline-flex .bt-goal-label')
  const titleSpan = goalLabel.querySelector('.bt-goal-title')
  assert.ok(titleSpan && titleSpan.textContent.includes('Verify all release artifacts'), 'untitled GoalBar wraps detailLabel in .bt-goal-title for ellipsis truncation')

  // Click single-worker overflow pod -> opens worker and collapses overflow tray.
  const workerBar = document.querySelector('[data-pod-id="workers"] button[data-worker-island]')
  assert.ok(workerBar, 'single-worker overflow pod bar renders')
  await act(async () => { workerBar.click() })
  assert.deepEqual(openedWorkers, [{ sid: 'r1', workerId: 'w1' }])
  assert.equal(moreBtn.getAttribute('aria-expanded'), 'false', 'overflow tray collapses after single-worker pod click')

  // Re-open overflow tray and click single-action MemberWorkIslandPod bar -> opens group activity and collapses overflow tray.
  await act(async () => { moreBtn.click() })
  assert.equal(moreBtn.getAttribute('aria-expanded'), 'true')
  const memberWorkBar = document.querySelector('[data-pod-id="member-work"] button.bt-mw-island-bar')
  assert.ok(memberWorkBar, 'single-action member-work overflow pod bar renders')
  await act(async () => { memberWorkBar.click() })
  assert.deepEqual(openedActivities, [{ rid: 'r1', botId: 'b' }])
  assert.equal(moreBtn.getAttribute('aria-expanded'), 'false', 'overflow tray collapses after single-action member-work pod click')
})

test('DynamicIsland restores focus to +N more when a focused pod moves into hidden overflow and to .bt-pill when +N more unmounts', async (t) => {
  const islandBundle = await build({
    entryPoints: [fileURLToPath(new URL('../src/client/ui/island.js', import.meta.url))],
    bundle: true, format: 'cjs', platform: 'node', write: false,
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const dom = new JSDOM('<!doctype html><html><body><div id="mount"></div></body></html>', { url: 'http://localhost/' })
  const win = dom.window
  const { document } = win
  win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  win.Element.prototype.getAnimations = () => []
  win.Element.prototype.animate = () => ({ cancel() {}, finished: Promise.resolve(), onfinish: null })
  win.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  const globalKeys = ['window', 'document', 'navigator', 'Element', 'HTMLElement', 'SVGElement', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'MutationObserver', 'ResizeObserver', 'getComputedStyle', 'IS_REACT_ACT_ENVIRONMENT']
  const saved = new Map(globalKeys.map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]))
  for (const [k, value] of Object.entries({
    window: win, document, navigator: win.navigator, Element: win.Element, HTMLElement: win.HTMLElement,
    SVGElement: win.SVGElement, Node: win.Node, Event: win.Event, MouseEvent: win.MouseEvent,
    KeyboardEvent: win.KeyboardEvent, MutationObserver: win.MutationObserver, ResizeObserver: win.ResizeObserver,
    getComputedStyle: win.getComputedStyle.bind(win), IS_REACT_ACT_ENVIRONMENT: true,
  })) {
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
  runInNewContext(islandBundle.outputFiles[0].text, {
    module: localMod, exports: localMod.exports, window: win, document, navigator: win.navigator,
    Element: win.Element, HTMLElement: win.HTMLElement, SVGElement: win.SVGElement, Node: win.Node,
    MutationObserver: win.MutationObserver, ResizeObserver: win.ResizeObserver,
    getComputedStyle: win.getComputedStyle.bind(win),
    URL, URLSearchParams, setTimeout, clearTimeout, queueMicrotask, performance, Promise, console,
    require: (id) => {
      if (id === 'react') return React
      if (id === '@deepseek-ai/dsh-client-ui-primitives') return { useEscape: () => {} }
      throw new Error(`unexpected require: ${id}`)
    },
  })
  const { DynamicIsland } = localMod.exports
  const { createRoot } = await import('react-dom/client')
  root = createRoot(document.getElementById('mount'))

  const pillEl = h('button', { type: 'button', className: 'bt-pill' }, 'Room')
  const makePod = (id, label) => ({
    id,
    open: false,
    node: h('button', { type: 'button', className: 'bt-island-pod-bar', 'data-pod-btn': id }, label),
  })

  // 1. Two visible pods (goal, todo) — user focuses todo button.
  await act(async () => {
    root.render(h(DynamicIsland, {
      pill: pillEl,
      maxVisiblePods: 2,
      resetKey: 'room-1',
      pods: [makePod('goal', 'Goal'), makePod('todo', 'Todo')],
    }))
  })
  const todoBtn = document.querySelector('button[data-pod-btn="todo"]')
  assert.ok(todoBtn, 'todo button renders initially')
  await act(async () => { todoBtn.focus() })
  assert.equal(document.activeElement, todoBtn, 'todo button holds focus before overflow')

  // 2. Higher-priority approvals pod arrives -> todo moves to hidden overflow; focus must move to +N more.
  await act(async () => {
    root.render(h(DynamicIsland, {
      pill: pillEl,
      maxVisiblePods: 2,
      resetKey: 'room-1',
      pods: [makePod('approvals', 'Approvals'), makePod('goal', 'Goal'), makePod('todo', 'Todo')],
    }))
  })
  const moreBtn = document.querySelector('button.bt-island-more')
  assert.ok(moreBtn, '+N more button appears when 3rd pod arrives')
  assert.equal(document.querySelector('.bt-island-pod-item[data-pod-id="todo"]')?.hidden, true, 'todo pod is hidden in overflow')
  assert.equal(document.activeElement, moreBtn, 'focus moves to +N more instead of staying in hidden pod or dropping to body')

  // 3. Approvals resolves while focus is on +N more -> +N more unmounts; focus must restore to .bt-pill.
  await act(async () => {
    root.render(h(DynamicIsland, {
      pill: pillEl,
      maxVisiblePods: 2,
      resetKey: 'room-1',
      pods: [makePod('goal', 'Goal'), makePod('todo', 'Todo')],
    }))
  })
  assert.equal(document.querySelector('button.bt-island-more'), null, '+N more unmounts when overflow clears')
  assert.equal(document.activeElement, document.querySelector('button.bt-pill'), 'focus restores to .bt-pill when focused +N more unmounts')

  // 4. Pill-less island: when focused +N more unmounts, focus falls back to the first visible pod button.
  await act(async () => {
    root.render(h(DynamicIsland, {
      pill: null,
      maxVisiblePods: 2,
      resetKey: 'room-2',
      pods: [makePod('approvals', 'Approvals'), makePod('goal', 'Goal'), makePod('todo', 'Todo')],
    }))
  })
  const pillLessMore = document.querySelector('button.bt-island-more')
  assert.ok(pillLessMore)
  await act(async () => { pillLessMore.focus() })
  assert.equal(document.activeElement, pillLessMore)
  await act(async () => {
    root.render(h(DynamicIsland, {
      pill: null,
      maxVisiblePods: 2,
      resetKey: 'room-2',
      pods: [makePod('goal', 'Goal'), makePod('todo', 'Todo')],
    }))
  })
  assert.equal(document.activeElement, document.querySelector('button[data-pod-btn="goal"]'), 'pill-less island restores focus to first visible pod button when +N more unmounts')
})


