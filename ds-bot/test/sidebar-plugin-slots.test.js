// Regression tests for #1284 and #912:
//   - Plugin-mode TeamSidebar forwards third-party `sidebar.panellist`, `sidebar.entry`,
//     and `sidebar.footer.action` entries via DSH's `ctx.slots` contract
//   - DS Bot's own registrations are excluded (no self-recursion or duplication)
//   - Each third-party entry is isolated behind an ErrorBoundary
//   - Clicking a panel row opens its `main` panel via `ctx.layout.selectPanel`, and
//     clicking the active Bot returns cleanly (`selectPanel(null)`)
//   - Third-party `sidebarRightTabs` (`sidebar.right.pane.tab`) are bridged into
//     DS Bot's right-panel `+` menu and open via `ctx.sidebarRight.openTab`
//   - Switching to Classic Agent mode disposes all Bot shadows cleanly (no duplicates)
//   - Concurrent `TeamSidebar` remount cannot let a stale unmount clear the new
//     holder's `chatRoom.setLeft` / `setLeftInset` offset (#912)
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

// Bundle src/client/index.js + chat-room.js + side-apps.js + sidebar.js in the same
// module graph against the harness's React so real hooks, portals, ErrorBoundaries,
// and Cordis fibers all share one realm.
const { outputFiles } = await build({
  stdin: {
    contents: [
      "export * as plugin from './src/client/index.js'",
      "export { chatRoom } from './src/client/chat-room.js'",
      "export { TeamSidebar } from './src/client/sidebar.js'",
      "export { menuSideApps, listSideApps } from './src/client/side-apps.js'",
      "export { indexRoster } from './src/client/sources.js'",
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

function makeSelectorHook(source) {
  return (selector = v => v) => React.useSyncExternalStore(
    source.subscribe,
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

// Contract-faithful DSH SlotRegistry matching `@deepseek-ai/dsh-client-ui-renderer`:
// tracks declared specs, priority ordering, cell-level shadowing winners (`entriesOfSlot`),
// registrant stamps, per-slot version counters, and `slots.inject`.
async function createDshContractHost(t, { surfaceMode = 'bot' } = {}) {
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
      const { name, children, inject, store, locale, registrant, ...rest } = rawOptions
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
  class MockLocale extends Service {
    constructor(ctx) { super(ctx, 'locale') }
    getSnapshot() { return localeState.getSnapshot() }
    subscribe(listener) { return localeState.subscribe(listener) }
    register(ns, dicts) {
      localeDicts.set(ns, dicts)
      localeState.set(prev => ({ ...prev, revision: prev.revision + 1 }))
      return () => { localeDicts.delete(ns) }
    }
    bind(ns) {
      return (key) => {
        const active = localeState.getSnapshot().active
        return localeDicts.get(ns)?.[active]?.[key] ?? localeDicts.get(ns)?.en?.[key] ?? key
      }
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

  t.after(async () => {
    await root.stop?.()
    await root.dispose?.()
    for (const [name, desc] of savedGlobals) {
      if (desc === undefined) delete globalThis[name]
      else Object.defineProperty(globalThis, name, desc)
    }
    dom.window.close()
  })

  const standardProps = {
    useSessions: makeSelectorHook(sessionsList),
    useSessionStatus: makeSelectorHook(sessionStatus),
    useSessionRetainInfo: (id, pick = v => v) => React.useSyncExternalStore(
      sessionsList.subscribe,
      () => pick(sessionsList.getSnapshot().byId[id]),
      () => pick(sessionsList.getSnapshot().byId[id]),
    ),
    usePanelInfo: makeSelectorHook(panelInfo),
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

test('plugin mode renders third-party sidebar.panellist, sidebar.entry, sidebar.footer.action with self-exclusion and ErrorBoundary isolation (#1284, #912)', async (t) => {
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

  // Register DS Bot self-entries to prove self-recursion/duplication is blocked
  let selfPanelRenders = 0
  host.slots.register({ name: 'sidebar.panellist', id: 'ds-bot-self-panel', registrant: 'ds-bot' }, () => {
    selfPanelRenders += 1
    return h('div', { 'data-dsbot-self-panel': '1' }, 'Self Panel')
  })
  host.slots.register({ name: 'sidebar.entry', id: 'ds-bot-self-entry', registrant: 'ds-bot' }, () => {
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

  const fiber = await host.root.plugin({
    name: 'ds-bot',
    inject: bundle.plugin.inject,
    apply: bundle.plugin.apply,
  })
  await delay(40)

  const sidebarEntry = host.slots.entriesOfSlot('sidebar.workspaces')[0]
  assert.ok(sidebarEntry, 'DS Bot should occupy sidebar.workspaces in Bot mode')

  // DSH's hidden SidebarRoot cell for third-party footer actions must be shadowed by DS Bot
  // so the plugin component is never double-mounted in both hidden _footArea and .bt-leftcol-foot.
  const hiddenFooterWinner = host.slots.entriesOfSlot('sidebar.footer.action').find(e => e.options.id === 'opencode-usage')
  assert.ok(hiddenFooterWinner, 'opencode-usage cell exists')
  assert.equal(hiddenFooterWinner.registrant, 'ds-bot', 'DS Bot shadows third-party footer cells in hidden SidebarRoot while in Bot mode')

  const mountNode = host.document.getElementById('mount')
  const reactRoot = ReactDOMClient.createRoot(mountNode)
  const factoryCalls = []
  const props = buildEntryProps(sidebarEntry, {
    ...host.standardProps,
    renderFactorySlot: (name, inputProps, options) => {
      factoryCalls.push({ name, inputProps })
      return options?.fallback ?? null
    },
  })
  try {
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

    // 3. DS Bot's own self-entries are excluded (no recursion/duplication)
    assert.equal(selfPanelRenders, 0, 'DS Bot self-entries must never render inside plugin slots')
    assert.equal(leftCol.querySelector('[data-dsbot-self-panel]'), null)
    assert.equal(leftCol.querySelector('[data-dsbot-self-entry]'), null)
    assert.equal(leftCol.querySelectorAll('.bt-leftcol-foot .bt-account').length, 2, 'only AccountLauncher + PluginsButton, not duplicated FooterAccount')

    // 4. Third-party sidebar.panellist entry with `main` panel renders via DSH factory contract and selects its panel on click
    assert.ok(factoryCalls.some(c => c.name === 'sidebar.panel.icon' && c.inputProps.id === 'dsh-media-desk' && c.inputProps.size === 16), 'uses DSH sidebar.panel.icon factory when present')
    const mediaBtn = leftCol.querySelector('[data-plugin-panel="dsh-media-desk"]')
    assert.ok(mediaBtn, 'third-party sidebar.panellist entry must render in TeamSidebar')
    assert.equal(mediaBtn.getAttribute('aria-label'), 'Media Desk')
    assert.ok(mediaBtn.querySelector('[data-media-icon="16:false"]'), 'icon receives size=16 and active=false')

    await React.act(async () => {
      mediaBtn.click()
    })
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
    })
    assert.ok(leftCol.querySelector('.bt-leftcol-foot [data-late-chip="true"]'), 'late plugin appears reactively')
    await React.act(async () => { disposeLate() })
    assert.equal(leftCol.querySelector('[data-late-chip]'), null, 'disposed plugin disappears cleanly')

    // 10. Switch to Classic Agent mode: DS Bot withdraws shell slots & FooterShadow so DSH native
    // sidebar renders third-party entries ONCE with zero duplication.
    await React.act(async () => {
      props.actions.setSurface('agent')
    })
    assert.equal(host.slots.entriesOfSlot('sidebar.workspaces').length, 0, 'Agent mode withdraws DS Bot sidebar seat')
    const restoredFooterWinner = host.slots.entriesOfSlot('sidebar.footer.action').find(e => e.options.id === 'opencode-usage')
    assert.equal(restoredFooterWinner?.registrant, 'opencode-usage', 'Agent mode restores third-party footer action to native DSH SidebarRoot without shadows')
    assert.equal(host.slots.entries('sidebar.footer.action').filter(e => e.options.id === 'opencode-usage').length, 1, 'no stale FooterShadow left in Agent mode')

    // Switch back to Bot mode: shadows and sidebar seat re-establish cleanly
    await React.act(async () => {
      props.actions.setSurface('bot')
    })
    assert.equal(host.slots.entriesOfSlot('sidebar.footer.action').find(e => e.options.id === 'opencode-usage')?.registrant, 'ds-bot')
  } finally {
    React.act(() => reactRoot.unmount())
    await fiber.dispose()
  }
})

test('plugin mode bridges third-party sidebarRightTabs (sidebar.right.pane.tab) into right-panel menu and cleans up in Classic mode (#1284)', async (t) => {
  const host = await createDshContractHost(t)
  const bundle = loadBundle()

  const disposeContext = host.sidebarRightTabs.register({
    id: 'dsh-context',
    kind: 'context',
    title: () => 'Context',
    guide: [{ id: 'context', order: 30, title: () => 'Context Insights' }],
  })
  // Extension page type without explicit `guide` entry (e.g. title thunk throws -> falls back to kind)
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
  t.after(() => { disposeContext(); disposeInspector(); disposePreview() })

  const fiber = await host.root.plugin({
    name: 'ds-bot',
    inject: bundle.plugin.inject,
    apply: bundle.plugin.apply,
  })
  try {
    await delay(40)

    const bridged = bundle.menuSideApps().filter(app => app.id.startsWith('dsh-right:'))
    assert.deepEqual(bridged.map(app => app.id), ['dsh-right:context', 'dsh-right:inspector'], 'only third-party right-sidebar page tabs are bridged')
    assert.equal(bridged[0].label(), 'Context Insights')
    assert.equal(bridged[1].label(), 'inspector', 'throwing title thunk falls back cleanly to kind')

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
    assert.deepEqual(bundle.menuSideApps().filter(app => app.id.startsWith('dsh-right:')).map(app => app.id), ['dsh-right:context'])

    // Switching to Classic Agent mode disposes bridged right-sidebar menu items
    const sidebarEntry = host.slots.entriesOfSlot('sidebar.workspaces')[0]
    const { actions } = sidebarEntry.inject()
    actions.setSurface('agent')
    assert.deepEqual(bundle.menuSideApps().filter(app => app.id.startsWith('dsh-right:')), [], 'Agent mode cleans up right-tab bridge')
  } finally {
    await fiber.dispose()
  }
})

test('concurrent TeamSidebar remount does not let stale unmount clear the new instance left offset (#912)', async (t) => {
  const host = await createDshContractHost(t)
  const bundle = loadBundle()
  const { TeamSidebar, chatRoom } = bundle

  const mount1 = host.document.createElement('div')
  const mount2 = host.document.createElement('div')
  host.document.body.append(mount1, mount2)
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
    // 1. Mount Instance #1 in rail mode (88px)
    await React.act(async () => {
      root1.render(h(TeamSidebar, makeProps(pref1)))
    })
    assert.equal(readMarginLeft(), '88px', 'instance #1 sets 88px rail margin')
    assert.equal(readLeftInset(), '88px', 'instance #1 sets 88px left inset')

    // 2. Mount Instance #2 in open mode (280px) BEFORE Instance #1 unmounts
    await React.act(async () => {
      root2.render(h(TeamSidebar, makeProps(pref2)))
    })
    assert.equal(readMarginLeft(), '280px', 'instance #2 takes ownership with 280px margin')
    assert.equal(readLeftInset(), '280px', 'instance #2 updates left inset to 280px')

    // 3. Unmount stale Instance #1 — must NOT wipe out Instance #2's 280px offset!
    await React.act(async () => {
      root1.unmount()
    })
    assert.equal(readMarginLeft(), '280px', 'stale instance #1 unmount must not clear active instance #2 margin-left')
    assert.equal(readLeftInset(), '280px', 'stale instance #1 unmount must not clear active instance #2 --bt-left-inset')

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
