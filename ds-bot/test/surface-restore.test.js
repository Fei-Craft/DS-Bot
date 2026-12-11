import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { bundleClient } from '../scripts/build-client.mjs'

const clientSource = await bundleClient()

const memoryStorage = (entries = {}) => {
  const map = new Map(Object.entries(entries))
  return {
    map,
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
    removeItem: (key) => { map.delete(key) },
    clear: () => { map.clear() },
  }
}

const createSource = (initial) => {
  let value = initial
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set(next) {
      const resolved = typeof next === 'function' ? next(value) : next
      if (resolved === value) return
      value = resolved
      for (const listener of Array.from(listeners)) listener()
    },
  }
}

const createStyleBag = () => {
  const props = new Map()
  return {
    getPropertyValue: key => props.get(key) ?? '',
    setProperty: (key, val) => { props.set(key, String(val)) },
    removeProperty: (key) => { props.delete(key) },
  }
}

const createFakeElement = (tagName) => {
  const attrs = new Map()
  const children = []
  const classes = new Set()
  const el = {
    nodeType: 1,
    tagName: String(tagName).toUpperCase(),
    parentNode: null,
    parentElement: null,
    children,
    childNodes: children,
    dataset: {},
    style: createStyleBag(),
    textContent: '',
    classList: {
      add: (...names) => { for (const n of names) classes.add(n) },
      remove: (...names) => { for (const n of names) classes.delete(n) },
      toggle: (name, force) => {
        const on = force === undefined ? !classes.has(name) : Boolean(force)
        if (on) classes.add(name)
        else classes.delete(name)
        return on
      },
      contains: name => classes.has(name),
    },
    setAttribute: (k, v) => { attrs.set(k, String(v)) },
    getAttribute: k => (attrs.has(k) ? attrs.get(k) : null),
    removeAttribute: (k) => { attrs.delete(k) },
    hasAttribute: k => attrs.has(k),
    appendChild: (child) => {
      if (child.parentNode && child.parentNode !== el) child.parentNode.removeChild(child)
      const idx = children.indexOf(child)
      if (idx !== -1) children.splice(idx, 1)
      children.push(child)
      child.parentNode = el
      child.parentElement = el
      return child
    },
    insertBefore: (child, ref) => {
      if (!ref) return el.appendChild(child)
      if (child.parentNode && child.parentNode !== el) child.parentNode.removeChild(child)
      const existing = children.indexOf(child)
      if (existing !== -1) children.splice(existing, 1)
      const idx = children.indexOf(ref)
      if (idx === -1) children.push(child)
      else children.splice(idx, 0, child)
      child.parentNode = el
      child.parentElement = el
      return child
    },
    removeChild: (child) => {
      const idx = children.indexOf(child)
      if (idx !== -1) children.splice(idx, 1)
      child.parentNode = null
      child.parentElement = null
      return child
    },
    remove: () => { el.parentNode?.removeChild(el) },
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }),
  }
  return el
}

const createEventTarget = () => {
  const listeners = new Map()
  return {
    addEventListener: (type, fn) => {
      let set = listeners.get(type)
      if (!set) { set = new Set(); listeners.set(type, set) }
      set.add(fn)
    },
    removeEventListener: (type, fn) => {
      listeners.get(type)?.delete(fn)
    },
    dispatch: (type, event = {}) => {
      for (const fn of Array.from(listeners.get(type) ?? [])) fn(event)
    },
  }
}

const createPlatform = () => {
  const react = {
    Component: class {},
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    forwardRef: fn => fn,
    memo: fn => fn,
    createContext: initial => ({ value: initial, Provider: () => null }),
    useContext: ctx => ctx.value,
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: make => make(),
    useCallback: fn => fn,
    useRef: current => ({ current }),
    useId: () => 'id',
    useSyncExternalStore: (_sub, get) => get(),
  }
  const primitives = new Proxy({ MarkdownText: () => null }, {
    get: (target, key) => (key in target ? target[key] : () => null),
  })
  return {
    react,
    'react-dom': { createPortal: node => node, flushSync: fn => fn() },
    '@deepseek-ai/dsh-client-ui-primitives': primitives,
  }
}

const makeBaseRoster = () => ({
  revision: 1,
  modelsKey: 'm1',
  mainBotId: 'bot-main',
  mainBotIds: ['bot-main'],
  bots: [
    { id: 'bot-main', name: 'Main Bot', sessionId: 'bot-main-p1', parts: ['bot-main-p1'] },
    { id: 'bot-helper', name: 'Helper Bot', sessionId: 'bot-helper-p1', parts: ['bot-helper-p1'] },
  ],
  rooms: [
    { id: 'room-ops', name: 'Ops Group', sessionId: 'room-ops-p1', ownParts: ['room-ops-p1'], members: ['bot-main', 'bot-helper'] },
  ],
  agents: [
    { id: 'agent-1', name: 'Classic Agent', sessions: ['agent-s1'] },
  ],
  sections: [],
  prefs: {},
})

function mountPlugin({
  getHostState,
  localStorage = memoryStorage(),
  sessionStorage = memoryStorage(),
  initialSessions = ['bot-main-p1', 'bot-helper-p1', 'room-ops-p1', 'agent-s1', 'dsh-classic-1'],
  initialMainView = 'bot-main-p1',
}) {
  const winEvents = createEventTarget()
  const docEvents = createEventTarget()
  const head = createFakeElement('head')
  const body = createFakeElement('body')
  const documentElement = createFakeElement('html')
  documentElement.lang = 'en'
  const document = {
    hidden: false,
    title: '',
    head,
    body,
    documentElement,
    createElement: tag => createFakeElement(tag),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: docEvents.addEventListener,
    removeEventListener: docEvents.removeEventListener,
  }

  const timers = new Set()
  const intervals = new Set()
  const trackedSetTimeout = (fn, ms, ...args) => {
    const id = setTimeout(() => { timers.delete(id); fn(...args) }, ms)
    timers.add(id)
    return id
  }
  const trackedClearTimeout = (id) => { timers.delete(id); clearTimeout(id) }
  const trackedSetInterval = (fn, ms, ...args) => {
    const id = setInterval(fn, ms, ...args)
    intervals.add(id)
    return id
  }
  const trackedClearInterval = (id) => { intervals.delete(id); clearInterval(id) }

  let registration = null
  const window = {
    innerWidth: 1280,
    localStorage,
    sessionStorage,
    document,
    navigator: { platform: 'MacIntel', onLine: true, userAgent: '' },
    location: { href: 'http://localhost/', search: '', hash: '' },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    getComputedStyle: () => createStyleBag(),
    addEventListener: winEvents.addEventListener,
    removeEventListener: winEvents.removeEventListener,
    __ModuleLoader__: { load: (reg) => { registration = reg } },
  }

  const fetch = async (_url, init) => {
    const req = JSON.parse(init?.body ?? '{}')
    if (req.endpoint === 'state') {
      const value = structuredClone(getHostState())
      return { ok: true, status: 200, json: async () => ({ ok: true, value }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
  }

  const sandbox = {
    window,
    self: window,
    document,
    localStorage,
    sessionStorage,
    navigator: window.navigator,
    location: window.location,
    fetch,
    URL,
    URLSearchParams,
    AbortController,
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout,
    setInterval: trackedSetInterval,
    clearInterval: trackedClearInterval,
    queueMicrotask,
    Promise,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Symbol,
    Object,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    Date,
    Math,
    JSON,
    Error,
    TypeError,
    RangeError,
    Uint8Array,
    ArrayBuffer,
    DataView,
    console: { log() {}, info() {}, warn() {}, error() {} },
  }
  sandbox.globalThis = sandbox
  window.globalThis = sandbox

  runInNewContext(clientSource, sandbox)
  assert.ok(registration, 'client bundle should register plugin factory')
  const platform = createPlatform()
  const pluginExports = registration.factory((name) => {
    if (!(name in platform)) throw new Error(`unexpected platform module: ${name}`)
    return platform[name]
  })

  const buildById = (ids, activeId) => Object.fromEntries(ids.map((id, i) => [
    id,
    { id, updatedAt: 1000 + i, retainedBy: { mainView: id === activeId ? 1 : 0 } },
  ]))
  const knownIds = new Set(initialSessions)
  if (initialMainView !== undefined) knownIds.add(initialMainView)
  const sessionsList = createSource({ byId: buildById([...knownIds], initialMainView) })
  const opened = []
  const setMainView = (id) => {
    if (id !== undefined) knownIds.add(id)
    sessionsList.set({ byId: buildById([...knownIds], id) })
  }
  const addSession = (id) => {
    if (knownIds.has(id)) return
    knownIds.add(id)
    const active = Object.values(sessionsList.getSnapshot().byId).find(s => (s.retainedBy?.mainView ?? 0) > 0)?.id
    sessionsList.set({ byId: buildById([...knownIds], active) })
  }

  let activePanelId = null
  const slotsByName = new Map()
  let botReturnInject = null
  const cleanups = []

  const ctx = {
    effect: (fn) => {
      const off = fn()
      if (typeof off === 'function') cleanups.push(off)
    },
    get: () => undefined,
    inject: () => ({ dispose() {} }),
    on: () => () => {},
    theme: { overrideTokens: () => () => {} },
    layout: {
      toggleSidebar: () => {},
      selectPanel: (id) => { activePanelId = id },
      panelInfo: { getSnapshot: () => ({ activePanelId }) },
    },
    uiWorkspace: {
      openSession: (id) => {
        opened.push(id)
        setMainView(id)
      },
    },
    uiConversation: {
      binding: () => ({
        target: () => ({ getSnapshot: () => undefined, subscribe: () => () => {} }),
        openTurn: { getSnapshot: () => undefined, subscribe: () => () => {} },
      }),
      imageUrl: async () => null,
    },
    uiSession: {},
    sessions: {
      list: sessionsList,
      refresh: async () => {},
      refreshProjections: async () => {},
      binding: () => undefined,
    },
    slots: {
      inject: (_name, fn) => fn(),
      register: (options, component) => {
        const list = slotsByName.get(options.name) ?? []
        const entry = { options, component, inject: options.inject }
        list.push(entry)
        slotsByName.set(options.name, list)
        if (options.id === 'bot-return' && typeof options.inject === 'function') {
          botReturnInject = options.inject
        }
        return () => {
          const cur = slotsByName.get(options.name)
          if (!cur) return
          const idx = cur.indexOf(entry)
          if (idx !== -1) cur.splice(idx, 1)
        }
      },
      entries: name => slotsByName.get(name) ?? [],
      getVersion: () => 0,
      subscribe: () => () => {},
      spec: () => ({}),
    },
  }

  const dispose = () => {
    for (const off of [...cleanups].reverse()) {
      try { off() } catch {}
    }
    cleanups.length = 0
    for (const id of Array.from(timers)) trackedClearTimeout(id)
    for (const id of Array.from(intervals)) trackedClearInterval(id)
  }

  try {
    pluginExports.apply(ctx)
  } catch (error) {
    dispose()
    throw error
  }
  assert.ok(botReturnInject, 'plugin should register bot-return slot exposing face')
  const { actions, hooks } = botReturnInject()

  const waitForRoster = (predicate, timeoutMs = 2000) => new Promise((resolve, reject) => {
    const check = () => {
      const snap = hooks.roster.getSnapshot()
      if (snap.ready && predicate(snap)) {
        clearTimeout(timer)
        off()
        queueMicrotask(() => resolve(snap))
        return true
      }
      return false
    }
    const off = hooks.roster.subscribe(check)
    const timer = setTimeout(() => {
      off()
      reject(new Error('timed out waiting for roster update'))
    }, timeoutMs)
    check()
  })

  const refreshRoster = async (expectedRevision) => {
    docEvents.dispatch('visibilitychange')
    return waitForRoster(snap => snap.revision >= expectedRevision)
  }

  const currentMainView = () => Object.values(sessionsList.getSnapshot().byId).find(s => (s.retainedBy?.mainView ?? 0) > 0)?.id

  return {
    actions,
    hooks,
    opened,
    setMainView,
    addSession,
    currentMainView,
    waitForRoster,
    refreshRoster,
    localStorage,
    sessionStorage,
    dispose,
  }
}

test('switching from Classic Agent back to Bot mode restores the last active group or non-main Bot (#3686)', async () => {
  const hostState = makeBaseRoster()
  const app = mountPlugin({ getHostState: () => hostState })
  try {
    await app.waitForRoster(snap => snap.revision === 1)

    // Open a group chat, switch to Classic Agent mode, open an external DSH session, then return to Bot mode.
    app.actions.openSession('room-ops')
    assert.equal(app.currentMainView(), 'room-ops-p1')
    app.actions.setSurface('agent')
    app.setMainView('dsh-classic-1')
    app.opened.length = 0

    app.actions.setSurface('bot')
    assert.equal(app.currentMainView(), 'room-ops-p1', 'returning to Bot mode should restore the last active group chat, not jump to Main Bot')
    assert.deepEqual(app.opened, ['room-ops-p1'])

    // Open a non-main Bot, view a plain DSH Agent session in Bot mode (must not overwrite remembered Bot),
    // then switch to Classic Agent mode, open an external DSH session, and return to Bot mode.
    app.actions.openSession('bot-helper')
    assert.equal(app.currentMainView(), 'bot-helper-p1')
    app.actions.openAgentSession('agent-s1')
    assert.equal(app.currentMainView(), 'agent-s1')
    assert.equal(app.hooks.surface.getSnapshot().plain, true)
    app.actions.setSurface('agent')
    app.setMainView('dsh-classic-1')
    app.opened.length = 0

    app.actions.setSurface('bot')
    assert.equal(app.currentMainView(), 'bot-helper-p1', 'returning to Bot mode should restore the last active non-main Bot, not jump to Main Bot')
    assert.deepEqual(app.opened, ['bot-helper-p1'])

    // If mainView is already a valid team session when returning to Bot mode, do not trigger a redundant navigation.
    app.actions.setSurface('agent')
    app.opened.length = 0
    app.actions.setSurface('bot')
    assert.equal(app.currentMainView(), 'bot-helper-p1')
    assert.deepEqual(app.opened, [])
  } finally {
    app.dispose()
  }
})

test('deleted remembered group or Bot falls back safely to Main Bot on return to Bot mode (#3686)', async () => {
  const hostState = makeBaseRoster()
  const app = mountPlugin({ getHostState: () => hostState })
  try {
    await app.waitForRoster(snap => snap.revision === 1)

    // First verify the group chat is remembered across a Classic switch.
    app.actions.openSession('room-ops')
    app.actions.setSurface('agent')
    app.setMainView('dsh-classic-1')
    app.opened.length = 0
    app.actions.setSurface('bot')
    assert.equal(app.currentMainView(), 'room-ops-p1', 'group chat should be restored while it still exists')

    // Now leave for Classic, delete that group from the roster, and return to Bot mode.
    app.actions.setSurface('agent')
    app.setMainView('dsh-classic-1')
    hostState.rooms = []
    hostState.revision = 2
    await app.refreshRoster(2)
    app.opened.length = 0

    app.actions.setSurface('bot')
    assert.equal(app.currentMainView(), 'bot-main-p1', 'deleted remembered group should fall back to Main Bot')
    assert.deepEqual(app.opened, ['bot-main-p1'])
  } finally {
    app.dispose()
  }
})

test('reloading while in Classic Agent mode preserves per-window Bot session restoration (#3686)', async () => {
  const hostState = makeBaseRoster()
  const sharedLocalStorage = memoryStorage()
  const windowASession = memoryStorage()
  const windowBSession = memoryStorage()

  const firstLoad = mountPlugin({
    getHostState: () => hostState,
    localStorage: sharedLocalStorage,
    sessionStorage: windowASession,
  })
  try {
    await firstLoad.waitForRoster(snap => snap.revision === 1)
    firstLoad.actions.openSession('room-ops')
    assert.equal(firstLoad.currentMainView(), 'room-ops-p1')
    firstLoad.actions.setSurface('agent')
    firstLoad.setMainView('dsh-classic-1')
  } finally {
    firstLoad.dispose()
  }

  // Simulate reloading window A while still in Classic Agent mode on an external DSH session.
  const reloadedA = mountPlugin({
    getHostState: () => hostState,
    localStorage: sharedLocalStorage,
    sessionStorage: windowASession,
    initialMainView: 'dsh-classic-1',
  })
  try {
    await reloadedA.waitForRoster(snap => snap.revision === 1)
    assert.equal(reloadedA.hooks.surface.getSnapshot().mode, 'agent')
    reloadedA.opened.length = 0

    reloadedA.actions.setSurface('bot')
    assert.equal(reloadedA.currentMainView(), 'room-ops-p1', 'reloaded window A should still restore its remembered group chat')
    assert.deepEqual(reloadedA.opened, ['room-ops-p1'])
  } finally {
    reloadedA.dispose()
  }

  // A separate window B (fresh sessionStorage, same localStorage) must not inherit window A's Bot session.
  sharedLocalStorage.setItem('ds-bot:surface', 'agent')
  const windowB = mountPlugin({
    getHostState: () => hostState,
    localStorage: sharedLocalStorage,
    sessionStorage: windowBSession,
    initialMainView: 'dsh-classic-1',
  })
  try {
    await windowB.waitForRoster(snap => snap.revision === 1)
    windowB.opened.length = 0
    windowB.actions.setSurface('bot')
    assert.equal(windowB.currentMainView(), 'bot-main-p1', 'another window without its own saved session should fall back to Main Bot')
  } finally {
    windowB.dispose()
  }
})

test('rolling a remembered group or Bot to a new part while in Classic mode opens the latest part on return (#3686)', async () => {
  const hostState = makeBaseRoster()
  const app = mountPlugin({ getHostState: () => hostState })
  try {
    await app.waitForRoster(snap => snap.revision === 1)

    // Group chat rolls over to part 2 while the user is in Classic Agent mode.
    app.actions.openSession('room-ops')
    assert.equal(app.currentMainView(), 'room-ops-p1')
    app.actions.setSurface('agent')
    app.setMainView('dsh-classic-1')

    hostState.rooms = [
      { id: 'room-ops', name: 'Ops Group', sessionId: 'room-ops-p2', ownParts: ['room-ops-p1', 'room-ops-p2'], members: ['bot-main', 'bot-helper'] },
    ]
    hostState.revision = 2
    app.addSession('room-ops-p2')
    await app.refreshRoster(2)
    app.opened.length = 0

    app.actions.setSurface('bot')
    assert.equal(app.currentMainView(), 'room-ops-p2', 'returning to Bot mode after a group part rollover should open the group latest part')
    assert.deepEqual(app.opened, ['room-ops-p2'])

    // Non-main Bot rolls over to part 2 while the user is in Classic Agent mode.
    app.actions.openSession('bot-helper')
    assert.equal(app.currentMainView(), 'bot-helper-p1')
    app.actions.setSurface('agent')
    app.setMainView('dsh-classic-1')

    hostState.bots = [
      { id: 'bot-main', name: 'Main Bot', sessionId: 'bot-main-p1', parts: ['bot-main-p1'] },
      { id: 'bot-helper', name: 'Helper Bot', sessionId: 'bot-helper-p2', parts: ['bot-helper-p1', 'bot-helper-p2'] },
    ]
    hostState.revision = 3
    app.addSession('bot-helper-p2')
    await app.refreshRoster(3)
    app.opened.length = 0

    app.actions.setSurface('bot')
    assert.equal(app.currentMainView(), 'bot-helper-p2', 'returning to Bot mode after a Bot part rollover should open the Bot latest part')
    assert.deepEqual(app.opened, ['bot-helper-p2'])
  } finally {
    app.dispose()
  }
})

test('repeated streaming list and roster syncs on the same team conversation do not redundantly write sessionStorage (#3686)', async () => {
  const hostState = makeBaseRoster()
  const baseStorage = memoryStorage()
  let botSessionWrites = 0
  const countingSessionStorage = {
    getItem: key => baseStorage.getItem(key),
    setItem: (key, value) => {
      if (key === 'ds-bot:bot-session') botSessionWrites += 1
      baseStorage.setItem(key, value)
    },
    removeItem: key => baseStorage.removeItem(key),
    clear: () => baseStorage.clear(),
  }
  const app = mountPlugin({ getHostState: () => hostState, sessionStorage: countingSessionStorage })
  try {
    await app.waitForRoster(snap => snap.revision === 1)
    botSessionWrites = 0

    // Open a group chat once: should write ds-bot:bot-session exactly once.
    app.actions.openSession('room-ops')
    assert.equal(app.currentMainView(), 'room-ops-p1')
    assert.equal(botSessionWrites, 1)

    // Simulate repeated streaming updates on both sessions.list and roster while staying in the same group chat.
    app.setMainView('room-ops-p1')
    app.setMainView('room-ops-p1')
    hostState.revision = 2
    await app.refreshRoster(2)
    hostState.revision = 3
    await app.refreshRoster(3)
    assert.equal(botSessionWrites, 1, 'staying on the same canonical team conversation must not rewrite sessionStorage')

    // Switching to another Bot should write once more (total 2), and further streaming syncs stay at 2.
    app.actions.openSession('bot-helper')
    assert.equal(app.currentMainView(), 'bot-helper-p1')
    assert.equal(botSessionWrites, 2)
    app.setMainView('bot-helper-p1')
    hostState.revision = 4
    await app.refreshRoster(4)
    assert.equal(botSessionWrites, 2, 'subsequent syncs on the newly selected Bot must not rewrite sessionStorage')
  } finally {
    app.dispose()
  }
})
