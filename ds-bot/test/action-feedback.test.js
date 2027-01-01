import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: [
      "export * from './src/client/action-feedback.js'",
      "export { clientErrors, clearClientErrors, markNoted, noteClientError } from './src/client/diagnostics.js'",
      "export { ErrorToast, reportGlobalToastError } from './src/client/error-toast.js'",
      "export { SideChatView } from './src/client/side-chat.js'",
      "export { TechnicalDetails, GroupFailureEvent } from './src/client/turn-error.js'",
      "export { UpdateButton } from './src/client/update-button.js'",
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
  reportDesktopActionError,
  runDesktopAction,
  clientErrors,
  clearClientErrors,
  markNoted,
  noteClientError,
  ErrorToast,
  reportGlobalToastError,
  SideChatView,
  TechnicalDetails,
  GroupFailureEvent,
  UpdateButton,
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

test('UpdateButton unmounted instance late chunk resolution does not dismiss a remounted instance error toast', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const sidebarPath = fileURLToPath(new URL('../src/client/sidebar.js', import.meta.url))

  const { outputFiles: sidebarOut } = await build({
    stdin: {
      contents: "export { __TestUpdateButton } from './src/client/sidebar.js'",
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
    plugins: [{
      name: 'intercept-update-button-chunk',
      setup(b) {
        b.onLoad({ filter: /sidebar\.js$/ }, (args) => {
          if (path.resolve(args.path) !== path.resolve(sidebarPath)) return null
          let src = fs.readFileSync(args.path, 'utf8')
          src = src
            .replace("return import('./update-button.js')", "return globalThis.__loadUpdateChunk('./update-button.js')")
            .replace(
              'if (retryUrl) return import(/* @vite-ignore */ retryUrl)',
              'if (retryUrl) return globalThis.__loadUpdateChunk(retryUrl)',
            )
          src += '\nexport { UpdateButton as __TestUpdateButton }\n'
          return { contents: src, loader: 'js', resolveDir: path.dirname(args.path) }
        })
      },
    }],
  })

  const loadCalls = []
  let nextLoadBehavior = null
  const sidebarReact = {
    ...react,
    createContext: (v) => ({ Provider: ({ children }) => children, _v: v }),
    useContext: (c) => c?._v,
    forwardRef: fn => fn,
    memo: fn => fn,
  }
  const sidebarMod = { exports: {} }
  runInNewContext(sidebarOut[0].text, {
    module: sidebarMod,
    exports: sidebarMod.exports,
    require(name) {
      if (name === 'react') return sidebarReact
      if (name === 'react-dom') return { createPortal: node => node }
      if (name === '@deepseek-ai/dsh-client-ui-primitives') {
        return { FishLogo: 'fish', MarkdownText: () => null, writeClipboard: () => {} }
      }
      throw new Error(`unexpected require: ${name}`)
    },
    window: { addEventListener() {}, removeEventListener() {} },
    document: { querySelector: () => null, documentElement: { addEventListener() {}, removeEventListener() {} } },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout,
    clearTimeout,
    console,
    __loadUpdateChunk(specifier) {
      loadCalls.push(specifier)
      return nextLoadBehavior(specifier)
    },
  })

  const { __TestUpdateButton: TestUpdateButton } = sidebarMod.exports
  const { ui, actions } = makeTeamToastHarness()
  const useUpdate = (sel) => sel({ available: true, phase: 'idle', latest: '0.5.0', current: '0.4.0' })
  const LoadedButton = () => react.createElement('button', { type: 'button', className: 'bt-loaded-update' }, 'Loaded')

  // 1. Mount Instance A (wide sidebar) -> initial chunk load fails -> emits toast T1
  resetRender()
  const chunkErr = new Error('Failed to fetch dynamically imported module: https://app.local/assets/update-button-abc.js')
  nextLoadBehavior = () => Promise.reject(chunkErr)
  expand(react.createElement(TestUpdateButton, { key: 'wide', useUpdate, actions }))
  flushEffects()
  await tick()

  const t1 = ui.getSnapshot().toast
  assert.ok(t1, 'Instance A failure must emit toast T1')
  assert.equal(t1.action?.label, 'Try again')

  // 2. Click Try again on Instance A -> T1 dismissed, starts ?retry=1 (kept pending)
  let resolveRetry
  nextLoadBehavior = () => new Promise((resolve) => { resolveRetry = resolve })
  t1.action.run()
  assert.equal(ui.getSnapshot().toast, null, 'retrying must dismiss T1')
  expand(react.createElement(TestUpdateButton, { key: 'wide', useUpdate, actions }))
  flushEffects()
  await tick()
  assert.ok(loadCalls.some(spec => spec.includes('retry=1')), 'retry must use cache-busting query param')

  // 3. Collapse sidebar while ?retry=1 is in flight: unmount Instance A, mount Instance B (rail)
  unmountRender()
  nextLoadBehavior = () => Promise.reject(chunkErr)
  let railTree = expand(react.createElement(TestUpdateButton, { key: 'rail', useUpdate, actions }))
  flushEffects()
  await tick()

  const t2 = ui.getSnapshot().toast
  assert.ok(t2, 'Instance B failure must emit toast T2')
  assert.ok(t2.token > t1.token, 'T2 must have a newer token than T1')

  // 4. Instance A's ?retry=1 resolves after unmount -> must NOT dismiss Instance B's T2
  resolveRetry({ UpdateButton: LoadedButton })
  await tick()
  assert.equal(ui.getSnapshot().toast?.token, t2.token, 'unmounted Instance A resolution must not dismiss Instance B toast T2')

  // 5. Clicking Try again on Instance B (or T2) dismisses T2 and immediately mounts the already-loaded component
  const callsBeforeClick = loadCalls.length
  t2.action.run()
  assert.equal(ui.getSnapshot().toast, null, 'Instance B Try again must dismiss T2')
  railTree = expand(react.createElement(TestUpdateButton, { key: 'rail', useUpdate, actions }))
  flushEffects()
  await tick()
  assert.equal(loadCalls.length, callsBeforeClick, 'Try again should reuse already-loaded chunk without extra fetch')
  assert.ok(walk(railTree, n => n.props?.className === 'bt-loaded-update').length === 1, 'Instance B should render LoadedButton')
  unmountRender()
})

test('UpdateButton dismisses persistent chunk-load error toast when button hides or unmounts', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const sidebarPath = fileURLToPath(new URL('../src/client/sidebar.js', import.meta.url))

  const { outputFiles: sidebarOut } = await build({
    stdin: {
      contents: "export { __TestUpdateButton } from './src/client/sidebar.js'",
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
    plugins: [{
      name: 'intercept-update-chunk-hide',
      setup(b) {
        b.onLoad({ filter: /sidebar\.js$/ }, (args) => {
          if (path.resolve(args.path) !== path.resolve(sidebarPath)) return null
          let src = fs.readFileSync(args.path, 'utf8')
            .replace("return import('./update-button.js')", "return globalThis.__loadUpdateChunk('./update-button.js')")
            .replace(
              'if (retryUrl) return import(/* @vite-ignore */ retryUrl)',
              'if (retryUrl) return globalThis.__loadUpdateChunk(retryUrl)',
            )
          src += '\nexport { UpdateButton as __TestUpdateButton }\n'
          return { contents: src, loader: 'js', resolveDir: path.dirname(args.path) }
        })
      },
    }],
  })

  const sidebarReact = {
    ...react,
    createContext: (v) => ({ Provider: ({ children }) => children, _v: v }),
    useContext: (c) => c?._v,
    forwardRef: fn => fn,
    memo: fn => fn,
  }
  const sidebarMod = { exports: {} }
  runInNewContext(sidebarOut[0].text, {
    module: sidebarMod,
    exports: sidebarMod.exports,
    require(name) {
      if (name === 'react') return sidebarReact
      if (name === 'react-dom') return { createPortal: node => node }
      if (name === '@deepseek-ai/dsh-client-ui-primitives') {
        return { FishLogo: 'fish', MarkdownText: () => null, writeClipboard: () => {} }
      }
      throw new Error(`unexpected require: ${name}`)
    },
    window: { addEventListener() {}, removeEventListener() {} },
    document: { querySelector: () => null, documentElement: { addEventListener() {}, removeEventListener() {} } },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout,
    clearTimeout,
    console,
    __loadUpdateChunk() {
      return Promise.reject(new Error('Failed to fetch update-button chunk'))
    },
  })

  const { __TestUpdateButton: TestUpdateButton } = sidebarMod.exports
  const { ui, actions } = makeTeamToastHarness()
  let updateState = { available: true, phase: 'idle', latest: '0.5.0', current: '0.4.0' }
  const useUpdate = (sel) => sel(updateState)

  // 1. Visible UpdateButton fails chunk load -> persistent toast shown.
  resetRender()
  expand(react.createElement(TestUpdateButton, { useUpdate, actions }))
  flushEffects()
  await tick()
  assert.ok(ui.getSnapshot().toast, 'chunk load failure must emit persistent error toast')

  // 2. Update disappears (visible flips to false) -> toast is dismissed immediately.
  updateState = { available: false, phase: 'idle', latest: '0.4.0', current: '0.4.0' }
  expand(react.createElement(TestUpdateButton, { useUpdate, actions }))
  flushEffects()
  await tick()
  assert.equal(ui.getSnapshot().toast, null, 'hiding UpdateButton must dismiss persistent load-error toast')

  // 3. Visible again -> fails -> unmounting UpdateButton also dismisses the toast.
  updateState = { available: true, phase: 'idle', latest: '0.5.0', current: '0.4.0' }
  expand(react.createElement(TestUpdateButton, { useUpdate, actions }))
  flushEffects()
  await tick()
  assert.ok(ui.getSnapshot().toast, 're-appearing UpdateButton failure emits toast')
  unmountRender()
  assert.equal(ui.getSnapshot().toast, null, 'unmounting UpdateButton must dismiss persistent load-error toast')
})

test('reportDesktopActionError preserves Error identity/code, honors markNoted dedup, and records silentToast errors under where', async () => {
  resetRender()
  clearClientErrors()
  const { ui, actions, useUi } = makeTeamToastHarness()
  expand(react.createElement(ErrorToast, { useUi, actions }))
  flushEffects()

  // 1. Fresh Error with code -> logged once with original code, not double-logged by actions.reportError.
  const codedErr = Object.assign(new Error('Disk full'), { code: 'ENOSPC' })
  reportDesktopActionError(codedErr, { actions, where: 'save-file' })
  let errors = clientErrors()
  assert.equal(errors.length, 1, 'should record exactly one diagnostics entry')
  assert.equal(errors[0].text, 'save-file: Disk full')
  assert.equal(errors[0].code, 'ENOSPC')
  assert.equal(ui.getSnapshot().toast?.text, 'Disk full')

  // 2. Already-noted Error -> skipped in diagnostics (WeakSet dedup), still displays toast.
  clearClientErrors()
  const notedErr = markNoted(Object.assign(new Error('Already logged'), { code: 'E_LOGGED' }))
  reportDesktopActionError(notedErr, { actions, where: 'save-file' })
  assert.equal(clientErrors().length, 0, 'markNoted error must not be logged again')
  assert.equal(ui.getSnapshot().toast?.text, 'Already logged')

  // 3. silentToast: true -> still records diagnostics under where without showing global toast.
  clearClientErrors()
  actions.dismissToast()
  const silentErr = Object.assign(new Error('Cancel failed'), { code: 'E_CANCEL' })
  await runDesktopAction(async () => { throw silentErr }, { where: 'side-cancel', silentToast: true })
  errors = clientErrors()
  assert.equal(errors.length, 1, 'silentToast failure must still be recorded in diagnostics')
  assert.equal(errors[0].text, 'side-cancel: Cancel failed')
  assert.equal(errors[0].code, 'E_CANCEL')
  assert.equal(ui.getSnapshot().toast, null, 'silentToast must not emit global toast')

  // 4. note: false -> suppresses diagnostics while still surfacing toast (used when caller already logged raw error).
  clearClientErrors()
  reportDesktopActionError(null, { actions, where: 'image-save', fallback: 'Could not save this file', note: false })
  assert.equal(clientErrors().length, 0, 'note: false must not append a duplicate fallback entry')
  assert.equal(ui.getSnapshot().toast?.text, 'Could not save this file')

  clearClientErrors()
  unmountRender()
})

test('UpdateButton retry avoids stacking retry query params and reloads window safely when chunk URL cannot be inferred', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const sidebarPath = fileURLToPath(new URL('../src/client/sidebar.js', import.meta.url))

  const { outputFiles: sidebarOut } = await build({
    stdin: {
      contents: "export { __TestUpdateButton } from './src/client/sidebar.js'",
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
    plugins: [{
      name: 'intercept-update-chunk-retry-fallback',
      setup(b) {
        b.onLoad({ filter: /sidebar\.js$/ }, (args) => {
          if (path.resolve(args.path) !== path.resolve(sidebarPath)) return null
          let src = fs.readFileSync(args.path, 'utf8')
            .replace("return import('./update-button.js')", "return globalThis.__loadUpdateChunk('./update-button.js')")
            .replace(
              'if (retryUrl) return import(/* @vite-ignore */ retryUrl)',
              'if (retryUrl) return globalThis.__loadUpdateChunk(retryUrl)',
            )
          src += '\nexport { UpdateButton as __TestUpdateButton }\n'
          return { contents: src, loader: 'js', resolveDir: path.dirname(args.path) }
        })
      },
    }],
  })

  const loadCalls = []
  let reloadCalls = 0
  const sidebarReact = {
    ...react,
    createContext: (v) => ({ Provider: ({ children }) => children, _v: v }),
    useContext: (c) => c?._v,
    forwardRef: fn => fn,
    memo: fn => fn,
  }
  const sidebarMod = { exports: {} }
  runInNewContext(sidebarOut[0].text, {
    module: sidebarMod,
    exports: sidebarMod.exports,
    require(name) {
      if (name === 'react') return sidebarReact
      if (name === 'react-dom') return { createPortal: node => node }
      if (name === '@deepseek-ai/dsh-client-ui-primitives') {
        return { FishLogo: 'fish', MarkdownText: () => null, writeClipboard: () => {} }
      }
      throw new Error(`unexpected require: ${name}`)
    },
    window: { addEventListener() {}, removeEventListener() {} },
    document: { querySelector: () => null, documentElement: { addEventListener() {}, removeEventListener() {} } },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { reload() { reloadCalls += 1 } },
    setTimeout,
    clearTimeout,
    console,
    __loadUpdateChunk(specifier) {
      loadCalls.push(specifier)
      return Promise.reject(new Error('opaque module failure without url'))
    },
  })

  const { __TestUpdateButton: TestUpdateButton } = sidebarMod.exports
  const { ui, actions } = makeTeamToastHarness()
  const useUpdate = (sel) => sel({ available: true, phase: 'idle', latest: '0.5.0', current: '0.4.0' })

  resetRender()
  expand(react.createElement(TestUpdateButton, { useUpdate, actions }))
  flushEffects()
  await tick()

  const toast = ui.getSnapshot().toast
  assert.ok(toast?.action?.run, 'initial chunk failure should offer Try again CTA')
  const callsBeforeRetry = loadCalls.length
  toast.action.run()
  assert.equal(reloadCalls, 1, 'when chunk URL cannot be inferred, retry must trigger safe window reload instead of re-importing cached rejection')
  assert.equal(loadCalls.length, callsBeforeRetry, 'should not re-invoke cached dynamic import when reload handles recovery')
  unmountRender()
})

test('ErrorToast mounted sink stack handles out-of-order unmounts without restoring an unmounted sink', () => {
  resetRender()
  const callsA = []
  const callsB = []
  const actionsA = { reportError(err) { callsA.push(err?.message ?? String(err)) } }
  const actionsB = { reportError(err) { callsB.push(err?.message ?? String(err)) } }
  const useUi = pick => pick({ toast: null })

  // Mount ErrorToast A, then ErrorToast B (with distinct keys so hooks stay separate).
  expand([
    react.createElement(ErrorToast, { key: 'a', useUi, actions: actionsA }),
    react.createElement(ErrorToast, { key: 'b', useUi, actions: actionsB }),
  ])
  const [cleanupA, cleanupB] = effects.splice(0).map((run) => {
    const before = new Set(activeCleanups)
    run()
    return Array.from(activeCleanups).find(fn => !before.has(fn))
  }).filter(Boolean)
  assert.ok(cleanupA && cleanupB)

  // Both mounted -> B is topmost.
  assert.equal(reportGlobalToastError(new Error('first')), true)
  assert.deepEqual(callsB, ['first'])
  assert.deepEqual(callsA, [])

  // Unmount A first (non-LIFO) -> B remains active.
  cleanupA()
  activeCleanups.delete(cleanupA)
  assert.equal(reportGlobalToastError(new Error('second')), true)
  assert.deepEqual(callsB, ['first', 'second'])
  assert.deepEqual(callsA, [])

  // Unmount B later -> stack is empty; must NOT restore unmounted A.
  cleanupB()
  activeCleanups.delete(cleanupB)
  assert.equal(reportGlobalToastError(new Error('third')), false)
  assert.deepEqual(callsA, [], 'unmounted ErrorToast A must never receive global errors after B unmounts')
  assert.deepEqual(callsB, ['first', 'second'])
})

test('UpdateButton openUpdates uses tailored fallback message when openAppUpdates resolves false', async () => {
  resetRender()
  const useUpdate = sel => sel({
    available: false,
    phase: 'idle',
    app: { phase: 'available', version: '1.2.3' },
    dsh: { kind: 'app', available: true, verified: '1.2.3', current: '1.2.0', phase: 'idle' },
  })
  const actions = {
    openAppUpdates: async () => false,
    reportError() {},
  }

  // First render: click the update button to open the popover.
  const closedTree = expand(react.createElement(UpdateButton, { useUpdate, actions }))
  flushEffects()
  const triggerBtn = walk(closedTree, n => n.type === 'button' && n.props?.className?.includes('bt-update'))[0]
  assert.ok(triggerBtn, 'UpdateButton trigger should render')
  triggerBtn.props.onClick()

  // Simulate button ref returning a bounding box so popover mounts.
  const openTree = expand(react.createElement(UpdateButton, { useUpdate, actions }))
  const refBtn = walk(openTree, n => n.type === 'button' && n.props?.ref)[0]
  refBtn.props.ref.current = { getBoundingClientRect: () => ({ left: 20, bottom: 40 }), contains: () => false, focus() {} }
  flushEffects()

  const popoverTree = expand(react.createElement(UpdateButton, { useUpdate, actions }))
  flushEffects()
  const openUpdatesBtn = walk(popoverTree, n => n.type === 'button' && textOf(n) === 'Open updates')[0]
  assert.ok(openUpdatesBtn, 'Open updates button should render inside popover')

  openUpdatesBtn.props.onClick()
  await tick()

  const afterFailTree = expand(react.createElement(UpdateButton, { useUpdate, actions }))
  const errorAlert = walk(afterFailTree, n => n.props?.role === 'alert' && n.props?.className?.includes('bt-update-error'))[0]
  assert.ok(errorAlert, 'inline update error alert should render when openAppUpdates returns false')
  assert.equal(textOf(errorAlert), 'Could not open updates')
  unmountRender()
})

test('ErrorToast resets leaving state when toast becomes null so the next toast does not flash data-leaving', () => {
  resetRender()
  let currentToast = { text: 'First error', tone: 'error', token: 101 }
  const useUi = sel => sel({ toast: currentToast })
  const actions = {
    dismissToast(token) {
      if (currentToast?.token === token) currentToast = null
    },
    reportError() {},
  }

  // Mount first toast and click Dismiss -> sets leaving = true.
  const firstTree = expand(react.createElement(ErrorToast, { useUi, actions }))
  flushEffects()
  const closeBtn = walk(firstTree, n => n.type === 'button' && n.props?.className?.includes('bt-toast-close'))[0]
  assert.ok(closeBtn)
  closeBtn.props.onClick()

  // Render leaving state -> toast is dismissed to null.
  expand(react.createElement(ErrorToast, { useUi, actions }))
  flushEffects()
  currentToast = null
  expand(react.createElement(ErrorToast, { useUi, actions }))
  flushEffects()

  // Next toast arrives with a new token -> its very first render frame must NOT have data-leaving.
  currentToast = { text: 'Second error', tone: 'error', token: 102 }
  const secondFrame = expand(react.createElement(ErrorToast, { useUi, actions }))
  assert.equal(secondFrame.props['data-leaving'], undefined, 'new toast must not mount with data-leaving on its first frame')
  unmountRender()
})

test('reportDesktopActionError with note: false does not mark caller Error instance as noted', () => {
  clearClientErrors()
  const rawErr = new Error('Exact message')
  const reported = []
  const actions = {
    reportError(err, where) {
      reported.push({ err, where })
      noteClientError(where, err)
    },
  }

  reportDesktopActionError(rawErr, { actions, where: 'test-no-note', note: false })
  assert.equal(reported.length, 1)
  assert.notEqual(reported[0].err, rawErr, 'note: false should pass a synthetic noted Error instead of mutating caller Error')
  assert.equal(clientErrors().length, 0, 'note: false should not log diagnostics entry')

  // Later passing the original caller Error to noteClientError must still record it.
  noteClientError('later-caller', rawErr)
  assert.equal(clientErrors().length, 1, 'original caller Error must remain unpolluted for subsequent noteClientError calls')
  assert.match(clientErrors()[0].text, /later-caller: Exact message/)
  clearClientErrors()
})

test('reportDesktopActionError logs normalized fallback to diagnostics when failure is an empty or whitespace string', () => {
  clearClientErrors()
  const reported = []
  const actions = {
    reportError(err, where) {
      reported.push({ err, where })
      noteClientError(where, err)
    },
  }

  const msg = reportDesktopActionError('', { actions, where: 'image-save', fallback: 'Could not save this file' })
  assert.equal(msg, 'Could not save this file')
  assert.equal(clientErrors().length, 1, 'empty string failure should log once')
  assert.match(clientErrors()[0].text, /image-save: Could not save this file/, 'diagnostics should record normalized fallback instead of blank message')

  clearClientErrors()
  reportDesktopActionError('   ', { actions, where: 'image-copy', fallback: 'Copy failed' })
  assert.equal(clientErrors().length, 1)
  assert.match(clientErrors()[0].text, /image-copy: Copy failed/)
  clearClientErrors()
})

test('SideEntry cancel guards rapid double-click synchronously with a ref and clears cancelError on chatId switch', async () => {
  resetRender()
  clearClientErrors()
  const deferreds = []
  const actions = {
    cancelSide: (chatId, entryId) => new Promise((resolve, reject) => {
      deferreds.push({ chatId, entryId, resolve, reject })
    }),
    reportError() {},
  }
  const makeProps = (chatId) => ({
    subject: 'bot-1',
    chat: { id: chatId, entries: [{ id: 'e1', question: 'Q?', status: 'answering' }] },
    roster: { byId: {}, prefs: {} },
    actions,
  })

  let tree = expand(react.createElement(SideChatView, makeProps('chat-a')))
  flushEffects()
  const cancelBtn = walk(tree, n => n.type === 'button' && textOf(n) === 'Cancel')[0]
  assert.ok(cancelBtn)

  // Rapid double-click in same tick before React re-renders -> must invoke cancelSide only once.
  cancelBtn.props.onClick()
  cancelBtn.props.onClick()
  await tick()
  assert.equal(deferreds.length, 1, 'synchronous double-click must not invoke cancelSide twice')

  // Reject cancel -> inline error appears.
  deferreds.shift().reject(new Error('Cancel failed'))
  await tick()
  tree = expand(react.createElement(SideChatView, makeProps('chat-a')))
  assert.ok(walk(tree, n => n.props?.role === 'alert').some(n => /Cancel failed/.test(textOf(n))))

  // Switch to chat-b with same entry id 'e1' -> SideEntry keyed by chat.id:entry.id resets cancelError.
  tree = expand(react.createElement(SideChatView, makeProps('chat-b')))
  flushEffects()
  tree = expand(react.createElement(SideChatView, makeProps('chat-b')))
  assert.equal(walk(tree, n => n.props?.role === 'alert').length, 0, 'switching chatId with reused entry.id must clear stale cancelError')
  unmountRender()
  clearClientErrors()
})

test('UpdateButton records installUpdate, rollbackUpdate, and installDshUpdate rejections into client diagnostics', async () => {
  resetRender()
  clearClientErrors()
  let currentUpdate = {
    available: true,
    phase: 'idle',
    current: '1.0.0',
    latest: '1.1.0',
    app: false,
    dsh: { kind: 'npm', available: true, phase: 'idle', current: '2.0.0', verified: '2.1.0' },
  }
  const useUpdate = sel => sel(currentUpdate)
  const actions = {
    installUpdate: async () => { throw new Error('Install boom') },
    rollbackUpdate: async () => { throw new Error('Rollback boom') },
    installDshUpdate: async () => { throw new Error('DSH boom') },
    reportError() {},
  }

  const closedTree = expand(react.createElement(UpdateButton, { useUpdate, actions }))
  flushEffects()
  walk(closedTree, n => n.type === 'button' && n.props?.className?.includes('bt-update'))[0].props.onClick()
  const openTree = expand(react.createElement(UpdateButton, { useUpdate, actions }))
  walk(openTree, n => n.type === 'button' && n.props?.ref)[0].props.ref.current = {
    getBoundingClientRect: () => ({ left: 20, bottom: 40 }),
    contains: () => false,
    focus() {},
  }
  flushEffects()

  let popoverTree = expand(react.createElement(UpdateButton, { useUpdate, actions }))
  flushEffects()
  const updateBtns = walk(popoverTree, n => n.type === 'button' && textOf(n) === 'Update')
  assert.equal(updateBtns.length, 2, 'bot Update and DSH Update buttons should render')

  // 1. Bot installUpdate rejects -> inline alert + diagnostics entry.
  updateBtns[0].props.onClick()
  await tick()
  popoverTree = expand(react.createElement(UpdateButton, { useUpdate, actions }))
  assert.ok(walk(popoverTree, n => n.props?.role === 'alert').some(n => /Install boom/.test(textOf(n))))
  assert.ok(clientErrors().some(e => e.text.includes('update-install: Install boom')), 'installUpdate rejection must be recorded in diagnostics')

  // 2. DSH installDshUpdate rejects -> wrapped inline alert + diagnostics entry.
  updateBtns[1].props.onClick()
  await tick()
  popoverTree = expand(react.createElement(UpdateButton, { useUpdate, actions }))
  assert.ok(walk(popoverTree, n => n.props?.role === 'alert').some(n => /The update did not finish: DSH boom/.test(textOf(n))))
  assert.ok(clientErrors().some(e => e.text.includes('dsh-update-install: DSH boom')), 'installDshUpdate rejection must be recorded in diagnostics')

  // 3. Rollback rejects -> inline alert + diagnostics entry.
  currentUpdate = { ...currentUpdate, phase: 'failed', action: 'rollback', targetVersion: '0.9.0' }
  popoverTree = expand(react.createElement(UpdateButton, { useUpdate, actions }))
  const retryRollbackBtn = walk(popoverTree, n => n.type === 'button' && textOf(n) === 'Try again')[0]
  assert.ok(retryRollbackBtn, 'rollback Try again button should render')
  retryRollbackBtn.props.onClick()
  await tick()
  assert.ok(clientErrors().some(e => e.text.includes('update-rollback: Rollback boom')), 'rollbackUpdate rejection must be recorded in diagnostics')

  unmountRender()
  clearClientErrors()
})

test('UpdateButton surfaces blocked reload reason in a retryable toast and cleans it up on unmount', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const sidebarPath = fileURLToPath(new URL('../src/client/sidebar.js', import.meta.url))

  const { outputFiles: sidebarOut } = await build({
    stdin: {
      contents: [
        "export { __TestUpdateButton } from './src/client/sidebar.js'",
        "export { registerReloadGuard } from './src/client/reload-action.js'",
      ].join('\n'),
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
    plugins: [{
      name: 'intercept-update-chunk-blocked-reload',
      setup(b) {
        b.onLoad({ filter: /sidebar\.js$/ }, (args) => {
          if (path.resolve(args.path) !== path.resolve(sidebarPath)) return null
          let src = fs.readFileSync(args.path, 'utf8')
            .replace("return import('./update-button.js')", "return globalThis.__loadUpdateChunk('./update-button.js')")
            .replace(
              'if (retryUrl) return import(/* @vite-ignore */ retryUrl)',
              'if (retryUrl) return globalThis.__loadUpdateChunk(retryUrl)',
            )
          src += '\nexport { UpdateButton as __TestUpdateButton }\n'
          return { contents: src, loader: 'js', resolveDir: path.dirname(args.path) }
        })
      },
    }],
  })

  let reloadCalls = 0
  const sidebarReact = {
    ...react,
    createContext: (v) => ({ Provider: ({ children }) => children, _v: v }),
    useContext: (c) => c?._v,
    forwardRef: fn => fn,
    memo: fn => fn,
  }
  const sidebarMod = { exports: {} }
  runInNewContext(sidebarOut[0].text, {
    module: sidebarMod,
    exports: sidebarMod.exports,
    require(name) {
      if (name === 'react') return sidebarReact
      if (name === 'react-dom') return { createPortal: node => node }
      if (name === '@deepseek-ai/dsh-client-ui-primitives') {
        return { FishLogo: 'fish', MarkdownText: () => null, writeClipboard: () => {} }
      }
      throw new Error(`unexpected require: ${name}`)
    },
    window: { addEventListener() {}, removeEventListener() {} },
    document: { querySelector: () => null, documentElement: { addEventListener() {}, removeEventListener() {} } },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { reload() { reloadCalls += 1 } },
    setTimeout,
    clearTimeout,
    console,
    __loadUpdateChunk() {
      return Promise.reject(new Error('opaque module failure without url'))
    },
  })

  const { __TestUpdateButton: TestUpdateButton, registerReloadGuard } = sidebarMod.exports
  const { ui, actions } = makeTeamToastHarness()
  const useUpdate = (sel) => sel({ available: true, phase: 'idle', latest: '0.5.0', current: '0.4.0' })

  const stopGuard = registerReloadGuard(() => true)
  try {
    resetRender()
    expand(react.createElement(TestUpdateButton, { useUpdate, actions }))
    flushEffects()
    await tick()

    const initialToast = ui.getSnapshot().toast
    assert.ok(initialToast?.action?.run, 'initial chunk failure should offer Try again CTA')

    // Without confirm host or globalThis.confirm, requestWindowReload is blocked and surfaces reason.
    initialToast.action.run()
    assert.equal(reloadCalls, 0, 'blocked reload must not call location.reload')
    const blockedToast = ui.getSnapshot().toast
    assert.ok(blockedToast, 'blocked reload must show an error toast instead of silently dismissing')
    assert.match(blockedToast.text, /Unsent attachments will be removed/)
    assert.equal(typeof blockedToast.action?.run, 'function', 'blocked reload toast should remain retryable')

    // Unmounting UpdateButton while the blocked toast is open cleans it up.
    unmountRender()
    assert.equal(ui.getSnapshot().toast, null, 'unmounting UpdateButton must dismiss its blocked-reload toast')
  } finally {
    stopGuard()
  }
})

test('SideEntry cancel rejection after unmount falls back to global toast without double-logging diagnostics', async () => {
  resetRender()
  clearClientErrors()
  const { ui, actions: teamActs } = makeTeamToastHarness()
  const deferreds = []
  const actions = {
    ...teamActs,
    cancelSide: (chatId, entryId) => new Promise((resolve, reject) => {
      deferreds.push({ chatId, entryId, resolve, reject })
    }),
  }
  const props = {
    subject: 'bot-1',
    chat: { id: 'chat-a', entries: [{ id: 'e1', question: 'Q?', status: 'answering' }] },
    roster: { byId: {}, prefs: {} },
    actions,
  }

  const tree = expand(react.createElement(SideChatView, props))
  flushEffects()
  const cancelBtn = walk(tree, n => n.type === 'button' && textOf(n) === 'Cancel')[0]
  assert.ok(cancelBtn)

  cancelBtn.props.onClick()
  await tick()
  assert.equal(deferreds.length, 1)

  // Close the side panel (unmounting SideEntry) before cancelSide settles.
  unmountRender()

  // Reject cancelSide after unmount -> should surface a global toast and log diagnostics once.
  deferreds.shift().reject(new Error('Cancel failed after close'))
  await tick()

  assert.equal(ui.getSnapshot().toast?.text, 'Cancel failed after close', 'unmounted SideEntry cancel failure should surface via global toast')
  assert.equal(clientErrors().length, 1, 'unmounted SideEntry cancel failure must not double-log diagnostics')
  assert.match(clientErrors()[0].text, /side-cancel: Cancel failed after close/)
  clearClientErrors()
})



