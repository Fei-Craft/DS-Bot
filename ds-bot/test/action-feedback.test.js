import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: [
      "export * from './src/client/action-feedback.js'",
      "export { ErrorToast, reportGlobalToastError } from './src/client/error-toast.js'",
      "export { SideChatView } from './src/client/side-chat.js'",
      "export { TechnicalDetails, GroupFailureEvent } from './src/client/turn-error.js'",
      "export { createSource, teamActions } from './src/client/team-core/index.js'",
    ].join('\n'),
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

const slots = new Map()
let scope = ''
let cursor = 0
const effects = []
const activeCleanups = new Set()
const timers = []

const hook = (make) => {
  if (!slots.has(scope)) slots.set(scope, [])
  const list = slots.get(scope)
  const i = cursor++
  if (list[i] === undefined) list[i] = make()
  return list[i]
}

const react = {
  Fragment: Symbol('Fragment'),
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
  useState(initial) {
    const cell = hook(() => ({ v: typeof initial === 'function' ? initial() : initial }))
    return [cell.v, next => { cell.v = typeof next === 'function' ? next(cell.v) : next }]
  },
  useRef: initial => hook(() => ({ current: initial })),
  useEffect(fn, deps) {
    const cell = hook(() => ({ deps: null, stop: null }))
    if (deps === undefined || cell.deps === null || deps.some((d, i) => !Object.is(d, cell.deps[i]))) {
      cell.deps = deps ?? null
      effects.push(() => {
        if (cell.stop) {
          activeCleanups.delete(cell.stop)
          cell.stop()
          cell.stop = null
        }
        cell.stop = fn() ?? null
        if (typeof cell.stop === 'function') activeCleanups.add(cell.stop)
      })
    }
  },
  useLayoutEffect(fn, deps) { react.useEffect(fn, deps) },
  useMemo: make => make(),
  useCallback: fn => fn,
  useSyncExternalStore: (_sub, get) => get(),
  useId: () => 'id',
}

let clipboardImpl = null
const mod = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module: mod,
  exports: mod.exports,
  require(name) {
    if (name === 'react') return react
    if (name === 'react-dom') return { createPortal: node => node }
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return { FishLogo: 'fish', MarkdownText: () => null, writeClipboard: () => {} }
    throw new Error(`unexpected require: ${name}`)
  },
  navigator: {
    get clipboard() { return clipboardImpl },
  },
  window: { addEventListener() {}, removeEventListener() {} },
  document: { querySelector: () => null, documentElement: { addEventListener() {}, removeEventListener() {} } },
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  setTimeout(fn, ms) {
    const entry = { fn, ms, cleared: false }
    timers.push(entry)
    return entry
  },
  clearTimeout(entry) { if (entry) entry.cleared = true },
  requestAnimationFrame: () => 0,
  cancelAnimationFrame() {},
  performance: { now: () => 0 },
  fetch: () => { throw new Error('no fetch') },
})

const {
  normalizeDesktopError,
  runDesktopAction,
  ErrorToast,
  SideChatView,
  TechnicalDetails,
  GroupFailureEvent,
  createSource,
  teamActions,
} = mod.exports

const flushEffects = () => { for (const run of effects.splice(0)) run() }
const unmountRender = () => {
  const stops = Array.from(activeCleanups)
  activeCleanups.clear()
  for (const stop of stops) stop()
}
const resetRender = () => {
  unmountRender()
  slots.clear()
  effects.length = 0
  timers.length = 0
}

const expand = (node, index = 0) => {
  if (Array.isArray(node)) return node.map((child, i) => expand(child, i))
  if (!node || typeof node !== 'object') return node
  if (typeof node.type !== 'function') {
    const outer = scope
    scope = `${scope}/${typeof node.type === 'string' ? node.type : 'host'}:${node.props?.key ?? index}`
    try {
      return { ...node, props: { ...node.props, children: expand(node.props?.children) } }
    } finally {
      scope = outer
    }
  }
  const outer = [scope, cursor]
  scope = `${scope}/${node.type.name || 'anon'}:${node.props?.key ?? index}`
  cursor = 0
  try {
    return { ...node, props: { ...node.props, children: [expand(node.type(node.props), 0)] } }
  } finally {
    [scope, cursor] = outer
  }
}

const walk = (node, match, out = []) => {
  if (Array.isArray(node)) { node.forEach(child => walk(child, match, out)); return out }
  if (!node || typeof node !== 'object') return out
  if (match(node)) out.push(node)
  walk(node.props?.children, match, out)
  return out
}

const textOf = (node) => {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.props?.children)
}

const tick = () => new Promise(resolve => setImmediate(resolve))

function makeTeamToastHarness() {
  const ui = createSource({ toast: null })
  const roster = createSource({ byId: {}, roomsById: {} })
  const actions = teamActions({
    call: async () => ({}),
    after: p => p,
    partFor: () => null,
    roster,
    ui,
    live: createSource({}),
    cards: createSource({}),
    heldCards: createSource({}),
    turnClock: createSource({}),
  })
  const useUi = pick => pick(ui.getSnapshot())
  return { ui, actions, useUi }
}

test('single team-core toast channel issues strictly monotonic tokens and receives global action errors', async () => {
  resetRender()
  const { ui, actions, useUi } = makeTeamToastHarness()
  assert.equal(normalizeDesktopError(new Error('Network down')), 'Network down')

  // Mount ErrorToast so it registers the single team-core actions sink.
  expand(react.createElement(ErrorToast, { useUi, actions }))
  flushEffects()

  // Calling runDesktopAction without an actions prop routes into team-core ui.toast.
  const rejected = await runDesktopAction(
    async () => { throw new Error('Host disconnected') },
    { fallback: 'Action failed' },
  )
  assert.deepEqual(JSON.parse(JSON.stringify(rejected)), { ok: false, error: 'Host disconnected' })
  const firstToast = ui.getSnapshot().toast
  assert.equal(firstToast?.text, 'Host disconnected')

  // Subsequent toast in the same millisecond gets a strictly larger token and wins cleanly.
  const falsy = await runDesktopAction(async () => false, { fallback: 'Copy failed' })
  assert.deepEqual(JSON.parse(JSON.stringify(falsy)), { ok: false, error: 'Copy failed' })
  const secondToast = ui.getSnapshot().toast
  assert.equal(secondToast?.text, 'Copy failed')
  assert.ok(secondToast.token > firstToast.token, 'tokens must be strictly monotonic even within the same millisecond')

  // Direct actions.notice also shares the same monotonic token generator.
  actions.notice('Saved', { tone: 'info' })
  const thirdToast = ui.getSnapshot().toast
  assert.equal(thirdToast?.text, 'Saved')
  assert.ok(thirdToast.token > secondToast.token)

  // silentToast: true normalizes and invokes onError without touching ui.toast.
  const errors = []
  const silent = await runDesktopAction(
    async () => { throw new Error('Inline only') },
    { actions, silentToast: true, onError: msg => errors.push(msg) },
  )
  assert.deepEqual(JSON.parse(JSON.stringify(silent)), { ok: false, error: 'Inline only' })
  assert.deepEqual(errors, ['Inline only'])
  assert.equal(ui.getSnapshot().toast?.text, 'Saved', 'silentToast must not overwrite global ui.toast')
})

test('ErrorToast auto-dismisses transient errors after 6s and keeps persistent/actionable toasts pinned', () => {
  resetRender()
  const dismissed = []
  const actions = { reportError() {}, dismissToast: token => dismissed.push(token), openSettings() {} }

  // 1. Standard transient error toast: role="alert", preserves original 6s auto-dismiss.
  let tree = expand(react.createElement(ErrorToast, {
    useUi: pick => pick({ toast: { token: 10, text: 'Save failed' } }),
    actions,
  }))
  flushEffects()
  const alert = walk(tree, n => n.props?.role === 'alert')[0]
  assert.ok(alert)
  assert.match(textOf(alert), /Save failed/)
  assert.equal(timers.filter(t => !t.cleared && t.ms === 6000).length, 1, 'transient error toast should auto-dismiss after 6s')

  // 2. Persistent error toast: role="alert", no auto-dismiss timer scheduled.
  resetRender()
  tree = expand(react.createElement(ErrorToast, {
    useUi: pick => pick({ toast: { token: 11, text: 'Needs retry', persistent: true } }),
    actions,
  }))
  flushEffects()
  assert.equal(timers.filter(t => !t.cleared).length, 0, 'persistent toast must not auto-dismiss')

  // 3. Error toast with explicit interactive action: stays visible until acted on or dismissed.
  resetRender()
  tree = expand(react.createElement(ErrorToast, {
    useUi: pick => pick({ toast: { token: 12, text: 'Sync failed', action: { label: 'Retry', run() {} } } }),
    actions,
  }))
  flushEffects()
  assert.equal(timers.filter(t => !t.cleared).length, 0, 'actionable toast must not auto-dismiss')

  // 4. Non-blocking notice: role="status", schedules 6s auto-dismiss timer.
  resetRender()
  tree = expand(react.createElement(ErrorToast, {
    useUi: pick => pick({ toast: { token: 13, text: 'Copied', tone: 'info' } }),
    actions,
  }))
  flushEffects()
  const status = walk(tree, n => n.props?.role === 'status')[0]
  assert.ok(status)
  assert.equal(timers.filter(t => !t.cleared && t.ms === 6000).length, 1, 'info notice should auto-dismiss')

  // 5. Error toast with action: false omits default Details CTA (used above modals/lightboxes) and auto-dismisses.
  resetRender()
  tree = expand(react.createElement(ErrorToast, {
    useUi: pick => pick({ toast: { token: 14, text: 'Could not save this file', action: false } }),
    actions,
  }))
  flushEffects()
  assert.equal(walk(tree, n => n.type === 'button' && n.props?.className === 'bt-toast-link').length, 0, 'action: false must suppress default Details button')
  assert.equal(timers.filter(t => !t.cleared && t.ms === 6000).length, 1, 'error toast with action: false should keep 6s auto-dismiss')
})

test('SideEntry cancel renders inline alert without firing a duplicate global toast', async () => {
  resetRender()
  const reported = []
  const props = {
    subject: 'b1',
    chat: { id: 'c1', entries: [{ id: 'e1', question: 'Q?', status: 'answering' }] },
    roster: { ready: true, prefs: {} },
    actions: {
      cancelSide: async () => { throw new Error('Cancel RPC failed') },
      reportError: (err, where) => reported.push([err.message, where]),
    },
  }
  let tree = expand(react.createElement(SideChatView, props))
  flushEffects()
  const cancelBtn = walk(tree, n => n.type === 'button' && textOf(n) === 'Cancel')[0]
  assert.ok(cancelBtn)
  cancelBtn.props.onClick()
  await tick()
  tree = expand(react.createElement(SideChatView, props))
  const alert = walk(tree, n => n.props?.role === 'alert')[0]
  assert.ok(alert, 'SideEntry should render an inline error alert when cancelSide rejects')
  assert.match(textOf(alert), /Cancel RPC failed/)
  assert.deepEqual(reported, [], 'SideEntry must not fire a duplicate global toast when inline alert is shown')
})

test('TechnicalDetails and GroupFailureEvent report copy failures inline without firing a duplicate global toast', async () => {
  resetRender()
  const { ui, actions, useUi } = makeTeamToastHarness()
  expand(react.createElement(ErrorToast, { useUi, actions }))
  flushEffects()

  // 1. TechnicalDetails with missing clipboard API
  clipboardImpl = undefined
  const facts = [['Code', 'Code', 'RATE_LIMIT']]
  let tree = expand(react.createElement(TechnicalDetails, { facts }))
  const copyBtn = walk(tree, n => n.type === 'button' && n.props?.className?.includes('bt-fail-copy'))[0]
  assert.ok(copyBtn)
  copyBtn.props.onClick()
  await tick()
  tree = expand(react.createElement(TechnicalDetails, { facts }))
  assert.ok(walk(tree, n => n.props?.role === 'alert').some(n => /Copy failed/.test(textOf(n))))
  assert.equal(ui.getSnapshot().toast, null, 'TechnicalDetails must not emit a duplicate global toast')

  // 2. GroupFailureEvent with rejecting clipboard writeText
  clipboardImpl = { writeText: async () => { throw new Error('Permission denied') } }
  const reply = { code: 'TIMEOUT', status: 504, text: 'Gateway timeout' }
  const bot = { id: 'b1', name: 'Chief' }
  tree = expand(react.createElement(GroupFailureEvent, { reply, bot }))
  const toggleBtn = walk(tree, n => n.type === 'button' && n.props?.className?.includes('bt-fail-row-toggle'))[0]
  assert.ok(toggleBtn)
  toggleBtn.props.onClick()
  tree = expand(react.createElement(GroupFailureEvent, { reply, bot }))
  const groupCopyBtn = walk(tree, n => n.type === 'button' && n.props?.className === 'bt-fail-copy')[0]
  assert.ok(groupCopyBtn)
  groupCopyBtn.props.onClick()
  await tick()
  tree = expand(react.createElement(GroupFailureEvent, { reply, bot }))
  assert.ok(walk(tree, n => n.props?.role === 'alert').some(n => /Permission denied/.test(textOf(n))))
  assert.equal(ui.getSnapshot().toast, null, 'GroupFailureEvent must not emit a duplicate global toast')
})

test('TechnicalDetails copy deduplicates in-flight clicks, prevents Copied + error coexistence, cancels stale timers, and cleans up on facts change / unmount', async () => {
  resetRender()
  const deferreds = []
  clipboardImpl = {
    writeText: () => new Promise((resolve, reject) => {
      deferreds.push({ resolve, reject })
    }),
  }

  const factsA = [['Code', 'Code', 'RATE_LIMIT']]
  let tree = expand(react.createElement(TechnicalDetails, { facts: factsA }))
  flushEffects()
  let copyBtn = walk(tree, n => n.type === 'button' && n.props?.className?.includes('bt-fail-copy'))[0]
  assert.equal(copyBtn.props.disabled, false)

  // 1. Rapid double-click while first write is in flight deduplicates and disables button
  copyBtn.props.onClick()
  copyBtn.props.onClick()
  await tick()
  assert.equal(deferreds.length, 1, 'second click while copy is in flight must be ignored')
  tree = expand(react.createElement(TechnicalDetails, { facts: factsA }))
  copyBtn = walk(tree, n => n.type === 'button' && n.props?.className?.includes('bt-fail-copy'))[0]
  assert.equal(copyBtn.props.disabled, true, 'copy button should be disabled while writeText is pending')

  // First copy succeeds -> shows Copied and schedules 1s timer #1
  deferreds.shift().resolve()
  await tick()
  tree = expand(react.createElement(TechnicalDetails, { facts: factsA }))
  copyBtn = walk(tree, n => n.type === 'button' && n.props?.className?.includes('bt-fail-copy'))[0]
  assert.equal(copyBtn.props.disabled, false)
  assert.equal(textOf(copyBtn), 'Copied')
  assert.equal(walk(tree, n => n.props?.role === 'alert').length, 0)
  assert.equal(timers.length, 1)
  const firstSuccessTimer = timers[0]
  assert.equal(firstSuccessTimer.cleared, false)

  // 2. Re-click within 1s and succeed again -> cancels timer #1 so it cannot prematurely clear Copied
  copyBtn.props.onClick()
  assert.equal(firstSuccessTimer.cleared, true, 'starting a new copy must clear the previous Copied timer')
  await tick()
  deferreds.shift().resolve()
  await tick()
  tree = expand(react.createElement(TechnicalDetails, { facts: factsA }))
  copyBtn = walk(tree, n => n.type === 'button' && n.props?.className?.includes('bt-fail-copy'))[0]
  assert.equal(textOf(copyBtn), 'Copied')
  assert.equal(timers.length, 2)
  const secondSuccessTimer = timers[1]
  assert.equal(secondSuccessTimer.cleared, false)
  // Even if timer #1 callback were invoked manually, it must not clear the newer Copied state
  firstSuccessTimer.fn()
  tree = expand(react.createElement(TechnicalDetails, { facts: factsA }))
  copyBtn = walk(tree, n => n.type === 'button' && n.props?.className?.includes('bt-fail-copy'))[0]
  assert.equal(textOf(copyBtn), 'Copied')

  // 3. Re-click within 1s and fail -> clears Copied + timer #2 so Copied and StatusAlert never coexist
  copyBtn.props.onClick()
  assert.equal(secondSuccessTimer.cleared, true, 'failing re-copy must cancel the active Copied timer')
  await tick()
  deferreds.shift().reject(new Error('Clipboard locked'))
  await tick()
  tree = expand(react.createElement(TechnicalDetails, { facts: factsA }))
  copyBtn = walk(tree, n => n.type === 'button' && n.props?.className?.includes('bt-fail-copy'))[0]
  assert.equal(textOf(copyBtn), 'Copy', 'Copied label must be cleared when a subsequent copy fails')
  assert.ok(walk(tree, n => n.props?.role === 'alert').some(n => /Clipboard locked/.test(textOf(n))))

  // 4. Changing facts while a copy is in flight invalidates the stale promise and resets state
  copyBtn.props.onClick()
  await tick()
  assert.equal(deferreds.length, 1)
  const staleDeferred = deferreds.shift()
  const factsB = [['Code', 'Code', 'SERVER']]
  tree = expand(react.createElement(TechnicalDetails, { facts: factsB }))
  flushEffects()
  staleDeferred.reject(new Error('Stale failure'))
  await tick()
  tree = expand(react.createElement(TechnicalDetails, { facts: factsB }))
  copyBtn = walk(tree, n => n.type === 'button' && n.props?.className?.includes('bt-fail-copy'))[0]
  assert.equal(copyBtn.props.disabled, false, 'changing facts must release busy state for new facts')
  assert.equal(walk(tree, n => n.props?.role === 'alert').length, 0, 'stale rejection after facts change must be ignored')

  // 5. Unmount clears active Copied timer and ignores late settlement
  copyBtn.props.onClick()
  await tick()
  deferreds.shift().resolve()
  await tick()
  const activeTimer = timers[timers.length - 1]
  assert.equal(activeTimer.cleared, false)
  unmountRender()
  assert.equal(activeTimer.cleared, true, 'unmounting TechnicalDetails must clear the Copied timer')
})

test('GroupFailureEvent copy prevents Copied + error coexistence, cancels stale timers, and cleans up on unmount', async () => {
  resetRender()
  const deferreds = []
  clipboardImpl = {
    writeText: () => new Promise((resolve, reject) => {
      deferreds.push({ resolve, reject })
    }),
  }

  const reply = { code: 'TIMEOUT', status: 504, text: 'Gateway timeout' }
  const bot = { id: 'b1', name: 'Chief' }
  let tree = expand(react.createElement(GroupFailureEvent, { reply, bot }))
  flushEffects()
  const toggleBtn = walk(tree, n => n.type === 'button' && n.props?.className?.includes('bt-fail-row-toggle'))[0]
  toggleBtn.props.onClick()
  tree = expand(react.createElement(GroupFailureEvent, { reply, bot }))
  let groupCopyBtn = walk(tree, n => n.type === 'button' && n.props?.className === 'bt-fail-copy')[0]
  assert.ok(groupCopyBtn)

  // First click succeeds
  groupCopyBtn.props.onClick()
  groupCopyBtn.props.onClick()
  await tick()
  assert.equal(deferreds.length, 1, 'concurrent click in GroupFailureEvent must be deduplicated')
  deferreds.shift().resolve()
  await tick()
  tree = expand(react.createElement(GroupFailureEvent, { reply, bot }))
  groupCopyBtn = walk(tree, n => n.type === 'button' && n.props?.className === 'bt-fail-copy')[0]
  assert.equal(textOf(groupCopyBtn), 'Copied')
  const timer1 = timers[timers.length - 1]
  assert.equal(timer1.ms, 1000)
  assert.equal(timer1.cleared, false)

  // Second click within 1s fails -> clears Copied and cancels timer1
  groupCopyBtn.props.onClick()
  assert.equal(timer1.cleared, true)
  await tick()
  deferreds.shift().reject(new Error('Write failed'))
  await tick()
  tree = expand(react.createElement(GroupFailureEvent, { reply, bot }))
  groupCopyBtn = walk(tree, n => n.type === 'button' && n.props?.className === 'bt-fail-copy')[0]
  assert.equal(textOf(groupCopyBtn), 'Copy')
  assert.ok(walk(tree, n => n.props?.role === 'alert').some(n => /Write failed/.test(textOf(n))))

  // Succeed again, then unmount -> timer cleared
  groupCopyBtn.props.onClick()
  await tick()
  deferreds.shift().resolve()
  await tick()
  const timer2 = timers[timers.length - 1]
  assert.equal(timer2.cleared, false)
  unmountRender()
  assert.equal(timer2.cleared, true, 'unmounting GroupFailureEvent must clear the Copied timer')
})

test('teamActions.reportError and notice return monotonic tokens and token-scoped dismissToast preserves newer unrelated toasts', () => {
  const { ui, actions } = makeTeamToastHarness()

  const firstToken = actions.reportError(new Error('Chunk failed'), 'update-button', {
    action: { label: 'Try again', run: () => {} },
  })
  assert.equal(typeof firstToken, 'number')
  assert.equal(ui.getSnapshot().toast?.token, firstToken)

  const secondToken = actions.reportError(new Error('Copy failed'), 'image-copy')
  assert.equal(typeof secondToken, 'number')
  assert.ok(secondToken > firstToken, 'subsequent toast token must be strictly greater')
  assert.equal(ui.getSnapshot().toast?.token, secondToken)

  // Dismissing the earlier token must NOT clear the newer unrelated toast.
  actions.dismissToast(firstToken)
  assert.equal(ui.getSnapshot().toast?.token, secondToken, 'dismissToast(oldToken) must not clear a newer unrelated toast')
  assert.equal(ui.getSnapshot().toast?.text, 'Copy failed')

  // Dismissing the matching token clears it.
  actions.dismissToast(secondToken)
  assert.equal(ui.getSnapshot().toast, null)

  const noticeToken = actions.notice('Saved', { tone: 'info' })
  assert.equal(typeof noticeToken, 'number')
  assert.ok(noticeToken > secondToken)
  assert.equal(ui.getSnapshot().toast?.token, noticeToken)
  actions.dismissToast(noticeToken)
  assert.equal(ui.getSnapshot().toast, null)
})

