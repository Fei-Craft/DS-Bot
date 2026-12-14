// Regression tests for #1284 and #912:
//   - Plugin-mode TeamSidebar forwards third-party `sidebar.panellist`, `sidebar.entry`,
//     and `sidebar.footer.action` entries via DSH's `ctx.slots` contract
//   - DS Bot's own registrations (including pinned wrappers and dynamic fiber name) are excluded
//   - Each third-party entry is isolated behind an entry-identity-keyed ErrorBoundary
//   - `useObservableSelection` / `makeSourceHook` / `makeKeyedSourceHook` handle key switching,
//     `undefined -> source`, `(key, member)`, custom `equal`, and prototype `subscribe()` classes
//   - `useSlotLocale` mints fresh `t` wrappers per locale revision for `React.memo` consumers
//   - `resolveStoreInstance` supports both `StoreFactory` (`() => StoreHandle`) and `StoreHandle` + `inject(actions)`
//   - Per-entry `renderSlot` / `renderSlotChain` support declared `children` without leaking foreign kit props
//   - Real `sidebar.panel.icon` factory path renders without wasted double invocation
//   - `installFooterActionShadow` coalesces bursts, backs off & recovers (no permanent latch), and shadows `priority <= -100`
//   - Third-party `sidebarRightTabs` (`sidebar.right.pane.tab`) bridge into DS Bot's right-panel `+` menu
//     including `React.forwardRef` / `React.memo` icons and reject raw React elements
//   - Concurrent `TeamSidebar` remount cannot let a stale unmount or animation frame overwrite the active
//     holder's `chatRoom` or `.bt-pane` offset (#912), and `chatRoom.isLeftOwner(null) === false`
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const HARNESS = process.env.DSH_HARNESS ?? join(PLUGIN, 'dev', 'harness')
const harnessRequire = createRequire(join(HARNESS, 'package.json'))

const React = harnessRequire('react')
const ReactDOM = harnessRequire('react-dom')
const ReactDOMClient = harnessRequire('react-dom/client')
const { JSDOM } = harnessRequire('jsdom')
const { Context, Service } = harnessRequire('@deepseek-ai/cordis')

const h = React.createElement

// Bundle src/client modules in the same graph against the harness's React so real hooks,
// portals, ErrorBoundaries, forwardRef/memo symbols, and Cordis fibers all share one realm.
const { outputFiles } = await build({
  stdin: {
    contents: [
      "export * as plugin from './src/client/index.js'",
      "export { chatRoom } from './src/client/chat-room.js'",
      "export { TeamSidebar } from './src/client/sidebar.js'",
      "export { menuSideApps, listSideApps } from './src/client/side-apps.js'",
      "export { PanelMenu, sideAppMenuItems, isReactComponent } from './src/client/browser-menu.js'",
      "export { indexRoster } from './src/client/sources.js'",
      "export { PluginSidebarRows, PluginFooterActions, extractStandardSlotProps, makeSourceHook, makeKeyedSourceHook, resolveStoreInstance, installFooterActionShadow, entryIdentityKey } from './src/client/plugin-sidebar-slots.js'",
    ].join('\n'),
    resolveDir: PLUGIN,
    loader: 'js',
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

const BUNDLE_CODE = outputFiles[0].text

function makePrimitives() {
  const mk = name => ({ children, ...props }) => h('span', { 'data-prim': name, ...props }, children)
  return new Proxy({}, {
    get(_target, prop) {
      if (prop === 'Tooltip') return ({ children }) => children ?? null
      if (prop === 'Modal') return ({ open, children }) => (open ? h('div', { 'data-prim': 'Modal' }, children) : null)
      if (prop === 'Button') return ({ children, ...props }) => h('button', { type: 'button', ...props }, children)
      if (prop === 'FishLogo') return ({ size = 20 }) => h('span', { 'data-fish': size })
      if (prop === 'ConnectionIndicator') return () => null
      if (prop === 'MarkdownText') return ({ text }) => h('span', null, text ?? '')
      if (prop === 'RichText') return ({ children }) => h('span', null, children)
      return mk(String(prop))
    },
  })
}

function loadBundle() {
  const mod = { exports: {} }
  const primitives = makePrimitives()
  const req = (specifier) => {
    if (specifier === 'react') return React
    if (specifier === 'react-dom') return ReactDOM
    if (specifier === '@deepseek-ai/dsh-client-ui-primitives') return primitives
    throw new Error(`Unexpected external require: ${specifier}`)
  }
  const fn = new Function('module', 'exports', 'require', BUNDLE_CODE)
  fn(mod, mod.exports, req)
  return mod.exports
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
    set(next) {
      value = typeof next === 'function' ? next(value) : next
      for (const listener of Array.from(listeners)) listener()
    },
  }
}

// Class-based observable with prototype methods (no bound arrows): calling
// `source.subscribe` unbound throws because `this` is `undefined`.
class PrototypeObservable {
  constructor(initial) {
    this._value = initial
    this._listeners = new Set()
    this.subscribeCount = 0
    this.unsubscribeCount = 0
  }

  getSnapshot() {
    return this._value
  }

  subscribe(listener) {
    this.subscribeCount += 1
    this._listeners.add(listener)
    return () => {
      this.unsubscribeCount += 1
      this._listeners.delete(listener)
    }
  }

  set(next) {
    this._value = typeof next === 'function' ? next(this._value) : next
    for (const listener of Array.from(this._listeners)) listener()
  }
}

function makeSelectorHook(source) {
  return (selector = v => v) => React.useSyncExternalStore(
    listener => source.subscribe(listener),
    () => selector(source.getSnapshot()),
    () => selector(source.getSnapshot()),
  )
}

function sampleRosterPayload() {
  return {
    ready: true,
    revision: 1,
    modelsKey: 'm1',
    liveKey: 'l1',
    mainBotId: 'bot-main',
    mainBotIds: ['bot-main'],
    bots: [
      { id: 'bot-main', name: 'DeepSeek', role: 'Main Bot', sessionId: 'bot-main', createdAt: 1000, model: 'deepseek-chat', color: '#4d6bfe' },
      { id: 'bot-helper', name: 'Helper', role: 'Assistant', sessionId: 'bot-helper', createdAt: 2000, model: 'deepseek-chat', color: '#10b981' },
    ],
    rooms: [],
    agents: [],
    models: [{ ref: 'deepseek/deepseek-chat', providerName: 'DeepSeek', label: 'DeepSeek Chat' }],
    providers: [{ id: 'deepseek', name: 'DeepSeek', configured: true }],
    prefs: { theme: 'deepseek', motion: 'normal', layout: 'bubbles', effects: 'on' },
    sections: [],
    exchanges: [],
    exchangeTurns: {},
    works: {},
    questions: {},
    activity: {},
    work: { bots: {}, approvals: [] },
    computerLive: {},
    memoryNews: {},
    secrets: [],
    connectors: { mail: { accounts: [] }, connectors: [] },
    capabilityStatuses: {},
    browser: false,
  }
}

// Contract-faithful DSH SlotRegistry + LocaleRuntime matching `@deepseek-ai/dsh-client-ui-renderer`
// and `@deepseek-ai/dsh-client-locale`:
//   - tracks declared specs, priority ordering, cell-level shadowing winners (`entriesOfSlot`),
//     registrant stamps, per-slot version counters, `slots.inject`, and `registerFactory`
//   - `MockLocale.bind(ns)` caches ONE stable function per namespace just like real `LocaleRuntime`
async function createDshContractHost(t, { surfaceMode = 'bot', registerPanelIconFactory = true } = {}) {
  const dom = new JSDOM(
    '<!doctype html><html><head><title>DSH</title></head><body><div class="x_frame" data-sidebar-collapsed data-rightbar-collapsed><div class="x_sidebarCol"></div><div class="x_centerCol" data-bt-center><div class="bt-head"></div></div></div><div id="mount"></div></body></html>',
    { url: 'http://localhost:3000/' },
  )
  const win = dom.window
  win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })
  win.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  win.requestAnimationFrame = () => 0
  win.cancelAnimationFrame = () => {}
  if (surfaceMode === 'agent') win.localStorage.setItem('ds-bot:surface', 'agent')

  const savedGlobals = new Map()
  const patchGlobal = (name, value) => {
    savedGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
  }
  const fetchMock = async (url, init) => {
    let body = {}
    try { body = JSON.parse(init?.body ?? '{}') } catch {}
    const endpoint = typeof url === 'string' && url.includes('api/bot') ? (body.endpoint ?? '') : ''
    let value = {}
    if (endpoint === 'state') value = sampleRosterPayload()
    else if (endpoint === 'update-check') value = { available: false, phase: 'idle' }
    else if (endpoint === 'changes-check') value = false
    return { ok: true, status: 200, async json() { return { ok: true, value } }, async text() { return JSON.stringify({ ok: true, value }) } }
  }
  patchGlobal('window', win)
  patchGlobal('document', win.document)
  patchGlobal('Element', win.Element)
  patchGlobal('HTMLElement', win.HTMLElement)
  patchGlobal('Node', win.Node)
  patchGlobal('MutationObserver', win.MutationObserver)
  patchGlobal('ResizeObserver', win.ResizeObserver)
  patchGlobal('localStorage', win.localStorage)
  patchGlobal('sessionStorage', win.sessionStorage)
  patchGlobal('navigator', win.navigator)
  patchGlobal('getComputedStyle', win.getComputedStyle.bind(win))
  patchGlobal('requestAnimationFrame', win.requestAnimationFrame)
  patchGlobal('cancelAnimationFrame', win.cancelAnimationFrame)
  patchGlobal('CSS', { escape: value => String(value) })
  patchGlobal('fetch', fetchMock)
  patchGlobal('IS_REACT_ACT_ENVIRONMENT', true)

  const calls = {
    selectedPanels: [],
    openedSessions: [],
    openedRightTabs: [],
    toggledSidebar: 0,
  }

  const sessionsList = observable({
    ids: ['bot-main', 'bot-helper'],
    byId: {
      'bot-main': { id: 'bot-main', title: 'DeepSeek', retainedBy: { mainView: 1 }, updatedAt: 1000 },
      'bot-helper': { id: 'bot-helper', title: 'Helper', retainedBy: { mainView: 0 }, updatedAt: 900 },
    },
  })
  const sessionStatus = observable(new Map([
    ['bot-main', { running: false, pendingInteraction: undefined, completionUnread: false }],
    ['bot-helper', { running: false, pendingInteraction: undefined, completionUnread: false }],
  ]))
  const panelInfo = observable({ activePanelId: null })
  const localeState = observable({ active: 'en', revision: 1 })
  const localeDicts = new Map()
  const boundLocaleFns = new Map()

  const slotSpecs = new Map([
    ['sidebar.workspaces', { kind: 'single', scope: 'root' }],
    ['sidebar.brand.mark', { kind: 'single', scope: 'root' }],
    ['sidebar.brand.name', { kind: 'single', scope: 'root' }],
    ['sidebar.panellist', { kind: 'list', scope: 'root' }],
    ['sidebar.entry', { kind: 'list', scope: 'root' }],
    ['sidebar.footer.action', { kind: 'list', scope: 'root' }],
    ['sidebar.settings', { kind: 'single', scope: 'root' }],
    ['sidebar.toggle.badge', { kind: 'single', scope: 'root' }],
    ['main', { kind: 'keyed', scope: 'root' }],
    ['shell.overlay', { kind: 'list', scope: 'root' }],
    ['settings.models.sign-in', { kind: 'list', scope: 'root' }],
    ['conversation.session.header', { kind: 'single', scope: 'session' }],
    ['conversation.chat.text-interaction', { kind: 'keyed', scope: 'session' }],
    ['conversation.chat.node', { kind: 'keyed', scope: 'session' }],
    ['conversation.chat.turnTail', { kind: 'list', scope: 'session' }],
    ['conversation.chat.markdown.fence', { kind: 'hoc', scope: 'session' }],
    ['deliverables.file.actions', { kind: 'list', scope: 'session' }],
    ['conversation.user.text.node', { kind: 'keyed', scope: 'session' }],
    ['conversation.input.permission', { kind: 'single', scope: 'session' }],
    ['conversation.input.plan', { kind: 'single', scope: 'session' }],
    ['conversation.input.model', { kind: 'single', scope: 'session' }],
    ['conversation.composer.dock', { kind: 'list', scope: 'session' }],
    ['conversation.input.left', { kind: 'list', scope: 'session' }],
    ['conversation.input.right', { kind: 'list', scope: 'session' }],
    ['conversation.composer', { kind: 'chain', scope: 'session' }],
    ['conversation.input.dock', { kind: 'list', scope: 'session' }],
  ])
  const slotEntries = new Map()
  const slotVersions = new Map()
  const slotListeners = new Map()
  const slotWaits = new Set()
  const factories = new Map()

  const bumpSlot = (name) => {
    slotVersions.set(name, (slotVersions.get(name) ?? 0) + 1)
    for (const listener of Array.from(slotListeners.get(name) ?? [])) listener()
  }

  const activateWait = (wait) => {
    if (wait.stopped || wait.active || !slotSpecs.has(wait.name)) return
    wait.active = true
    const offs = []
    const res = wait.setup()
    if (typeof res === 'function') offs.push(res)
    else if (res && typeof res[Symbol.iterator] === 'function') {
      for (const off of res) if (typeof off === 'function') offs.push(off)
    }
    wait.off = () => {
      wait.active = false
      for (const off of offs.reverse()) off()
    }
  }

  class MockSlots extends Service {
    constructor(ctx) { super(ctx, 'slots') }
    spec(name) { return slotSpecs.get(name) }
    getVersion(name) { return slotVersions.get(name) ?? 0 }
    factory(name) { return factories.get(name) }
    registerFactory(options, component) {
      factories.set(options.name, { options, component })
      return () => {
        if (factories.get(options.name)?.component === component) factories.delete(options.name)
      }
    }
    entries(name) {
      const list = slotEntries.get(name) ?? []
      return [...list].sort((a, b) => (a.options.priority ?? 0) - (b.options.priority ?? 0))
    }
    entriesOfSlot(name) {
      const spec = slotSpecs.get(name)
      if (!spec) return []
      const sorted = this.entries(name)
      if (spec.kind === 'chain') return sorted
      const seen = new Set()
      const winners = []
      for (const entry of sorted) {
        const cell = spec.kind === 'keyed' ? entry.options.key : spec.kind === 'list' ? entry.options.id : undefined
        if (seen.has(cell)) continue
        seen.add(cell)
        winners.push(entry)
      }
      return winners
    }
    subscribe(name, listener) {
      let group = slotListeners.get(name)
      if (!group) slotListeners.set(name, group = new Set())
      group.add(listener)
      return () => { group.delete(listener) }
    }
    register(rawOptions, component) {
      const { name, children, inject, store, locale, registrant, select, ...rest } = rawOptions
      if (!slotSpecs.has(name)) throw new Error(`undeclared slot: ${name}`)
      const entry = {
        component,
        options: {
          key: rest.key,
          id: rest.id,
          order: rest.order,
          label: rest.label,
          priority: rest.priority,
        },
        inject,
        store,
        locale,
        children,
        select,
        registrant: registrant ?? this.ctx?.fiber?.name,
      }
      let list = slotEntries.get(name)
      if (!list) slotEntries.set(name, list = [])
      list.push(entry)
      const declaredChildren = []
      if (children) {
        for (const [childName, childSpec] of Object.entries(children)) {
          if (!slotSpecs.has(childName)) {
            slotSpecs.set(childName, childSpec)
            declaredChildren.push(childName)
          }
        }
      }
      for (const wait of Array.from(slotWaits)) activateWait(wait)
      bumpSlot(name)
      let disposed = false
      return () => {
        if (disposed) return
        disposed = true
        const arr = slotEntries.get(name)
        if (arr) {
          const idx = arr.indexOf(entry)
          if (idx >= 0) arr.splice(idx, 1)
        }
        for (const childName of declaredChildren) slotSpecs.delete(childName)
        bumpSlot(name)
      }
    }
    inject(name, setup) {
      const wait = { name, setup, active: false, stopped: false, off: null }
      slotWaits.add(wait)
      activateWait(wait)
      return () => {
        wait.stopped = true
        wait.off?.()
        slotWaits.delete(wait)
      }
    }
  }

  class MockSessions extends Service {
    constructor(ctx) { super(ctx, 'sessions'); this.list = sessionsList }
    binding(id) { return { id, ctx: this.ctx, session: { getSnapshot: () => ({ id, running: false }) } } }
    refresh() { return Promise.resolve() }
    refreshProjections() { return Promise.resolve() }
  }
  class MockUiWorkspace extends Service {
    constructor(ctx) { super(ctx, 'uiWorkspace') }
    openSession(id) {
      calls.openedSessions.push(id)
      panelInfo.set({ activePanelId: null })
      sessionsList.set((prev) => {
        const byId = {}
        for (const [k, v] of Object.entries(prev.byId)) {
          byId[k] = { ...v, retainedBy: { mainView: k === id ? 1 : 0 } }
        }
        return { ...prev, byId }
      })
    }
  }
  class MockUiConversation extends Service {
    constructor(ctx) { super(ctx, 'uiConversation') }
    binding() { return { target: () => observable({ timeline: { turns: [] }, nodes: { turnDataSource: () => observable(null) } }), openTurn: observable(null) } }
  }
  class MockUiSession extends Service {
    constructor(ctx) { super(ctx, 'uiSession'); this.sessionStatus = sessionStatus }
  }
  class MockTheme extends Service {
    constructor(ctx) { super(ctx, 'theme') }
    overrideTokens() { return () => {} }
  }
  class MockLayout extends Service {
    constructor(ctx) { super(ctx, 'layout'); this.panelInfo = panelInfo }
    selectPanel(id) {
      calls.selectedPanels.push(id)
      panelInfo.set({ activePanelId: id ?? null })
    }
    toggleSidebar() { calls.toggledSidebar += 1 }
  }
  // Faithful to real `LocaleRuntime`: `bind(ns)` caches a single function reference per namespace.
  class MockLocale extends Service {
    constructor(ctx) { super(ctx, 'locale') }
    getSnapshot() { return localeState.getSnapshot() }
    subscribe(listener) { return localeState.subscribe(listener) }
    setActive(active) {
      localeState.set(prev => ({ active, revision: prev.revision + 1 }))
    }
    register(ns, dicts) {
      localeDicts.set(ns, dicts)
      localeState.set(prev => ({ ...prev, revision: prev.revision + 1 }))
      return () => { localeDicts.delete(ns) }
    }
    bind(ns) {
      let fn = boundLocaleFns.get(ns)
      if (!fn) {
        fn = (key, params) => {
          const active = localeState.getSnapshot().active
          const template = localeDicts.get(ns)?.[active]?.[key] ?? localeDicts.get(ns)?.en?.[key] ?? key
          if (!params) return template
          return template.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
        }
        boundLocaleFns.set(ns, fn)
      }
      return fn
    }
  }

  const rightTabDefs = new Map([
    ['terminal', { id: 'terminal', kind: 'terminal', priority: 'builtin', title: () => 'Terminal', guide: [{ id: 'new', order: 20, title: () => 'Terminal' }] }],
    ['files', { id: 'files', kind: 'files', priority: 'builtin', title: () => 'Files', guide: [{ id: 'files', order: 10, title: () => 'Files' }] }],
    ['browser', { id: 'browser', kind: 'browser', priority: 'builtin', title: () => 'Browser' }],
  ])
  const rightTabListeners = new Set()
  class MockSidebarRight extends Service {
    constructor(ctx) {
      super(ctx, 'sidebarRight')
      this.mounted = observable('bot-main')
    }
    openTab(kind, options) { calls.openedRightTabs.push({ kind, options }) }
    isExpanded() { return false }
    toggleExpanded() {}
  }
  class MockSidebarRightTabs extends Service {
    constructor(ctx) { super(ctx, 'sidebarRightTabs') }
    get(kind) { return rightTabDefs.get(kind) }
    entries() { return [...rightTabDefs.values()] }
    guide() {
      const out = []
      for (const def of rightTabDefs.values()) {
        for (const box of def.guide ?? []) out.push({ ...box, providerId: def.id, kind: def.kind })
      }
      return out.sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    }
    register(def) {
      rightTabDefs.set(def.kind, def)
      for (const listener of Array.from(rightTabListeners)) listener()
      return () => {
        if (rightTabDefs.get(def.kind) === def) rightTabDefs.delete(def.kind)
        for (const listener of Array.from(rightTabListeners)) listener()
      }
    }
    subscribe(listener) {
      rightTabListeners.add(listener)
      return () => { rightTabListeners.delete(listener) }
    }
  }

  const root = new Context()
  for (const Provider of [
    MockSlots,
    MockSessions,
    MockUiWorkspace,
    MockUiConversation,
    MockUiSession,
    MockTheme,
    MockLayout,
    MockLocale,
    MockSidebarRight,
    MockSidebarRightTabs,
  ]) {
    await root.plugin(Provider)
  }

  // Register DSH's real `sidebar.panel.icon` factory (`PanelIcon.tsx` contract):
  // `({ id, size, active, renderSlot }) => renderSlot('sidebar.panellist', { size, active }, { only: id })`.
  if (registerPanelIconFactory) {
    root.slots.registerFactory(
      { name: 'sidebar.panel.icon', scope: 'root', children: { 'sidebar.panellist': { kind: 'list', scope: 'root' } } },
      function PanelIcon({ id, size, active, renderSlot }) {
        return h('span', { 'data-dsh-factory': 'sidebar.panel.icon', style: { display: 'contents' } },
          renderSlot('sidebar.panellist', { size, active }, { only: id }))
      },
    )
  }

  t.after(async () => {
    await root.stop?.()
    await root.dispose?.()
    for (const [name, desc] of savedGlobals) {
      if (desc === undefined) delete globalThis[name]
      else Object.defineProperty(globalThis, name, desc)
    }
    dom.window.close()
  })

  const factoryCalls = []
  const standardProps = {
    useSessions: makeSelectorHook(sessionsList),
    useSessionStatus: makeSelectorHook(sessionStatus),
    useSessionRetainInfo: (id, pick = v => v) => React.useSyncExternalStore(
      sessionsList.subscribe,
      () => pick(sessionsList.getSnapshot().byId[id]),
      () => pick(sessionsList.getSnapshot().byId[id]),
    ),
    usePanelInfo: makeSelectorHook(panelInfo),
    renderFactorySlot: (name, inputProps, options) => {
      factoryCalls.push({ name, inputProps })
      const factoryDef = root.slots.factory(name)
      if (!factoryDef) return options?.fallback ?? null
      const renderSlot = (slotKey, owner = {}, opts = {}) => {
        const winners = root.slots.entriesOfSlot(slotKey)
        const matching = opts.only === undefined ? winners : winners.filter(e => e.options?.id === opts.only)
        return matching.map((entry, idx) => h(entry.component, { key: `${slotKey}:${entry.options?.id ?? idx}`, ...owner }))
      }
      return h(factoryDef.component, { ...inputProps, renderSlot })
    },
  }

  return {
    root,
    dom,
    document: win.document,
    slots: root.slots,
    layout: root.layout,
    locale: root.locale,
    sidebarRight: root.sidebarRight,
    sidebarRightTabs: root.sidebarRightTabs,
    sessionsList,
    panelInfo,
    standardProps,
    factoryCalls,
    calls,
  }
}

function buildEntryProps(entry, standardProps) {
  const raw = typeof entry.inject === 'function' ? entry.inject() : {}
  const { hooks, ...rest } = raw ?? {}
  const boundHooks = {}
  for (const [name, source] of Object.entries(hooks ?? {})) {
    const propName = `use${name[0].toUpperCase()}${name.slice(1)}`
    boundHooks[propName] = typeof source === 'function' ? source : makeSelectorHook(source)
  }
  return { ...standardProps, ...rest, ...boundHooks, wide: true }
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const flushMicrotasks = () => Promise.resolve().then(() => Promise.resolve())

test('plugin mode renders third-party sidebar.panellist (via real sidebar.panel.icon factory), sidebar.entry, sidebar.footer.action with self-exclusion and ErrorBoundary isolation (#1284, #912)', async (t) => {
  const host = await createDshContractHost(t)
  const bundle = loadBundle()

  const usageStore = observable({ today: '$1.42' })
  let syncClicks = 0
  let customNavClicks = 0
  host.locale.register('opencode-usage', { en: { sync: 'Sync Usage' }, zh: { sync: '同步用量' } })

  // Register built-in DSH panels (must stay out of Bot list; DS Bot hosts them in footer/account menu)
  host.slots.register({ name: 'sidebar.panellist', id: 'plugins', order: 0, label: 'Plugins', registrant: '@deepseek-ai/dsh-client-ui-plugin-manager' }, () => h('span', null, 'P'))
  host.slots.register({ name: 'main', key: 'plugins', registrant: '@deepseek-ai/dsh-client-ui-plugin-manager' }, () => h('div', null, 'Plugins Main'))
  host.slots.register({ name: 'sidebar.panellist', id: 'schedules', order: 10, label: 'Scheduled Tasks', registrant: '@deepseek-ai/dsh-client-ui-schedule' }, () => h('span', null, 'S'))
  host.slots.register({ name: 'main', key: 'schedules', registrant: '@deepseek-ai/dsh-client-ui-schedule' }, () => h('div', null, 'Schedules Main'))

  // Register third-party sidebar.panellist WITH matching `main` panel (like dsh-media-desk)
  host.slots.register({
    name: 'sidebar.panellist',
    id: 'dsh-media-desk',
    order: 20,
    label: () => 'Media Desk',
    registrant: 'dsh-media-desk',
  }, ({ size, active }) => h('span', { 'data-media-icon': `${size}:${active}` }, 'MD'))
  host.slots.register({
    name: 'main',
    key: 'dsh-media-desk',
    registrant: 'dsh-media-desk',
  }, () => h('div', { 'data-media-main': '1' }, 'Media Desk View'))

  // Register third-party sidebar.panellist WITHOUT matching `main` panel (self-interactive row)
  host.slots.register({
    name: 'sidebar.panellist',
    id: 'dsh-quick-link',
    order: 25,
    registrant: 'dsh-quick-link',
  }, () => h('button', { type: 'button', 'data-quick-link': '1', onClick: () => { customNavClicks += 1 } }, 'Quick Link'))

  // Register third-party sidebar.entry
  host.slots.register({
    name: 'sidebar.entry',
    id: 'media-status',
    order: 5,
    registrant: 'dsh-media-desk',
  }, ({ wide }) => h('div', { 'data-plugin-entry-wide': String(wide) }, 'Drafts: 3'))

  // Register third-party sidebar.footer.action using inject hooks, locale `t`, and standard `useSessions`
  let footerMountCount = 0
  host.slots.register({
    name: 'sidebar.footer.action',
    id: 'opencode-usage',
    order: 10,
    locale: 'opencode-usage',
    registrant: 'opencode-usage',
    inject: () => ({
      hooks: { usage: usageStore },
      onSync: () => { syncClicks += 1 },
    }),
  }, function OpenCodeUsage({ wide, useUsage, useSessions, onSync, t: tr }) {
    React.useEffect(() => {
      footerMountCount += 1
      return () => { footerMountCount -= 1 }
    }, [])
    const today = useUsage(s => s.today)
    const count = useSessions(s => s.ids.length)
    return h('button', {
      type: 'button',
      'data-usage-chip': `${wide}:${today}:${count}`,
      onClick: onSync,
    }, `${tr('sync')} ${today}`)
  })

  // Register DS Bot self-entries (both hardcoded `ds-bot` and dynamic custom fiber name)
  let selfPanelRenders = 0
  host.slots.register({ name: 'sidebar.panellist', id: 'ds-bot-self-panel', registrant: 'ds-bot' }, () => {
    selfPanelRenders += 1
    return h('div', { 'data-dsbot-self-panel': '1' }, 'Self Panel')
  })
  host.slots.register({ name: 'sidebar.entry', id: 'ds-bot-self-entry', registrant: '@custom/ds-bot-fiber' }, () => {
    selfPanelRenders += 1
    return h('div', { 'data-dsbot-self-entry': '1' }, 'Self Entry')
  })

  // Register crashing third-party plugins on all three slots
  host.slots.register({
    name: 'sidebar.panellist',
    id: 'broken-panel',
    order: 30,
    label: 'Broken Panel',
    registrant: 'broken-plugin',
  }, () => { throw new Error('boom from sidebar.panellist') })
  host.slots.register({ name: 'main', key: 'broken-panel', registrant: 'broken-plugin' }, () => h('div', null, 'Broken'))
  host.slots.register({
    name: 'sidebar.entry',
    id: 'broken-entry',
    order: 30,
    registrant: 'broken-plugin',
  }, () => { throw new Error('boom from sidebar.entry') })
  host.slots.register({
    name: 'sidebar.footer.action',
    id: 'broken-footer',
    order: 30,
    registrant: 'broken-plugin',
  }, () => { throw new Error('boom from sidebar.footer.action') })

  const origError = console.error
  console.error = () => {}
  t.after(() => { console.error = origError })

  // Mount DS Bot under a custom fiber name to prove dynamic `ctx.fiber.name` registrant exclusion (P2-3)
  const fiber = await host.root.plugin({
    name: '@custom/ds-bot-fiber',
    inject: bundle.plugin.inject,
    apply: bundle.plugin.apply,
  })
  await delay(40)

  const sidebarEntry = host.slots.entriesOfSlot('sidebar.workspaces')[0]
  assert.ok(sidebarEntry, 'DS Bot should occupy sidebar.workspaces in Bot mode')

  // Verify pinned wrapper components (FooterAccount / BotReturn) are excluded by component identity too (P2-3)
  const botAccountEntry = host.slots.entries('sidebar.footer.action').find(e => e.options.id === 'bot-account')
  assert.ok(botAccountEntry, 'bot-account registered')
  const hiddenFooterWinner = host.slots.entriesOfSlot('sidebar.footer.action').find(e => e.options.id === 'opencode-usage')
  assert.ok(hiddenFooterWinner, 'opencode-usage cell exists')
  assert.equal(hiddenFooterWinner.registrant, '@custom/ds-bot-fiber', 'DS Bot shadows third-party footer cells in hidden SidebarRoot while in Bot mode')

  const mountNode = host.document.getElementById('mount')
  const reactRoot = ReactDOMClient.createRoot(mountNode)
  // Pass outer foreign kit props on `sidebar.workspaces` to verify `extractStandardSlotProps` strips them (P2-5)
  const props = buildEntryProps(sidebarEntry, {
    ...host.standardProps,
    renderSlot: () => { throw new Error('foreign outer renderSlot leaked') },
    renderSlotChain: () => { throw new Error('foreign outer renderSlotChain leaked') },
    SessionProvider: () => { throw new Error('foreign outer SessionProvider leaked') },
    t: () => 'LEAKED_OUTER_T',
    useStore: () => 'LEAKED_OUTER_STORE',
  })
  try {
    host.factoryCalls.length = 0
    await React.act(async () => {
      reactRoot.render(h(sidebarEntry.component, props))
    })

    const leftCol = host.document.querySelector('.bt-leftcol')
    assert.ok(leftCol, 'TeamSidebar portal must mount into document.body')

    // 1. Bot list itself is intact despite three throwing plugins
    assert.match(leftCol.textContent, /DeepSeek/, 'Main Bot remains rendered')
    assert.match(leftCol.textContent, /Helper/, 'Other Bots remain rendered')

    // 2. Built-in DSH panels (plugins, schedules) are not duplicated into the Bot list
    assert.equal(leftCol.querySelector('[data-plugin-panel="plugins"]'), null, 'built-in plugins panel stays in footer button')
    assert.equal(leftCol.querySelector('[data-plugin-panel="schedules"]'), null, 'built-in schedules panel stays in account menu')

    // 3. DS Bot's own self-entries (hardcoded + dynamic fiber name + pinned FooterAccount/BotReturn) are excluded
    assert.equal(selfPanelRenders, 0, 'DS Bot self-entries must never render inside plugin slots')
    assert.equal(leftCol.querySelector('[data-dsbot-self-panel]'), null)
    assert.equal(leftCol.querySelector('[data-dsbot-self-entry]'), null)
    assert.equal(leftCol.querySelectorAll('.bt-leftcol-foot .bt-account').length, 2, 'only AccountLauncher + PluginsButton, not duplicated FooterAccount')

    // 4. Third-party sidebar.panellist entry with `main` panel renders via REAL DSH `sidebar.panel.icon` factory
    //    AND invokes `renderFactorySlot` once per panel row (no wasted double call when `hasMain === true`, P2-4)
    const mediaBtn = leftCol.querySelector('[data-plugin-panel="dsh-media-desk"]')
    assert.ok(mediaBtn, 'third-party sidebar.panellist entry must render in TeamSidebar')
    assert.equal(mediaBtn.getAttribute('aria-label'), 'Media Desk')
    assert.ok(mediaBtn.querySelector('[data-dsh-factory="sidebar.panel.icon"]'), 'rendered via real sidebar.panel.icon factory, not fallback')
    assert.ok(mediaBtn.querySelector('[data-media-icon="16:false"]'), 'icon receives size=16 and active=false')
    const mediaFactoryCallsAfterMount = host.factoryCalls.filter(c => c.name === 'sidebar.panel.icon' && c.inputProps.id === 'dsh-media-desk')
    assert.ok(mediaFactoryCallsAfterMount.length >= 1)

    // Measure factory calls across a single click (activePanelId flip): exactly 1 call for dsh-media-desk (not 2!)
    host.factoryCalls.length = 0
    await React.act(async () => {
      mediaBtn.click()
    })
    assert.equal(
      host.factoryCalls.filter(c => c.name === 'sidebar.panel.icon' && c.inputProps.id === 'dsh-media-desk').length,
      1,
      'hasMain panel row invokes renderFactorySlot once per render without wasted unframed call (P2-4)',
    )
    assert.equal(host.calls.selectedPanels.at(-1), 'dsh-media-desk', 'clicking plugin panel row invokes ctx.layout.selectPanel')
    assert.equal(mediaBtn.getAttribute('aria-current'), 'page', 'active plugin panel row reflects aria-current=page')
    assert.ok(mediaBtn.querySelector('[data-media-icon="16:true"]'), 'icon updates to active=true')

    // Clicking the ALREADY-active Bot returns from the global panel to the conversation
    const mainBotBtn = leftCol.querySelector('[data-bot-id="bot-main"]')
    assert.ok(mainBotBtn)
    await React.act(async () => {
      mainBotBtn.click()
    })
    assert.equal(host.calls.selectedPanels.at(-1), null, 'clicking active Bot clears active global panel via selectPanel(null)')
    assert.equal(host.panelInfo.getSnapshot().activePanelId, null)

    // 5. Third-party sidebar.panellist WITHOUT `main` panel renders directly without nested button
    const quickLink = leftCol.querySelector('[data-quick-link="1"]')
    assert.ok(quickLink, 'unframed sidebar.panellist entry renders directly')
    assert.equal(quickLink.closest('[data-plugin-panel]'), null, 'no nested button frame when no main panel exists')
    await React.act(async () => { quickLink.click() })
    assert.equal(customNavClicks, 1)

    // 6. Third-party sidebar.entry renders with `wide` prop
    const entryEl = leftCol.querySelector('[data-plugin-entry-wide="true"]')
    assert.ok(entryEl, 'sidebar.entry renders inside .bt-list with wide=true')
    assert.match(entryEl.textContent, /Drafts: 3/)

    // 7. Third-party sidebar.footer.action renders inside .bt-leftcol-foot with hooks, locale, and standard props
    const usageBtn = leftCol.querySelector('.bt-leftcol-foot [data-usage-chip="true:$1.42:2"]')
    assert.ok(usageBtn, 'sidebar.footer.action renders inside .bt-leftcol-foot with wide=true, useUsage, and useSessions')
    assert.match(usageBtn.textContent, /Sync Usage \$1\.42/)
    assert.equal(footerMountCount, 1, 'footer action mounted exactly once')
    await React.act(async () => { usageBtn.click() })
    assert.equal(syncClicks, 1, 'footer action click handler works')

    // Reactive store update inside third-party footer action re-renders live
    await React.act(async () => { usageStore.set({ today: '$2.85' }) })
    assert.ok(leftCol.querySelector('.bt-leftcol-foot [data-usage-chip="true:$2.85:2"]'), 'reactive hook updates live')

    // 8. Rail mode switches wide=false cleanly for panellist, sidebar.entry, and footer actions
    await React.act(async () => { props.actions.setSidebarPref('rail') })
    assert.ok(leftCol.querySelector('[data-plugin-panel="dsh-media-desk"][title="Media Desk"]'), 'rail panel row carries tooltip title')
    assert.ok(leftCol.querySelector('[data-media-icon="18:false"]'), 'rail panel icon receives size=18')
    assert.ok(leftCol.querySelector('[data-plugin-entry-wide="false"]'), 'rail sidebar.entry receives wide=false')
    assert.ok(leftCol.querySelector('.bt-leftcol-foot-rail [data-usage-chip="false:$2.85:2"]'), 'rail footer action receives wide=false')
    await React.act(async () => { props.actions.setSidebarPref('open') })

    // 9. Late-arriving plugin renders live, and disposing removes it cleanly
    let disposeLate
    await React.act(async () => {
      disposeLate = host.slots.register({
        name: 'sidebar.footer.action',
        id: 'late-chip',
        order: 20,
        registrant: 'late-plugin',
      }, ({ wide }) => h('span', { 'data-late-chip': String(wide) }, 'Late'))
      await flushMicrotasks()
    })
    assert.ok(leftCol.querySelector('.bt-leftcol-foot [data-late-chip="true"]'), 'late plugin appears reactively')
    assert.equal(
      host.slots.entriesOfSlot('sidebar.footer.action').find(e => e.options.id === 'late-chip')?.registrant,
      '@custom/ds-bot-fiber',
      'late footer plugin is shadowed in DSH hidden sidebar',
    )
    await React.act(async () => {
      disposeLate()
      await flushMicrotasks()
    })
    assert.equal(leftCol.querySelector('[data-late-chip]'), null, 'disposed plugin disappears cleanly')

    // 10. Switch to Classic Agent mode: DS Bot withdraws shell slots & FooterShadow so DSH native
    // sidebar renders third-party entries ONCE with zero duplication.
    await React.act(async () => {
      props.actions.setSurface('agent')
      await flushMicrotasks()
    })
    assert.equal(host.slots.entriesOfSlot('sidebar.workspaces').length, 0, 'Agent mode withdraws DS Bot sidebar seat')
    const restoredFooterWinner = host.slots.entriesOfSlot('sidebar.footer.action').find(e => e.options.id === 'opencode-usage')
    assert.equal(restoredFooterWinner?.registrant, 'opencode-usage', 'Agent mode restores third-party footer action to native DSH SidebarRoot without shadows')
    assert.equal(host.slots.entries('sidebar.footer.action').filter(e => e.options.id === 'opencode-usage').length, 1, 'no stale FooterShadow left in Agent mode')

    // Switch back to Bot mode: shadows and sidebar seat re-establish cleanly
    await React.act(async () => {
      props.actions.setSurface('bot')
      await flushMicrotasks()
    })
    assert.equal(host.slots.entriesOfSlot('sidebar.footer.action').find(e => e.options.id === 'opencode-usage')?.registrant, '@custom/ds-bot-fiber')
  } finally {
    React.act(() => reactRoot.unmount())
    await fiber.dispose()
  }
})

test('P1-1: makeSourceHook and makeKeyedSourceHook handle key switching, undefined->source, (key, member), equal, and prototype subscribe()', async (t) => {
  const host = await createDshContractHost(t)
  const { makeSourceHook, makeKeyedSourceHook } = loadBundle()

  const protoA = new PrototypeObservable({ label: 'alpha', count: 1, meta: 'x' })
  const protoB = new PrototypeObservable({ label: 'beta', count: 2, meta: 'y' })
  const memberA = new PrototypeObservable('member-alpha')
  const memberB = new PrototypeObservable('member-beta')
  const sources = new Map([['a', protoA], ['b', protoB]])
  const members = new Map([['a:title', memberA], ['b:title', memberB]])

  const useDirect = makeSourceHook(protoA)
  const useKeyed = makeKeyedSourceHook((key, member) => (member === undefined ? sources.get(key) : members.get(`${key}:${member}`)))

  const pickSummary = s => (s ? { label: s.label } : { label: 'none' })
  const sameLabel = (left, right) => left.label === right.label
  let renders = 0
  let lastSummaryRef = null

  function Harness({ activeKey }) {
    renders += 1
    const directLabel = useDirect(s => s.label)
    const keyedSummary = useKeyed(activeKey, pickSummary, sameLabel)
    const keyedMember = useKeyed(activeKey, 'title')
    const selectorOnly = useKeyed(s => (s === undefined ? 'no-default' : String(s)))
    lastSummaryRef = keyedSummary
    return h('div', {
      'data-direct': directLabel,
      'data-keyed': keyedSummary.label,
      'data-member': String(keyedMember ?? 'absent'),
      'data-selonly': selectorOnly,
    })
  }

  const mountNode = host.document.getElementById('mount')
  const root = ReactDOMClient.createRoot(mountNode)
  try {
    // 1. Start with undefined key -> absentSource (would stick forever on absentSource before P1-1)
    await React.act(async () => { root.render(h(Harness, { activeKey: undefined })) })
    let el = mountNode.firstChild
    assert.equal(el.getAttribute('data-direct'), 'alpha', 'prototype subscribe() works on makeSourceHook')
    assert.equal(el.getAttribute('data-keyed'), 'none')
    assert.equal(el.getAttribute('data-member'), 'absent')
    assert.equal(el.getAttribute('data-selonly'), 'no-default')

    // 2. Switch undefined -> 'a'
    await React.act(async () => { root.render(h(Harness, { activeKey: 'a' })) })
    el = mountNode.firstChild
    assert.equal(el.getAttribute('data-keyed'), 'alpha', 'undefined -> keyA resolves sourceA live')
    assert.equal(el.getAttribute('data-member'), 'member-alpha', '(key, member) resolves member source')
    assert.ok(protoA.subscribeCount >= 2, 'subscribed to prototype observable via bound method')

    // 3. Unrelated field mutation with custom `equal` must NOT trigger re-render or drop reference stability
    const rendersBeforeNoise = renders
    const summaryBeforeNoise = lastSummaryRef
    await React.act(async () => { protoA.set({ label: 'alpha', count: 99, meta: 'z' }) })
    assert.equal(renders, rendersBeforeNoise, 'custom equal prevents unnecessary re-renders')
    assert.equal(lastSummaryRef, summaryBeforeNoise, 'selected reference stays stable when equal() holds')

    // 4. Switch 'a' -> 'b' (would stay permanently stuck on sourceA before P1-1!)
    await React.act(async () => { root.render(h(Harness, { activeKey: 'b' })) })
    el = mountNode.firstChild
    assert.equal(el.getAttribute('data-keyed'), 'beta', 'keyA -> keyB switches cleanly to sourceB')
    assert.equal(el.getAttribute('data-member'), 'member-beta', '(key, member) switches cleanly to memberB')

    // 5. Mutating sourceB triggers live re-render; mutating old sourceA no longer drives keyed value
    await React.act(async () => { protoB.set({ label: 'beta-v2', count: 3, meta: 'y' }) })
    await React.act(async () => { memberB.set('member-beta-v2') })
    el = mountNode.firstChild
    assert.equal(el.getAttribute('data-keyed'), 'beta-v2', 'reactive updates follow new sourceB')
    assert.equal(el.getAttribute('data-member'), 'member-beta-v2', 'reactive updates follow new memberB')

    // 6. Switch to missing key -> resolves to absentSource, then key becomes available (`undefined -> source`)
    await React.act(async () => { root.render(h(Harness, { activeKey: 'late' })) })
    assert.equal(mountNode.firstChild.getAttribute('data-keyed'), 'none')
    const protoLate = new PrototypeObservable({ label: 'late-arrived', count: 1, meta: 'ok' })
    sources.set('late', protoLate)
    await React.act(async () => { root.render(h(Harness, { activeKey: 'late', tick: 1 })) })
    assert.equal(mountNode.firstChild.getAttribute('data-keyed'), 'late-arrived', 'resolver returning undefined -> real source recovers cleanly')
  } finally {
    React.act(() => root.unmount())
  }
})

test('P1-2: useSlotLocale mints fresh `t` wrapper per locale revision so React.memo children re-render even with cached LocaleRuntime.bind()', async (t) => {
  const host = await createDshContractHost(t)
  const { PluginFooterActions } = loadBundle()

  host.locale.register('memo-plugin', {
    en: { greet: 'Hello {name}' },
    zh: { greet: '你好 {name}' },
  })
  // Sanity-check that our MockLocale truly mirrors real LocaleRuntime.bind() caching!
  assert.equal(host.locale.bind('memo-plugin'), host.locale.bind('memo-plugin'), 'MockLocale.bind caches one function per namespace like real LocaleRuntime')

  const seenRefs = []
  const MemoBadge = React.memo(function MemoBadge({ t: tr }) {
    seenRefs.push(tr)
    return h('span', { 'data-memo-t': '1' }, tr('greet', { name: 'Bot' }))
  })
  const FooterHost = ({ t: tr }) => h(MemoBadge, { t: tr })

  host.slots.register({
    name: 'sidebar.footer.action',
    id: 'memo-locale-test',
    locale: 'memo-plugin',
    registrant: 'memo-plugin',
  }, FooterHost)

  const mountNode = host.document.getElementById('mount')
  const root = ReactDOMClient.createRoot(mountNode)
  const getLocale = () => host.locale
  try {
    await React.act(async () => {
      root.render(h(PluginFooterActions, { slots: host.slots, getLocale, wide: true, standardProps: host.standardProps }))
    })
    assert.equal(mountNode.querySelector('[data-memo-t="1"]')?.textContent, 'Hello Bot')
    assert.equal(seenRefs.length, 1)

    // Unrelated parent re-render within same revision keeps `t` reference stable -> MemoBadge does NOT churn!
    await React.act(async () => {
      root.render(h(PluginFooterActions, { slots: host.slots, getLocale, wide: false, standardProps: host.standardProps }))
    })
    assert.equal(seenRefs.length, 1, 'same locale revision preserves t identity for React.memo')

    // Locale switch bumps revision -> mints fresh `t` wrapper -> MemoBadge re-renders with zh copy! (Would FAIL before P1-2!)
    await React.act(async () => {
      host.locale.setActive('zh')
    })
    assert.equal(mountNode.querySelector('[data-memo-t="1"]')?.textContent, '你好 Bot', 'React.memo child re-renders on locale switch')
    assert.equal(seenRefs.length, 2)
    assert.notEqual(seenRefs[0], seenRefs[1], 'new revision mints a distinct t wrapper identity')
  } finally {
    React.act(() => root.unmount())
  }
})

test('P1-3: same-id HMR re-registration and priority override remount fresh component state and reset ErrorBoundary via entry identity key', async (t) => {
  const host = await createDshContractHost(t)
  const { PluginFooterActions } = loadBundle()

  const origError = console.error
  console.error = () => {}
  t.after(() => { console.error = origError })

  // Shared component factory with local useState counter; if React reused the old instance
  // across same-id replacement (keyed by id string), stale count=5 would leak into Entry B!
  function CounterChip({ label }) {
    const [count, setCount] = React.useState(0)
    return h('button', {
      type: 'button',
      'data-hmr-chip': label,
      'data-count': String(count),
      onClick: () => setCount(c => c + 1),
    }, `${label}:${count}`)
  }

  let disposeA = host.slots.register({
    name: 'sidebar.footer.action',
    id: 'hmr-cell',
    priority: 10,
    registrant: 'plugin-a',
  }, () => h(CounterChip, { label: 'A' }))

  const mountNode = host.document.getElementById('mount')
  const root = ReactDOMClient.createRoot(mountNode)
  const getLocale = () => host.locale
  try {
    await React.act(async () => {
      root.render(h(PluginFooterActions, { slots: host.slots, getLocale, wide: true, standardProps: host.standardProps }))
    })
    let btn = mountNode.querySelector('[data-hmr-chip="A"]')
    assert.ok(btn)
    await React.act(async () => { btn.click(); btn.click() })
    assert.equal(mountNode.querySelector('[data-hmr-chip="A"]').getAttribute('data-count'), '2')

    // 1. Priority override on the SAME `id`: Entry B (priority 0) supersedes Entry A (priority 10).
    //    Entry B MUST start with fresh state count=0 (would leak count=2 before P1-3!).
    let disposeB
    await React.act(async () => {
      disposeB = host.slots.register({
        name: 'sidebar.footer.action',
        id: 'hmr-cell',
        priority: 0,
        registrant: 'plugin-b',
      }, () => h(CounterChip, { label: 'B' }))
    })
    btn = mountNode.querySelector('[data-hmr-chip="B"]')
    assert.ok(btn, 'higher-priority Entry B takes over cell')
    assert.equal(btn.getAttribute('data-count'), '0', 'priority override must NOT inherit stale useState from Entry A')

    // 2. Crash in Entry C overriding the same id, then HMR replace with healthy Entry D on the same id
    let disposeCrash
    await React.act(async () => {
      disposeCrash = host.slots.register({
        name: 'sidebar.footer.action',
        id: 'hmr-cell',
        priority: -5,
        registrant: 'plugin-crash',
      }, () => { throw new Error('hmr crash') })
    })
    assert.equal(mountNode.querySelector('[data-hmr-chip]'), null, 'crashing Entry C contained by ErrorBoundary')

    // HMR replace crashing Entry C with healthy Entry D (same id, same priority -5)
    let disposeD
    await React.act(async () => {
      disposeCrash()
      disposeD = host.slots.register({
        name: 'sidebar.footer.action',
        id: 'hmr-cell',
        priority: -5,
        registrant: 'plugin-d',
      }, () => h(CounterChip, { label: 'D' }))
    })
    btn = mountNode.querySelector('[data-hmr-chip="D"]')
    assert.ok(btn, 'healthy Entry D remounts with fresh ErrorBoundary after same-id HMR replacement')
    assert.equal(btn.getAttribute('data-count'), '0')

    disposeD()
    disposeB()
    disposeA()
  } finally {
    React.act(() => root.unmount())
  }
})

test('P1-4: resolveStoreInstance supports both exclusive StoreFactory (() => StoreHandle) and shared StoreHandle + inject(actions)', async (t) => {
  const host = await createDshContractHost(t)
  const { PluginFooterActions, resolveStoreInstance } = loadBundle()

  const createCounterHandle = (initial) => ({
    spec: { name: 'counter' },
    create() {
      const obs = new PrototypeObservable({ n: initial })
      return Object.assign(obs, {
        actions: {
          inc: () => obs.set(prev => ({ n: prev.n + 1 })),
        },
      })
    },
  })

  // 1. Exclusive StoreFactory (`typeof store === 'function'`): two entries using the SAME
  //    factory must each receive an isolated store instance (would return undefined before P1-4!)
  const exclusiveFactory = () => createCounterHandle(10)
  const entryF1 = { store: exclusiveFactory }
  const entryF2 = { store: exclusiveFactory }
  const inst1 = resolveStoreInstance(entryF1)
  const inst2 = resolveStoreInstance(entryF2)
  assert.ok(inst1 && inst2, 'StoreFactory resolves to store instances')
  assert.equal(resolveStoreInstance(entryF1), inst1, 'StoreFactory result is cached per entry')
  assert.notEqual(inst1, inst2, 'two entries using the same StoreFactory do not share state')

  // 2. Shared StoreHandle (`typeof store === 'object'`): two entries sharing the same handle share one instance
  const sharedHandle = createCounterHandle(100)
  const entryS1 = { store: sharedHandle }
  const entryS2 = { store: sharedHandle }
  assert.equal(resolveStoreInstance(entryS1), resolveStoreInstance(entryS2), 'shared StoreHandle reuses one instance')

  // 3. End-to-end inside PluginFooterActions: StoreFactory + inject(actions) + StoreHandle
  host.slots.register({
    name: 'sidebar.footer.action',
    id: 'factory-store-chip',
    order: 1,
    store: exclusiveFactory,
    inject: actions => ({ bumpTwice: () => { actions.inc(); actions.inc() } }),
    registrant: 'store-plugin',
  }, function FactoryChip({ useStore, bumpTwice }) {
    const n = useStore(s => s.n)
    return h('button', { type: 'button', 'data-factory-store': String(n), onClick: bumpTwice }, `F:${n}`)
  })

  host.slots.register({
    name: 'sidebar.footer.action',
    id: 'handle-store-chip',
    order: 2,
    store: sharedHandle,
    registrant: 'store-plugin',
  }, function HandleChip({ useStore, actions }) {
    const n = useStore(s => s.n)
    return h('button', { type: 'button', 'data-handle-store': String(n), onClick: actions.inc }, `H:${n}`)
  })

  const mountNode = host.document.getElementById('mount')
  const root = ReactDOMClient.createRoot(mountNode)
  try {
    await React.act(async () => {
      root.render(h(PluginFooterActions, { slots: host.slots, getLocale: () => host.locale, wide: true, standardProps: host.standardProps }))
    })
    const fBtn = mountNode.querySelector('[data-factory-store="10"]')
    const hBtn = mountNode.querySelector('[data-handle-store="100"]')
    assert.ok(fBtn, 'StoreFactory entry renders with useStore and inject(actions)')
    assert.ok(hBtn, 'StoreHandle entry renders with useStore and actions')

    await React.act(async () => { fBtn.click(); hBtn.click() })
    assert.ok(mountNode.querySelector('[data-factory-store="12"]'), 'inject(actions) drives StoreFactory store live')
    assert.ok(mountNode.querySelector('[data-handle-store="101"]'), 'StoreHandle actions drive store live')
  } finally {
    React.act(() => root.unmount())
  }
})

test('P2-1 & P2-5: per-entry renderSlot / renderSlotChain work for declared children and extractStandardSlotProps strips foreign kit props', async (t) => {
  const host = await createDshContractHost(t)
  const { PluginFooterActions, extractStandardSlotProps } = loadBundle()

  // 1. Direct unit check on extractStandardSlotProps
  const filtered = extractStandardSlotProps({
    useSessions: () => {},
    renderFactorySlot: () => {},
    wide: true,
    expandSidebar: () => {},
    useSectionScroller: () => {},
    children: null,
    actions: { own: true },
    renderSlot: () => 'outer',
    renderSlotChain: () => 'outer-chain',
    SessionProvider: () => 'outer-sp',
    t: () => 'outer-t',
    useStore: () => 'outer-store',
    useRoster: () => 'own-hook',
  }, new Set(['useRoster']))
  assert.deepEqual(Object.keys(filtered).sort(), ['renderFactorySlot', 'useSessions'], 'only root standard props survive extraction')

  // 2. Third-party footer entry declaring `children` (single + chain) gets scoped renderSlot + renderSlotChain
  host.slots.register({
    name: 'sidebar.footer.action',
    id: 'parent-with-children',
    order: 1,
    registrant: 'ext-children',
    children: {
      'ext.badge': { kind: 'single', scope: 'root', inline: true },
      'ext.route': { kind: 'chain', scope: 'root' },
    },
  }, function ParentWithChildren({ renderSlot, renderSlotChain, SessionProvider }) {
    return h('div', { 'data-has-sp': String(SessionProvider !== undefined) },
      renderSlot('ext.badge', { tag: 'v1' }, { fallback: h('span', null, 'fallback-badge') }),
      renderSlotChain('ext.route', { level: 3 }, { fallback: h('span', null, 'fallback-chain') }))
  })

  host.slots.register({
    name: 'ext.badge',
    registrant: 'ext-children',
  }, ({ tag }) => h('em', { 'data-child-badge': tag }, `Badge:${tag}`))

  host.slots.register({
    name: 'ext.route',
    priority: 1,
    select: owner => (owner.level > 5 ? 'high' : null),
    registrant: 'ext-children',
  }, ({ matched }) => h('span', { 'data-child-chain': matched }, matched))

  host.slots.register({
    name: 'ext.route',
    priority: 2,
    select: owner => (owner.level > 0 ? `L${owner.level}` : null),
    registrant: 'ext-children',
  }, ({ matched }) => h('span', { 'data-child-chain': matched }, matched))

  // Sibling entry WITHOUT `children` must NOT receive renderSlot / renderSlotChain
  let siblingSawRenderSlot = null
  host.slots.register({
    name: 'sidebar.footer.action',
    id: 'plain-sibling',
    order: 2,
    registrant: 'ext-plain',
  }, (props) => {
    siblingSawRenderSlot = props.renderSlot !== undefined || props.renderSlotChain !== undefined || props.t !== undefined || props.useStore !== undefined
    return h('span', { 'data-plain-sibling': '1' }, 'Plain')
  })

  const mountNode = host.document.getElementById('mount')
  const root = ReactDOMClient.createRoot(mountNode)
  try {
    await React.act(async () => {
      root.render(h(PluginFooterActions, { slots: host.slots, getLocale: () => host.locale, wide: true, standardProps: host.standardProps }))
    })
    const badgeEl = mountNode.querySelector('[data-slot="ext.badge"] [data-child-badge="v1"]')
    assert.ok(badgeEl, 'declared child single slot renders inside data-slot anchor')
    assert.equal(mountNode.querySelector('[data-slot="ext.badge"]').tagName, 'SPAN', 'inline:true uses span anchor')
    const chainEl = mountNode.querySelector('[data-slot="ext.route"] [data-child-chain="L3"]')
    assert.ok(chainEl, 'declared child chain slot elects matching entry with matched prop')
    assert.equal(mountNode.querySelector('[data-has-sp]')?.getAttribute('data-has-sp'), 'false', 'does not leak SessionProvider')
    assert.equal(siblingSawRenderSlot, false, 'sibling without children/locale/store receives no leaked kit props')
  } finally {
    React.act(() => root.unmount())
  }
})

test('P2-2: installFooterActionShadow coalesces bursts, backs off & recovers (no permanent latch), and shadows late priority <= -100 plugins', async (t) => {
  const host = await createDshContractHost(t)
  const { installFooterActionShadow } = loadBundle()

  let clock = 1000
  const warnings = []
  const scheduled = []
  const disposeShadow = installFooterActionShadow(host.slots, {
    ownIds: new Set(['bot-account', 'bot-return']),
    priority: -100,
    windowMs: 1000,
    maxRegistrations: 3,
    backoffMs: 100,
    maxBackoffMs: 1000,
    now: () => clock,
    scheduleTimer: (fn, ms) => {
      const handle = { fn, ms, canceled: false }
      scheduled.push(handle)
      return handle
    },
    cancelTimer: (handle) => { handle.canceled = true },
    warn: msg => warnings.push(msg),
  })
  t.after(() => disposeShadow())

  // 1. Burst of 5 distinct plugins registered synchronously (exceeds maxRegistrations=3 in 1000ms):
  //    microtask coalesces all 5 notifications into ONE sync pass, first 3 shadow immediately,
  //    remaining 2 schedule backoff instead of permanently tripping!
  const disposers = []
  for (let i = 1; i <= 5; i += 1) {
    disposers.push(host.slots.register({
      name: 'sidebar.footer.action',
      id: `burst-${i}`,
      priority: 0,
      registrant: `plugin-${i}`,
    }, () => null))
  }
  await flushMicrotasks()

  assert.equal(warnings.length, 1, 'warns once when burst exceeds maxRegistrations')
  assert.equal(scheduled.length, 1, 'schedules backoff recovery timer instead of permanent latch')
  const shadowedBeforeRecovery = [1, 2, 3, 4, 5].filter(
    i => host.slots.entriesOfSlot('sidebar.footer.action').find(e => e.options.id === `burst-${i}`)?.registrant !== `plugin-${i}`,
  )
  assert.equal(shadowedBeforeRecovery.length, 3, 'first 3 shadowed before backoff')

  // 2. Advance clock past backoff window and run recovery timer: remaining 2 MUST recover cleanly!
  clock += scheduled[0].ms
  scheduled[0].fn()
  await flushMicrotasks()

  for (let i = 1; i <= 5; i += 1) {
    const winner = host.slots.entriesOfSlot('sidebar.footer.action').find(e => e.options.id === `burst-${i}`)
    assert.notEqual(winner?.registrant, `plugin-${i}`, `burst-${i} must be shadowed after backoff recovery (no permanent latch)`)
  }

  // 3. Late high-priority plugin (`priority: -150` <= BOT_PRIORITY -100):
  //    shadow must take priority -151 (< -150) and win the cell cleanly!
  clock += 2000
  const disposeVip = host.slots.register({
    name: 'sidebar.footer.action',
    id: 'vip-footer',
    priority: -150,
    registrant: 'vip-plugin',
  }, () => null)
  await flushMicrotasks()

  const vipWinner = host.slots.entriesOfSlot('sidebar.footer.action').find(e => e.options.id === 'vip-footer')
  assert.ok(vipWinner, 'vip-footer cell exists')
  assert.notEqual(vipWinner.registrant, 'vip-plugin', 'late priority <= -100 plugin is shadowed')
  assert.ok((vipWinner.options.priority ?? 0) < -150, `shadow priority (${vipWinner.options.priority}) must beat -150`)

  // 4. Clean unwind on dispose restores all third-party cells and cancels any pending timers
  disposeShadow()
  assert.equal(
    host.slots.entriesOfSlot('sidebar.footer.action').find(e => e.options.id === 'vip-footer')?.registrant,
    'vip-plugin',
    'disposing shadow restores vip-footer cleanly',
  )
  disposeVip()
  for (const off of disposers) off()
})

test('plugin mode bridges third-party sidebarRightTabs including React.forwardRef/React.memo icons and cleans up in Classic mode (#1284, P2-5)', async (t) => {
  const host = await createDshContractHost(t)
  const bundle = loadBundle()

  const ForwardRefIcon = React.forwardRef(function ForwardRefIcon(props, ref) {
    return h('svg', { ref, 'data-forward-ref-icon': '1', ...props })
  })
  const MemoIcon = React.memo(function MemoIcon(props) {
    return h('svg', { 'data-memo-icon': '1', ...props })
  })
  const InvalidElementIcon = h('svg', { 'data-raw-element': '1' })

  assert.equal(bundle.isReactComponent(ForwardRefIcon), true, 'accepts React.forwardRef')
  assert.equal(bundle.isReactComponent(MemoIcon), true, 'accepts React.memo')
  assert.equal(bundle.isReactComponent(InvalidElementIcon), false, 'rejects raw React element (prevents h(element) crash)')

  const disposeContext = host.sidebarRightTabs.register({
    id: 'dsh-context',
    kind: 'context',
    title: () => 'Context',
    guide: [{ id: 'context', order: 30, icon: ForwardRefIcon, title: () => 'Context Insights' }],
  })
  const disposeMetrics = host.sidebarRightTabs.register({
    id: 'dsh-metrics',
    kind: 'metrics',
    title: () => 'Metrics',
    guide: [{ id: 'metrics', order: 35, icon: MemoIcon, title: () => 'Metrics' }],
  })
  const disposeBadIcon = host.sidebarRightTabs.register({
    id: 'dsh-bad-icon',
    kind: 'badicon',
    title: () => 'Bad Icon',
    guide: [{ id: 'badicon', order: 40, icon: InvalidElementIcon, title: () => 'Bad Icon' }],
  })
  // Extension page type without explicit `guide` entry (throwing title thunk -> falls back to kind)
  const disposeInspector = host.sidebarRightTabs.register({
    id: 'dsh-inspector',
    kind: 'inspector',
    title: () => { throw new Error('broken title thunk') },
  })
  // Resource-only viewer must NOT appear as an openTab page menu entry
  const disposePreview = host.sidebarRightTabs.register({
    id: 'dsh-preview',
    kind: 'custom-preview',
    priority: 'builtin',
    patterns: ['dsh-resource://custom-preview/**'],
    title: () => 'Preview',
  })
  t.after(() => { disposeContext(); disposeMetrics(); disposeBadIcon(); disposeInspector(); disposePreview() })

  const fiber = await host.root.plugin({
    name: 'ds-bot',
    inject: bundle.plugin.inject,
    apply: bundle.plugin.apply,
  })
  const mountNode = host.document.getElementById('mount')
  const menuRoot = ReactDOMClient.createRoot(mountNode)
  try {
    await delay(40)

    const bridged = bundle.menuSideApps().filter(app => app.id.startsWith('dsh-right:'))
    assert.deepEqual(
      bridged.map(app => app.id),
      ['dsh-right:context', 'dsh-right:metrics', 'dsh-right:badicon', 'dsh-right:inspector'],
      'only third-party right-sidebar page tabs are bridged',
    )
    assert.equal(bridged[0].icon, ForwardRefIcon, 'installRightTabBridge preserves React.forwardRef icon')
    assert.equal(bridged[1].icon, MemoIcon, 'installRightTabBridge preserves React.memo icon')
    assert.equal(bridged[2].icon, undefined, 'installRightTabBridge rejects raw React element')
    assert.equal(bridged[0].label(), 'Context Insights')
    assert.equal(bridged[3].label(), 'inspector', 'throwing title thunk falls back cleanly to kind')

    // Render PanelMenu with sideAppMenuItems to verify forwardRef + memo icons actually mount cleanly in DOM!
    const items = bundle.sideAppMenuItems(null, { closePanel() {}, reportError(err) { throw err } }, () => {})
    const contextItem = items.find(i => i.key === 'side-app:dsh-right:context')
    const metricsItem = items.find(i => i.key === 'side-app:dsh-right:metrics')
    assert.equal(contextItem.icon, ForwardRefIcon, 'sideAppMenuItems preserves React.forwardRef icon')
    assert.equal(metricsItem.icon, MemoIcon, 'sideAppMenuItems preserves React.memo icon')

    await React.act(async () => {
      menuRoot.render(h(bundle.PanelMenu, { items, 'aria-label': 'Add tab' }))
    })
    await React.act(async () => {
      mountNode.querySelector('button[aria-haspopup="menu"]').click()
    })
    assert.ok(mountNode.querySelector('[data-forward-ref-icon="1"]'), 'React.forwardRef icon mounts inside PanelMenu')
    assert.ok(mountNode.querySelector('[data-memo-icon="1"]'), 'React.memo icon mounts inside PanelMenu')

    let closedPanel = false
    bridged[0].onOpen({
      actions: {
        closePanel: () => { closedPanel = true },
        reportError: (err) => { throw err },
      },
    })
    assert.equal(closedPanel, true, 'opening a native DSH right tab closes DS Bot panel first')
    assert.deepEqual(host.calls.openedRightTabs, [{ kind: 'context', options: undefined }], 'opens third-party tab via ctx.sidebarRight.openTab')

    // Unregistering a tab removes it from the menu live
    disposeInspector()
    assert.deepEqual(
      bundle.menuSideApps().filter(app => app.id.startsWith('dsh-right:')).map(app => app.id),
      ['dsh-right:context', 'dsh-right:metrics', 'dsh-right:badicon'],
    )

    // Switching to Classic Agent mode disposes bridged right-sidebar menu items
    const sidebarEntry = host.slots.entriesOfSlot('sidebar.workspaces')[0]
    const { actions } = sidebarEntry.inject()
    actions.setSurface('agent')
    assert.deepEqual(bundle.menuSideApps().filter(app => app.id.startsWith('dsh-right:')), [], 'Agent mode cleans up right-tab bridge')
  } finally {
    React.act(() => menuRoot.unmount())
    await fiber.dispose()
  }
})

test('concurrent TeamSidebar remount guards chatRoom + .bt-pane ownership and chatRoom.isLeftOwner(null) === false (#912, P2-5)', async (t) => {
  const host = await createDshContractHost(t)
  const bundle = loadBundle()
  const { TeamSidebar, chatRoom } = bundle

  // P2-5: isLeftOwner(null/undefined) and releaseLeft(null) must be false even when leftOwner === null
  chatRoom.releaseLeft()
  assert.equal(chatRoom.isLeftOwner(null), false, 'isLeftOwner(null) must be false when leftOwner is null')
  assert.equal(chatRoom.isLeftOwner(undefined), false, 'isLeftOwner(undefined) must be false')
  assert.equal(chatRoom.releaseLeft(null), false, 'releaseLeft(null) must be false')

  const mount1 = host.document.createElement('div')
  const mount2 = host.document.createElement('div')
  const sharedPane = host.document.createElement('div')
  sharedPane.className = 'bt-pane'
  sharedPane.style.left = '280px'
  host.document.body.append(mount1, mount2, sharedPane)
  const rafCallbacks = new Map()
  let nextRafId = 1
  const fakeRaf = (cb) => {
    const id = nextRafId++
    rafCallbacks.set(id, cb)
    return id
  }
  const fakeCancelRaf = (id) => { rafCallbacks.delete(id) }
  host.dom.window.requestAnimationFrame = fakeRaf
  host.dom.window.cancelAnimationFrame = fakeCancelRaf
  globalThis.requestAnimationFrame = fakeRaf
  globalThis.cancelAnimationFrame = fakeCancelRaf
  const flushRaf = (ts) => {
    const pending = [...rafCallbacks.entries()]
    rafCallbacks.clear()
    for (const [, cb] of pending) cb(ts)
  }
  const root1 = ReactDOMClient.createRoot(mount1)
  const root2 = ReactDOMClient.createRoot(mount2)
  const roster = observable(bundle.indexRoster(sampleRosterPayload()))
  const ui = observable({ unread: {}, leftDrawer: false })
  const frame = observable({ viewport: 1280, sidebarWidth: 280, collapsedWidth: 0, collapsed: true })
  const pref1 = observable('rail')
  const pref2 = observable('open')
  const makeProps = (prefSource) => ({
    wide: prefSource.getSnapshot() === 'open',
    actions: { toggleSidebar() {}, toggleLeftHidden() {}, setLeftDrawer() {}, openSession() {} },
    useRoster: makeSelectorHook(roster),
    useUi: makeSelectorHook(ui),
    useRegistry: () => ({}),
    useSessions: host.standardProps.useSessions,
    useSessionStatus: host.standardProps.useSessionStatus,
    useSessionRetainInfo: host.standardProps.useSessionRetainInfo,
    useActivity: pick => pick({}),
    useWork: pick => pick({ waiting: {}, rooms: {}, approvals: [] }),
    useUpdate: () => ({}),
    useFrame: makeSelectorHook(frame),
    useSidebarPref: makeSelectorHook(prefSource),
  })

  const readMarginLeft = () => {
    for (const style of host.document.head.querySelectorAll('style')) {
      const rule = style.sheet?.cssRules?.[0]
      if (rule?.selectorText === '[data-bt-center]') return rule.style.marginLeft
    }
    return ''
  }
  const readLeftInset = () => host.document.documentElement.style.getPropertyValue('--bt-left-inset')

  try {
    // 1. Mount Instance #1 in rail mode (88px), then begin sliding it to hidden (queues rAF spring frame)
    await React.act(async () => {
      root1.render(h(TeamSidebar, makeProps(pref1)))
    })
    assert.equal(readMarginLeft(), '88px', 'instance #1 sets 88px rail margin')
    assert.equal(readLeftInset(), '88px', 'instance #1 sets 88px left inset')
    await React.act(async () => {
      pref1.set('hidden')
    })
    assert.ok(rafCallbacks.size > 0, 'instance #1 queued a spring animation frame while hiding')

    // 2. Mount Instance #2 in open mode (280px) BEFORE Instance #1's spring finishes or unmounts
    await React.act(async () => {
      root2.render(h(TeamSidebar, makeProps(pref2)))
    })
    assert.equal(readMarginLeft(), '280px', 'instance #2 takes ownership with 280px margin')
    assert.equal(readLeftInset(), '280px', 'instance #2 updates left inset to 280px')
    sharedPane.style.left = '280px'

    // 2b. Tick Instance #1's stale in-flight spring frames (moving + settle): must NOT touch shared .bt-pane left!
    const t0 = performance.now()
    await React.act(async () => {
      flushRaf(t0 + 16)
      flushRaf(t0 + 60)
      flushRaf(t0 + 2000)
    })
    assert.equal(sharedPane.style.left, '280px', 'superseded instance #1 spring frame must not clobber shared .bt-pane left (P2-5)')
    assert.equal(readMarginLeft(), '280px', 'superseded instance #1 spring frame must not clobber active margin-left')

    // 3. Unmount stale Instance #1 — must NOT wipe out Instance #2's 280px offset or shared .bt-pane left!
    await React.act(async () => {
      root1.unmount()
    })
    assert.equal(readMarginLeft(), '280px', 'stale instance #1 unmount must not clear active instance #2 margin-left')
    assert.equal(readLeftInset(), '280px', 'stale instance #1 unmount must not clear active instance #2 --bt-left-inset')
    assert.equal(sharedPane.style.left, '280px', 'stale instance #1 unmount must not alter shared .bt-pane left')

    // Stale token writes after ownership moved must also be ignored.
    const staleToken = {}
    chatRoom.setLeft(0, staleToken)
    chatRoom.setLeftInset(0, staleToken)
    chatRoom.releaseLeft(staleToken)
    assert.equal(readMarginLeft(), '280px', 'stale owner writes must not overwrite active holder')
    assert.equal(readLeftInset(), '280px', 'stale owner inset writes must not overwrite active holder')

    // 4. Active owner writing null does not relinquish ownership to stale tokens
    const activeToken = {}
    chatRoom.claimLeft(activeToken)
    chatRoom.setLeft(null, activeToken)
    chatRoom.setLeft(240, staleToken)
    assert.equal(readMarginLeft(), '', 'stale token cannot hijack ownership after active owner writes null')
    assert.equal(chatRoom.isLeftOwner(activeToken), true, 'active token keeps ownership until releaseLeft')
    chatRoom.releaseLeft(activeToken)
    assert.equal(chatRoom.isLeftOwner(null), false, 'isLeftOwner(null) remains false after releaseLeft')

    // 5. Re-mount Instance #2 cleanly and verify final unmount releases the offset.
    await React.act(async () => {
      root2.render(h(TeamSidebar, { ...makeProps(pref2), key: 'final' }))
    })
    assert.equal(readMarginLeft(), '280px')
    await React.act(async () => {
      root2.unmount()
    })
    assert.equal(readMarginLeft(), '', 'unmounting the active holder clears margin-left')
    assert.equal(readLeftInset(), '0px', 'unmounting the active holder resets --bt-left-inset to 0px')
  } finally {
    React.act(() => { root1.unmount(); root2.unmount() })
    chatRoom.setLeft(null)
    chatRoom.setLeftInset(0)
  }
})
