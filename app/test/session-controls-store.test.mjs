// Tests for the isolated sessionControls external store, 250ms throttling of real host
// live/revision events, monotonic fetch sequencing, slice subscriptions (StandaloneIsland,
// HeaderPill, ComposerArea), and fallback ComposerArea behavior.
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'
import { installMiniDom } from './mini-dom.mjs'

installMiniDom()
globalThis.IS_REACT_ACT_ENVIRONMENT = true
if (typeof globalThis.matchMedia !== 'function') {
  globalThis.matchMedia = query => ({
    matches: false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  })
}
if (globalThis.window && typeof globalThis.window.matchMedia !== 'function') {
  globalThis.window.matchMedia = globalThis.matchMedia
}
if (globalThis.document?.head && typeof globalThis.document.head.append !== 'function') {
  globalThis.document.head.append = (...nodes) => {
    for (const node of nodes) globalThis.document.head.appendChild(node)
  }
}
if (globalThis.document?.body && typeof globalThis.document.body.toggleAttribute !== 'function') {
  globalThis.document.body.toggleAttribute = (name, force) => {
    const on = force === undefined ? !globalThis.document.body.hasAttribute(name) : Boolean(force)
    if (on) globalThis.document.body.setAttribute(name, '')
    else globalThis.document.body.removeAttribute(name)
    return on
  }
}

const appDir = fileURLToPath(new URL('..', import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 'dsb-session-controls-store-test-'))
after(() => rmSync(dir, { recursive: true, force: true }))

const profileCommits = new Map()
globalThis.__onProfile = (id, phase) => {
  const list = profileCommits.get(id) ?? []
  list.push(phase)
  profileCommits.set(id, list)
}
const resetProfiles = () => profileCommits.clear()
const commitCount = id => (profileCommits.get(id) ?? []).length

const recorded = {
  headerPillTodos: [],
  composerControls: [],
  standaloneGoalProps: [],
  standaloneTodoProps: [],
  chatRenders: 0,
}
globalThis.__recorded = recorded

const reactEntry = fileURLToPath(import.meta.resolve('react'))
const reactDomEntry = fileURLToPath(import.meta.resolve('react-dom'))
const reactDomClientEntry = fileURLToPath(import.meta.resolve('react-dom/client'))
const realAppPath = join(appDir, 'ui/src/app.js')
const realComposerAreaPath = join(appDir, 'ui/src/composer-area.js')

const stubModules = {
  'header.js': `
    import { createElement as h, Profiler } from 'react'
    export const ConnectionIslandPod = () => null
    export function HeaderPill(props) {
      globalThis.__recorded.headerPillTodos.push(props.todos ?? null)
      return h(Profiler, { id: 'HeaderPill', onRender: (id, phase) => globalThis.__onProfile(id, phase) },
        h('div', { className: 'stub-header-pill' }, JSON.stringify(props.todos ?? null)))
    }
  `,
  'sidebar.js': `
    import { createElement as h, Profiler } from 'react'
    export const BotReturn = () => null
    export const YouAvatar = () => null
    export function TeamSidebar() {
      return h(Profiler, { id: 'TeamSidebar', onRender: (id, phase) => globalThis.__onProfile(id, phase) },
        h('aside', { className: 'stub-team-sidebar' }))
    }
  `,
  'classic-sidebar.js': `
    import { createElement as h, Profiler } from 'react'
    export const AgentEmptyHero = () => null
    export const ClassicHeader = () => h('div', { className: 'stub-classic-header' })
    export function ClassicSidebar() {
      return h(Profiler, { id: 'ClassicSidebar', onRender: (id, phase) => globalThis.__onProfile(id, phase) },
        h('div', { className: 'stub-classic-sidebar' }))
    }
  `,
  'overlays.js': `
    import { createElement as h, Profiler } from 'react'
    export const coversConversation = () => false
    export function Overlays() {
      return h(Profiler, { id: 'Overlays', onRender: (id, phase) => globalThis.__onProfile(id, phase) },
        h('div', { className: 'stub-overlays' }))
    }
  `,
  'overlays-shell.js': 'export const useOverlaysChunkFailed = () => false\n',
  'chat.js': `
    import { createElement as h, memo, Profiler, useSyncExternalStore } from 'react'
    const NO_SUB = () => () => {}
    const StubComposerArea = memo(function StubComposerArea({ sessionId, sessionControlsStore, onSessionControlsChange }) {
      const value = useSyncExternalStore(
        sessionControlsStore?.subscribe ?? NO_SUB,
        () => {
          if (!sessionControlsStore) return null
          const snap = sessionControlsStore.getSnapshot()
          return snap.sessionId === sessionId ? (snap.value ?? null) : null
        },
        () => null,
      )
      globalThis.__recorded.composerControls.push({ sessionId, value })
      return h(Profiler, { id: 'ComposerArea', onRender: (id, phase) => globalThis.__onProfile(id, phase) },
        h('div', {
          className: 'stub-composer-area',
          'data-controls': JSON.stringify(value ?? null),
          onClick: () => onSessionControlsChange?.(prev => ({ ...(prev ?? {}), manual: true })),
        }))
    })
    export function Chat({ sessionId, sessionControlsStore, onSessionControlsChange }) {
      globalThis.__recorded.chatRenders += 1
      return h('div', { className: 'stub-chat' },
        h(StubComposerArea, { sessionId, sessionControlsStore, onSessionControlsChange }))
    }
  `,
  'todo-island.js': `
    import { createElement as h } from 'react'
    export const hasActiveTodos = todos => Array.isArray(todos) && todos.length > 0
    export function TodoIslandPod({ todos }) {
      globalThis.__recorded.standaloneTodoProps.push(todos)
      return h('div', { className: 'stub-todo-pod' }, JSON.stringify(todos))
    }
  `,
  'classic-goal-island.js': `
    import { createElement as h } from 'react'
    export function ClassicGoalIslandPod({ sessionId, goal, onUpdated }) {
      globalThis.__recorded.standaloneGoalProps.push({ sessionId, goal, onUpdated })
      return h('div', { className: 'stub-goal-pod' }, JSON.stringify(goal))
    }
  `,
  'island.js': `
    import { createElement as h } from 'react'
    export function DynamicIsland({ pods }) {
      return h('div', { className: 'stub-dynamic-island' }, ...(pods ?? []).map(p => h('div', { key: p.id }, p.node)))
    }
  `,
  'feedback.js': 'export const ErrorToast = () => null\n',
  'learning-card.js': 'export const PendingLearning = () => null\n',
  'model-menu.js': 'export const DeepSeekSignIn = () => null\n',
  'reload-recovery.js': 'export const ReloadConfirmHost = () => null\n',
  'reload-action.js': 'export const requestWindowReload = () => {}\n',
  'api.js': 'export const call = async () => ({})\n',
  'dsh-primitives.js': `
    import { createElement as h } from 'react'
    export const FishLogo = () => null
    export const MarkdownText = ({ text }) => h('div', null, text)
    export const JsonBlock = ({ value }) => h('pre', null, JSON.stringify(value))
    export const writeClipboard = async () => true
    export const fileExtension = () => ''
    export const fileSizeText = () => ''
  `,
  'team.js': 'export const createTeam = () => { throw new Error("unexpected createTeam") }\n',
  'right-panel.js': 'export const WorkspacePaneBody = () => null\n',
  'shortcuts-dialog.js': 'export const ShortcutsDialog = () => null\n',
}

const entryCode = `
  export { createElement, act, Profiler, useSyncExternalStore } from 'react'
  export { createRoot } from 'react-dom/client'
  export { App, StandaloneIsland, createSessionControlsStore } from './ui/src/app.js'
  export { useSessionControlsPoll } from './ui/src/session-controls-store.js'
`

const { outputFiles } = await build({
  stdin: { contents: entryCode, resolveDir: appDir, loader: 'js' },
  bundle: true,
  format: 'esm',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  nodePaths: [join(appDir, 'node_modules')],
  plugins: [{
    name: 'app-controls-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /^react$/ }, () => ({ path: reactEntry }))
      bundler.onResolve({ filter: /^react-dom$/ }, () => ({ path: reactDomEntry }))
      bundler.onResolve({ filter: /^react-dom\/client$/ }, () => ({ path: reactDomClientEntry }))
      bundler.onResolve({ filter: /\.css$/ }, () => ({ path: 'empty.css', namespace: 'css-stub' }))
      bundler.onLoad({ filter: /.*/, namespace: 'css-stub' }, () => ({ contents: '', loader: 'js' }))
      bundler.onResolve({ filter: /\/(header|sidebar|classic-sidebar|overlays|overlays-shell|chat|todo-island|classic-goal-island|island|feedback|learning-card|model-menu|reload-recovery|reload-action|api|dsh-primitives|team|right-panel|shortcuts-dialog)\.js$/ }, (args) => {
        const name = args.path.split('/').pop()
        if (!Object.prototype.hasOwnProperty.call(stubModules, name)) return null
        if (name === 'chat.js' && !args.importer.replace(/\\/g, '/').endsWith('/app/ui/src/app.js')) return null
        if (name === 'api.js' && !args.path.includes('ds-bot/src/client/api.js')) return null
        if (name === 'team.js' && !args.importer.replace(/\\/g, '/').endsWith('/app/ui/src/app.js')) return null
        return { path: name, namespace: 'stub' }
      })
      bundler.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({
        contents: stubModules[args.path],
        resolveDir: appDir,
        loader: 'js',
      }))
    },
  }],
})

const bundlePath = join(dir, 'app-bundle.mjs')
writeFileSync(bundlePath, outputFiles[0].text)
const { createElement: h, act, Profiler, useSyncExternalStore, createRoot, App, createSessionControlsStore, useSessionControlsPoll } = await import(pathToFileURL(bundlePath).href)

// Second minimal bundle for testing ComposerArea's fallback feed listener directly.
const composerEntryCode = `
  export { createElement, act, Profiler } from 'react'
  export { createRoot } from 'react-dom/client'
  export { ComposerArea } from './ui/src/composer-area.js'
`
const composerStubs = {
  'queue-dock.js': 'export const DesktopQueueDock = () => null\nexport const queueRowText = () => ""\n',
  'composer.js': 'export const ComposerPlus = () => null\nexport const ComposerVoice = () => null\n',
  'classic-controls.js': `
    import { createElement as h } from 'react'
    export function ClassicControls({ controls }) {
      return h('div', { className: 'stub-classic-controls' }, JSON.stringify(controls ?? null))
    }
    export const ContextMeter = () => null
  `,
  'classic-feedback.js': 'export const ClassicSessionFeedbackDialog = () => null\n',
  'composer-menus.js': `
    export const ComposerMenu = () => null
    export const activeComposerTrigger = () => null
    export const applyTriggerText = () => ''
    export const loadComposerMenus = async () => ({})
    export const resolveClassicCommand = () => null
    export const useComposerMenusModule = () => null
  `,
  'composer-rails.js': `
    export const AgentComposerPlus = () => null
    export const ComposerAttachments = () => null
    export const ComposerQuotes = () => null
  `,
  'image-lightbox.js': 'export const ImageLightbox = () => null\n',
  'api.js': 'export const call = async () => ({})\n',
  'dsh-primitives.js': `
    import { createElement as h } from 'react'
    export const FishLogo = () => null
    export const MarkdownText = ({ text }) => h('div', null, text)
    export const JsonBlock = ({ value }) => h('pre', null, JSON.stringify(value))
    export const fileExtension = () => ''
    export const fileSizeText = () => ''
    export const writeClipboard = async () => true
  `,
}
const { outputFiles: composerOutputFiles } = await build({
  stdin: { contents: composerEntryCode, resolveDir: appDir, loader: 'js' },
  bundle: true,
  format: 'esm',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  nodePaths: [join(appDir, 'node_modules')],
  plugins: [{
    name: 'composer-fallback-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /^react$/ }, () => ({ path: reactEntry }))
      bundler.onResolve({ filter: /^react-dom$/ }, () => ({ path: reactDomEntry }))
      bundler.onResolve({ filter: /^react-dom\/client$/ }, () => ({ path: reactDomClientEntry }))
      bundler.onResolve({ filter: /\.css$/ }, () => ({ path: 'empty.css', namespace: 'css-stub' }))
      bundler.onLoad({ filter: /.*/, namespace: 'css-stub' }, () => ({ contents: '', loader: 'js' }))
      bundler.onResolve({ filter: /\/(queue-dock|composer|classic-controls|classic-feedback|composer-menus|composer-rails|image-lightbox|api|dsh-primitives)\.js$/ }, (args) => {
        const name = args.path.split('/').pop()
        if (!Object.prototype.hasOwnProperty.call(composerStubs, name)) return null
        if (name === 'api.js' && !args.path.includes('ds-bot/src/client/api.js')) return null
        return { path: name, namespace: 'cstub' }
      })
      bundler.onLoad({ filter: /.*/, namespace: 'cstub' }, args => ({
        contents: composerStubs[args.path],
        resolveDir: appDir,
        loader: 'js',
      }))
    },
  }],
})
const composerBundlePath = join(dir, 'composer-bundle.mjs')
writeFileSync(composerBundlePath, composerOutputFiles[0].text)
const composerMod = await import(pathToFileURL(composerBundlePath).href)
const { ComposerArea } = composerMod

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

function makeMiniStore(initial) {
  let state = initial
  const listeners = new Set()
  return {
    get: () => state,
    set(next) {
      state = typeof next === 'function' ? next(state) : next
      for (const l of listeners) l()
    },
    useHook(selector = s => s) {
      return useSyncExternalStore(
        (cb) => { listeners.add(cb); return () => listeners.delete(cb) },
        () => selector(state),
        () => selector(state),
      )
    },
  }
}

function makeFakeTeam({ initialShown = 'b1', surface = 'bot', controlsBySession = {}, agents = [] } = {}) {
  const layoutStore = makeMiniStore({ pref: 'open', width: 260, hidden: false })
  const surfaceStore = makeMiniStore({ mode: surface })
  const shownStore = makeMiniStore(initialShown)
  const uiStore = makeMiniStore({})
  const byId = {
    b1: { id: 'b1', name: 'Bot One', sessionId: 'b1', parts: ['b1'] },
    b2: { id: 'b2', name: 'Bot Two', sessionId: 'b2', parts: ['b2'] },
  }
  const agentOf = {}
  const agentsById = {}
  for (const a of agents) {
    agentOf[a.sessionId] = a.id
    agentsById[a.id] = a
  }
  const rosterStore = makeMiniStore({
    ready: true,
    readOnly: false,
    bots: Object.values(byId),
    byId,
    rooms: [],
    roomsById: {},
    agentOf,
    agentsById,
    prefs: {},
  })
  const registryStore = makeMiniStore(0)
  const connStore = makeMiniStore({ status: 'connected' })
  const sessionStatusStore = makeMiniStore(new Map())
  const sessionsStore = makeMiniStore([])

  const chatListeners = new Set()
  const controlCalls = []
  const team = {
    start: () => () => {},
    sessionHook: () => (sel = s => s) => sel(null),
    chat: {
      on(fn) {
        chatListeners.add(fn)
        return () => chatListeners.delete(fn)
      },
      emit(event, data) {
        for (const fn of [...chatListeners]) fn(event, data)
      },
    },
    hooks: {
      useLayout: sel => layoutStore.useHook(sel),
      useSidebarPref: sel => layoutStore.useHook(state => sel(state.pref)),
      useSurface: sel => surfaceStore.useHook(sel),
      useShown: sel => shownStore.useHook(sel),
      useUi: sel => uiStore.useHook(sel),
      useRoster: sel => rosterStore.useHook(sel),
      useRegistry: sel => registryStore.useHook(sel),
      useConnection: sel => connStore.useHook(sel),
      useSessionStatus: sel => sessionStatusStore.useHook(sel),
      useSessions: sel => sessionsStore.useHook(sel),
      useWork: sel => sel({}),
      useSessionQueues: sel => sel({}),
    },
    actions: {
      reconnectFeed() {},
      setChatCovered() {},
      toggleLeftHidden() {},
      openSettings() {},
      closeShortcuts() {},
      setRightPanelTab() {},
      closeWorkspaceTab() {},
      closeOtherWorkspaceTabs() {},
      closeWorkspaceTabsToRight() {},
      sessionControls: async (sessionId) => {
        controlCalls.push(sessionId)
        const val = controlsBySession[sessionId]
        // Return a fresh clone on every poll, matching IPC serialization behavior.
        return val ? JSON.parse(JSON.stringify(val)) : null
      },
    },
  }
  return {
    team,
    shownStore,
    surfaceStore,
    controlCalls,
    setControls(sessionId, val) { controlsBySession[sessionId] = val },
  }
}

test('createSessionControlsStore bails out on structural equality and stabilizes unchanged slices', () => {
  const store = createSessionControlsStore()
  let notifications = 0
  const unsub = store.subscribe(() => { notifications += 1 })

  const initial = {
    todos: [{ id: 't1', content: 'Task 1', status: 'in_progress' }],
    goal: { objective: 'Ship', phase: 'active' },
    contextPressure: 0.25,
  }
  assert.equal(store.update('s1', initial), true)
  assert.equal(notifications, 1)
  const snap1 = store.getSnapshot()

  // Fresh clone with identical values must bail out with 0 notifications.
  assert.equal(store.update('s1', JSON.parse(JSON.stringify(initial))), false)
  assert.equal(notifications, 1)
  assert.equal(store.getSnapshot(), snap1)

  // Updating an unrelated field must preserve todos and goal object references.
  const updatedPressure = {
    todos: [{ id: 't1', content: 'Task 1', status: 'in_progress' }],
    goal: { objective: 'Ship', phase: 'active' },
    contextPressure: 0.55,
  }
  assert.equal(store.update('s1', updatedPressure), true)
  assert.equal(notifications, 2)
  const snap2 = store.getSnapshot()
  assert.equal(snap2.value.contextPressure, 0.55)
  assert.equal(snap2.value.todos, snap1.value.todos, 'unchanged todos slice must keep object identity')
  assert.equal(snap2.value.goal, snap1.value.goal, 'unchanged goal slice must keep object identity')

  // Resetting to a new session clears value immediately.
  assert.equal(store.reset('s2'), true)
  assert.deepEqual(store.getSnapshot(), { sessionId: 's2', value: null })
  assert.equal(notifications, 3)

  // Redundant reset on the same empty session is a no-op.
  assert.equal(store.reset('s2'), false)
  assert.equal(notifications, 3)

  // Monotonic fetch sequencing: out-of-order earlier fetch must not overwrite newer fetch.
  const token1 = store.beginFetch('s2')
  const token2 = store.beginFetch('s2')
  assert.equal(store.commitFetch(token2, { contextPressure: 0.8 }), true)
  assert.equal(notifications, 4)
  assert.equal(store.getSnapshot().value.contextPressure, 0.8)
  assert.equal(store.commitFetch(token1, { contextPressure: 0.1 }), false, 'stale out-of-order fetch must be rejected')
  assert.equal(notifications, 4)
  assert.equal(store.getSnapshot().value.contextPressure, 0.8)

  // Manual update supersedes any older in-flight fetch.
  const token3 = store.beginFetch('s2')
  assert.equal(store.update('s2', { contextPressure: 0.9 }), true)
  assert.equal(notifications, 5)
  assert.equal(store.commitFetch(token3, { contextPressure: 0.2 }), false, 'in-flight fetch must not overwrite newer manual update')
  assert.equal(store.getSnapshot().value.contextPressure, 0.9)

  // Reset invalidates any in-flight fetch even if the sessionId matches.
  const token4 = store.beginFetch('s2')
  assert.equal(store.reset('s2'), true)
  assert.equal(store.commitFetch(token4, { contextPressure: 0.3 }), false, 'fetch started before reset must be rejected')
  assert.deepEqual(store.getSnapshot(), { sessionId: 's2', value: null })

  unsub()
})

test('App external store: zero App/shell re-renders during streaming, throttles real host events, rejects out-of-order polls, syncs slices, and avoids stale flash on session switch', async () => {
  recorded.headerPillTodos = []
  recorded.composerControls = []

  const env = makeFakeTeam({
    initialShown: 'b1',
    controlsBySession: {
      b1: { todos: [{ content: 'Initial todo', status: 'in_progress' }], contextPressure: 0.2 },
      b2: { todos: [{ content: 'Second session todo', status: 'pending' }], contextPressure: 0.1 },
    },
  })

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(
        h(Profiler, { id: 'App', onRender: (id, phase) => globalThis.__onProfile(id, phase) },
          h(App, { initialTeam: { team: env.team } })),
      )
    })
    await act(async () => { await wait(20) })

    assert.equal(env.controlCalls.length, 1, 'initial sessionControls fetch ran once')
    assert.deepEqual(recorded.headerPillTodos.at(-1), [{ content: 'Initial todo', status: 'in_progress' }])
    assert.equal(recorded.composerControls.at(-1)?.value?.contextPressure, 0.2)

    // 1. Continuous real host live (`{}`) and revision (`{ revision }`) events with unchanged controls:
    // polls are throttled at 250ms, and structural equality causes ZERO re-renders everywhere.
    resetProfiles()
    recorded.chatRenders = 0
    env.controlCalls.length = 0
    await act(async () => {
      for (let i = 0; i < 10; i += 1) {
        env.team.chat.emit('live', {})
        env.team.chat.emit('revision', { revision: 2 + i })
      }
      await wait(300)
    })
    assert.equal(env.controlCalls.length, 1, 'rapid live/revision events must throttle into 1 poll per 250ms window')
    assert.equal(commitCount('App'), 0, 'App must commit 0 re-renders when controls are unchanged')
    assert.equal(commitCount('TeamSidebar'), 0)
    assert.equal(commitCount('Overlays'), 0)
    assert.equal(recorded.chatRenders, 0)
    assert.equal(commitCount('ComposerArea'), 0, 'ComposerArea must commit 0 re-renders when controls are unchanged')
    assert.equal(commitCount('HeaderPill'), 0, 'HeaderPill must commit 0 re-renders when controls are unchanged')

    // 2. Mid-stream todos change: HeaderPill and ComposerArea update, unmemoized root App children commit 0 re-renders.
    resetProfiles()
    recorded.chatRenders = 0
    env.setControls('b1', {
      todos: [{ content: 'Updated mid-stream', status: 'in_progress' }],
      contextPressure: 0.2,
    })
    await act(async () => {
      env.team.chat.emit('live', {})
      await wait(300)
    })
    assert.equal(commitCount('TeamSidebar'), 0, 'unmemoized TeamSidebar must commit 0 re-renders (root App did not re-render)')
    assert.equal(commitCount('Overlays'), 0, 'unmemoized Overlays must commit 0 re-renders (root App did not re-render)')
    assert.equal(recorded.chatRenders, 0, 'unmemoized Chat must commit 0 re-renders (root App did not re-render)')
    assert.ok(commitCount('HeaderPill') >= 1, 'HeaderPill must re-render when todos change')
    assert.ok(commitCount('ComposerArea') >= 1, 'ComposerArea must re-render when controls change')
    assert.deepEqual(recorded.headerPillTodos.at(-1), [{ content: 'Updated mid-stream', status: 'in_progress' }])

    // 3. Out-of-order RPC responses: an earlier slow poll resolving after a newer poll must not overwrite newer controls.
    const deferred = []
    const origSessionControls = env.team.actions.sessionControls
    env.team.actions.sessionControls = (sessionId) => {
      env.controlCalls.push(sessionId)
      return new Promise((resolve) => { deferred.push(resolve) })
    }
    try {
      await act(async () => {
        env.team.chat.emit('hello', { resumed: false })
        env.team.chat.emit('hello', { resumed: false })
      })
      assert.equal(deferred.length, 2, 'two concurrent sessionControls RPCs started')
      // Resolve newer poll (#2) first, then older poll (#1).
      await act(async () => {
        deferred[1]({ todos: [{ content: 'Newer poll', status: 'in_progress' }], contextPressure: 0.7 })
        await wait(10)
      })
      assert.deepEqual(recorded.headerPillTodos.at(-1), [{ content: 'Newer poll', status: 'in_progress' }])
      assert.equal(recorded.composerControls.at(-1)?.value?.contextPressure, 0.7)
      await act(async () => {
        deferred[0]({ todos: [{ content: 'Stale older poll', status: 'pending' }], contextPressure: 0.1 })
        await wait(10)
      })
      assert.deepEqual(recorded.headerPillTodos.at(-1), [{ content: 'Newer poll', status: 'in_progress' }], 'stale older poll must not overwrite HeaderPill')
      assert.equal(recorded.composerControls.at(-1)?.value?.contextPressure, 0.7, 'stale older poll must not overwrite ComposerArea')
    } finally {
      env.team.actions.sessionControls = origSessionControls
    }

    // 4. hello reconnect (resumed !== true) refreshes immediately without waiting 250ms.
    resetProfiles()
    recorded.chatRenders = 0
    env.controlCalls.length = 0
    env.setControls('b1', {
      todos: [{ content: 'After reconnect', status: 'in_progress' }],
      contextPressure: 0.3,
    })
    await act(async () => {
      env.team.chat.emit('hello', { resumed: true })
      await wait(20)
    })
    assert.equal(env.controlCalls.length, 0, 'resumed hello must not refetch')
    await act(async () => {
      env.team.chat.emit('hello', { resumed: false })
      await wait(20)
    })
    assert.equal(env.controlCalls.length, 1, 'non-resumed hello must refetch immediately')
    assert.equal(commitCount('TeamSidebar'), 0, 'root App shell must commit 0 re-renders on hello refresh')
    assert.equal(commitCount('Overlays'), 0)
    assert.equal(recorded.chatRenders, 0)
    assert.deepEqual(recorded.headerPillTodos.at(-1), [{ content: 'After reconnect', status: 'in_progress' }])

    // 5. Session switch avoids flashing stale b1 controls via selector guard (no render-phase store mutation).
    recorded.composerControls = []
    recorded.headerPillTodos = []
    await act(async () => {
      env.shownStore.set('b2')
    })
    const firstB2Composer = recorded.composerControls.find(entry => entry.sessionId === 'b2')
    assert.equal(firstB2Composer?.value, null, 'switching to b2 must immediately read null controls before b2 loads')
    assert.equal(recorded.headerPillTodos[0], null, 'HeaderPill must not flash stale todos from b1 on session switch')
    await act(async () => { await wait(20) })
    assert.deepEqual(recorded.headerPillTodos.at(-1), [{ content: 'Second session todo', status: 'pending' }])

    // 6. Switching to null (no active control session) clears controls cleanly.
    await act(async () => {
      env.shownStore.set(null)
      await wait(20)
    })
  } finally {
    await act(async () => { root.unmount() })
    container.remove()
  }
})

test('Classic mode StandaloneIsland updates todos/goal and manual onControlsUpdated without re-rendering root App', async () => {
  recorded.standaloneGoalProps = []
  recorded.standaloneTodoProps = []
  recorded.composerControls = []

  const env = makeFakeTeam({
    initialShown: 'agent-1',
    surface: 'agent',
    agents: [{ sessionId: 'agent-1', id: 'agent-1', name: 'Classic Agent' }],
    controlsBySession: {
      'agent-1': {
        todos: [{ content: 'Classic todo', status: 'in_progress' }],
        goal: { objective: 'Initial goal', phase: 'active' },
      },
    },
  })

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(
        h(Profiler, { id: 'App', onRender: (id, phase) => globalThis.__onProfile(id, phase) },
          h(App, { initialTeam: { team: env.team } })),
      )
    })
    await act(async () => { await wait(20) })

    assert.equal(recorded.standaloneGoalProps.at(-1)?.goal?.objective, 'Initial goal')
    assert.deepEqual(recorded.standaloneTodoProps.at(-1), [{ content: 'Classic todo', status: 'in_progress' }])

    // Update goal mid-stream -> StandaloneIsland updates, unmemoized ClassicSidebar/Overlays/Chat commit 0 re-renders.
    resetProfiles()
    recorded.chatRenders = 0
    env.setControls('agent-1', {
      todos: [{ content: 'Classic todo', status: 'in_progress' }],
      goal: { objective: 'Updated goal', phase: 'active' },
    })
    await act(async () => {
      env.team.chat.emit('live', {})
      await wait(300)
    })
    assert.equal(commitCount('ClassicSidebar'), 0)
    assert.equal(commitCount('Overlays'), 0)
    assert.equal(recorded.chatRenders, 0)
    assert.equal(recorded.standaloneGoalProps.at(-1)?.goal?.objective, 'Updated goal')

    // Manual onControlsUpdated callback updates subscribers without re-rendering App shell.
    resetProfiles()
    recorded.chatRenders = 0
    const onUpdated = recorded.standaloneGoalProps.at(-1)?.onUpdated
    assert.equal(typeof onUpdated, 'function')
    await act(async () => {
      onUpdated(prev => ({ ...prev, goal: { objective: 'Manual goal', phase: 'active' } }))
    })
    assert.equal(commitCount('ClassicSidebar'), 0)
    assert.equal(commitCount('Overlays'), 0)
    assert.equal(recorded.chatRenders, 0)
    assert.equal(recorded.standaloneGoalProps.at(-1)?.goal?.objective, 'Manual goal')
    assert.equal(recorded.composerControls.at(-1)?.value?.goal?.objective, 'Manual goal')
  } finally {
    await act(async () => { root.unmount() })
    container.remove()
  }
})

test('ComposerArea fallback listener throttles at 250ms, rejects out-of-order polls, and bails out on identical payloads', async () => {
  const listeners = new Set()
  const feed = {
    on(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    emit(event, data) {
      for (const fn of [...listeners]) fn(event, data)
    },
  }

  let fetchCount = 0
  let currentPayload = { model: 'deepseek-chat', contextPressure: 0.1 }
  let customFetch = null
  const actions = {
    sessionControls: async () => {
      fetchCount += 1
      if (customFetch) return customFetch()
      return JSON.parse(JSON.stringify(currentPayload))
    },
  }
  const roster = {
    bots: [{ id: 's1', name: 'Bot', sessionId: 's1', parts: ['s1'] }],
    byId: { s1: { id: 's1', name: 'Bot', sessionId: 's1', parts: ['s1'] } },
    roomsById: {},
    agentOf: {},
    prefs: {},
  }
  const hooks = {
    useRoster: sel => sel(roster),
    useUi: sel => sel({}),
    useSessionStatus: sel => sel(new Map()),
    useWork: sel => sel({}),
    useSessions: sel => sel([]),
    useSessionQueues: sel => sel({}),
    useConnection: sel => sel({ status: 'connected' }),
  }

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = composerMod.createRoot(container)
  const ch = composerMod.createElement
  try {
    await composerMod.act(async () => {
      root.render(
        ch(composerMod.Profiler, { id: 'FallbackComposerArea', onRender: (id, phase) => globalThis.__onProfile(id, phase) },
          ch(ComposerArea, {
            activeSessionId: 's1',
            viewedSessionId: 's1',
            isRoom: false,
            isClassic: false,
            name: 'Bot',
            locked: false,
            waitingForModel: false,
            readOnly: false,
            viewingSubagent: null,
            dmWriting: false,
            pendingQueue: [],
            actions,
            hooks,
            feed,
          })),
      )
    })
    await composerMod.act(async () => { await wait(20) })
    assert.equal(fetchCount, 1, 'initial fallback fetch ran once')

    // Rapid real host live/revision events throttle into 1 fetch and bail out on identical payload.
    resetProfiles()
    fetchCount = 0
    await composerMod.act(async () => {
      for (let i = 0; i < 8; i += 1) {
        feed.emit('live', {})
        feed.emit('revision', { revision: 2 + i })
      }
      await wait(300)
    })
    assert.equal(fetchCount, 1, 'rapid fallback events must throttle at 250ms')
    assert.equal(commitCount('FallbackComposerArea'), 0, 'identical fallback payload must bail out with 0 re-renders')

    // Changed payload updates ComposerArea.
    resetProfiles()
    fetchCount = 0
    currentPayload = { model: 'deepseek-reasoner', contextPressure: 0.45 }
    await composerMod.act(async () => {
      feed.emit('live', {})
      await wait(300)
    })
    assert.equal(fetchCount, 1)
    assert.ok(commitCount('FallbackComposerArea') >= 1, 'changed fallback payload must re-render ComposerArea')

    // Out-of-order fallback RPCs: stale earlier response resolving after newer response must not re-render with stale state.
    resetProfiles()
    const deferred = []
    customFetch = () => new Promise((resolve) => { deferred.push(resolve) })
    await composerMod.act(async () => {
      feed.emit('hello', { resumed: false })
      feed.emit('hello', { resumed: false })
    })
    assert.equal(deferred.length, 2)
    await composerMod.act(async () => {
      deferred[1]({ model: 'deepseek-reasoner', contextPressure: 0.85 })
      await wait(10)
    })
    const commitsAfterNewer = commitCount('FallbackComposerArea')
    assert.ok(commitsAfterNewer >= 1, 'newer fallback response must commit')
    await composerMod.act(async () => {
      deferred[0]({ model: 'deepseek-chat', contextPressure: 0.05 })
      await wait(10)
    })
    assert.equal(commitCount('FallbackComposerArea'), commitsAfterNewer, 'stale out-of-order fallback response must be ignored')
    customFetch = null
  } finally {
    await composerMod.act(async () => { root.unmount() })
    container.remove()
  }
})

test('useSessionControlsPoll cancels in-flight fetches on unmount so shared store is not mutated', async () => {
  const store = createSessionControlsStore()
  let resolveFetch = null
  const actions = {
    sessionControls: () => new Promise((resolve) => { resolveFetch = resolve }),
  }
  const feed = { on: () => () => {} }
  function Poller() {
    useSessionControlsPoll(store, 's-shared', actions, feed)
    return h('div', null, 'poller')
  }

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  let notifications = 0
  const unsub = store.subscribe(() => { notifications += 1 })
  try {
    await act(async () => { root.render(h(Poller)) })
    assert.equal(typeof resolveFetch, 'function', 'initial fetch started')
    const notificationsBeforeUnmount = notifications

    await act(async () => { root.unmount() })
    await act(async () => {
      resolveFetch({ contextPressure: 0.99 })
      await wait(10)
    })

    assert.equal(notifications, notificationsBeforeUnmount, 'unmounted poller must not commit to shared store')
    assert.deepEqual(store.getSnapshot(), { sessionId: 's-shared', value: null })
  } finally {
    unsub()
    container.remove()
  }
})
