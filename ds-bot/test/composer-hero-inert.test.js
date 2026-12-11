import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { Context, Service } from '@deepseek-ai/cordis'
import * as cordisModule from '@deepseek-ai/cordis'
import { build } from 'esbuild'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const HARNESS = process.env.DSH_HARNESS ?? join(PLUGIN, 'dev', 'harness')
const { JSDOM } = createRequire(join(HARNESS, 'package.json'))('jsdom')

// Bundle real DSH `UiConversation` and `conversationPhase` from `DSH_HARNESS`
// (`dev/harness/node_modules`), sharing the host `@deepseek-ai/cordis` realm and
// supplying only the two tiny `@deepseek-ai/dsh-client-store` helpers not hoisted there.
const runtimeBundle = await build({
  stdin: {
    contents: `
      export { UiConversation } from '@deepseek-ai/dsh-client-ui-conversation/src/client/conversation/assembly.ts'
      export { conversationPhase } from '@deepseek-ai/dsh-client-ui-conversation/src/client/contract/snapshot.ts'
    `,
    resolveDir: HARNESS,
    loader: 'js',
  },
  nodePaths: [join(HARNESS, 'node_modules')],
  external: ['@deepseek-ai/cordis'],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  write: false,
  logLevel: 'silent',
  plugins: [{
    name: 'dsh-client-store-shim',
    setup(bundler) {
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-client-store$/ }, () => ({
        path: 'dsh-client-store',
        namespace: 'shim',
      }))
      bundler.onLoad({ filter: /.*/, namespace: 'shim' }, () => ({
        contents: `
          export function notifySubscribers(listeners) {
            for (const fn of [...listeners]) fn()
          }
          export function createSnapshotStore(initial) {
            let value = initial
            const listeners = new Set()
            return {
              getSnapshot: () => value,
              subscribe: (fn) => { listeners.add(fn); return () => { listeners.delete(fn) } },
              set: (next) => {
                if (Object.is(next, value)) return
                value = next
                notifySubscribers(listeners)
              },
            }
          }
        `,
        loader: 'js',
      }))
    },
  }],
})

const hostRequire = createRequire(import.meta.url)
const runtimeModule = { exports: {} }
// Execute in the host V8 realm so Cordis Service prototype chains match `@deepseek-ai/cordis`.
new Function('module', 'exports', 'require', runtimeBundle.outputFiles[0].text)(
  runtimeModule,
  runtimeModule.exports,
  (specifier) => (specifier === '@deepseek-ai/cordis' ? cordisModule : hostRequire(specifier)),
)
const { UiConversation, conversationPhase } = runtimeModule.exports

const clientBundle = await build({
  entryPoints: [fileURLToPath(new URL('../src/client/index.js', import.meta.url))],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

const createSource = (initial) => {
  let value = initial
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    subscribe: (fn) => {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
    set: (next) => {
      value = typeof next === 'function' ? next(value) : next
      for (const fn of Array.from(listeners)) fn()
    },
  }
}

const flushMicrotasks = async (turns = 6) => {
  for (let i = 0; i < turns; i += 1) await Promise.resolve()
}

// Mirrors DSH ConversationMainPanel.tsx:17-35 + ConversationContent.tsx:69-163 verbatim.
function evaluateComposerBar({ sessionId, session, conversation, summary, workspaces, composerBlock }) {
  const shellPhase = session === undefined || conversation === undefined
    ? 'blank'
    : conversationPhase(session, conversation)
  const openState = session?.openState
  const summaryBlank = summary?.blank
  const settling = sessionId !== undefined && shellPhase === 'blank' && openState === 'loading' && summaryBlank !== true
  const hero = sessionId === undefined
    || (shellPhase === 'blank' && (openState === 'open' || summaryBlank === true))
  const phase = settling ? 'settling' : hero ? 'hero' : 'active'

  const sessionWorkspace = sessionId === undefined
    ? undefined
    : workspaces.items.find(workspace => workspace.sessionIds.includes(sessionId))
  const cwd = summary?.cwd
  const storedChipTitle = sessionId === undefined
    ? undefined
    : sessionWorkspace?.title
      ?? (workspaces.phase === 'ready' || cwd === undefined || cwd === '' ? undefined : cwd)
  const inert = sessionId === undefined || (hero && storedChipTitle === undefined)
  const blocked = !inert && composerBlock !== undefined
  const barProps = {
    variant: hero ? 'hero' : 'composer',
    ...(inert
      ? {
          disabled: true,
          placeholder: 'Choose a workspace to start',
          workspacePickerOpen: false,
          onRequestWorkspace: () => {},
        }
      : blocked
        ? { blocked: composerBlock, placeholder: composerBlock.reason }
        : hero ? { placeholder: 'Describe what you want to build' } : {}),
  }
  return { shellPhase, hero, phase, inert, blocked, barProps }
}

// Minimal SlotCore-faithful registry enforcing single declarer per child slot
// (`dsh-client-ui-slots/src/index.ts:1314-1321`) and priority ordering.
function createSlotRegistry() {
  const specs = new Map([['root', { kind: 'single', scope: 'root' }]])
  const entriesBySlot = new Map()
  const listenersBySlot = new Map()
  const notify = (name) => {
    for (const fn of Array.from(listenersBySlot.get(name) ?? [])) fn()
  }
  return {
    spec: name => specs.get(name),
    entries: name => entriesBySlot.get(name) ?? [],
    entriesOfSlot: (name) => {
      const list = entriesBySlot.get(name) ?? []
      const kind = specs.get(name)?.kind
      if (kind === 'single') return list.length > 0 ? [list[0]] : []
      return [...list]
    },
    subscribe: (name, fn) => {
      let set = listenersBySlot.get(name)
      if (!set) { set = new Set(); listenersBySlot.set(name, set) }
      set.add(fn)
      return () => { set.delete(fn) }
    },
    inject: (name, cb) => {
      if (!specs.has(name)) return () => {}
      const result = cb()
      if (typeof result === 'function') return result
      return () => {}
    },
    register: (options, component) => {
      if (!specs.has(options.name)) throw new Error(`slot "${options.name}" is not declared`)
      if (options.children) {
        for (const childKey of Object.keys(options.children)) {
          if (specs.has(childKey)) {
            throw new Error(`slot "${childKey}" is already declared`)
          }
        }
        for (const [childKey, childSpec] of Object.entries(options.children)) {
          specs.set(childKey, childSpec)
        }
      }
      const entry = {
        component,
        options: {
          ...(options.key === undefined ? {} : { key: options.key }),
          ...(options.id === undefined ? {} : { id: options.id }),
          ...(options.order === undefined ? {} : { order: options.order }),
          ...(options.priority === undefined ? {} : { priority: options.priority }),
        },
        ...(options.inject === undefined ? {} : { inject: options.inject }),
        ...(options.children === undefined ? {} : { children: options.children }),
        ...(options.store === undefined ? {} : { store: options.store }),
        ...(options.locale === undefined ? {} : { locale: options.locale }),
      }
      const next = [...(entriesBySlot.get(options.name) ?? []), entry]
        .sort((a, b) => (a.options.priority ?? 0) - (b.options.priority ?? 0))
      entriesBySlot.set(options.name, next)
      notify(options.name)
      return () => {
        const current = entriesBySlot.get(options.name) ?? []
        entriesBySlot.set(options.name, current.filter(item => item !== entry))
        if (options.children) {
          for (const childKey of Object.keys(options.children)) {
            specs.delete(childKey)
            entriesBySlot.delete(childKey)
          }
        }
        notify(options.name)
      }
    },
  }
}

const INPUT_BAR_CHILDREN = {
  'conversation.input.attachments': { kind: 'single', scope: 'session-maybe' },
  'conversation.input.overlay': { kind: 'list', scope: 'session' },
  'conversation.input.permission': { kind: 'single', scope: 'session' },
  'conversation.input.left': { kind: 'list', scope: 'session' },
  'conversation.input.plan': { kind: 'single', scope: 'session' },
  'conversation.input.right': { kind: 'list', scope: 'session' },
  'conversation.input.model': { kind: 'single', scope: 'session' },
  'conversation.input.activity': { kind: 'single', scope: 'session' },
  'conversation.composer.dock': { kind: 'list', scope: 'session' },
}

async function mountClientHarness({
  initialState,
  initialSessions = {},
  initialWorkspaces = [],
  deferState = false,
} = {}) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const win = dom.window
  const storageMap = new Map()
  const storage = {
    getItem: key => (storageMap.has(key) ? storageMap.get(key) : null),
    setItem: (key, value) => { storageMap.set(key, String(value)) },
    removeItem: (key) => { storageMap.delete(key) },
    clear: () => { storageMap.clear() },
  }
  const sessionStorageMap = new Map()
  const sessionStorage = {
    getItem: key => (sessionStorageMap.has(key) ? sessionStorageMap.get(key) : null),
    setItem: (key, value) => { sessionStorageMap.set(key, String(value)) },
    removeItem: (key) => { sessionStorageMap.delete(key) },
    clear: () => { sessionStorageMap.clear() },
  }

  let currentState = initialState
  let resolveState = null
  let stateReady = !deferState
  const statePromise = new Promise((resolve) => { resolveState = resolve })
  const fetchMock = async (_url, init) => {
    const body = JSON.parse(init?.body ?? '{}')
    if (body.endpoint === 'state') {
      if (!stateReady) await statePromise
      return { ok: true, status: 200, json: async () => ({ ok: true, value: currentState }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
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

  const ctx = new Context()

  const slots = createSlotRegistry()
  const sessionsList = createSource({ phase: 'ready', byId: initialSessions })
  const workspacesList = createSource({
    phase: 'ready',
    state: 'idle',
    error: null,
    archivedSessionIds: [],
    pinnedSessionIds: [],
    items: initialWorkspaces,
  })
  const bindings = new Map()
  const sessionSnapshots = new Map()
  const uiSessionProviders = []

  const sessions = {
    list: sessionsList,
    fork: async () => 'forked-session',
    refresh: async () => {},
    refreshProjections: async () => {},
    binding: id => bindings.get(id),
  }
  const uiSession = {
    provide: (descriptor) => {
      uiSessionProviders.push(descriptor)
      for (const binding of bindings.values()) descriptor.resolve(binding)
      return () => {
        const at = uiSessionProviders.indexOf(descriptor)
        if (at !== -1) uiSessionProviders.splice(at, 1)
      }
    },
  }
  const uiConversation = new UiConversation(ctx, sessions)
  // Register DSH's built-in `'chat'` view (matching real `dsh-client-ui-chat`) so
  // `rebuildRegistry()` publishes updated `activeTargets` on view unload just like real DSH.
  uiConversation.views.register({
    target: 'chat',
    create: () => ({
      replace: ({ nodes }) => ({ nodes }),
      apply: ({ upserts }) => ({ nodes: upserts }),
    }),
    isActive: snapshot => (snapshot?.nodes?.length ?? 0) > 0,
  })

  const createSessionBinding = (sessionId, { blank = true, openState = 'open', running = false, cwd = '' } = {}) => {
    if (bindings.has(sessionId)) return bindings.get(sessionId)
    const scopeCtx = ctx.extend()
    const eventSource = createSource({ revision: 0, entries: [], hasMore: false, change: { kind: 'replace' } })
    const session = {
      id: sessionId,
      sessionId,
      blank,
      awaitingFirstTurn: false,
      running,
      openState,
      promptAttempted: false,
      cwd,
    }
    sessionSnapshots.set(sessionId, session)
    const binding = {
      sessionId,
      ctx: scopeCtx,
      eventSource,
      session: { getSnapshot: () => sessionSnapshots.get(sessionId), subscribe: () => () => {} },
    }
    bindings.set(sessionId, binding)
    // DSH's ui-conversation activates `'chat'` when binding a session (`apply.ts:326`).
    uiConversation.binding(binding).activate('chat')
    for (const provider of Array.from(uiSessionProviders)) provider.resolve(binding)
    return binding
  }

  // Register DSH's real slot hierarchy including `conversation.composer.bar` with its 9 child slots.
  const DshInputBar = function DshInputBar() { return null }
  slots.register({
    name: 'root',
    children: {
      'sidebar.workspaces': { kind: 'single', scope: 'root' },
      'sidebar.brand.mark': { kind: 'single', scope: 'root' },
      'sidebar.brand.name': { kind: 'single', scope: 'root' },
      'sidebar.footer.action': { kind: 'list', scope: 'root' },
      'settings.trigger': { kind: 'single', scope: 'root' },
      'settings.launcher': { kind: 'single', scope: 'root' },
      'shell.overlay': { kind: 'list', scope: 'root' },
      'conversation.session.header': { kind: 'single', scope: 'session' },
      'conversation.view': { kind: 'list', scope: 'session' },
      'conversation.composer': { kind: 'chain', scope: 'session' },
      'conversation.composer.bar': { kind: 'single', scope: 'session-maybe' },
      'conversation.input.dock': { kind: 'list', scope: 'session' },
    },
  }, () => null)
  slots.register({
    name: 'conversation.composer.bar',
    children: INPUT_BAR_CHILDREN,
  }, DshInputBar)
  slots.register({
    name: 'conversation.view',
    id: 'chat',
  }, () => null)

  const openMainSession = (sessionId, opts = {}) => {
    const prev = sessionsList.getSnapshot().byId
    const nextById = {}
    for (const [id, row] of Object.entries(prev)) {
      nextById[id] = { ...row, retainedBy: { ...row.retainedBy, mainView: 0 } }
    }
    const existing = nextById[sessionId] ?? { id: sessionId, blank: true, cwd: opts.cwd ?? '' }
    nextById[sessionId] = {
      ...existing,
      ...(opts.blank === undefined ? {} : { blank: opts.blank }),
      ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
      retainedBy: { ...existing.retainedBy, mainView: 1 },
    }
    createSessionBinding(sessionId, {
      blank: nextById[sessionId].blank,
      cwd: nextById[sessionId].cwd,
      openState: opts.openState ?? 'open',
      running: opts.running ?? false,
    })
    sessionsList.set({ phase: 'ready', byId: nextById })
  }

  const provideService = (name, value) => {
    class TestService extends Service {
      constructor(scope) {
        super(scope, name)
        Object.assign(this, value)
      }
    }
    ctx.plugin(TestService)
  }

  const localeSource = createSource({ locale: 'en', revision: 0 })
  provideService('slots', slots)
  provideService('sessions', sessions)
  provideService('uiSession', uiSession)
  provideService('uiWorkspace', { openSession: (id) => { openMainSession(id) } })
  provideService('workspaces', { list: workspacesList })
  provideService('theme', { overrideTokens: () => () => {} })
  provideService('layout', { selectPanel() {}, toggleSidebar() {}, panelInfo: createSource({ activePanelId: null }) })
  provideService('locale', { ...localeSource, bind: () => key => key })

  for (const [id, row] of Object.entries(initialSessions)) {
    createSessionBinding(id, { blank: row.blank !== false, cwd: row.cwd ?? '' })
  }

  let capturedActions = null
  const mod = { exports: {} }
  runInNewContext(clientBundle.outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    window: win,
    document: win.document,
    localStorage: storage,
    sessionStorage,
    navigator: win.navigator,
    Element: win.Element,
    HTMLElement: win.HTMLElement,
    Node: win.Node,
    Event: win.Event,
    CustomEvent: win.CustomEvent,
    MutationObserver: win.MutationObserver,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
    getComputedStyle: () => ({ width: '240px', getPropertyValue: () => '' }),
    fetch: fetchMock,
    URL,
    URLSearchParams,
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout,
    setInterval: trackedSetInterval,
    clearInterval: trackedClearInterval,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    queueMicrotask,
    Promise,
    console,
    require: (name) => {
      if (name === 'react') {
        return {
          Component: class {},
          Fragment: 'fragment',
          createContext: (initial) => ({ value: initial, Provider: ({ children }) => children }),
          useContext: c => c.value,
          useId: () => 'id',
          useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
          useEffect: () => {},
          useLayoutEffect: () => {},
          useRef: current => ({ current }),
          useMemo: fn => fn(),
          useCallback: fn => fn,
          useSyncExternalStore: (_sub, get) => get(),
          createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
        }
      }
      if (name === 'react-dom') return { createPortal: node => node }
      if (name === '@deepseek-ai/dsh-client-ui-primitives') return { MarkdownText: () => null }
      throw new Error(`unexpected require: ${name}`)
    },
  })

  const pluginFiber = ctx.plugin({
    name: 'ds-bot-test',
    inject: ['sessions', 'uiWorkspace', 'uiConversation', 'uiSession', 'slots', 'theme', 'layout'],
    apply: mod.exports.apply,
  })
  await flushMicrotasks(24)
  assert.ok(
    slots.entries('sidebar.workspaces').some(entry => (entry.options.priority ?? 0) < 0),
    'ds-bot client apply(ctx) must have mounted its sidebar slot',
  )

  const readActions = () => {
    if (capturedActions !== null) return capturedActions
    const botSidebar = slots.entries('sidebar.workspaces').find(entry => (entry.options.priority ?? 0) < 0)
    if (botSidebar?.inject) capturedActions = botSidebar.inject().actions
    return capturedActions
  }

  const evalFor = (sessionId, { composerBlock } = {}) => {
    const binding = bindings.get(sessionId)
    const convSnap = binding ? uiConversation.binding(binding).snapshot.getSnapshot() : undefined
    return evaluateComposerBar({
      sessionId,
      session: sessionSnapshots.get(sessionId),
      conversation: convSnap,
      summary: sessionsList.getSnapshot().byId[sessionId],
      workspaces: workspacesList.getSnapshot(),
      composerBlock,
    })
  }

  const deliverState = async (nextState) => {
    currentState = nextState
    stateReady = true
    resolveState()
    await flushMicrotasks(8)
  }

  let disposed = false
  const dispose = async () => {
    if (disposed) return
    disposed = true
    await pluginFiber.dispose()
    await ctx.stop?.()
    for (const id of timers) clearTimeout(id)
    for (const id of intervals) clearInterval(id)
    timers.clear()
    intervals.clear()
    dom.window.close()
  }

  return {
    ctx,
    slots,
    DshInputBar,
    uiConversation,
    sessionsList,
    workspacesList,
    openMainSession,
    readActions,
    evalFor,
    deliverState,
    dispose,
  }
}

const baseState = () => ({
  bots: [
    {
      id: 'bot-default',
      name: 'DefaultBot',
      main: true,
      sessionId: 'bot-default-p1',
      parts: ['bot-default-p1'],
    },
    {
      id: 'bot-custom',
      name: 'CustomDirBot',
      workDir: '/tmp/custom-work-dir',
      sessionId: 'bot-custom-p2',
      parts: ['bot-custom-p1', 'bot-custom-p2'],
      cleanParts: ['bot-custom-p1'],
    },
  ],
  rooms: [
    {
      id: 'room-custom',
      name: 'CustomRoom',
      workDir: '/tmp/custom-room-dir',
      members: ['bot-custom'],
      sessionId: 'room-custom-p2',
      parts: ['room-custom-p1', 'room-custom-p2'],
    },
  ],
  agents: [
    {
      id: 'agent-1',
      name: 'ClassicAgentTab',
      sessions: ['agent-s1'],
    },
  ],
  prefs: {},
})

test('blank /new-part Bot and group sessions with custom workDir stay editable instead of inert workspace-picker (#3524)', async (t) => {
  const h = await mountClientHarness({
    initialState: baseState(),
    initialWorkspaces: [
      { workspaceId: 'ws-team', path: '/tmp/team', title: 'DS Bot', sessionIds: ['bot-default-p1'] },
    ],
    initialSessions: {
      'bot-default-p1': { id: 'bot-default-p1', blank: false, cwd: '/tmp/team', retainedBy: { mainView: 0 } },
      'bot-custom-p2': { id: 'bot-custom-p2', blank: true, cwd: '/tmp/custom-work-dir', retainedBy: { mainView: 1 } },
      'room-custom-p2': { id: 'room-custom-p2', blank: true, cwd: '/tmp/custom-room-dir', retainedBy: { mainView: 0 } },
    },
  })
  t.after(() => h.dispose())

  // 1. Blank /new-part Bot session whose custom workDir is not in any DSH workspace.
  const botView = h.evalFor('bot-custom-p2')
  assert.equal(botView.inert, false, 'blank custom-workDir Bot /new-part must not be inert')
  assert.equal(botView.barProps.disabled, undefined, 'composer must remain editable')
  assert.equal(botView.barProps.onRequestWorkspace, undefined, 'must not hijack click into workspace picker')
  assert.notEqual(botView.barProps.placeholder, 'Choose a workspace to start')

  // 2. Blank /new-part Group session whose custom workDir is not in any DSH workspace.
  h.openMainSession('room-custom-p2', { blank: true, cwd: '/tmp/custom-room-dir' })
  await flushMicrotasks()
  const roomView = h.evalFor('room-custom-p2')
  assert.equal(roomView.inert, false, 'blank custom-workDir Group /new-part must not be inert')
  assert.equal(roomView.barProps.disabled, undefined)
  assert.equal(roomView.barProps.onRequestWorkspace, undefined)
})

test('cold reload with deferred roster still unlocks blank custom-workDir Bot session once roster arrives (#3524)', async (t) => {
  const h = await mountClientHarness({
    initialState: baseState(),
    deferState: true,
    initialWorkspaces: [
      { workspaceId: 'ws-team', path: '/tmp/team', title: 'DS Bot', sessionIds: ['bot-default-p1'] },
    ],
    initialSessions: {
      'bot-custom-p2': { id: 'bot-custom-p2', blank: true, cwd: '/tmp/custom-work-dir', retainedBy: { mainView: 1 } },
    },
  })
  t.after(() => h.dispose())

  // Roster arrives asynchronously after the blank session binding was already created.
  await h.deliverState(baseState())
  await flushMicrotasks()
  const botView = h.evalFor('bot-custom-p2')
  assert.equal(botView.inert, false, 'blank custom-workDir Bot unlocks once roster loads')
  assert.equal(botView.barProps.disabled, undefined)
  assert.equal(botView.barProps.onRequestWorkspace, undefined)
})

test('real composerBlock (e.g. missing model) is preserved and not masked by workspace-picker inert (#3524)', async (t) => {
  const h = await mountClientHarness({
    initialState: baseState(),
    initialWorkspaces: [
      { workspaceId: 'ws-team', path: '/tmp/team', title: 'DS Bot', sessionIds: ['bot-default-p1'] },
    ],
    initialSessions: {
      'bot-custom-p2': { id: 'bot-custom-p2', blank: true, cwd: '/tmp/custom-work-dir', retainedBy: { mainView: 1 } },
    },
  })
  t.after(() => h.dispose())

  const block = { reason: 'Select a model' }
  const blockedView = h.evalFor('bot-custom-p2', { composerBlock: block })
  assert.equal(blockedView.inert, false, 'workspace-picker inert must not shadow composerBlock')
  assert.equal(blockedView.blocked, true, 'real composerBlock must remain active')
  assert.deepEqual(blockedView.barProps.blocked, block)
  assert.equal(blockedView.barProps.placeholder, 'Select a model')
  assert.equal(blockedView.barProps.disabled, undefined)
  assert.equal(blockedView.barProps.onRequestWorkspace, undefined)
})

test('DSH Agent tabs, unknown workspace-less sessions, and Classic Agent mode preserve native workspace-picker inert (#3524)', async (t) => {
  const h = await mountClientHarness({
    initialState: baseState(),
    initialWorkspaces: [
      { workspaceId: 'ws-team', path: '/tmp/team', title: 'DS Bot', sessionIds: ['bot-default-p1'] },
    ],
    initialSessions: {
      'bot-custom-p2': { id: 'bot-custom-p2', blank: true, cwd: '/tmp/custom-work-dir', retainedBy: { mainView: 1 } },
    },
  })
  t.after(() => h.dispose())

  // Bot session starts unlocked in Bot mode.
  assert.equal(h.evalFor('bot-custom-p2').inert, false)

  // 1. Switching to a workspace-less DSH Agent tab (`roster.agentOf`) keeps native inert picker.
  h.openMainSession('agent-s1', { blank: true, cwd: '/tmp/deleted-ws' })
  await flushMicrotasks()
  const agentTab = h.evalFor('agent-s1')
  assert.equal(agentTab.inert, true, 'workspace-less DSH Agent tab must keep workspace picker')
  assert.equal(agentTab.barProps.disabled, true)
  assert.equal(typeof agentTab.barProps.onRequestWorkspace, 'function')

  // 2. Switching to an unknown/external workspace-less blank session keeps native inert picker.
  h.openMainSession('external-blank-1', { blank: true, cwd: '/tmp/unknown' })
  await flushMicrotasks()
  const externalView = h.evalFor('external-blank-1')
  assert.equal(externalView.inert, true, 'non-DS-Bot workspace-less session must keep workspace picker')
  assert.equal(externalView.barProps.disabled, true)
  assert.equal(typeof externalView.barProps.onRequestWorkspace, 'function')

  // 3. Switching surface to Classic Agent mode tears down the Bot view cleanly, restoring native DSH behavior.
  const actions = h.readActions()
  assert.equal(typeof actions?.setSurface, 'function')
  h.openMainSession('bot-custom-p2', { blank: true, cwd: '/tmp/custom-work-dir' })
  await flushMicrotasks()
  assert.equal(h.evalFor('bot-custom-p2').inert, false)

  actions.setSurface('agent')
  await flushMicrotasks()
  assert.equal(h.evalFor('bot-custom-p2').inert, true, 'Classic Agent mode cleanly restores native DSH blank behavior')
  h.openMainSession('classic-blank-1', { blank: true, cwd: '' })
  await flushMicrotasks()
  assert.equal(h.evalFor('classic-blank-1').inert, true)
  assert.equal(h.evalFor('classic-blank-1').barProps.disabled, true)

  // 4. Returning to Bot mode immediately unlocks the blank custom-workDir Bot session again.
  actions.setSurface('bot')
  h.openMainSession('bot-custom-p2', { blank: true, cwd: '/tmp/custom-work-dir' })
  await flushMicrotasks()
  assert.equal(h.evalFor('bot-custom-p2').inert, false, 'returning to Bot mode unlocks blank custom-workDir Bot')
})

test('DSH InputBar child-slot ownership and conversation.view tabs remain completely intact (#3524)', async (t) => {
  const h = await mountClientHarness({
    initialState: baseState(),
    initialWorkspaces: [
      { workspaceId: 'ws-team', path: '/tmp/team', title: 'DS Bot', sessionIds: ['bot-default-p1'] },
    ],
    initialSessions: {
      'bot-custom-p2': { id: 'bot-custom-p2', blank: true, cwd: '/tmp/custom-work-dir', retainedBy: { mainView: 1 } },
    },
  })
  t.after(() => h.dispose())

  // DSH's original InputBar stays the winning occupant of `conversation.composer.bar` with all 9 child slots declared.
  const barWinners = h.slots.entriesOfSlot('conversation.composer.bar')
  assert.equal(barWinners.length, 1)
  assert.equal(barWinners[0].component, h.DshInputBar)
  for (const childKey of Object.keys(INPUT_BAR_CHILDREN)) {
    assert.ok(h.slots.spec(childKey) !== undefined, `child slot ${childKey} remains declared`)
  }
  // No phantom View tab added to `conversation.view` and no toolCallFocus hijacking in `uiConversation.views`.
  assert.deepEqual(h.slots.entries('conversation.view').map(e => e.options.id), ['chat'])
  for (const def of h.uiConversation.views.entries()) {
    assert.equal(def.toolCallFocus, undefined)
  }

  // Disposing the plugin cleanly removes any registered view definition.
  await h.dispose()
  assert.deepEqual(h.uiConversation.views.entries().map(def => def.target), ['chat'])
})
