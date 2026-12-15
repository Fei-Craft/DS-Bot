import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'
import {
  absorbSidebarQuotaChanged,
  absorbSidebarQuotaSnapshot,
  absorbSidebarQuotaWarm,
  getSidebarQuotaState,
  isSidebarQuotaRoute,
  resetSidebarQuotaStore,
  startSidebarQuotaSync,
  subscribeSidebarQuota,
  sidebarQuotaCheckpoint,
} from '../src/client/quota-store.js'
import {
  sidebarQuotaAriaLabel,
  sidebarQuotaCanOpen,
  sidebarQuotaSlotModel,
  tightestSidebarQuotaWindow,
} from '../src/client/sidebar-quota.js'

const okView = (remainingFraction, window = '5h', extra = {}) => ({
  status: 'ok',
  fetchedAt: Date.now(),
  groups: [{ label: null, description: null, windows: [{ window, remainingFraction, resetAt: null, disabled: false }] }],
  ...extra,
})

test('isSidebarQuotaRoute accepts the quota-capable routes and never Antigravity profiles', () => {
  for (const route of ['local-codex-cli', 'local-codex-cli@work', 'local-claude-code@home', 'local-grok-cli@team', 'local-antigravity']) {
    assert.equal(isSidebarQuotaRoute(route), true, route)
  }
  for (const route of ['local-antigravity@default', 'local-antigravity@pro', 'local-cursor-cli', 'local-acp-x', 'dsh', undefined, null, '']) {
    assert.equal(isSidebarQuotaRoute(route), false, String(route))
  }
})

test('tightestSidebarQuotaWindow picks the lowest remaining fraction and breaks ties 5h → weekly → monthly', () => {
  const view = {
    status: 'ok',
    groups: [
      { windows: [{ window: 'weekly', remainingFraction: 0.4 }, { window: '5h', remainingFraction: 0.4 }] },
      { windows: [{ window: 'monthly', remainingFraction: 0.4 }] },
    ],
  }
  assert.equal(tightestSidebarQuotaWindow(view).entry.window, '5h')
  const lower = { status: 'ok', groups: [{ windows: [{ window: 'weekly', remainingFraction: 0.1 }, { window: '5h', remainingFraction: 0.4 }] }] }
  assert.equal(tightestSidebarQuotaWindow(lower).entry.window, 'weekly')
  // disabled and null windows never compete; 0% is valid data.
  const withDisabled = { status: 'ok', groups: [{ windows: [{ window: '5h', remainingFraction: null }, { window: 'weekly', remainingFraction: 0.01, disabled: true }, { window: 'monthly', remainingFraction: 0 }] }] }
  assert.equal(tightestSidebarQuotaWindow(withDisabled).fraction, 0)
  assert.equal(tightestSidebarQuotaWindow({ status: 'error' }), null)
})

test('sidebarQuotaSlotModel maps tones and keeps 0% distinct from unknown (—)', () => {
  assert.deepEqual(sidebarQuotaSlotModel({ view: okView(0.5), meta: null }), { tone: 'ok', text: '50%', width: 50, aria: '5h 50%' })
  assert.equal(sidebarQuotaSlotModel({ view: okView(0.2), meta: null }).tone, 'warn')
  assert.equal(sidebarQuotaSlotModel({ view: okView(0.21), meta: null }).tone, 'ok')
  assert.deepEqual(sidebarQuotaSlotModel({ view: okView(0), meta: null }), { tone: 'danger', text: '0%', width: 0, aria: '5h 0%' })
  const unknown = sidebarQuotaSlotModel({ view: { status: 'ok', groups: [{ windows: [{ window: '5h', remainingFraction: null, disabled: false }] }] }, meta: null })
  assert.deepEqual(unknown, { tone: 'muted', text: '—', width: 0, aria: null })
  assert.equal(sidebarQuotaSlotModel({ view: { status: 'error', error: 'probe-failed' }, meta: null }).text, '—')
  // stale keeps the old value and its tone.
  assert.equal(sidebarQuotaSlotModel({ view: okView(0.05, '5h', { stale: true, staleError: 'timeout' }), meta: null }).tone, 'warn')
  assert.equal(sidebarQuotaAriaLabel({ view: okView(0.5), meta: null }), '5h 50%')
  assert.equal(sidebarQuotaAriaLabel({ view: null, meta: null }), 'Quota unavailable')
})

test('the three no-quota shapes hide the slot and the detail popover', () => {
  // 1. ordinary path unsupported/engine shell (groups: [])
  const unsupported = { status: 'unsupported', unsupportedReason: 'engine', groups: [] }
  assert.equal(sidebarQuotaSlotModel({ view: unsupported, meta: null }), null)
  assert.equal(sidebarQuotaCanOpen(unsupported), false)
  // 2. cachedOnly null + no-capability meta
  assert.equal(sidebarQuotaSlotModel({ view: null, meta: { exists: false, warmable: false, reason: 'no-capability' } }), null)
  // 3. sidebarWarm skipped with view null
  assert.equal(sidebarQuotaSlotModel({ view: null, meta: { exists: true, warmable: false, reason: 'not-signed-in' } }), null)
  assert.equal(sidebarQuotaSlotModel({ view: { status: 'ok', groups: [] }, meta: null }), null)
  assert.equal(sidebarQuotaCanOpen(null), false)
  assert.equal(sidebarQuotaCanOpen(okView(0.5)), true)
  assert.equal(sidebarQuotaCanOpen({ status: 'error', error: 'probe-failed' }), true)
})

test('sidebar quota store absorbs snapshots, warm answers and monotonic events per route', () => {
  resetSidebarQuotaStore()
  let calls = 0
  const off = subscribeSidebarQuota('local-codex-cli', () => { calls += 1 })
  absorbSidebarQuotaSnapshot({
    quotas: { 'local-codex-cli': null, 'local-codex-cli@work': null },
    meta: {
      'local-codex-cli': { exists: true, warmable: true, reason: null },
      'local-codex-cli@work': { exists: true, warmable: true, reason: null },
    },
  })
  assert.equal(getSidebarQuotaState('local-codex-cli').meta.warmable, true)
  absorbSidebarQuotaChanged({ quotas: { 'local-codex-cli': { view: okView(0.8), generation: 5 } } })
  assert.equal(getSidebarQuotaState('local-codex-cli').view.groups[0].windows[0].remainingFraction, 0.8)
  const before = getSidebarQuotaState('local-codex-cli')
  absorbSidebarQuotaChanged({ quotas: { 'local-codex-cli': { view: okView(0.1), generation: 4 } } })
  assert.equal(getSidebarQuotaState('local-codex-cli'), before, 'an older generation cannot overwrite a newer one')
  absorbSidebarQuotaChanged({ quotas: { 'local-codex-cli': { view: null, generation: 7 } } })
  assert.equal(getSidebarQuotaState('local-codex-cli').view, null)
  assert.ok(calls >= 3)
  // Another route's subscriber is not called by this route's churn.
  let other = 0
  const offOther = subscribeSidebarQuota('local-claude-code', () => { other += 1 })
  absorbSidebarQuotaChanged({ quotas: { 'local-codex-cli': { view: okView(0.3), generation: 8 } } })
  assert.equal(other, 0, 'a route change only wakes that route subscriber')
  offOther()
  off()
  absorbSidebarQuotaWarm({
    quotas: { 'local-codex-cli': okView(0.7) },
    skipped: { 'local-claude-code': { exists: true, warmable: false, reason: 'version', view: null } },
  })
  assert.equal(getSidebarQuotaState('local-codex-cli').view.groups[0].windows[0].remainingFraction, 0.7)
  assert.equal(getSidebarQuotaState('local-claude-code').meta.reason, 'version')
  assert.equal(sidebarQuotaCheckpoint() > 0, true)
})

test('sidebar quota sync reads cachedOnly first, then sidebarWarm only for warmable missing routes', async () => {
  resetSidebarQuotaStore()
  const calls = []
  const savedFetch = globalThis.fetch
  globalThis.fetch = async (_url, init) => {
    const request = JSON.parse(init.body)
    calls.push(request)
    if (request.endpoint === 'local-agent-quotas' && request.payload.cachedOnly === true) {
      return { ok: true, json: async () => ({ ok: true, value: { quotas: { 'local-codex-cli': null }, meta: { 'local-codex-cli': { exists: true, warmable: true, reason: null } } } }) }
    }
    if (request.endpoint === 'local-agent-quotas' && request.payload.sidebarWarm === true) {
      return { ok: true, json: async () => ({ ok: true, value: { quotas: { 'local-codex-cli': okView(0.66) }, skipped: {} } }) }
    }
    throw new Error(`unexpected endpoint ${request.endpoint}`)
  }
  try {
    const stop = startSidebarQuotaSync(['local-codex-cli'], { reconcileMs: 60_000, warmMs: 300_000 })
    await new Promise(resolve => setTimeout(resolve, 30))
    stop()
    assert.equal(calls[0].payload.cachedOnly, true)
    assert.deepEqual(calls[0].payload.routes, ['local-codex-cli'])
    assert.equal(calls.some(request => request.payload.sidebarWarm === true), true)
    assert.equal(getSidebarQuotaState('local-codex-cli').view.groups[0].windows[0].remainingFraction, 0.66)
  } finally {
    globalThis.fetch = savedFetch
  }
})

test('SidebarQuotaSlot renders the fixed slot from the route store and hides on no capability', async () => {
  const code = await loadClientBundle(`
    export { SidebarQuotaSlot, sidebarQuotaAriaLabel } from './src/client/sidebar-quota.js'
    export { absorbSidebarQuotaSnapshot, resetSidebarQuotaStore } from './src/client/quota-store.js'
  `)
  const harness = makeStatefulReact()
  const module = { exports: {} }
  runInNewContext(code, { module, exports: module.exports, require: name => (name === 'react' ? harness.React : name === 'react-dom' ? { createPortal: node => node } : {}) })
  const api = module.exports
  api.resetSidebarQuotaStore()
  api.absorbSidebarQuotaSnapshot({ quotas: { 'local-codex-cli': okView(0), 'local-antigravity@default': null }, meta: { 'local-codex-cli': { exists: true, warmable: true, reason: null } } })
  const tree = harness.render(harness.React.createElement(api.SidebarQuotaSlot, { route: 'local-codex-cli' }))
  const slot = JSON.stringify(tree)
  assert.ok(slot.includes('bt-sq'))
  assert.ok(slot.includes('data-tone":"danger"'))
  assert.ok(slot.includes('0%'))
  assert.ok(slot.includes('aria-hidden":"true"'))
  // Antigravity profile never gets a slot even though a global exists.
  const noSlot = harness.render(harness.React.createElement(api.SidebarQuotaSlot, { route: 'local-antigravity@default' }))
  assert.equal(noSlot, null)
  harness.unmount()
})

test('wide BotRow puts the fixed 52px slot after the body; tile adds the 64px slot; rail adds nothing', async () => {
  const code = await loadClientBundle(`
    export { TeamSidebar } from './src/client/sidebar.js'
    export { absorbSidebarQuotaSnapshot, resetSidebarQuotaStore } from './src/client/quota-store.js'
  `)
  const react = {
    createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
    useContext: ctx => ctx.value, useCallback: fn => fn,
    useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }), Fragment: Symbol('Fragment'),
    useEffect() {}, useLayoutEffect() {}, useState: initial => [initial, () => {}],
    useMemo: make => make(), useRef: current => ({ current }), useId: () => 'id',
  }
  const module = { exports: {} }
  runInNewContext(code, { module, exports: module.exports, window: { innerWidth: 1280 }, require: name => (name === 'react' ? react : {}) })
  const api = module.exports
  const walk = (node, match, out = []) => {
    if (Array.isArray(node)) { node.forEach(child => walk(child, match, out)); return out }
    if (!node || typeof node !== 'object') return out
    if (match(node)) out.push(node)
    walk(node.props?.children, match, out)
    return out
  }
  const bot = { id: 'writer', name: 'Writer', engine: 'local-codex-cli', createdAt: 1 }
  const props = (mainBotId) => ({
    useSidebarPref: pick => pick('open'), actions: Object.fromEntries(['openSession', 'openMenu', 'openPalette', 'openNewChat', 'toggleSidebar', 'clearUnread'].map(name => [name, () => {}])),
    useRoster: pick => pick({ bots: [bot], rooms: [], agents: [], byId: { writer: bot }, mainBotId, ready: true, exchangeTurns: {} }),
    useUi: pick => pick({ unread: {} }), useRegistry: pick => pick({}),
    useSessions: pick => pick({ ids: [], byId: {} }), useUpdate: () => ({}),
    useSessionStatus: pick => pick(new Map()), useSessionRetainInfo: () => null,
    useActivity: pick => pick({}), useWork: pick => pick({ waiting: {}, rooms: {}, approvals: [] }),
  })
  api.resetSidebarQuotaStore()
  api.absorbSidebarQuotaSnapshot({ quotas: { 'local-codex-cli': okView(0.5) }, meta: { 'local-codex-cli': { exists: true, warmable: true, reason: null } } })
  const wideTree = api.TeamSidebar(props(null))
  const [wideRow] = walk(wideTree, node => node.type?.name === 'BotRow')
  const wideOut = wideRow.type(wideRow.props)
  const wideSlots = walk(wideOut, node => node.type?.name === 'SidebarQuotaSlot')
  assert.equal(wideSlots.length, 1)
  assert.equal(wideSlots[0].props.variant, 'row')
  assert.ok(JSON.stringify(wideSlots[0].type(wideSlots[0].props)).includes('bt-sq'))
  const wideChildren = wideOut.props.children.flat(Infinity).filter(Boolean)
  const bodyIndex = wideChildren.findIndex(node => String(node.props?.className ?? '').includes('bt-row-body'))
  const slotIndex = wideChildren.findIndex(node => node.type?.name === 'SidebarQuotaSlot')
  assert.ok(slotIndex > bodyIndex, 'slot follows .bt-row-body as its own flex child')
  assert.ok(String(wideOut.props['aria-label']).includes('5h 50%'))
  const [mainRow] = walk(api.TeamSidebar(props('writer')), node => node.type?.name === 'BotRow')
  const mainOut = mainRow.type(mainRow.props)
  const mainSlots = walk(mainOut, node => node.type?.name === 'SidebarQuotaSlot')
  assert.equal(mainSlots.length, 1)
  assert.equal(mainSlots[0].props.variant, 'tile')
  assert.ok(JSON.stringify(mainSlots[0].type(mainSlots[0].props)).includes('bt-sq-tile'))
  const railTree = api.TeamSidebar({ ...props(null), useSidebarPref: pick => pick('rail') })
  const [railRow] = walk(railTree, node => node.type?.name === 'BotRow')
  const railOut = railRow.type(railRow.props)
  assert.equal(walk(railOut, node => node.type?.name === 'SidebarQuotaSlot').length, 0)
  assert.equal(railOut.props.title, 'Writer\n5h 50%')
})

test('the sidebar quota hover opens the shared QuotaStrip popover without a refresh control', async () => {
  const code = await loadClientBundle(`
    export { useSidebarQuotaHover } from './src/client/sidebar-quota.js'
    export { absorbSidebarQuotaSnapshot, resetSidebarQuotaStore } from './src/client/quota-store.js'
  `)
  const harness = makeStatefulReact()
  const module = { exports: {} }
  const doc = { addEventListener: () => {}, removeEventListener: () => {}, body: {} }
  runInNewContext(code, { module, exports: module.exports, setTimeout, clearTimeout, document: doc,
    require: name => (name === 'react' ? harness.React : name === 'react-dom' ? { createPortal: node => node } : {}) })
  const api = module.exports
  api.resetSidebarQuotaStore()
  const anchor = { current: { getBoundingClientRect: () => ({ left: 20, right: 260, top: 100, bottom: 154, width: 240, height: 54 }) } }
  let latest = null
  const Probe = () => { latest = api.useSidebarQuotaHover('local-codex-cli', anchor); return latest.popover ?? null }
  api.absorbSidebarQuotaSnapshot({ quotas: { 'local-codex-cli': okView(0.42) }, meta: { 'local-codex-cli': { exists: true, warmable: true, reason: null } } })
  harness.render(harness.React.createElement(Probe))
  assert.equal(latest.canOpen, true)
  latest.onMouseEnter()
  await new Promise(resolve => setTimeout(resolve, 480))
  const tree = harness.render(harness.React.createElement(Probe))
  const text = JSON.stringify(tree)
  assert.ok(text.includes('bt-la-q-pop'))
  assert.ok(text.includes('bt-la-q-body'))
  assert.ok(text.includes('bt-la-q-pct'))
  assert.ok(!text.includes('bt-la-q-refresh'), 'no onRefresh → no refresh button in the sidebar popover')
  assert.ok(text.includes('42%'))
  harness.unmount()
})
