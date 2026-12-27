import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const appStubs = {
  'characters.js': 'export const maskOf = () => ""',
  'error-boundary.js': 'export const ChatErrorBoundary = ({ children }) => children; export const CardErrorBoundary = ({ children }) => children',
  'enter-key.js': 'export const sendsOnEnter = () => true; export const isImeComposing = () => false',
  'feedback.js': 'export const ErrorToast = () => null',
  'header.js': 'export const HeaderPill = () => null; export const ConnectionIslandPod = () => null',
  'todo-island.js': 'export const TodoIslandPod = () => null; export const hasActiveTodos = () => false',
  'classic-goal-island.js': 'export const ClassicGoalIslandPod = () => null',
  'island.js': 'export const DynamicIsland = () => null',
  'i18n.js': 'export const t = s => s; export const language = () => "en"',
  'icons.js': 'export const SidebarIcon = () => ({ type: "svg", props: { children: [] } }); export const DiffIcon = SidebarIcon, FileIcon = SidebarIcon, FolderIcon = SidebarIcon, TerminalIcon = SidebarIcon',
  'browser-pane.js': 'export const BotPanel = () => null',
  'inks.js': 'export const inkText = () => ""; export const paintCss = () => ""',
  'learning-card.js': 'export const PendingLearning = () => null',
  'mark.js': 'export const lookOf = () => ({ color: "blue", icon: "", image: "" })',
  'model-menu.js': 'export const DeepSeekSignIn = () => null',
  'motion.js': 'export const useLinger = (v) => [v, false]',
  'overlays.js': 'export const Overlays = (props) => ({ type: "overlays", props }); export const coversConversation = () => false',
  'overlays-shell.js': 'export const useOverlaysChunkFailed = () => false',
  'reload-recovery.js': 'export const ReloadConfirmHost = () => null',
  'reload-action.js': 'export const requestWindowReload = () => {}',
  'overlay-hooks.js': 'export const ESCAPE_PRIORITY = { DRAWER: 10 }; export const useEscape = () => {}; export const useCloseLayer = () => {}; export const closeTopCloseLayer = () => false; export const useInert = () => {}',
  'sidebar.js': 'export const BotReturn = () => null; export const YouAvatar = () => null; export const TeamSidebar = () => null',
  'styles.js': 'export const installStyles = () => {}',
  'style-install.js': 'export const installStyles = () => {}',
  'text.js': 'export const MENTION_ORIGIN = "https://bot.mention.invalid/"; export const currentPart = x => x?.sessionId ?? x?.id ?? ""',
  'themes.js': 'export const allThemes = () => ({ deepseek: {} }); export const effectsOf = () => "full"; export const flatWidthOf = () => 100; export const layoutOf = () => "bubbles"; export const themeCss = () => ""; export const themesOf = () => ({}); export const widthOf = () => 100',
  'appearance.js': 'export const appearanceCss = () => ""; export const backgroundShown = () => false; export const effectiveBackground = () => undefined; export const onSafeAppearance = () => () => {}; export const pictureUrl = () => ""; export const safeAppearance = () => false; export const setPinnedPicture = () => {}; export const watchSafeAppearance = () => () => {}',
  'computer.js': 'export const ComputerIndicator = () => null',
  'api.js': 'export const call = async () => ({})',
  'shared-appearance.js': 'export const readAppearance = () => ({})',
  'mode.js': 'export const paintMode = () => {}',
  'chat.js': 'export const Chat = () => null',
  'classic-sidebar.js': 'export const AgentEmptyHero = () => null; export const ClassicHeader = () => null; export const ClassicSidebar = () => null',
  'engine-settings-bridge.js': 'export const useDshSettingsBridge = () => ({})',
  'locale.js': 'export const getAppLocale = () => ({ subscribe: () => () => {} })',
  'plugin-runtime.js': 'export const pluginRuntime = { provide: () => () => {} }; export const usePluginPage = () => {}',
  'right-panel.js': 'export const WorkspacePaneBody = () => null; export const buildWorkspaceTabs = () => []; export const buildWorkspacePluginMenuItems = () => []',
  'retryable-lazy.js': 'export const createChunkLoader = () => (...a) => globalThis.__loadTabs(...a); export const createRetryableLazy = () => () => null',
  'shortcuts.js': 'export const ShortcutsDialog = () => null; export const isMacPlatform = () => false; export const matchGlobalShortcut = () => null; export const resolveActiveModal = () => null; export const setLiveShortcutContext = () => {}',
  'shortcuts-dialog.js': 'export const ShortcutsDialog = () => null',
  'shortcuts-model.js': 'export const MOUSE_BACK_CODE = "MouseBack"; export const MOUSE_FORWARD_CODE = "MouseForward"; export const SHORTCUT_BY_ID = {}; export const dispatchShortcutMouseRecord = () => false; export const isCommandAvailable = () => false; export const isShortcutRecording = () => false; export const mouseButtonCodeOfEvent = () => ""; export const resolveMouseShortcutEvent = () => ({ id: null, matchedId: null, bound: false, binding: null }); export const shortcutsStore = { getSnapshot: () => ({}), subscribe: () => () => {} }; export const visibleClassicSessions = () => []; export const visibleSidebarTargets = () => []',
  'sidebar-slots.js': 'export const useSidebarPanel = () => undefined; export const SidebarFooterActions = () => null; export const SidebarMainPanel = () => null; export const SidebarSlotRows = () => null',
  'slots.js': 'export const RIGHT_PANE_TAB_SLOT = "rp"; export const SIDEBAR_SETTINGS_SLOT = "sidebar.settings"; export const ShellOverlayHost = () => null; export const slots = { register: () => () => {} }; export const useSlotEntries = () => globalThis.__slotEntries ?? []',
  'team.js': 'export const createTeam = () => globalThis.__testTeam',
  'window-title.js': 'export const conversationTitleOf = () => ""; export const useWindowTitle = () => {}',
}

const { outputFiles: appBundle } = await build({
  stdin: {
    contents: "export { App } from './ui/src/app.js'; export { createBotPanel } from './ui/src/lazy-client/browser-pane.js'; export * from './ui/src/right-panel-tabs.js'",
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'js',
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom'],
  plugins: [{
    name: 'app-tab-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /^\.\.?\/.+\.js$/ }, (args) => {
        if (args.path.endsWith('/app.js') || args.path.includes('lazy-client/browser-pane.js')) return null
        const base = args.path.split('/').pop()
        const key = args.path.includes('shared/appearance.js') ? 'shared-appearance.js' : base
        if (key in appStubs) return { path: key, namespace: 'app-tab-stub' }
        return null
      })
      bundler.onLoad({ filter: /.*/, namespace: 'app-tab-stub' }, args => ({ contents: appStubs[args.path], loader: 'js' }))
    },
  }],
})

function mountApp(loadTabs, { ui = {}, roster = null, slotEntries = [], selectTab = () => {} } = {}) {
  const slots = []
  let idx = 0
  let pendingEffects = []
  let pendingLayout = []
  const sameDeps = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
  class StubComponent {
    constructor(props) { this.props = props; this.state = {} }
  }
  const react = {
    Component: StubComponent,
    Fragment: Symbol('Fragment'),
    Suspense: Symbol('Suspense'),
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useState: (initial) => {
      const i = idx++
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial
      return [slots[i], (next) => {
        slots[i] = typeof next === 'function' ? next(slots[i]) : next
      }]
    },
    useRef: (initial) => {
      const i = idx++
      if (!(i in slots)) slots[i] = { current: initial }
      return slots[i]
    },
    useMemo: (make, deps) => {
      const i = idx++
      const cell = slots[i]
      if (!cell || !sameDeps(cell.deps, deps)) slots[i] = { value: make(), deps }
      return slots[i].value
    },
    useCallback: (fn, deps) => react.useMemo(() => fn, deps),
    useEffect: (fn, deps) => {
      const i = idx++
      const cell = slots[i] ?? (slots[i] = {})
      if (!cell.deps || !sameDeps(cell.deps, deps)) {
        pendingEffects.push(() => { cell.stop?.(); cell.stop = fn(); cell.deps = deps })
      }
    },
    useLayoutEffect: (fn, deps) => {
      const i = idx++
      const cell = slots[i] ?? (slots[i] = {})
      if (!cell.deps || !sameDeps(cell.deps, deps)) {
        pendingLayout.push(() => { cell.stop?.(); cell.stop = fn(); cell.deps = deps })
      }
    },
  }
  const noop = new Proxy({ setRightPanelTab: selectTab }, { get: (t, key) => (key in t ? t[key] : () => {}) })
  const team = {
    start: () => () => {},
    sessionHook: () => selector => selector({}),
    snapshots: {
      ui: () => ui,
      roster: () => roster ?? { bots: [], rooms: [], agents: [], byId: {}, roomsById: {} },
      sessions: () => ({ byId: {}, ids: [] }),
      status: () => new Map(),
      shown: () => 'b1',
      surface: () => ({ mode: 'bot' }),
    },
    hooks: {
      useLayout: selector => selector({ pref: 'open', width: 280 }),
      useFrame: selector => selector({ viewport: 900, sidebarWidth: 280, collapsedWidth: 0 }),
      useSidebarPref: selector => selector('open'),
      useSurface: selector => selector({ mode: 'bot' }),
      useShown: selector => selector('b1'),
      useUi: selector => selector(ui),
      useRoster: selector => selector(roster ?? { ready: true, readOnly: false, browser: false, bots: [], rooms: [], agents: [], byId: {}, roomsById: {} }),
      useRegistry: selector => selector(0),
      useSessions: selector => selector({ byId: {}, ids: [] }),
      useSessionStatus: selector => selector(new Map()),
      usePrefs: selector => selector({}),
      useConnection: selector => selector({ status: 'connected' }),
    },
    actions: noop,
  }
  const doc = {
    documentElement: { hasAttribute: () => false, dataset: {}, style: { setProperty() {} } },
    body: { dataset: {}, style: { setProperty() {}, removeProperty() {} } },
    activeElement: null,
    head: { append() {} },
    createElement: () => ({ textContent: '', remove() {} }),
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
  }
  doc.activeElement = doc.body
  const mod = { exports: {} }
  const sandbox = {
    module: mod,
    exports: mod.exports,
    require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: tree => tree } : {}),
    window: { innerWidth: 900, addEventListener() {}, removeEventListener() {} },
    document: doc,
    navigator: { platform: 'MacIntel', userAgent: 'Mac' },
    __testTeam: team,
    __loadTabs: () => { throw new Error('App must not load the workspace tabs independently') },
    __slotEntries: slotEntries,
  }
  runInNewContext(appBundle[0].text, sandbox)
  const { App, createBotPanel } = mod.exports
  const Panel = createBotPanel(loadTabs)
  const findAll = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (Array.isArray(node)) { for (const child of node) findAll(child, pred, out); return out }
    if (pred(node)) out.push(node)
    const children = node.props?.children
    if (children !== undefined) findAll(children, pred, out)
    return out
  }
  let rawWorkspace
  const render = () => {
    let tree
    for (let pass = 0; pass < 6; pass += 1) {
      idx = 0
      pendingEffects = []
      pendingLayout = []
      const appTree = App()
      rawWorkspace = workspaceOf(appTree)
      tree = Panel({ workspace: rawWorkspace, pane: { view: ui.view, collapseEmpty: ui.collapseEmptyTabs != null && ui.collapseEmptyTabs === ui.rightPanel?.tabs } })
      const layout = pendingLayout
      const effects = pendingEffects
      pendingLayout = []
      pendingEffects = []
      for (const fn of layout) fn()
      for (const fn of effects) fn()
      if (layout.length === 0 && effects.length === 0) break
    }
    return tree
  }
  const workspaceOf = tree => findAll(tree, node => node.props?.workspace !== undefined)[0]?.props?.workspace
  const remount = (workspace) => {
    slots.length = 0
    idx = 0
    return Panel({ workspace })
  }
  return { render, remount, workspaceOf, rawWorkspace: () => rawWorkspace, tabsModule: mod.exports }
}

const flush = () => new Promise(resolve => setImmediate(resolve))

test('pending workspace tab builders keep open tabs and replace the placeholders without falling back to Details', async () => {
  let resolveLoad
  const calls = []
  const ui = { details: 'b1', view: 'workspace', rightPanel: { tab: 'files', tabs: ['files'] } }
  const roster = { ready: true, readOnly: false, browser: false, bots: [{ id: 'b1', sessionId: 'b1' }], rooms: [], agents: [], byId: { b1: { id: 'b1', sessionId: 'b1' } }, roomsById: {} }
  const app = mountApp(attempt => { calls.push(attempt); return new Promise(resolve => { resolveLoad = resolve }) }, { ui, roster })
  let tree = app.render()
  assert.deepEqual(calls, [0])
  assert.equal(app.rawWorkspace().panel, ui.rightPanel, 'App passes the panel directly; the lazy panel owns the loading state')
  assert.equal(ui.view, 'workspace')
  let workspace = app.workspaceOf(tree)
  assert.equal(workspace.tabs.length, 1, 'pending module must still report an open workspace tab')
  assert.equal(workspace.tabs[0].id, 'files')
  assert.equal(workspace.tabs[0].label, 'Files')
  assert.equal(workspace.active, 'files')
  resolveLoad({ buildWorkspaceTabs: () => [{ id: 'files', label: 'REAL:files', closable: true }], buildWorkspacePluginMenuItems: () => [] })
  await flush()
  tree = app.render()
  workspace = app.workspaceOf(tree)
  assert.equal(workspace.tabs[0].label, 'REAL:files')
  const reopened = app.remount(app.rawWorkspace())
  assert.equal(app.workspaceOf(reopened).tabs[0].label, 'REAL:files')
  assert.deepEqual(calls, [0])
})

test('the shared panel accepts a missing workspace and an empty plugin list', () => {
  const app = mountApp(() => { throw new Error('no tabs requested') })
  assert.equal(app.remount(undefined).props.workspace, undefined)
  assert.equal(app.workspaceOf(app.remount({})).tabs.length, 0)
})

test('a failed workspace builder retries instead of treating the tab strip as empty', async () => {
  const calls = []
  const mod = { buildWorkspaceTabs: () => [{ id: 'terminal', label: 'REAL:terminal', closable: true }], buildWorkspacePluginMenuItems: () => [] }
  const loadTabs = (attempt) => {
    calls.push(attempt)
    if (attempt === 0) return Promise.reject(new Error('chunk 404'))
    return Promise.resolve(mod)
  }
  const ui = { details: 'b1', view: 'workspace', rightPanel: { tab: 'terminal', tabs: ['terminal'] } }
  const roster = { ready: true, readOnly: false, browser: false, bots: [{ id: 'b1', sessionId: 'b1' }], rooms: [], agents: [], byId: { b1: { id: 'b1', sessionId: 'b1' } }, roomsById: {} }
  const app = mountApp(loadTabs, { ui, roster })
  let tree = app.render()
  assert.equal(app.workspaceOf(tree).active, 'terminal')
  await flush()
  tree = app.render()
  await flush()
  tree = app.render()
  assert.deepEqual(calls, [0, 1])
  assert.equal(app.workspaceOf(tree).tabs[0].label, 'REAL:terminal')
})

test('an exhausted workspace builder preserves the placeholder tabs after all three attempts', async () => {
  const calls = []
  const ui = { details: 'b1', view: 'workspace', rightPanel: { tab: 'terminal', tabs: ['terminal'] } }
  const roster = { ready: true, readOnly: false, browser: false, bots: [{ id: 'b1', sessionId: 'b1' }], rooms: [], agents: [], byId: { b1: { id: 'b1', sessionId: 'b1' } }, roomsById: {} }
  const app = mountApp(attempt => { calls.push(attempt); return Promise.reject(new Error('chunk 404')) }, { ui, roster })
  let tree
  for (let i = 0; i < 4; i++) { tree = app.render(); await flush() }
  assert.deepEqual(calls, [0, 1, 2])
  assert.equal(app.workspaceOf(tree).tabs[0].label, 'Terminal')
  assert.equal(app.workspaceOf(tree).active, 'terminal')
  assert.equal(ui.view, 'workspace')
})

test('pending tabs derive preview and plugin labels for a subject-less Classic panel', () => {
  const never = () => new Promise(() => {})
  const ui = { details: null, view: 'workspace', rightPanel: { tab: 'plugin:notes', tabs: ['preview:1', 'plugin:notes'], previews: { 'preview:1': { path: 'a/b/notes.md' } } } }
  const slotEntries = [{ id: 'notes', meta: { label: 'Notes' } }]
  const app = mountApp(never, { ui, slotEntries })
  const workspace = app.workspaceOf(app.render())
  assert.deepEqual(Array.from(workspace.tabs, tab => tab.id), ['preview:1', 'plugin:notes'])
  assert.equal(workspace.tabs[0].label, 'notes.md')
  assert.equal(workspace.tabs[1].label, 'Notes')
  assert.equal(workspace.active, 'plugin:notes')
})

test('the lazy panel restores workspace tabs and skips a preview that no longer exists', async () => {
  let resolveLoad
  const selected = []
  const ui = { details: 'b1', view: 'workspace', rightPanel: { tabs: ['terminal', 'files', 'preview:gone'], tab: 'preview:gone' } }
  const roster = { ready: true, readOnly: false, browser: false, bots: [{ id: 'b1', sessionId: 'b1' }], rooms: [], agents: [], byId: { b1: { id: 'b1', sessionId: 'b1' } }, roomsById: {} }
  const slotEntries = [{ id: 'tools', component: () => null }]
  const app = mountApp(() => new Promise(resolve => { resolveLoad = resolve }), { ui, roster, slotEntries, selectTab: id => selected.push(id) })
  app.render()
  resolveLoad(app.tabsModule)
  await flush()
  let workspace = app.workspaceOf(app.render())
  assert.deepEqual(Array.from(workspace.tabs, tab => tab.id), ['terminal', 'files'])
  assert.equal(workspace.active, 'files')
  ui.rightPanel = { ...ui.rightPanel, tab: 'terminal' }
  workspace = app.workspaceOf(app.render())
  assert.equal(workspace.active, 'terminal')
  workspace.menuItems[0].onPick()
  assert.deepEqual(selected, ['plugin:tools'])
})

const builders = label => ({
  buildWorkspaceTabs: () => [{ id: 'files', label }],
  buildWorkspacePluginMenuItems: () => [],
})

test('a fresh demand gets new import URLs after a bounded retry burst', async () => {
  const calls = []
  const panel = { tabs: ['files'], tab: 'files' }
  const ui = { view: 'workspace', rightPanel: panel }
  const app = mountApp(async attempt => {
    calls.push(attempt)
    if (attempt < 3) throw new Error('offline')
    return builders('recovered')
  }, { ui })
  for (let i = 0; i < 4; i++) { app.render(); await flush() }
  assert.deepEqual(calls, [0, 1, 2])
  ui.rightPanel = null
  app.render()
  ui.rightPanel = panel
  app.render()
  await flush()
  assert.equal(app.workspaceOf(app.render()).tabs[0].label, 'recovered')
  assert.deepEqual(calls, [0, 1, 2, 3])
})

test('late completion of a discarded request cannot replace the builders on remount', async () => {
  const requests = []
  const panel = { tabs: ['files'], tab: 'files' }
  const ui = { view: 'workspace', rightPanel: panel }
  const app = mountApp(() => new Promise(resolve => requests.push(resolve)), { ui })
  app.render()
  ui.rightPanel = null
  app.render()
  ui.rightPanel = panel
  app.render()
  requests[1](builders('current'))
  await flush()
  assert.equal(app.workspaceOf(app.render()).tabs[0].label, 'current')
  requests[0](builders('obsolete'))
  await flush()
  assert.equal(app.workspaceOf(app.remount(app.rawWorkspace())).tabs[0].label, 'current')
})

test('an exhausted temporary restore keeps placeholders when a built-in tab will survive', async () => {
  for (const tab of ['files', 'terminal', 'changes']) {
    const tabs = [tab, 'plugin:gone']
    const ui = { details: 'b1', view: 'workspace', collapseEmptyTabs: tabs, rightPanel: { tab, tabs, changes: tab === 'changes' } }
    const app = mountApp(() => Promise.reject(new Error('chunk 404')), { ui })
    app.render()
    await flush()
    const workspace = app.workspaceOf(app.render())
    assert.deepEqual(Array.from(workspace.tabs, entry => entry.id), tabs)
    assert.equal(workspace.active, tab)
  }
})

test('an exhausted temporary restore with only stale tabs can collapse', async () => {
  const tabs = ['plugin:gone', 'preview:gone', 'changes']
  const ui = { details: 'b1', view: 'workspace', collapseEmptyTabs: tabs, rightPanel: { tab: tabs[0], tabs } }
  const app = mountApp(() => Promise.reject(new Error('chunk 404')), { ui })
  app.render()
  await flush()
  assert.equal(app.workspaceOf(app.render()).tabs.length, 0)
})
