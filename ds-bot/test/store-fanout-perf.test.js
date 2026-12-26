import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { createSource, indexRoster, mainViewIdOf, roomsByBotOf } from '../src/client/sources.js'
import { sameLiveEntry, teamActions } from '../src/client/team-core/actions.js'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, 'dev', 'harness'), 'package.json'))('jsdom')

const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
const tick = () => new Promise(resolve => setImmediate(resolve))

function makeStorage() {
  const map = new Map()
  return {
    map,
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
    removeItem: (key) => { map.delete(key) },
    clear: () => { map.clear() },
  }
}

async function bundleClient(contents, extraGlobals = {}, reactOverrides = {}) {
  const bundled = await build({
    stdin: { contents, resolveDir: PLUGIN },
    bundle: true,
    format: 'cjs',
    platform: 'node',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const mod = { exports: {} }
  const states = []
  const refs = []
  const callbacks = []
  const memos = []
  const effectSlots = []
  const pendingEffects = []
  let stateCursor = 0
  let refCursor = 0
  let callbackCursor = 0
  let memoCursor = 0
  let effectCursor = 0
  const scheduleEffect = (fn, deps) => {
    const idx = effectCursor++
    const prev = effectSlots[idx]
    if (!prev || deps === undefined || !sameDeps(prev.deps, deps)) {
      pendingEffects.push({ idx, fn, deps })
    }
  }
  const react = {
    Component: class {},
    Fragment: 'fragment',
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    createContext: (initial) => {
      const ctx = { value: initial }
      ctx.Provider = ({ value, children }) => { ctx.value = value; return children }
      return ctx
    },
    useContext: ctx => ctx.value,
    useId: () => 'test-id',
    useCallback: (fn, deps) => {
      const idx = callbackCursor++
      const prev = callbacks[idx]
      if (!prev || deps === undefined || !sameDeps(prev.deps, deps)) {
        callbacks[idx] = { fn, deps }
      }
      return callbacks[idx].fn
    },
    useMemo: (make, deps) => {
      const idx = memoCursor++
      const prev = memos[idx]
      if (!prev || deps === undefined || !sameDeps(prev.deps, deps)) {
        memos[idx] = { value: make(), deps }
      }
      return memos[idx].value
    },
    useRef: (initial) => {
      const idx = refCursor++
      if (!(idx in refs)) refs[idx] = { current: initial }
      return refs[idx]
    },
    useState: (initial) => {
      const idx = stateCursor++
      if (!(idx in states)) states[idx] = typeof initial === 'function' ? initial() : initial
      const setState = (next) => {
        states[idx] = typeof next === 'function' ? next(states[idx]) : next
      }
      return [states[idx], setState]
    },
    useEffect: scheduleEffect,
    useLayoutEffect: scheduleEffect,
    useSyncExternalStore: (_sub, get) => get(),
    ...reactOverrides,
  }
  const platform = {
    react,
    'react-dom': { createPortal: node => node },
    '@deepseek-ai/dsh-client-ui-primitives': { MarkdownText: () => null },
  }
  const vmSandbox = {
    module: mod,
    exports: mod.exports,
    URL,
    URLSearchParams,
    Blob,
    TextEncoder,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: cb => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: id => clearTimeout(id),
    AbortController,
    AbortSignal,
    queueMicrotask,
    btoa,
    atob,
    console,
    require: (name) => {
      if (name in platform) return platform[name]
      throw new Error(`unexpected require ${name}`)
    },
  }
  Object.defineProperties(vmSandbox, Object.getOwnPropertyDescriptors(extraGlobals))
  runInNewContext(bundled.outputFiles[0].text, vmSandbox)
  return {
    exports: mod.exports,
    resetRender: () => { stateCursor = 0; refCursor = 0; callbackCursor = 0; memoCursor = 0; effectCursor = 0 },
    flushEffects: () => {
      while (pendingEffects.length > 0) {
        const { idx, fn, deps } = pendingEffects.shift()
        if (typeof effectSlots[idx]?.cleanup === 'function') effectSlots[idx].cleanup()
        const cleanup = fn()
        effectSlots[idx] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : null }
      }
    },
    unmount: () => {
      for (const slot of effectSlots) {
        if (typeof slot?.cleanup === 'function') slot.cleanup()
      }
      effectSlots.length = 0
    },
  }
}

// -------------------------------------------------------------------------
// 1. mainViewIdOf: memoization, null/empty safety, and call-site parity

test('mainViewIdOf handles null/empty inputs, memoizes per list.byId reference, and avoids Object.values allocations', () => {
  assert.equal(mainViewIdOf(null), null)
  assert.equal(mainViewIdOf(undefined), null)
  assert.equal(mainViewIdOf({}), null)
  assert.equal(mainViewIdOf({ byId: null }), null)
  assert.equal(mainViewIdOf({ byId: {} }), null)
  assert.equal(mainViewIdOf({ byId: { s1: { id: 's1', retainedBy: { mainView: 0 } } } }), null)
  assert.equal(mainViewIdOf({ byId: { s1: { retainedBy: { mainView: 2 } } } }), 's1')

  // Verify WeakMap memoization: ownKeys runs only once per `byId` object reference.
  let ownKeyReads = 0
  const rawById = {
    s1: { id: 's1', retainedBy: { mainView: 0 } },
    s2: { id: 's2', retainedBy: { mainView: 1 } },
    s3: { id: 's3', retainedBy: { mainView: 1 } },
  }
  const trackedById = new Proxy(rawById, {
    ownKeys(target) {
      ownKeyReads += 1
      return Reflect.ownKeys(target)
    },
  })
  const listA = { ids: ['s1', 's2', 's3'], byId: trackedById }
  const listB = { ids: ['s1', 's2', 's3'], byId: trackedById }

  assert.equal(mainViewIdOf(listA), 's2')
  assert.equal(mainViewIdOf(listA), 's2')
  assert.equal(mainViewIdOf(listB), 's2')
  assert.equal(ownKeyReads, 1, 'same byId reference should only be scanned once')

  // A new byId reference recomputes cleanly.
  const listC = {
    ids: ['s1', 's2', 's3'],
    byId: {
      s1: { id: 's1', retainedBy: { mainView: 0 } },
      s2: { id: 's2', retainedBy: { mainView: 0 } },
      s3: { id: 's3', retainedBy: { mainView: 1 } },
    },
  }
  assert.equal(mainViewIdOf(listC), 's3')

  // Null results are also memoized per byId reference.
  let nullOwnKeyReads = 0
  const emptyById = new Proxy({ s1: { id: 's1', retainedBy: {} } }, {
    ownKeys(target) {
      nullOwnKeyReads += 1
      return Reflect.ownKeys(target)
    },
  })
  assert.equal(mainViewIdOf({ byId: emptyById }), null)
  assert.equal(mainViewIdOf({ byId: emptyById }), null)
  assert.equal(nullOwnKeyReads, 1, 'null result should be cached per byId reference')
})

test('overlays, notification-watcher, and side-app-opens select mainView session via mainViewIdOf without Object.values scans', async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' })
  const mod = await bundleClient(
    [
      "export { Overlays } from './src/client/overlays.js'",
      "export { NotificationWatcher } from './src/client/notification-watcher.js'",
      "export { SideAppOpens } from './src/client/side-app-opens.js'",
    ].join('\n'),
    {
      window: dom.window,
      document: dom.window.document,
      localStorage: makeStorage(),
      navigator: dom.window.navigator,
    },
  )

  const rawById = {
    s1: { id: 's1', retainedBy: { mainView: 0 } },
    s2: { id: 's2', retainedBy: { mainView: 1 } },
  }
  let ownKeyReads = 0
  const trackedById = new Proxy(rawById, {
    ownKeys(target) {
      ownKeyReads += 1
      return Reflect.ownKeys(target)
    },
  })
  const sessions = { ids: ['s1', 's2'], byId: trackedById }
  const roster = indexRoster({ bots: [{ id: 's1', name: 'A' }, { id: 's2', name: 'B' }], rooms: [], agents: [], mainBotId: 's1', mainBotIds: ['s1'] })

  const seenByOverlays = []
  const seenByWatcher = []
  const seenBySideApp = []

  mod.resetRender()
  mod.exports.Overlays({
    useRoster: pick => pick(roster),
    useUi: pick => pick({}),
    useSessions: (pick) => { const v = pick(sessions); seenByOverlays.push(v); return v },
    useSessionStatus: pick => pick(new Map()),
    useActivity: pick => pick({}),
    useWork: pick => pick({}),
    useComputer: pick => pick({}),
    useRegistry: pick => pick(0),
    useBrowserPages: pick => pick({}),
    useBrowserTabs: pick => pick({}),
    useBrowserHolds: pick => pick({}),
    useBotCompletions: pick => pick({}),
    actions: {},
  })

  mod.resetRender()
  mod.exports.NotificationWatcher({
    useSessions: (pick) => { const v = pick(sessions); seenByWatcher.push(v); return v },
    useSessionStatus: pick => pick(new Map()),
    useRoster: pick => pick(roster),
    useWork: pick => pick({}),
    useBotCompletions: pick => pick({}),
    useRegistry: pick => pick(0),
    actions: {},
  })

  mod.resetRender()
  mod.exports.SideAppOpens({
    useRoster: pick => pick(roster),
    useSessions: (pick) => { const v = pick(sessions); seenBySideApp.push(v); return v },
    actions: { openSideApp() {} },
  })

  assert.equal(seenByOverlays[0], 's2')
  assert.equal(seenByWatcher[0], 's2')
  assert.equal(seenBySideApp[0], 's2')
  assert.equal(ownKeyReads, 1, 'all three consumers share the single WeakMap-cached mainViewIdOf scan')
})

// -------------------------------------------------------------------------
// 2. roomsByBotOf: memoization, safety, and shape parity with BotRow / SectionBlock

test('roomsByBotOf memoizes per work.rooms reference, skips malformed entries, and preserves exact row shape', () => {
  assert.equal(roomsByBotOf(null).size, 0)
  assert.equal(roomsByBotOf(undefined).size, 0)
  assert.equal(roomsByBotOf({}).size, 0)
  assert.equal(roomsByBotOf({ rooms: null }).size, 0)

  let ownKeyReads = 0
  const rawRooms = {
    r1: [
      { botId: 'b1', tool: 'read', said: 'Checking', note: 'src/a.js', target: 'a.js', switching: false, since: 100 },
      { self: true, tool: 'ignored' },
      { botId: 'b2', tool: 'edit', since: 200 },
    ],
    r2: [
      { botId: 'b1', tool: 'bash', target: 'tests', since: 300 },
    ],
    rBad: null,
  }
  const trackedRooms = new Proxy(rawRooms, {
    ownKeys(target) {
      ownKeyReads += 1
      return Reflect.ownKeys(target)
    },
  })

  const map1 = roomsByBotOf({ rooms: trackedRooms })
  const map2 = roomsByBotOf({ rooms: trackedRooms })
  assert.equal(map1, map2, 'same work.rooms reference returns cached Map')
  assert.equal(ownKeyReads, 1, 'work.rooms scanned only once')

  assert.deepEqual(map1.get('b1'), [
    { roomId: 'r1', botId: 'b1', tool: 'read', said: 'Checking', note: 'src/a.js', target: 'a.js', switching: false, since: 100 },
    { roomId: 'r2', botId: 'b1', tool: 'bash', target: 'tests', since: 300 },
  ])
  assert.deepEqual(map1.get('b2'), [
    { roomId: 'r1', botId: 'b2', tool: 'edit', since: 200 },
  ])
  assert.equal(map1.get('b3'), undefined)

  // New work.rooms reference builds a fresh index.
  const map3 = roomsByBotOf({ rooms: { r2: [{ botId: 'b3', tool: 'search', since: 400 }] } })
  assert.notEqual(map3, map1)
  assert.equal(map3.get('b1'), undefined)
  assert.deepEqual(map3.get('b3'), [{ roomId: 'r2', botId: 'b3', tool: 'search', since: 400 }])
})

// -------------------------------------------------------------------------
// 3. TeamSidebar ordering key: order-preserving updatedAt bumps do NOT change key;
//    actual reorders DO change key; SectionBlock & BotRow work indicators stay accurate.

test('TeamSidebar teamOrderKey stays invariant across order-preserving updatedAt bumps and changes on reorder', async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' })
  const mod = await bundleClient(
    "export { TeamSidebar, teamOrderKey } from './src/client/sidebar.js'",
    { window: dom.window, document: dom.window.document, localStorage: makeStorage() },
  )
  const { TeamSidebar, teamOrderKey } = mod.exports

  const roster = indexRoster({
    mainBotId: 'main',
    mainBotIds: ['main'],
    exchangeTurns: {},
    inbox: [],
    botTails: {},
    secretRequests: {},
    bots: [
      { id: 'main', name: 'Main', createdAt: 1 },
      { id: 'b1', name: 'Alpha', createdAt: 10, sectionId: 'sec1' },
      { id: 'b2', name: 'Beta', createdAt: 20, sectionId: 'sec1' },
      { id: 'b3', name: 'Gamma', createdAt: 30, pinned: true, pinOrder: 0 },
    ],
    rooms: [
      { id: 'r1', name: 'Ops', members: ['b1', 'b2'], createdAt: 15, sectionId: 'sec1' },
    ],
    agents: [
      { id: 'a1', sessions: ['as1', 'as2'], createdAt: 5 },
    ],
    sections: [{ id: 'sec1', name: 'Team', collapsed: false }],
  })

  const makeSessions = (times) => ({
    ids: Object.keys(times),
    byId: Object.fromEntries(Object.entries(times).map(([id, updatedAt]) => [id, { id, updatedAt, retainedBy: id === 'main' ? { mainView: 1 } : {} }])),
  })

  // Initial order: pinned b3 first, then b2 (3000), r1 (2000), b1 (1000), a1 (500)
  const s1 = makeSessions({ main: 100, b1: 1000, b2: 3000, b3: 50, r1: 2000, as1: 500, bg99: 99999 })
  const k1 = teamOrderKey(roster, s1)
  assert.equal(k1, 'bot:b3\0bot:b2\0room:r1\0bot:b1\0agent:a1')

  // Order-preserving bumps: top unpinned bot b2 keeps streaming, pinned b3 bumps,
  // main bot bumps, unrelated background session bg99 bumps -> orderKey MUST NOT change!
  const s2 = makeSessions({ main: 9999, b1: 1000, b2: 3500, b3: 9999, r1: 2000, as1: 500, bg99: 123456 })
  const k2 = teamOrderKey(roster, s2)
  assert.equal(k2, k1, 'order-preserving updatedAt bumps must produce the exact same orderKey')

  // Small bump on b1 that stays below r1 (1500 < 2000) -> still order-preserving!
  const s3 = makeSessions({ main: 9999, b1: 1500, b2: 3500, b3: 9999, r1: 2000, as1: 500, bg99: 123456 })
  assert.equal(teamOrderKey(roster, s3), k1)

  // Actual reorder: b1 overtakes b2 (4000 > 3500) -> orderKey MUST change!
  const s4 = makeSessions({ main: 9999, b1: 4000, b2: 3500, b3: 9999, r1: 2000, as1: 500, bg99: 123456 })
  const k4 = teamOrderKey(roster, s4)
  assert.equal(k4, 'bot:b3\0bot:b1\0bot:b2\0room:r1\0agent:a1')
  assert.notEqual(k4, k1)

  // Verify TeamSidebar itself emits stable selector outputs on order-preserving ticks
  // and updates its rendered SectionBlock entries on reorder.
  const collectedKeys = []
  const renderEntries = (sessions) => {
    mod.resetRender()
    const tree = TeamSidebar({
      wide: true,
      useRoster: pick => pick(roster),
      useUi: pick => pick({ unread: {} }),
      useSessions: (pick) => {
        const res = pick(sessions)
        if (typeof res === 'string' && res.includes(':')) collectedKeys.push(res)
        return res
      },
      useSessionStatus: pick => pick(new Map()),
      useSessionRetainInfo: () => false,
      useActivity: pick => pick({}),
      useWork: pick => pick({ rooms: { r1: [{ botId: 'b1', tool: 'read', since: 100 }] } }),
      useBotCompletions: pick => pick({}),
      useRegistry: pick => pick(0),
      useFrame: pick => pick({ viewport: 1280, sidebarWidth: 260, collapsedWidth: 0 }),
      useSidebarPref: pick => pick('open'),
      useUpdate: () => ({}),
      actions: { openSession() {}, openMenu() {} },
    })
    const sectionEntries = []
    let sectionNode = null
    const walk = (node) => {
      if (!node || typeof node !== 'object') return
      if (Array.isArray(node)) { node.forEach(walk); return }
      if (node.props?.section?.id === 'sec1' && Array.isArray(node.props?.entries)) {
        sectionNode = node
        sectionEntries.push(...node.props.entries.map(e => `${e.kind}:${e.item.id}`))
      }
      walk(node.props?.children)
      walk(node.children)
    }
    walk(tree)
    return { sectionEntries, sectionNode }
  }

  const before = renderEntries(s1)
  const same = renderEntries(s2)
  const after = renderEntries(s4)

  assert.deepEqual(before.sectionEntries, ['bot:b2', 'room:r1', 'bot:b1'])
  assert.deepEqual(same.sectionEntries, ['bot:b2', 'room:r1', 'bot:b1'])
  assert.deepEqual(after.sectionEntries, ['bot:b1', 'bot:b2', 'room:r1'])
  assert.equal(collectedKeys[0], collectedKeys[1], 'TeamSidebar orderKey selector is identical across order-preserving ticks')
  assert.notEqual(collectedKeys[1], collectedKeys[2], 'TeamSidebar orderKey selector changes when order changes')
  assert.ok(before.sectionNode, 'SectionBlock should be rendered')

  // Verify SectionBlock + BotRow share a single roomsByBotOf scan across a work snapshot.
  let workRoomsScans = 0
  const trackedRooms = new Proxy({ r1: [{ botId: 'b1', tool: 'read', since: 100 }] }, {
    ownKeys(target) {
      workRoomsScans += 1
      return Reflect.ownKeys(target)
    },
  })
  const trackedWork = { rooms: trackedRooms }
  const sectionProps = {
    ...before.sectionNode.props,
    section: { ...before.sectionNode.props.section, collapsed: false },
    rowProps: {
      ...before.sectionNode.props.rowProps,
      useWork: pick => pick(trackedWork),
    },
  }
  mod.resetRender()
  const renderedSection = before.sectionNode.type(sectionProps)
  const botRows = []
  const collectBotRows = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach(collectBotRows); return }
    if (node.type?.name === 'BotRow') botRows.push(node)
    collectBotRows(node.props?.children)
    collectBotRows(node.children)
  }
  collectBotRows(renderedSection)
  assert.equal(botRows.length, 2, 'SectionBlock should render both bots in sec1')
  for (const row of botRows) {
    mod.resetRender()
    row.type(row.props)
  }
  assert.equal(workRoomsScans, 1, 'SectionBlock and all BotRow instances share one WeakMap-memoized roomsByBotOf scan')
})

// -------------------------------------------------------------------------
// 4. installTheme: skips CSS rebuilds on unchanged inputs; rebuilds on real changes

test('installTheme skips CSS rebuilds on background session ticks and rebuilds when chat background, prefs, registry, or picture changes', async () => {
  const dom = new JSDOM('<!doctype html><head></head><body><div id="root"></div></body>', { url: 'http://localhost/' })
  const { window } = dom
  const { document } = window
  Object.defineProperty(document, 'hidden', { configurable: true, value: false })
  const storage = makeStorage()
  Object.defineProperty(window, 'localStorage', { configurable: true, value: storage })
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  })

  let fakeNow = 1_700_000_000_000
  const origDateNow = Date.now
  class FakeDate extends Date {
    static now() { return fakeNow }
  }
  Date.now = () => fakeNow
  let pictureResolve = null
  let pictureReject = null
  let pictureCalls = 0
  let rosterState = {
    revision: 1,
    mainBotId: 'b1',
    mainBotIds: ['b1'],
    bots: [
      { id: 'b1', name: 'Alpha', background: { kind: 'color', color: '#112233' } },
      { id: 'b2', name: 'Beta', background: { kind: 'color', color: '#445566' } },
      { id: 'b3', name: 'Gamma', background: { kind: 'image', image: 'a'.repeat(64), fit: 'cover' } },
      { id: 'b4', name: 'Delta', background: { kind: 'image', image: 'b'.repeat(64), fit: 'cover' } },
    ],
    rooms: [],
    agents: [],
    prefs: { theme: 'deepseek', accent: '#4d6bfe' },
  }

  const rpc = async (endpoint) => {
    if (endpoint === 'state') return rosterState
    if (endpoint === 'background-picture') {
      pictureCalls += 1
      return new Promise((resolve, reject) => {
        pictureResolve = resolve
        pictureReject = reject
      })
    }
    return {}
  }

  const fetchMock = async (_url, init) => {
    const body = JSON.parse(init?.body ?? '{}')
    const value = await rpc(body.endpoint, body.payload)
    return { ok: true, status: 200, json: async () => ({ ok: true, value }) }
  }

  const sessionsList = createSource({
    ids: ['b1', 'b2', 'b3', 'b4', 'bg1'],
    byId: {
      b1: { id: 'b1', updatedAt: 100, retainedBy: { mainView: 1 } },
      b2: { id: 'b2', updatedAt: 100, retainedBy: { mainView: 0 } },
      b3: { id: 'b3', updatedAt: 100, retainedBy: { mainView: 0 } },
      b4: { id: 'b4', updatedAt: 100, retainedBy: { mainView: 0 } },
      bg1: { id: 'bg1', updatedAt: 100, retainedBy: { mainView: 0 } },
    },
  })

  let overrideTokenCalls = 0
  let stringifyCalls = 0
  const TrackedJSON = {
    parse: JSON.parse.bind(JSON),
    stringify: (...args) => {
      stringifyCalls += 1
      return JSON.stringify(...args)
    },
  }

  const effectDisposers = []
  const slotsMap = new Map()
  const ctx = {
    get: (name) => {
      if (name === 'locale') {
        const source = createSource({ locale: 'en', revision: 0 })
        return { ...source, bind: () => key => key }
      }
      return undefined
    },
    on: () => () => {},
    effect: (fn, label) => {
      const dispose = fn()
      effectDisposers.push({ label, dispose })
      return { dispose: () => { if (typeof dispose === 'function') dispose() } }
    },
    inject: () => ({ dispose() {} }),
    theme: {
      overrideTokens: () => {
        overrideTokenCalls += 1
        return () => {}
      },
    },
    layout: { selectPanel() {}, toggleSidebar() {} },
    uiWorkspace: { openSession() {} },
    uiConversation: {},
    slots: {
      entries: name => slotsMap.get(name) ?? [],
      subscribe: () => () => {},
      inject: (_name, register) => { register(); return () => {} },
      register: (spec, component) => {
        const list = slotsMap.get(spec.name) ?? []
        list.push({ ...spec, component })
        slotsMap.set(spec.name, list)
        return () => {}
      },
      spec: () => ({}),
    },
    sessions: {
      list: sessionsList,
      fork: async () => 'forked',
      refresh: async () => {},
      refreshProjections: async () => {},
      binding: () => undefined,
    },
  }

  const origCreateObjectURL = URL.createObjectURL
  const origRevokeObjectURL = URL.revokeObjectURL
  let objectUrlSeq = 0
  const sandboxURL = Object.assign(URL, {
    createObjectURL: () => `blob:test-${++objectUrlSeq}`,
    revokeObjectURL: () => {},
  })

  try {
    const loaded = await bundleClient("export { apply } from './src/client/index.js'", {
      window,
      document,
      localStorage: storage,
      navigator: window.navigator,
      Element: window.Element,
      HTMLElement: window.HTMLElement,
      Node: window.Node,
      Event: window.Event,
      CustomEvent: window.CustomEvent,
      MutationObserver: window.MutationObserver,
      ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
      IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
      getComputedStyle: () => ({ width: '240px', getPropertyValue: () => '' }),
      fetch: fetchMock,
      JSON: TrackedJSON,
      URL: sandboxURL,
      Date: FakeDate,
      setTimeout: () => 0,
      clearTimeout: () => {},
      setInterval: () => 0,
      clearInterval: () => {},
      requestAnimationFrame: () => 0,
      cancelAnimationFrame: () => {},
    })

    loaded.exports.apply(ctx)
    await tick()
    await tick()

    const appearanceEl = [...document.head.querySelectorAll('style')].find(el => el.dataset?.dshBot === 'appearance')
    assert.ok(appearanceEl, 'appearance style tag should be mounted')
    assert.match(appearanceEl.textContent, /#112233/, 'initial chat background should be rendered')

    // 50 background session ticks while mainView remains on b1 -> ZERO theme rebuilds!
    const stringifyBefore = stringifyCalls
    const tokensBefore = overrideTokenCalls
    for (let i = 1; i <= 50; i += 1) {
      sessionsList.set(prev => ({
        ids: prev.ids,
        byId: {
          ...prev.byId,
          bg1: { id: 'bg1', updatedAt: 100 + i, retainedBy: { mainView: 0 } },
        },
      }))
    }
    assert.equal(stringifyCalls, stringifyBefore, 'installTheme must not call JSON.stringify on unchanged background session ticks')
    assert.equal(overrideTokenCalls, tokensBefore, 'installTheme must not re-override tokens on unchanged background session ticks')

    // Switching mainView to b2 (different chat background) MUST rebuild appearance CSS.
    sessionsList.set(prev => ({
      ids: prev.ids,
      byId: {
        ...prev.byId,
        b1: { ...prev.byId.b1, retainedBy: { mainView: 0 } },
        b2: { ...prev.byId.b2, retainedBy: { mainView: 1 } },
      },
    }))
    assert.match(appearanceEl.textContent, /#445566/, 'switching mainView to a chat with a different background must rebuild appearance CSS')

    // Registering a custom theme bumps registry and MUST rebuild.
    const tokensBeforeReg = overrideTokenCalls
    const offCustom = window.dshBot.registerTheme('test-custom', {
      label: 'Test Custom',
      light: { bg: '#ffffff', sidebar: '#f5f5f5', text: '#111111', bubble: '#eeeeee', user: '#111111', userText: '#ffffff', accent: '#4d6bfe', card: '#fafafa' },
      dark: { bg: '#111111', sidebar: '#1a1a1a', text: '#f0f0f0', bubble: '#222222', user: '#4d6bfe', userText: '#ffffff', accent: '#4d6bfe', card: '#1f1f1f' },
    })
    assert.ok(overrideTokenCalls > tokensBeforeReg, 'registerTheme must trigger theme rebuild')
    offCustom()

    // Switching to b3 (image background): first paints without blob, then when
    // background-picture resolves asynchronously, onPictureLoaded MUST bypass the
    // input cache and paint the loaded blob URL!
    sessionsList.set(prev => ({
      ids: prev.ids,
      byId: {
        ...prev.byId,
        b2: { ...prev.byId.b2, retainedBy: { mainView: 0 } },
        b3: { ...prev.byId.b3, retainedBy: { mainView: 1 } },
      },
    }))
    assert.ok(typeof pictureResolve === 'function', 'background-picture RPC should be triggered')
    pictureResolve({ image: 'data:image/png;base64,iVBORw0KGgo=', mime: 'image/png' })
    await tick()
    await tick()
    assert.match(appearanceEl.textContent, /blob:test-/, 'async background picture resolution must repaint appearance CSS')

    // Switching to b4 (image background): reject first fetch, advance 10s (no retry),
    // advance 61s and fire an unrelated session tick -> MUST retry and repaint!
    const callsBeforeB4 = pictureCalls
    sessionsList.set(prev => ({
      ids: prev.ids,
      byId: {
        ...prev.byId,
        b3: { ...prev.byId.b3, retainedBy: { mainView: 0 } },
        b4: { ...prev.byId.b4, retainedBy: { mainView: 1 } },
      },
    }))
    assert.equal(pictureCalls, callsBeforeB4 + 1)
    pictureReject(new Error('offline'))
    await tick()
    await tick()

    fakeNow += 10_000
    sessionsList.set(prev => ({
      ids: prev.ids,
      byId: { ...prev.byId, bg1: { id: 'bg1', updatedAt: 201, retainedBy: { mainView: 0 } } },
    }))
    assert.equal(pictureCalls, callsBeforeB4 + 1, 'must not retry before RETRY_MS elapses')

    fakeNow += 51_000
    sessionsList.set(prev => ({
      ids: prev.ids,
      byId: { ...prev.byId, bg1: { id: 'bg1', updatedAt: 202, retainedBy: { mainView: 0 } } },
    }))
    assert.equal(pictureCalls, callsBeforeB4 + 2, 'must retry failed background-picture after RETRY_MS on store update')
    pictureResolve({ image: 'data:image/png;base64,iVBORw0KGgo=', mime: 'image/png' })
    await tick()
    await tick()
    assert.match(appearanceEl.textContent, /blob:test-2/, 'retried background picture resolution must repaint appearance CSS')

    while (effectDisposers.length > 0) {
      const { dispose } = effectDisposers.pop()
      if (typeof dispose === 'function') await dispose()
    }
  } finally {
    Date.now = origDateNow
    URL.createObjectURL = origCreateObjectURL
    URL.revokeObjectURL = origRevokeObjectURL
  }
})

// -------------------------------------------------------------------------
// 5. noteLive: shallow/structural diff skipping 'at' without JSON.stringify

test('sameLiveEntry and noteLive skip at, avoid redundant store updates, and detect all real diffs', () => {
  assert.equal(sameLiveEntry({ label: 'Searching', state: 'searching', at: 100 }, { label: 'Searching', state: 'searching' }), true)
  assert.equal(sameLiveEntry({ label: 'Searching', state: 'searching', at: 100 }, { label: 'Searching', state: 'searching', at: 999 }), true)
  assert.equal(sameLiveEntry({ label: 'Searching', state: 'searching', at: 100 }, { label: 'Editing', state: 'searching' }), false)
  assert.equal(sameLiveEntry({ text: true, at: 100 }, { text: true, len: 42 }), false)
  assert.equal(sameLiveEntry({ text: true, len: 42, at: 100 }, { text: true }), false)
  assert.equal(sameLiveEntry({ label: null, state: 'working', at: 100 }, { label: null, state: 'working' }), true)
  assert.equal(sameLiveEntry({ label: null, state: 'working', at: 100 }, { state: 'working' }), false)
  assert.equal(sameLiveEntry({ label: 'x', extra: undefined, at: 100 }, { label: 'x' }), true)
  assert.equal(sameLiveEntry({ label: 'x', at: 100 }, { label: 'x', extra: undefined }), true)
  assert.equal(sameLiveEntry({ label: 'x', extra: 'y', at: 100 }, { label: 'x', extra: undefined }), false)
  assert.equal(sameLiveEntry({ meta: { a: 1, b: [2, 3] }, at: 100 }, { meta: { a: 1, b: [2, 3] } }), true)
  assert.equal(sameLiveEntry({ meta: { a: 1, b: [2, 3] }, at: 100 }, { meta: { a: 1, b: [2, 4] } }), false)
  assert.equal(sameLiveEntry(undefined, { text: true }), false)
  assert.equal(sameLiveEntry(null, { text: true }), false)

  const live = createSource({})
  const roster = createSource(indexRoster({ bots: [], rooms: [], agents: [] }))
  const ui = createSource({})
  const cards = createSource({})
  const heldCards = createSource({})
  const turnClock = createSource({})
  const actions = teamActions({
    call: async () => ({}),
    after: p => p,
    partFor: id => id,
    roster,
    ui,
    live,
    cards,
    heldCards,
    turnClock,
  })

  let notifications = 0
  live.subscribe(() => { notifications += 1 })

  // Removing absent entry is a no-op.
  actions.noteLive('s1', 'tool:1', null)
  assert.equal(notifications, 0)

  // Initial insert notifies once and stamps `at`.
  actions.noteLive('s1', 'tool:1', { label: 'Reading', state: 'searching' })
  assert.equal(notifications, 1)
  const firstSnap = live.getSnapshot()
  const firstAt = firstSnap.s1['tool:1'].at
  assert.equal(typeof firstAt, 'number')

  // Identical payload (with or without a different `at`) is a no-op and preserves state identity.
  actions.noteLive('s1', 'tool:1', { label: 'Reading', state: 'searching' })
  actions.noteLive('s1', 'tool:1', { label: 'Reading', state: 'searching', at: firstAt + 5000 })
  assert.equal(notifications, 1)
  assert.equal(live.getSnapshot(), firstSnap)

  // Field addition triggers update and preserves original `at`.
  actions.noteLive('s1', 'tool:1', { label: 'Reading', state: 'searching', waiting: true })
  assert.equal(notifications, 2)
  assert.equal(live.getSnapshot().s1['tool:1'].at, firstAt)
  assert.equal(live.getSnapshot().s1['tool:1'].waiting, true)

  // Field removal triggers update.
  actions.noteLive('s1', 'tool:1', { label: 'Reading', state: 'searching' })
  assert.equal(notifications, 3)
  assert.equal('waiting' in live.getSnapshot().s1['tool:1'], false)

  // Field value change triggers update.
  actions.noteLive('s1', 'tool:1', { label: 'Writing', state: 'working' })
  assert.equal(notifications, 4)
  assert.equal(live.getSnapshot().s1['tool:1'].label, 'Writing')

  // Removal via null notifies once; second null is a no-op.
  actions.noteLive('s1', 'tool:1', null)
  assert.equal(notifications, 5)
  assert.equal(live.getSnapshot().s1['tool:1'], undefined)
  actions.noteLive('s1', 'tool:1', null)
  assert.equal(notifications, 5)
})
