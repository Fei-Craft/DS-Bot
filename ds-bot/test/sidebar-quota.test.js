import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'
import {
  getSidebarQuotaState,
  isSidebarQuotaBlocked,
  isSidebarQuotaRoute,
  resetSidebarQuotaStore,
  subscribeSidebarQuota,
  sidebarQuotaCheckpoint,
} from '../src/client/quota-store.js'
import { absorbSidebarQuotaChanged, absorbSidebarQuotaSnapshot, absorbSidebarQuotaWarm, reconcileSidebarQuotas, resetSidebarQuotaSync, startSidebarQuotaSync, warmSidebarQuotas } from '../src/client/quota-sync.js'
import {
  sidebarQuotaSlotModel,
  tightestSidebarQuotaWindow,
} from '../src/client/sidebar-quota-slot-model.js'
import { sidebarQuotaPopoverPlace } from '../src/client/sidebar-quota-popover.js'
import { sidebarQuotaBlurKeepsOpen } from '../src/client/sidebar-quota-hover.js'

const sidebarQuotaAriaLabel = state => { const model = sidebarQuotaSlotModel(state); return model === null ? null : model.aria ?? 'Quota unavailable' }
const sidebarQuotaCanOpen = view => view?.status === 'error' || view?.status === 'ok' && (view.groups ?? []).some(group => (group?.windows?.length ?? 0) > 0)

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
  assert.equal(sidebarQuotaAriaLabel({ view: null, meta: null }), null)
  // An unresolved state is not a failure: no text, no slot — never "—".
  assert.equal(sidebarQuotaSlotModel({ view: null, meta: null }), null)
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
  resetSidebarQuotaStore(); resetSidebarQuotaSync()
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

test('a host restart snapshot resets generation so the new counter is not discarded', () => {
  resetSidebarQuotaStore(); resetSidebarQuotaSync()
  absorbSidebarQuotaChanged({ quotas: { 'local-codex-cli': { view: okView(0.8), generation: 5 } } })
  assert.equal(getSidebarQuotaState('local-codex-cli').generation, 5)
  // A snapshot that omits generations must not rewind the live counter.
  absorbSidebarQuotaSnapshot({
    quotas: { 'local-codex-cli': okView(0.7) },
    meta: { 'local-codex-cli': { exists: true, warmable: true, reason: null } },
  })
  assert.equal(getSidebarQuotaState('local-codex-cli').generation, 5)
  assert.equal(getSidebarQuotaState('local-codex-cli').view.groups[0].windows[0].remainingFraction, 0.7)
  // The new process answers generation 0. Events 1..4 have to apply again.
  absorbSidebarQuotaSnapshot({
    quotas: { 'local-codex-cli': null },
    meta: { 'local-codex-cli': { exists: true, warmable: false, reason: 'unknown-version' } },
    generations: { 'local-codex-cli': 0 },
  })
  assert.equal(getSidebarQuotaState('local-codex-cli').generation, 0)
  assert.equal(getSidebarQuotaState('local-codex-cli').view, null)
  absorbSidebarQuotaChanged({ quotas: { 'local-codex-cli': { view: okView(0.4), generation: 1 } } })
  assert.equal(getSidebarQuotaState('local-codex-cli').generation, 1)
  assert.equal(getSidebarQuotaState('local-codex-cli').view.groups[0].windows[0].remainingFraction, 0.4)
  const afterReset = getSidebarQuotaState('local-codex-cli')
  absorbSidebarQuotaChanged({ quotas: { 'local-codex-cli': { view: okView(0.1), generation: 0 } } })
  assert.equal(getSidebarQuotaState('local-codex-cli'), afterReset, 'a replay below the reset generation is still ignored')
  absorbSidebarQuotaWarm({
    quotas: { 'local-codex-cli': okView(0.55) },
    skipped: { 'local-claude-code': { exists: true, warmable: false, reason: 'version', view: null } },
    generations: { 'local-codex-cli': 2, 'local-claude-code': 0, 'local-grok-cli': 0 },
  })
  assert.equal(getSidebarQuotaState('local-codex-cli').generation, 2)
  assert.equal(getSidebarQuotaState('local-codex-cli').view.groups[0].windows[0].remainingFraction, 0.55)
  assert.equal(getSidebarQuotaState('local-claude-code').generation, 0)
  assert.equal(getSidebarQuotaState('local-claude-code').meta.reason, 'version')
  assert.equal(getSidebarQuotaState('local-grok-cli').generation, 0)
})

test('blur while the pointer or focus is inside the quota popover keeps it open', () => {
  const pop = {}
  const inside = {}
  pop.contains = target => target === inside
  assert.equal(sidebarQuotaBlurKeepsOpen({ relatedTarget: null }, { pointerInside: true, pop }), true)
  assert.equal(sidebarQuotaBlurKeepsOpen({ relatedTarget: inside }, { pop }), true)
  assert.equal(sidebarQuotaBlurKeepsOpen({ relatedTarget: pop }, { pop }), true)
  assert.equal(sidebarQuotaBlurKeepsOpen({ relatedTarget: null }, { pointerInside: false, pop }), false)
  assert.equal(sidebarQuotaBlurKeepsOpen(undefined, {}), false)
  assert.equal(sidebarQuotaBlurKeepsOpen({ relatedTarget: {} }, { pop }), false)
})

test('sidebar quota sync reads cachedOnly first and defers the first sidebarWarm until the interface is stable', async () => {
  resetSidebarQuotaStore(); resetSidebarQuotaSync()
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
    const stop = startSidebarQuotaSync(['local-codex-cli'], { autoWarm: true, reconcileMs: 60_000, warmMs: 300_000, warmDelayMs: 100 })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(calls[0].payload.cachedOnly, true)
    assert.deepEqual(calls[0].payload.routes, ['local-codex-cli'])
    assert.equal(calls.some(request => request.payload.sidebarWarm === true), false, 'first warm does not start on snapshot arrival')
    await new Promise(resolve => setTimeout(resolve, 120))
    assert.equal(calls.some(request => request.payload.sidebarWarm === true), true, 'first warm starts after the stable timer')
    assert.equal(getSidebarQuotaState('local-codex-cli').view.groups[0].windows[0].remainingFraction, 0.66)
    stop()
  } finally {
    globalThis.fetch = savedFetch
  }
})

test('without the automatic quota preference the sidebar never asks the host to spawn a CLI', async () => {
  resetSidebarQuotaStore(); resetSidebarQuotaSync()
  const calls = []
  const savedFetch = globalThis.fetch
  globalThis.fetch = async (_url, init) => {
    const request = JSON.parse(init.body)
    calls.push(request)
    if (request.endpoint === 'local-agent-quotas' && request.payload.cachedOnly === true) {
      return { ok: true, json: async () => ({ ok: true, value: { quotas: { 'local-codex-cli': null }, meta: { 'local-codex-cli': { exists: true, warmable: true, reason: null } } } }) }
    }
    throw new Error(`unexpected endpoint ${request.endpoint}`)
  }
  try {
    const stop = startSidebarQuotaSync(['local-codex-cli'], { reconcileMs: 60_000, warmMs: 300_000, warmDelayMs: 20 })
    await new Promise(resolve => setTimeout(resolve, 80))
    assert.ok(calls.length >= 1, 'the passive cachedOnly reconcile still runs')
    assert.equal(calls.every(request => request.payload.cachedOnly === true), true, 'only zero-subprocess reads leave the client')
    assert.equal(calls.some(request => request.payload.sidebarWarm === true), false, 'no warm request may fire without the opt-in')
    stop()
  } finally {
    globalThis.fetch = savedFetch
  }
})

test('cold-start unknown-version/unknown-signin routes enter the warm queue instead of deadlocking', async () => {
  resetSidebarQuotaStore(); resetSidebarQuotaSync()
  const calls = []
  const savedFetch = globalThis.fetch
  globalThis.fetch = async (_url, init) => {
    const request = JSON.parse(init.body)
    calls.push(request)
    if (request.endpoint === 'local-agent-quotas' && request.payload.sidebarWarm === true) {
      return { ok: true, json: async () => ({ ok: true, value: { quotas: {}, skipped: {} } }) }
    }
    throw new Error(`unexpected endpoint ${request.endpoint}`)
  }
  try {
    // The passive snapshot for a route whose CLI version was never probed.
    absorbSidebarQuotaSnapshot({
      quotas: { 'local-codex-cli': null, 'local-grok-cli': null, 'local-codex-cli@work': null, 'local-antigravity@default': null },
      meta: {
        'local-codex-cli': { exists: true, warmable: false, reason: 'unknown-version' },
        'local-grok-cli': { exists: true, warmable: false, reason: 'unknown-signin' },
        'local-codex-cli@work': { exists: true, warmable: false, reason: 'unknown-signin' },
        'local-antigravity@default': { exists: false, warmable: false, reason: 'no-capability' },
      },
    })
    await warmSidebarQuotas(['local-codex-cli', 'local-grok-cli', 'local-codex-cli@work', 'local-antigravity@default'])
    assert.equal(calls.length, 1, 'the unresolved routes still reach the controlled warm endpoint')
    assert.deepEqual(
      calls[0].payload.routes.sort(),
      ['local-codex-cli', 'local-codex-cli@work', 'local-grok-cli'],
      'unknown-version and unknown-signin routes warm; no-capability ones do not',
    )
    // A route already proven non-warmable for a stable reason stays out.
    absorbSidebarQuotaWarm({
      quotas: {},
      skipped: { 'local-claude-code': { exists: true, warmable: false, reason: 'version', view: null } },
    })
    calls.length = 0
    await warmSidebarQuotas(['local-claude-code'])
    assert.equal(calls.length, 0, 'a genuinely too-old CLI is never sent to the warm endpoint')
  } finally {
    globalThis.fetch = savedFetch
    resetSidebarQuotaStore(); resetSidebarQuotaSync()
  }
})

test('a refused quota endpoint (remote/Web client) latches the sidebar quota off for the window', async () => {
  resetSidebarQuotaStore(); resetSidebarQuotaSync()
  const calls = []
  const savedFetch = globalThis.fetch
  globalThis.fetch = async (_url, init) => {
    calls.push(JSON.parse(init.body))
    return { ok: true, json: async () => ({ ok: false, error: { code: 'bot/refused', message: 'Computer-only endpoint' } }) }
  }
  try {
    const route = 'local-codex-cli'
    absorbSidebarQuotaSnapshot({ quotas: { [route]: okView(0.5) } })
    const beforeBlock = getSidebarQuotaState(route)
    assert.ok(beforeBlock.slot)
    const snapshots = []
    subscribeSidebarQuota(route, () => snapshots.push(getSidebarQuotaState(route)))
    await assert.rejects(reconcileSidebarQuotas(['local-codex-cli']), error => error.code === 'bot/refused')
    assert.equal(isSidebarQuotaBlocked(), true)
    assert.equal(snapshots.length, 1)
    assert.notEqual(snapshots[0], beforeBlock)
    assert.equal(snapshots[0].view, null)
    const before = calls.length
    await reconcileSidebarQuotas(['local-codex-cli'])
    await warmSidebarQuotas(['local-codex-cli'])
    assert.equal(calls.length, before, 'blocked clients stop requesting the quota endpoints')
  } finally {
    globalThis.fetch = savedFetch
    resetSidebarQuotaStore(); resetSidebarQuotaSync()
  }
})

test('the popover prefers the space right of the sidebar and only falls back to overlapping placement', () => {
  const rect = { left: 20, right: 260, top: 100, bottom: 154, width: 240, height: 54 }
  const right = sidebarQuotaPopoverPlace(rect)
  assert.equal(right.side, 'right')
  assert.equal(right.style.left, 268)
  assert.equal(right.style.top, 100)
  const low = sidebarQuotaPopoverPlace({ ...rect, top: 700, bottom: 754 })
  assert.equal(low.side, 'right')
  assert.equal(low.style.top, 448)
  assert.equal(low.style.maxHeight, 340)
  const tight = sidebarQuotaPopoverPlace({ ...rect, right: 1240 })
  assert.notEqual(tight.side, 'right')
})

test('SidebarQuotaSlot renders the fixed slot from the route store and hides on no capability', async () => {
  const code = await loadClientBundle(`
    export { SidebarQuotaSlot } from './src/client/sidebar-quota.js'
    export { resetSidebarQuotaStore } from './src/client/quota-store.js'\n    export { absorbSidebarQuotaSnapshot } from './src/client/quota-sync.js'
  `)
  const harness = makeStatefulReact()
  const module = { exports: {} }
  runInNewContext(code, { module, exports: module.exports, require: name => (name === 'react' ? harness.React : name === 'react-dom' ? { createPortal: node => node } : {}) })
  const api = module.exports
  api.resetSidebarQuotaStore(); resetSidebarQuotaSync()
  // Unresolved state draws no row slot and no text; the tile keeps an empty slot.
  assert.equal(harness.render(harness.React.createElement(api.SidebarQuotaSlot, { route: 'local-codex-cli' })), null)
  const emptyTile = harness.render(harness.React.createElement(api.SidebarQuotaSlot, { route: 'local-codex-cli', variant: 'tile' }))
  assert.ok(JSON.stringify(emptyTile).includes('bt-sq-empty'))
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

function quotaRowReact() {
  let si = 0
  let ri = 0
  const states = []
  const refs = []
  const effects = []
  const react = {
    createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
    useContext: ctx => ctx.value, useCallback: fn => fn,
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children } }), Fragment: Symbol('Fragment'),
    useEffect(fn) { effects.push(fn) }, useLayoutEffect(fn) { effects.push(fn) },
    useState(initial) {
      const index = si++
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial
      return [states[index], (next) => { states[index] = typeof next === 'function' ? next(states[index]) : next }]
    },
    useMemo: make => make(),
    useRef(current) {
      const index = ri++
      if (refs[index] === undefined) refs[index] = { current }
      return refs[index]
    },
    useId: () => 'id',
  }
  // Cursor only: stored hook cells survive across the row's own re-renders.
  // `clear` drops them after TeamSidebar, which shares this stub, has finished.
  const reset = () => { si = 0; ri = 0; effects.length = 0 }
  const clear = () => { reset(); states.length = 0; refs.length = 0 }
  const flush = () => { const pending = effects.splice(0); for (const fn of pending) fn() }
  return { react, reset, clear, flush }
}

function quotaWalk(node, match, out = []) {
  if (Array.isArray(node)) { node.forEach(child => quotaWalk(child, match, out)); return out }
  if (!node || typeof node !== 'object') return out
  if (match(node)) out.push(node)
  quotaWalk(node.props?.children, match, out)
  return out
}

async function loadQuotaSidebar() {
  const code = await loadClientBundle(`
    export { TeamSidebar } from './src/client/sidebar.js'
    export { resetSidebarQuotaStore } from './src/client/quota-store.js'\n    export { absorbSidebarQuotaSnapshot } from './src/client/quota-sync.js'
  `)
  const hooks = quotaRowReact()
  const module = { exports: {} }
  runInNewContext(code, { module, exports: module.exports, window: { innerWidth: 1280 }, setTimeout, clearTimeout, require: name => (name === 'react' ? hooks.react : {}) })
  return { api: module.exports, hooks }
}

function quotaBotProps(mainBotId, pref = 'open') {
  const bot = { id: 'writer', name: 'Writer', model: 'local-codex-cli/default', createdAt: 1 }
  return {
    useSidebarPref: pick => pick(pref),
    actions: Object.fromEntries(['openSession', 'openMenu', 'openPalette', 'openNewChat', 'toggleSidebar', 'clearUnread'].map(name => [name, () => {}])),
    useRoster: pick => pick({ bots: [bot], rooms: [], agents: [], byId: { writer: bot }, mainBotId, ready: true, exchangeTurns: {} }),
    useUi: pick => pick({ unread: {} }), useRegistry: pick => pick({}),
    useSessions: pick => pick({ ids: [], byId: {} }), useUpdate: () => ({}),
    useSessionStatus: pick => pick(new Map()), useSessionRetainInfo: () => null,
    useActivity: pick => pick({}), useWork: pick => pick({ waiting: {}, rooms: {}, approvals: [] }),
  }
}

test('the deferred sidebar update button appears when an update becomes available', async () => {
  const { api, hooks } = await loadQuotaSidebar()
  const update = quotaWalk(api.TeamSidebar(quotaBotProps(null)), node => node.type?.name === 'UpdateButton')[0]
  hooks.clear()
  const draw = state => {
    hooks.reset()
    return update.type({ ...update.props, useUpdate: pick => pick(state) })
  }
  assert.equal(draw({}), null)
  hooks.flush()
  assert.equal(draw({ available: true, latest: '9.0.0' }), null)
  hooks.flush()
  await new Promise(resolve => setImmediate(resolve))
  const live = draw({ available: true, latest: '9.0.0' })
  assert.equal(live?.type?.name, 'SidebarUpdateButton')
  assert.equal(live.props.update.latest, '9.0.0')
})

// The quota chunk loads after the row's first paint. Drive that row's own hooks
// until the bridge, the live slot and the aria/title state have all committed.
async function settleQuotaRow(hooks, rowEl) {
  const call = (type, props) => (type?.type ?? type)(props)
  const once = () => {
    hooks.reset()
    const out = call(rowEl.type, rowEl.props)
    const bridge = quotaWalk(out, node => node.type?.name === 'SidebarQuotaBridge')[0]
    const bridged = bridge ? call(bridge.type, bridge.props) : null
    const live = bridged?.type?.name === 'SidebarQuotaLive' ? call(bridged.type, bridged.props) : null
    hooks.flush()
    return { out, live }
  }
  once()
  await new Promise(resolve => setTimeout(resolve, 30))
  once()
  await new Promise(resolve => setTimeout(resolve, 0))
  return once()
}

test('wide BotRow puts the fixed 52px slot after the body; tile adds the 64px slot; rail adds nothing', async () => {
  const { api, hooks } = await loadQuotaSidebar()
  api.resetSidebarQuotaStore(); resetSidebarQuotaSync()
  api.absorbSidebarQuotaSnapshot({ quotas: { 'local-codex-cli': okView(0.5) }, meta: { 'local-codex-cli': { exists: true, warmable: true, reason: null } } })
  const rowFrom = (sidebarProps) => {
    const row = quotaWalk(api.TeamSidebar(sidebarProps), node => node.type?.name === 'BotRow')[0]
    hooks.clear()
    return row
  }
  const wide = await settleQuotaRow(hooks, rowFrom(quotaBotProps(null)))
  const wideChildren = wide.out.props.children.flat(Infinity).filter(Boolean)
  const bodyIndex = wideChildren.findIndex(node => String(node.props?.className ?? '').includes('bt-row-body'))
  const bridgeIndex = wideChildren.findIndex(node => node.type?.name === 'SidebarQuotaBridge')
  assert.ok(bridgeIndex > bodyIndex, 'slot follows .bt-row-body as its own flex child')
  assert.equal(wideChildren[bridgeIndex].props.variant, 'row')
  const wideSlots = quotaWalk(wide.live, node => node.type?.name === 'SidebarQuotaSlot')
  assert.equal(wideSlots.length, 1)
  assert.equal(wideSlots[0].props.variant, 'row')
  assert.ok(JSON.stringify(wideSlots[0].type(wideSlots[0].props)).includes('bt-sq'))
  assert.ok(String(wide.out.props['aria-label']).includes('5h 50%'))
  const tile = await settleQuotaRow(hooks, rowFrom(quotaBotProps('writer')))
  const tileButton = quotaWalk(tile.out, node => node.props?.className === 'bt-tile')[0]
  const tileSlots = quotaWalk(tile.live, node => node.type?.name === 'SidebarQuotaSlot')
  assert.equal(tileSlots.length, 1)
  assert.equal(tileSlots[0].props.variant, 'tile')
  assert.ok(JSON.stringify(tileSlots[0].type(tileSlots[0].props)).includes('bt-sq-tile'))
  assert.equal(tileButton.props.title, undefined, 'the tile title moves to the popover head when the popover is available')
  assert.ok(String(tileButton.props['aria-label']).includes('5h 50%'))
  const rail = await settleQuotaRow(hooks, rowFrom(quotaBotProps(null, 'rail')))
  assert.equal(quotaWalk(rail.live, node => node.type?.name === 'SidebarQuotaSlot').length, 0)
  assert.equal(rail.out.props.title, undefined, 'the rail title moves to the popover when the popover is available')
  api.resetSidebarQuotaStore(); resetSidebarQuotaSync()
  const closed = await settleQuotaRow(hooks, rowFrom(quotaBotProps(null, 'rail')))
  assert.equal(closed.out.props.title, 'Writer', 'the rail keeps a native title when the popover cannot open')
})

// Stateless TeamSidebar harness shared by the rail-sync and native-title
// regression tests below: the component renders once per probe, hooks do not run.
async function sidebarHarness(useEffectMock = () => {}) {
  const code = await loadClientBundle(`
    export { TeamSidebar } from './src/client/sidebar.js'
    export { resetSidebarQuotaStore } from './src/client/quota-store.js'\n    export { absorbSidebarQuotaSnapshot } from './src/client/quota-sync.js'
  `)
  const react = {
    createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
    useContext: ctx => ctx.value, useCallback: fn => fn,
    useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }), Fragment: Symbol('Fragment'),
    useEffect: useEffectMock, useLayoutEffect() {}, useState: initial => [initial, () => {}],
    useMemo: make => make(), useRef: current => ({ current }), useId: () => 'id',
  }
  const module = { exports: {} }
  runInNewContext(code, { module, exports: module.exports, window: { innerWidth: 1280 }, require: name => (name === 'react' ? react : {}) })
  return module.exports
}

const sidebarBotProps = (pref, mainBotId = null) => {
  const bot = { id: 'writer', name: 'Writer', model: 'local-codex-cli/default', createdAt: 1 }
  return {
    useSidebarPref: pick => pick(pref),
    actions: Object.fromEntries(['openSession', 'openMenu', 'openPalette', 'openNewChat', 'toggleSidebar', 'clearUnread'].map(name => [name, () => {}])),
    useRoster: pick => pick({ bots: [bot], rooms: [], agents: [], byId: { writer: bot }, mainBotId, ready: true, exchangeTurns: {} }),
    useUi: pick => pick({ unread: {} }), useRegistry: pick => pick({}),
    useSessions: pick => pick({ ids: [], byId: {} }), useUpdate: () => ({}),
    useSessionStatus: pick => pick(new Map()), useSessionRetainInfo: () => null,
    useActivity: pick => pick({}), useWork: pick => pick({ waiting: {}, rooms: {}, approvals: [] }),
  }
}

test('quota sync stays active in the rail layout and only stops when the column hides', async () => {
  const effects = []
  const api = await sidebarHarness((fn, deps) => effects.push({ fn, deps }))
  api.resetSidebarQuotaStore(); resetSidebarQuotaSync()
  const syncDepsOf = (pref, prefs) => {
    effects.length = 0
    api.TeamSidebar({ ...sidebarBotProps(pref), useRoster: pick => pick({ bots: [{ id: 'writer', name: 'Writer', model: 'local-codex-cli/default', createdAt: 1 }], rooms: [], agents: [], byId: {}, mainBotId: null, ready: true, exchangeTurns: {}, prefs }) })
    const sync = effects.find(entry => Array.isArray(entry.deps) && entry.deps.length === 3 && typeof entry.deps[1] === 'string' && entry.deps[1].startsWith('["local-'))
    return sync?.deps
  }
  assert.deepEqual(syncDepsOf('rail')?.[0], true, 'rail layout keeps sidebar quota sync active')
  assert.deepEqual(syncDepsOf('open')?.[0], true, 'wide layout keeps sidebar quota sync active')
  assert.deepEqual(syncDepsOf('hidden')?.[0], false, 'only a hidden column stops quota sync')
  assert.deepEqual(syncDepsOf('open')?.[2], false, 'warming stays off until the user turns automatic quota checks on')
  assert.deepEqual(syncDepsOf('open', { localAgentAutoQuota: true })?.[2], true, 'the explicit preference opts the sidebar into warming')
})

test('the sidebar quota sync effect keys on the route set, not on the bots array identity', async () => {
  const effects = []
  const api = await sidebarHarness((fn, deps) => effects.push({ fn, deps }))
  api.resetSidebarQuotaStore(); resetSidebarQuotaSync()
  const depsOf = (bots) => {
    effects.length = 0
    api.TeamSidebar({ ...sidebarBotProps('open'), useRoster: pick => pick({ bots, rooms: [], agents: [], byId: {}, mainBotId: null, ready: true, exchangeTurns: {} }) })
    return effects.find(entry => Array.isArray(entry.deps) && entry.deps.length === 3 && typeof entry.deps[1] === 'string' && entry.deps[1].startsWith('["local-'))?.deps
  }
  const bot = { id: 'writer', name: 'Writer', model: 'local-codex-cli@work/default', createdAt: 1 }
  const first = depsOf([bot])
  assert.equal(first?.[1], '["local-codex-cli@work"]')
  assert.deepEqual(depsOf([{ ...bot }]), first, 'a new bots array with the same engines does not restart the sync')
  const widened = depsOf([bot, { id: 'other', name: 'Other', appliedModel: 'local-claude-code/default', createdAt: 2 }])
  assert.equal(widened?.[1], '["local-claude-code","local-codex-cli@work"]')
  assert.notDeepEqual(widened, first, 'a different route set restarts the sync')
})

test('rail native title survives hover while wide canOpen hover clears the imperative truncation title', async () => {
  const { api, hooks } = await loadQuotaSidebar()
  api.resetSidebarQuotaStore(); resetSidebarQuotaSync()
  const railRow = quotaWalk(api.TeamSidebar(quotaBotProps(null, 'rail')), node => node.type?.name === 'BotRow')[0]
  hooks.clear()
  const rail = await settleQuotaRow(hooks, railRow)
  assert.equal(rail.out.props.title, 'Writer')
  const row = {
    title: 'Writer',
    removed: [],
    querySelector: () => null,
    getAttribute: () => null,
    removeAttribute(name) { this.removed.push(name); delete this[name] },
  }
  rail.out.props.onMouseEnter({ currentTarget: row })
  assert.equal(row.title, 'Writer', 'the rail hover must never erase the native fallback title')
  assert.deepEqual(row.removed, [])
  // Wide + popover available: a truncation title nameIfCut wrote while the quota
  // was unresolved must be cleared, or it overlaps the popover. A name that is
  // actually cut would be written back by nameIfCut, so only the canOpen branch
  // leaves the attribute removed.
  api.absorbSidebarQuotaSnapshot({
    quotas: { 'local-codex-cli': okView(0.5) },
    meta: { 'local-codex-cli': { exists: true, warmable: true, reason: null } },
  })
  const wideRow = quotaWalk(api.TeamSidebar(quotaBotProps(null)), node => node.type?.name === 'BotRow')[0]
  hooks.clear()
  const wide = await settleQuotaRow(hooks, wideRow)
  const wideTarget = {
    title: 'Writer',
    removed: [],
    querySelector: () => ({ scrollWidth: 80, clientWidth: 40, textContent: 'Writer' }),
    getAttribute: () => null,
    removeAttribute(name) { this.removed.push(name); delete this[name] },
  }
  wide.out.props.onMouseEnter({ currentTarget: wideTarget })
  assert.deepEqual(wideTarget.removed, ['title'], 'hovering with an openable popover clears the imperative truncation title')
  assert.equal(wideTarget.title, undefined)
})

test('the sidebar quota popover stops click and contextmenu propagation into the row button', async () => {
  const code = await loadClientBundle(`
    export { SidebarQuotaPopover } from './src/client/sidebar-quota-popover.js'
  `)
  const react = {
    createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children } }),
    useRef: current => ({ current }), useEffect() {}, useLayoutEffect() {},
  }
  const module = { exports: {} }
  runInNewContext(code, { module, exports: module.exports, document: { body: {} }, require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : {}) })
  const { SidebarQuotaPopover } = module.exports
  const portal = SidebarQuotaPopover({ route: 'local-codex-cli', view: okView(0.5), place: { style: {}, side: 'right' }, popRef: { current: null } })
  assert.equal(portal.props.className, 'bt-la-q-pop')
  for (const prop of ['onClick', 'onContextMenu']) {
    assert.equal(typeof portal.props[prop], 'function', `${prop} is intercepted on the popover root`)
    let stopped = false
    portal.props[prop]({ stopPropagation() { stopped = true } })
    assert.equal(stopped, true, `${prop} stops propagation so it cannot reach the row's openSession or menu`)
  }
  assert.equal(typeof portal.props.onDragStart, 'function', 'onDragStart is intercepted on the popover root')
  let dragStopped = false
  let dragPrevented = false
  portal.props.onDragStart({
    stopPropagation() { dragStopped = true },
    preventDefault() { dragPrevented = true },
  })
  assert.equal(dragStopped, true, 'dragstart must not bubble into the row onDragStart')
  assert.equal(dragPrevented, true, 'dragstart inside the card must not start a row or image drag')
})

test('the sidebar quota hover opens the shared QuotaStrip popover without a refresh control', async () => {
  const code = await loadClientBundle(`
    export { useSidebarQuotaHover } from './src/client/sidebar-quota.js'
    export { resetSidebarQuotaStore } from './src/client/quota-store.js'\n    export { absorbSidebarQuotaSnapshot } from './src/client/quota-sync.js'
  `)
  const harness = makeStatefulReact()
  const module = { exports: {} }
  const doc = { addEventListener: () => {}, removeEventListener: () => {}, body: {} }
  runInNewContext(code, { module, exports: module.exports, setTimeout, clearTimeout, document: doc,
    require: name => (name === 'react' ? harness.React : name === 'react-dom' ? { createPortal: node => node } : {}) })
  const api = module.exports
  api.resetSidebarQuotaStore(); resetSidebarQuotaSync()
  const anchor = { current: { getBoundingClientRect: () => ({ left: 20, right: 260, top: 100, bottom: 154, width: 240, height: 54 }) } }
  let latest = null
  const Probe = () => { latest = api.useSidebarQuotaHover('local-codex-cli', anchor); return latest.popover ?? null }
  api.absorbSidebarQuotaSnapshot({ quotas: { 'local-codex-cli': okView(0.42) }, meta: { 'local-codex-cli': { exists: true, warmable: true, reason: null } } })
  harness.render(harness.React.createElement(Probe))
  assert.equal(latest.canOpen, true)
  latest.onMouseEnter()
  await new Promise(resolve => setTimeout(resolve, 480))
  // The hover controller is a lazy chunk: one render mounts it, the next shows the place.
  harness.render(harness.React.createElement(Probe))
  const tree = harness.render(harness.React.createElement(Probe))
  const text = JSON.stringify(tree)
  assert.ok(text.includes('bt-la-q-pop'))
  assert.ok(text.includes('bt-la-q-body'))
  assert.ok(text.includes('bt-la-q-pct'))
  assert.ok(!text.includes('bt-la-q-refresh'), 'no onRefresh → no refresh button in the sidebar popover')
  assert.ok(text.includes('42%'))
  const findPop = (node) => {
    if (!node || typeof node !== 'object') return null
    if (node.props?.className === 'bt-la-q-pop') return node
    for (const child of node.children ?? []) {
      const found = findPop(child)
      if (found) return found
    }
    return null
  }
  const pop = findPop(tree)
  assert.equal(typeof pop?.props?.onPointerDown, 'function')
  assert.equal(typeof pop?.props?.onMouseDown, 'function')
  // Mousedown in the portaled card blurs the row button. The card must stay mounted.
  pop.props.onPointerDown({ pointerType: 'mouse' })
  latest.onBlur({ relatedTarget: null })
  const kept = harness.render(harness.React.createElement(Probe))
  assert.equal(JSON.stringify(kept).includes('bt-la-q-pop'), true, 'blur while the pointer is inside the popover keeps it open')
  findPop(kept).props.onMouseDown()
  latest.onBlur({ relatedTarget: null })
  const keptMouse = harness.render(harness.React.createElement(Probe))
  assert.equal(JSON.stringify(keptMouse).includes('bt-la-q-pop'), true, 'mousedown inside the popover counts as pointer-inside for the blur that follows')
  findPop(keptMouse).props.onMouseLeave({ stopPropagation() {} })
  latest.onBlur({ relatedTarget: {} })
  const closed = harness.render(harness.React.createElement(Probe))
  assert.equal(JSON.stringify(closed).includes('bt-la-q-pop'), false, 'blur outside the popover still closes it')
  harness.unmount()
})

test('a Bot that leaves a quota engine drops the stale quota label and regains its native title', async () => {
  const { api, hooks } = await loadQuotaSidebar()
  api.resetSidebarQuotaStore(); resetSidebarQuotaSync()
  api.absorbSidebarQuotaSnapshot({ quotas: { 'local-codex-cli': okView(0.5) }, meta: { 'local-codex-cli': { exists: true, warmable: true, reason: null } } })
  const row = quotaWalk(api.TeamSidebar(quotaBotProps(null, 'rail')), node => node.type?.name === 'BotRow')[0]
  hooks.clear()
  const live = await settleQuotaRow(hooks, row)
  assert.equal(live.out.props.title, undefined, 'the popover takes the native title while the quota is live')
  assert.ok(String(live.out.props['aria-label']).includes('5h 50%'))
  // The same mounted row switches to a cloud model: the bridge unmounts and never
  // reports again, so its last answer must not be spent on the row any more.
  const call = (type, props) => (type?.type ?? type)(props)
  hooks.reset()
  const switched = call(row.type, { ...row.props, bot: { ...row.props.bot, model: 'cloud/default', engine: 'local-codex-cli' } })
  assert.equal(quotaWalk(switched, node => node.type?.name === 'SidebarQuotaBridge').length, 0, 'no quota bridge is left')
  assert.equal(switched.props.title, 'Writer', 'the native title comes back once no popover can open')
  assert.equal(String(switched.props['aria-label']).includes('5h 50%'), false, 'the stale reading leaves the aria label')
})

test('dismissing the popover without a mouseleave clears the pointer flag for later keyboard blurs', async () => {
  const code = await loadClientBundle(`
    export { useSidebarQuotaHover } from './src/client/sidebar-quota.js'
    export { resetSidebarQuotaStore } from './src/client/quota-store.js'\n    export { absorbSidebarQuotaSnapshot } from './src/client/quota-sync.js'
  `)
  const harness = makeStatefulReact()
  const module = { exports: {} }
  const listeners = {}
  const win = { innerWidth: 1280, innerHeight: 800, addEventListener: (name, fn) => { listeners[name] = fn }, removeEventListener: () => {} }
  const doc = { addEventListener: () => {}, removeEventListener: () => {}, body: {} }
  runInNewContext(code, { module, exports: module.exports, setTimeout, clearTimeout, window: win, document: doc,
    require: name => (name === 'react' ? harness.React : name === 'react-dom' ? { createPortal: node => node } : {}) })
  const api = module.exports
  api.resetSidebarQuotaStore(); resetSidebarQuotaSync()
  const anchor = { current: { getBoundingClientRect: () => ({ left: 20, right: 260, top: 100, bottom: 154, width: 240, height: 54 }) } }
  let latest = null
  const Probe = () => { latest = api.useSidebarQuotaHover('local-codex-cli', anchor); return latest.popover ?? null }
  const findPop = (node) => {
    if (!node || typeof node !== 'object') return null
    if (node.props?.className === 'bt-la-q-pop') return node
    for (const child of node.children ?? []) {
      const found = findPop(child)
      if (found) return found
    }
    return null
  }
  api.absorbSidebarQuotaSnapshot({ quotas: { 'local-codex-cli': okView(0.42) }, meta: { 'local-codex-cli': { exists: true, warmable: true, reason: null } } })
  harness.render(harness.React.createElement(Probe))
  latest.onMouseEnter()
  await new Promise(resolve => setTimeout(resolve, 480))
  // The hover controller is a lazy chunk: one render mounts it, the next shows the place.
  harness.render(harness.React.createElement(Probe))
  const opened = findPop(harness.render(harness.React.createElement(Probe)))
  assert.ok(opened, 'the pointer opened the card')
  // The pointer is inside the card and no mouseleave will follow: a resize dismisses it.
  opened.props.onPointerDown()
  assert.equal(typeof listeners.resize, 'function', 'an open card listens for a viewport resize')
  listeners.resize()
  const dismissed = harness.render(harness.React.createElement(Probe))
  assert.equal(JSON.stringify(dismissed).includes('bt-la-q-pop'), false, 'the resize closed the card')
  win.matchMedia = query => ({ matches: query === '(hover: none)' })
  // Keyboard focus opens it again; losing that focus has to close it.
  latest.onFocus({ target: { matches: selector => selector === ':focus-visible' } })
  await new Promise(resolve => setTimeout(resolve, 360))
  const refocused = harness.render(harness.React.createElement(Probe))
  assert.equal(JSON.stringify(refocused).includes('bt-la-q-pop'), true, 'keyboard focus opens the card again')
  latest.onBlur({ relatedTarget: null })
  const afterBlur = harness.render(harness.React.createElement(Probe))
  assert.equal(JSON.stringify(afterBlur).includes('bt-la-q-pop'), false, 'a stale pointer flag must not keep the card open')
  harness.unmount()
})

test('blur and pointer leave cancel their separate deferred opens after the quota chunk loads', async () => {
  const code = await loadClientBundle(`
    export { useSidebarQuotaHover } from './src/client/sidebar-quota.js'
    export { absorbSidebarQuotaSnapshot } from './src/client/quota-sync.js'
  `)
  const harness = makeStatefulReact()
  const module = { exports: {} }
  const timers = new Map()
  let id = 0
  runInNewContext(code, { module, exports: module.exports,
    setTimeout: fn => { timers.set(++id, fn); return id },
    clearTimeout: key => timers.delete(key),
    require: name => (name === 'react' ? harness.React : {}) })
  const route = 'local-codex-cli'
  module.exports.absorbSidebarQuotaSnapshot({ quotas: { [route]: okView(0.5) } })
  let hover
  const Probe = () => {
    hover = module.exports.useSidebarQuotaHover(route, { current: null })
    return hover.popover
  }
  const draw = () => harness.render(harness.React.createElement(Probe))
  draw()
  hover.onMouseEnter()
  hover.onFocus({ target: { matches: () => true } })
  await new Promise(resolve => setImmediate(resolve))
  draw()
  assert.equal(timers.size, 2)
  hover.onBlur({ relatedTarget: null })
  assert.equal(timers.size, 1, 'blur cancels the deferred focus open')
  hover.onMouseLeave()
  assert.equal(timers.size, 0, 'leaving also cancels the independent pointer open')
  harness.unmount()
})

test('sidebarQuotaSlotModel hides a stale ok view when meta reports not-signed-in', () => {
  assert.equal(sidebarQuotaSlotModel({
    view: okView(0.42),
    meta: { exists: true, warmable: false, reason: 'not-signed-in' },
  }), null)
})

test('warmSidebarQuotas queues newly added routes behind an in-flight warm without overlapping or dropping them', async () => {
  resetSidebarQuotaStore(); resetSidebarQuotaSync()
  const warmCalls = []
  const gate = Promise.withResolvers()
  const started = Promise.withResolvers()
  const savedFetch = globalThis.fetch
  globalThis.fetch = async (_url, init) => {
    const request = JSON.parse(init.body)
    if (request.endpoint !== 'local-agent-quotas' || request.payload.sidebarWarm !== true) {
      throw new Error(`unexpected request ${JSON.stringify(request)}`)
    }
    warmCalls.push(request.payload.routes)
    if (warmCalls.length === 1) {
      started.resolve()
      await gate.promise
      return { ok: true, json: async () => ({ ok: true, value: { quotas: { 'local-codex-cli': okView(0.6) }, skipped: {} } }) }
    }
    return { ok: true, json: async () => ({ ok: true, value: { quotas: { 'local-claude-code': okView(0.4) }, skipped: {} } }) }
  }
  try {
    absorbSidebarQuotaSnapshot({
      quotas: { 'local-codex-cli': null, 'local-claude-code': null },
      meta: {
        'local-codex-cli': { exists: true, warmable: true, reason: null },
        'local-claude-code': { exists: true, warmable: true, reason: null },
      },
    })
    const first = warmSidebarQuotas(['local-codex-cli'])
    await started.promise
    const second = warmSidebarQuotas(['local-codex-cli', 'local-claude-code'])
    const duplicate = warmSidebarQuotas(['local-claude-code', 'local-codex-cli'])
    assert.equal(warmCalls.length, 1, 'the second warm must not overlap the in-flight host batch')
    gate.resolve()
    await Promise.all([first, second, duplicate])
    assert.equal(warmCalls.length, 2, 'a follow-up warm runs once for the newly added route')
    assert.deepEqual(warmCalls[1], ['local-claude-code'], 'the route already warmed by the first batch drops out of the follow-up')
    assert.equal(getSidebarQuotaState('local-claude-code').view?.groups?.[0]?.windows?.[0]?.remainingFraction, 0.4)
  } finally {
    globalThis.fetch = savedFetch
    resetSidebarQuotaStore(); resetSidebarQuotaSync()
  }
})

test('returning to a visible window warms skipped first-warm routes when autoWarm is enabled', async () => {
  resetSidebarQuotaStore(); resetSidebarQuotaSync()
  const calls = []
  let visibilityHandler = null
  const savedFetch = globalThis.fetch
  const savedDocument = globalThis.document
  globalThis.document = {
    hidden: true,
    visibilityState: 'hidden',
    addEventListener(type, fn) { if (type === 'visibilitychange') visibilityHandler = fn },
    removeEventListener(type, fn) { if (type === 'visibilitychange' && visibilityHandler === fn) visibilityHandler = null },
  }
  globalThis.fetch = async (_url, init) => {
    const request = JSON.parse(init.body)
    calls.push(request)
    if (request.payload.cachedOnly === true) {
      return { ok: true, json: async () => ({ ok: true, value: { quotas: { 'local-codex-cli': null }, meta: { 'local-codex-cli': { exists: true, warmable: true, reason: null } } } }) }
    }
    if (request.payload.sidebarWarm === true) {
      return { ok: true, json: async () => ({ ok: true, value: { quotas: { 'local-codex-cli': okView(0.55) }, skipped: {} } }) }
    }
    throw new Error(`unexpected request ${JSON.stringify(request)}`)
  }
  let stop = () => {}
  try {
    stop = startSidebarQuotaSync(['local-codex-cli'], { autoWarm: true, reconcileMs: 60_000, warmMs: 300_000, warmDelayMs: 20 })
    await new Promise(resolve => setTimeout(resolve, 60))
    assert.equal(calls.some(request => request.payload.sidebarWarm === true), false, 'hidden window skips the deferred first warm')

    document.hidden = false
    document.visibilityState = 'visible'
    assert.equal(typeof visibilityHandler, 'function')
    visibilityHandler()
    await new Promise(resolve => setTimeout(resolve, 60))
    assert.equal(calls.some(request => request.payload.cachedOnly === true), true)
    assert.equal(calls.some(request => request.payload.sidebarWarm === true), true, 'becoming visible runs the skipped warm')
    assert.equal(getSidebarQuotaState('local-codex-cli').view?.groups?.[0]?.windows?.[0]?.remainingFraction, 0.55)
  } finally {
    stop()
    globalThis.fetch = savedFetch
    if (savedDocument === undefined) delete globalThis.document
    else globalThis.document = savedDocument
    resetSidebarQuotaStore(); resetSidebarQuotaSync()
  }
})

test('firstWarmTimer awaits an in-flight slow cold-start reconcile before evaluating warmSidebarQuotas', async () => {
  resetSidebarQuotaStore(); resetSidebarQuotaSync()
  const calls = []
  const reconcileGate = Promise.withResolvers()
  const savedFetch = globalThis.fetch
  globalThis.fetch = async (_url, init) => {
    const request = JSON.parse(init.body)
    calls.push(request)
    if (request.payload.cachedOnly === true) {
      await reconcileGate.promise
      return { ok: true, json: async () => ({ ok: true, value: { quotas: { 'local-codex-cli': null }, meta: { 'local-codex-cli': { exists: true, warmable: true, reason: null } } } }) }
    }
    if (request.payload.sidebarWarm === true) {
      return { ok: true, json: async () => ({ ok: true, value: { quotas: { 'local-codex-cli': okView(0.75) }, skipped: {} } }) }
    }
    throw new Error(`unexpected request ${JSON.stringify(request)}`)
  }
  let stop = () => {}
  try {
    stop = startSidebarQuotaSync(['local-codex-cli'], { autoWarm: true, reconcileMs: 60_000, warmMs: 300_000, warmDelayMs: 20 })
    // Let firstWarmTimer fire while initial cachedOnly reconcile is still pending.
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(calls.length, 1)
    assert.equal(calls[0].payload.cachedOnly, true)
    assert.equal(getSidebarQuotaState('local-codex-cli').meta, null)

    reconcileGate.resolve()
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.equal(calls.some(request => request.payload.sidebarWarm === true), true, 'slow reconcile resolution triggers deferred initial warm')
    assert.equal(getSidebarQuotaState('local-codex-cli').view?.groups?.[0]?.windows?.[0]?.remainingFraction, 0.75)
  } finally {
    stop()
    globalThis.fetch = savedFetch
    resetSidebarQuotaStore(); resetSidebarQuotaSync()
  }
})

test('live SSE ok/error quota update clears stale blocking meta immediately', () => {
  resetSidebarQuotaStore(); resetSidebarQuotaSync()
  absorbSidebarQuotaSnapshot({
    quotas: { 'local-codex-cli': null, 'local-claude-code': null },
    meta: {
      'local-codex-cli': { exists: true, warmable: false, reason: 'not-signed-in' },
      'local-claude-code': { exists: false, warmable: false, reason: 'unavailable' },
    },
    generations: { 'local-codex-cli': 1, 'local-claude-code': 1 },
  })
  assert.equal(getSidebarQuotaState('local-codex-cli').slot, null)
  assert.equal(getSidebarQuotaState('local-claude-code').slot, null)

  absorbSidebarQuotaChanged({
    quotas: {
      'local-codex-cli': { view: okView(0.82), generation: 2 },
      'local-claude-code': { view: { status: 'error', error: 'probe-failed' }, generation: 2 },
    },
  })
  assert.equal(getSidebarQuotaState('local-codex-cli').meta, null)
  assert.equal(getSidebarQuotaState('local-codex-cli').slot?.text, '82%')
  assert.equal(getSidebarQuotaState('local-claude-code').meta, null)
  assert.equal(getSidebarQuotaState('local-claude-code').slot?.text, '—')
  resetSidebarQuotaStore(); resetSidebarQuotaSync()
})

test('warmSidebarQuotas latches blockSidebarQuotas on bot/refused and bot/not-found', async () => {
  for (const code of ['bot/refused', 'bot/not-found']) {
    resetSidebarQuotaStore(); resetSidebarQuotaSync()
    const savedFetch = globalThis.fetch
    let calls = 0
    globalThis.fetch = async () => {
      calls += 1
      return { ok: true, json: async () => ({ ok: false, error: { code, message: 'denied' } }) }
    }
    try {
      absorbSidebarQuotaSnapshot({
        quotas: { 'local-codex-cli': null },
        meta: { 'local-codex-cli': { exists: true, warmable: true, reason: null } },
      })
      await assert.rejects(warmSidebarQuotas(['local-codex-cli']), err => err.code === code)
      assert.equal(isSidebarQuotaBlocked(), true, code)
      await warmSidebarQuotas(['local-codex-cli'])
      assert.equal(calls, 1, `blocked after ${code}`)
    } finally {
      globalThis.fetch = savedFetch
      resetSidebarQuotaStore(); resetSidebarQuotaSync()
    }
  }
})

test('touch pointerdown inside quota popover does not stick blur open, StrictMode keeps deferred hover open, and right hover bridge spans 8px gap', async () => {
  const { SHELL_CSS } = await import('../src/client/styles.js')
  assert.match(SHELL_CSS, /\.bt-la-q-pop\[data-side=right\]::before\{[^}]*left:-9px;[^}]*width:9px/)

  const code = await loadClientBundle(`
    export { SidebarQuotaHoverHost } from './src/client/sidebar-quota-hover.js'
    export { absorbSidebarQuotaSnapshot } from './src/client/quota-sync.js'
    export { getSidebarQuotaState, resetSidebarQuotaStore } from './src/client/quota-store.js'
  `)
  const harness = makeStatefulReact()
  const module = { exports: {} }
  const timers = new Map()
  let nextId = 0
  runInNewContext(code, {
    module,
    exports: module.exports,
    document: { body: {} },
    setTimeout: (fn) => { const id = ++nextId; timers.set(id, fn); return id },
    clearTimeout: (id) => { timers.delete(id) },
    require: name => (name === 'react' ? harness.React : name === 'react-dom' ? { createPortal: node => node } : {}),
  })
  const api = module.exports
  api.resetSidebarQuotaStore()
  const route = 'local-codex-cli'
  api.absorbSidebarQuotaSnapshot({ quotas: { [route]: okView(0.5) } })
  const state = api.getSidebarQuotaState(route)
  const anchorRef = { current: { getBoundingClientRect: () => ({ left: 20, right: 260, top: 100, bottom: 154, width: 240, height: 54 }) } }
  const bridge = { ui: null, ea: Date.now(), fa: null }

  // 1. StrictMode double-mount: first mount schedules timer without clearing bridge.ea;
  // simulated unmount cancels it; second mount re-arms from bridge.ea and opens on fire.
  const firstMount = harness.render(harness.React.createElement(api.SidebarQuotaHoverHost, { route, state, refs: [anchorRef, { current: '' }], bridge }))
  assert.equal(firstMount, null)
  assert.equal(timers.size, 1)
  assert.notEqual(bridge.ea, null, 'bridge.ea remains until deferred timer actually fires')
  harness.unmount()
  assert.equal(timers.size, 0)
  assert.notEqual(bridge.ea, null, 'StrictMode cleanup preserves pending bridge.ea')

  const harness2 = makeStatefulReact()
  const module2 = { exports: {} }
  const timers2 = new Map()
  let nextId2 = 0
  runInNewContext(code, {
    module: module2,
    exports: module2.exports,
    document: { body: {} },
    setTimeout: (fn) => { const id = ++nextId2; timers2.set(id, fn); return id },
    clearTimeout: (id) => { timers2.delete(id) },
    require: name => (name === 'react' ? harness2.React : name === 'react-dom' ? { createPortal: node => node } : {}),
  })
  const api2 = module2.exports
  api2.resetSidebarQuotaStore()
  api2.absorbSidebarQuotaSnapshot({ quotas: { [route]: okView(0.5) } })
  const state2 = api2.getSidebarQuotaState(route)
  harness2.render(harness2.React.createElement(api2.SidebarQuotaHoverHost, { route, state: state2, refs: [anchorRef, { current: '' }], bridge }))
  assert.equal(timers2.size, 1)
  for (const fn of timers2.values()) fn()
  assert.equal(bridge.ea, null, 'firing deferred open clears bridge.ea')
  const openTree = harness2.render(harness2.React.createElement(api2.SidebarQuotaHoverHost, { route, state: state2, refs: [anchorRef, { current: '' }], bridge }))
  const findPop = (node) => {
    if (!node || typeof node !== 'object') return null
    if (node.props?.className === 'bt-la-q-pop') return node
    for (const child of node.children ?? []) {
      const found = findPop(child)
      if (found) return found
    }
    return null
  }
  const popNode = findPop(openTree)
  assert.ok(popNode && popNode.props, 'popover opened after StrictMode remount')

  // 2. Touch pointerdown + compat mousedown must NOT latch pointerInPopover, so blur closes.
  popNode.props.onPointerDown({ pointerType: 'touch' })
  popNode.props.onMouseDown()
  bridge.ui.blur({ relatedTarget: null })
  const afterTouchBlur = harness2.render(harness2.React.createElement(api2.SidebarQuotaHoverHost, { route, state: state2, refs: [anchorRef, { current: '' }], bridge }))
  assert.equal(afterTouchBlur, null, 'touch pointerdown must not block blur dismissal')
  harness2.unmount()
})

test('SidebarQuotaBridge unmount resets quotaView via onView(QUOTA_VIEW_EMPTY)', async () => {
  const { readFileSync } = await import('node:fs')
  const sidebarSrc = readFileSync(new URL('../src/client/sidebar.js', import.meta.url), 'utf8')
  assert.match(sidebarSrc, /useEffect\(\(\) => \(\) => \{\s*apiRef\.current = QUOTA_API_EMPTY\s*onView\(QUOTA_VIEW_EMPTY\)\s*\}, \[apiRef, onView\]\)/)
})

test('toggling prefs.localAgentAutoQuota on the same mounted TeamSidebar restarts quota sync even when all other roster fields stay identical', async () => {
  const code = await loadClientBundle(`
    export { TeamSidebar } from './src/client/sidebar.js'
    export { resetSidebarQuotaStore } from './src/client/quota-store.js'
  `)
  const slots = []
  let cursor = 0
  const quotaSyncTransitions = []
  const statefulReact = {
    createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
    useContext: ctx => ctx.value,
    useCallback: fn => fn,
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    Fragment: Symbol('Fragment'),
    useLayoutEffect() {},
    useState(initial) {
      const idx = cursor++
      if (!(idx in slots)) slots[idx] = typeof initial === 'function' ? initial() : initial
      return [slots[idx], (next) => { slots[idx] = typeof next === 'function' ? next(slots[idx]) : next }]
    },
    useRef(initial) {
      const idx = cursor++
      if (!(idx in slots)) slots[idx] = { current: initial }
      return slots[idx]
    },
    useMemo(make, deps) {
      const idx = cursor++
      const prev = slots[idx]
      if (!prev || !deps || deps.some((v, i) => !Object.is(v, prev.deps[i]))) {
        slots[idx] = { value: make(), deps }
      }
      return slots[idx].value
    },
    useEffect(_fn, deps) {
      const idx = cursor++
      const prev = slots[idx]
      const changed = !prev || !deps || deps.some((v, i) => !Object.is(v, prev[i]))
      if (changed) {
        slots[idx] = deps
        if (Array.isArray(deps) && deps.length === 3 && typeof deps[1] === 'string' && deps[1].startsWith('["local-')) {
          quotaSyncTransitions.push([...deps])
        }
      }
    },
    useId: () => 'id',
  }
  const module = { exports: {} }
  runInNewContext(code, {
    module,
    exports: module.exports,
    window: { innerWidth: 1280, addEventListener() {}, removeEventListener() {} },
    require: name => (name === 'react' ? statefulReact : name === 'react-dom' ? { createPortal: node => node } : {}),
  })
  const api = module.exports
  api.resetSidebarQuotaStore()
  const bot = { id: 'writer', name: 'Writer', model: 'local-codex-cli/default', createdAt: 1 }
  const sharedFields = {
    bots: [bot],
    rooms: [],
    agents: [],
    sections: [],
    byId: { writer: bot },
    roomsById: {},
    agentsById: {},
    agentOf: {},
    mainBotId: null,
    mainBotIds: [],
    ready: true,
    readOnly: false,
    exchangeTurns: {},
    secretRequests: {},
    inbox: {},
    botTails: {},
    cloudAuth: null,
  }
  let snapshot = { ...sharedFields, prefs: { localAgentAutoQuota: false } }
  const props = {
    ...sidebarBotProps('open'),
    useRoster: pick => pick(snapshot),
  }
  const rerender = () => { cursor = 0; api.TeamSidebar(props) }

  rerender()
  assert.deepEqual(quotaSyncTransitions, [[true, '["local-codex-cli"]', false]])

  // Toggle prefs.localAgentAutoQuota on with every other roster field strictly identical.
  snapshot = { ...sharedFields, prefs: { localAgentAutoQuota: true } }
  rerender()
  assert.deepEqual(quotaSyncTransitions, [
    [true, '["local-codex-cli"]', false],
    [true, '["local-codex-cli"]', true],
  ], 'enabling localAgentAutoQuota must restart quota sync without other roster changes')

  // Toggle prefs.localAgentAutoQuota back off with every other roster field strictly identical.
  snapshot = { ...sharedFields, prefs: { localAgentAutoQuota: false } }
  rerender()
  assert.deepEqual(quotaSyncTransitions, [
    [true, '["local-codex-cli"]', false],
    [true, '["local-codex-cli"]', true],
    [true, '["local-codex-cli"]', false],
  ], 'disabling localAgentAutoQuota must restart quota sync without other roster changes')
})

test('custom-provider meta hides sidebar quota slot and same-generation SSE cannot overwrite snapshot view:null', () => {
  resetSidebarQuotaStore(); resetSidebarQuotaSync()
  // Even if a view were somehow present alongside custom-provider meta, the slot stays hidden.
  assert.equal(
    sidebarQuotaSlotModel({
      view: okView(0.75),
      meta: { exists: true, warmable: false, reason: 'custom-provider' },
    }),
    null,
    'custom-provider meta must hide the sidebar quota slot',
  )

  // Snapshot / sidebarWarm sets view:null at generation 3; a 120ms-delayed SSE flush
  // at the exact same generation 3 must NOT overwrite view:null or clear meta.
  absorbSidebarQuotaWarm({
    quotas: {},
    skipped: { 'local-codex-cli': { exists: true, warmable: false, reason: 'custom-provider', view: null } },
    generations: { 'local-codex-cli': 3 },
  })
  assert.equal(getSidebarQuotaState('local-codex-cli').generation, 3)
  assert.equal(getSidebarQuotaState('local-codex-cli').view, null)
  assert.equal(getSidebarQuotaState('local-codex-cli').meta?.reason, 'custom-provider')

  absorbSidebarQuotaChanged({
    quotas: { 'local-codex-cli': { view: okView(0.9), generation: 3 } },
  })
  assert.equal(getSidebarQuotaState('local-codex-cli').view, null, 'same-generation SSE must be ignored')
  assert.equal(getSidebarQuotaState('local-codex-cli').meta?.reason, 'custom-provider')

  // Strictly newer generation (4) still applies.
  absorbSidebarQuotaChanged({
    quotas: { 'local-codex-cli': { view: okView(0.9), generation: 4 } },
  })
  assert.equal(getSidebarQuotaState('local-codex-cli').generation, 4)
  assert.equal(getSidebarQuotaState('local-codex-cli').view?.groups?.[0]?.windows?.[0]?.remainingFraction, 0.9)
  resetSidebarQuotaStore(); resetSidebarQuotaSync()
})

test('SidebarQuotaHoverHost keeps popover open on unrelated pane scrolls and closes on anchor ancestor or document scroll', async () => {
  const code = await loadClientBundle(`
    export { SidebarQuotaHoverHost } from './src/client/sidebar-quota-hover.js'
  `)
  const listeners = new Map()
  const addListener = (type, fn) => {
    if (!listeners.has(type)) listeners.set(type, new Set())
    listeners.get(type).add(fn)
  }
  const removeListener = (type, fn) => listeners.get(type)?.delete(fn)
  let stateCursor = 0
  let stateSlots = []
  let effects = []
  const fakeReact = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useState(init) {
      const idx = stateCursor++
      if (!(idx in stateSlots)) stateSlots[idx] = typeof init === 'function' ? init() : init
      return [stateSlots[idx], (next) => { stateSlots[idx] = typeof next === 'function' ? next(stateSlots[idx]) : next }]
    },
    useRef(init) {
      const idx = stateCursor++
      if (!(idx in stateSlots)) stateSlots[idx] = { current: init }
      return stateSlots[idx]
    },
    useCallback: fn => fn,
    useEffect(fn, deps) {
      const idx = stateCursor++
      const prev = stateSlots[idx]
      const changed = !prev || !deps || deps.some((v, i) => !Object.is(v, prev.deps[i]))
      if (changed) {
        effects.push(() => {
          prev?.cleanup?.()
          const cleanup = fn()
          stateSlots[idx] = { deps, cleanup }
        })
      }
    },
  }
  const docEl = { contains: () => false }
  const fakeDoc = { scrollingElement: docEl, body: {}, addEventListener() {}, removeEventListener() {} }
  const mod = { exports: {} }
  runInNewContext(code, {
    module: mod,
    exports: mod.exports,
    setTimeout,
    clearTimeout,
    window: { innerWidth: 1280, innerHeight: 800, matchMedia: () => ({ matches: false }), addEventListener: addListener, removeEventListener: removeListener },
    document: fakeDoc,
    require: name => (name === 'react' ? fakeReact : name === 'react-dom' ? { createPortal: node => node } : {}),
  })
  const { SidebarQuotaHoverHost } = mod.exports
  const anchorEl = { getBoundingClientRect: () => ({ left: 10, right: 200, top: 80, bottom: 120 }), contains: () => false }
  const sidebarList = { contains: node => node === anchorEl }
  const chatTranscript = { contains: () => false }
  const bridge = { ea: Date.now() - 1000, fa: null, ui: null }
  const props = {
    route: 'local-codex-cli',
    state: { view: okView(0.8), slot: { tone: 'ok', text: '80%', width: 80, aria: '5h 80%' } },
    refs: [{ current: anchorEl }, { current: '' }],
    bridge,
  }
  const render = () => {
    stateCursor = 0
    effects = []
    const out = SidebarQuotaHoverHost(props)
    for (const run of effects) run()
    return out
  }
  // Mount -> eager ea timestamp opens the popover immediately.
  render()
  assert.notEqual(render(), null, 'popover opens from eager hover timestamp')

  // Scrolling an unrelated streaming chat pane must NOT close the popover.
  for (const fn of [...(listeners.get('scroll') ?? [])]) fn({ target: chatTranscript })
  assert.notEqual(render(), null, 'unrelated pane scroll must keep sidebar quota popover open')

  // Scrolling an ancestor of anchorRef (the sidebar list) MUST close the popover.
  for (const fn of [...(listeners.get('scroll') ?? [])]) fn({ target: sidebarList })
  assert.equal(render(), null, 'scrolling sidebar container containing anchor must close popover')

  // Reopen via focus and verify document scroll also closes it.
  bridge.ui.enter()
  stateSlots[0] = { side: 'right', left: 208, top: 80, maxHeight: 400 }
  assert.notEqual(render(), null)
  for (const fn of [...(listeners.get('scroll') ?? [])]) fn({ target: fakeDoc })
  assert.equal(render(), null, 'scrolling document must close popover')
})

test('queued sidebarWarm batch does not fire after auto-warm stop or tab hide', async () => {
  resetSidebarQuotaStore(); resetSidebarQuotaSync()
  const savedFetch = globalThis.fetch
  const savedDocument = globalThis.document
  const listeners = new Map()
  let visibilityState = 'visible'
  globalThis.document = {
    get visibilityState() { return visibilityState },
    get hidden() { return visibilityState === 'hidden' },
    addEventListener: (type, fn) => { listeners.set(type, fn) },
    removeEventListener: (type, fn) => { if (listeners.get(type) === fn) listeners.delete(type) },
  }
  const warmCalls = []
  let releaseFirstWarm
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    if (body.payload?.cachedOnly) {
      return {
        ok: true,
        json: async () => ({
          ok: true,
          value: {
            quotas: { 'local-codex-cli': null, 'local-claude-code': null },
            meta: {
              'local-codex-cli': { exists: true, warmable: true, reason: null },
              'local-claude-code': { exists: true, warmable: true, reason: null },
            },
            generations: { 'local-codex-cli': 0, 'local-claude-code': 0 },
          },
        }),
      }
    }
    if (body.payload?.sidebarWarm) {
      warmCalls.push(body.payload.routes)
      if (warmCalls.length === 1) await new Promise(resolve => { releaseFirstWarm = resolve })
      return { ok: true, json: async () => ({ ok: true, value: { quotas: {}, skipped: {}, generations: {} } }) }
    }
    return { ok: true, json: async () => ({ ok: true, value: {} }) }
  }
  try {
    // 1. Stop auto-warm while a queued second batch waits behind batch 1 -> queued batch must NOT fire.
    const stop1 = startSidebarQuotaSync(['local-codex-cli'], { autoWarm: true, reconcileMs: 60_000, warmMs: 60_000, warmDelayMs: 10 })
    await new Promise(r => setTimeout(r, 35))
    assert.equal(warmCalls.length, 1)
    assert.deepEqual(warmCalls[0], ['local-codex-cli'])

    // Route B is added mid-warm; second sync queues behind batch 1.
    stop1()
    const stop2 = startSidebarQuotaSync(['local-codex-cli', 'local-claude-code'], { autoWarm: true, reconcileMs: 60_000, warmMs: 60_000, warmDelayMs: 10 })
    await new Promise(r => setTimeout(r, 35))
    // User disables auto-warm before batch 1 completes.
    stop2()
    releaseFirstWarm()
    await new Promise(r => setTimeout(r, 30))
    assert.equal(warmCalls.length, 1, 'stopping auto-warm must cancel queued sidebarWarm continuation')

    // 2. Tab becomes hidden while a queued second batch waits behind batch 1 -> queued batch must NOT fire.
    warmCalls.length = 0
    resetSidebarQuotaStore(); resetSidebarQuotaSync()
    const stop3 = startSidebarQuotaSync(['local-codex-cli'], { autoWarm: true, reconcileMs: 60_000, warmMs: 60_000, warmDelayMs: 10 })
    await new Promise(r => setTimeout(r, 35))
    assert.equal(warmCalls.length, 1)
    stop3()
    const stop4 = startSidebarQuotaSync(['local-codex-cli', 'local-claude-code'], { autoWarm: true, reconcileMs: 60_000, warmMs: 60_000, warmDelayMs: 10 })
    await new Promise(r => setTimeout(r, 35))
    visibilityState = 'hidden'
    releaseFirstWarm()
    await new Promise(r => setTimeout(r, 30))
    assert.equal(warmCalls.length, 1, 'hiding tab must cancel queued sidebarWarm continuation')
    stop4()
  } finally {
    globalThis.fetch = savedFetch
    if (savedDocument === undefined) delete globalThis.document
    else globalThis.document = savedDocument
    resetSidebarQuotaStore(); resetSidebarQuotaSync()
  }
})

test('live SSE ok reading clears stale custom-provider blocking meta and absorbSidebarQuotaWarm preserves skipped meta at matching generation', () => {
  resetSidebarQuotaStore(); resetSidebarQuotaSync()
  absorbSidebarQuotaSnapshot({
    quotas: { 'local-codex-cli': null },
    meta: { 'local-codex-cli': { exists: true, warmable: false, reason: 'custom-provider' } },
    generations: { 'local-codex-cli': 2 },
  })
  assert.equal(getSidebarQuotaState('local-codex-cli').slot, null)
  absorbSidebarQuotaChanged({
    quotas: { 'local-codex-cli': { view: okView(0.77), generation: 3 } },
  })
  assert.equal(getSidebarQuotaState('local-codex-cli').meta, null)
  assert.equal(getSidebarQuotaState('local-codex-cli').slot?.text, '77%')

  // Simulate mid-batch SSE invalidation followed by sidebarWarm skipped response at the same generation.
  absorbSidebarQuotaSnapshot({
    quotas: { 'local-claude-code': okView(0.5) },
    meta: { 'local-claude-code': { exists: true, warmable: true, reason: null } },
    generations: { 'local-claude-code': 4 },
  })
  const since = sidebarQuotaCheckpoint()
  absorbSidebarQuotaChanged({
    quotas: { 'local-claude-code': { view: null, generation: 5 } },
  })
  absorbSidebarQuotaWarm({
    quotas: {},
    skipped: { 'local-claude-code': { view: null, exists: true, warmable: false, reason: 'custom-provider' } },
    generations: { 'local-claude-code': 5 },
  }, since)
  assert.deepEqual(getSidebarQuotaState('local-claude-code').meta, { exists: true, warmable: false, reason: 'custom-provider' })
  resetSidebarQuotaStore(); resetSidebarQuotaSync()
})
