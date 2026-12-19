import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: [
      "export * from './src/client/action-feedback.js'",
      "export { ErrorToast } from './src/client/error-toast.js'",
      "export { SideChatView } from './src/client/side-chat.js'",
      "export { TechnicalDetails, GroupFailureEvent } from './src/client/turn-error.js'",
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
const cleanups = []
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
        cell.stop?.()
        cell.stop = fn() ?? null
        if (typeof cell.stop === 'function') cleanups.push(cell.stop)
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
  clearActionFeedback,
  getActionFeedbackSnapshot,
  normalizeDesktopError,
  publishActionFeedback,
  runDesktopAction,
  ErrorToast,
  SideChatView,
  TechnicalDetails,
  GroupFailureEvent,
} = mod.exports

const flushEffects = () => { for (const run of effects.splice(0)) run() }
const resetRender = () => {
  for (const stop of cleanups.splice(0)) stop()
  slots.clear()
  effects.length = 0
  timers.length = 0
  clearActionFeedback()
}

const expand = (node) => {
  if (Array.isArray(node)) return node.map(expand)
  if (!node || typeof node !== 'object') return node
  if (typeof node.type !== 'function') return { ...node, props: { ...node.props, children: expand(node.props?.children) } }
  const outer = [scope, cursor]
  scope = `${scope}/${node.type.name || 'anon'}:${node.props?.key ?? ''}`
  cursor = 0
  try {
    return { ...node, props: { ...node.props, children: [expand(node.type(node.props))] } }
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

test('runDesktopAction normalizes rejections and treats boolean false as failure', async () => {
  resetRender()
  assert.equal(normalizeDesktopError(new Error('Network down')), 'Network down')

  const rejected = await runDesktopAction(
    async () => { throw new Error('Host disconnected') },
    { fallback: 'Action failed' },
  )
  assert.deepEqual(JSON.parse(JSON.stringify(rejected)), { ok: false, error: 'Host disconnected' })
  assert.equal(getActionFeedbackSnapshot()?.text, 'Host disconnected')

  clearActionFeedback()
  const falsy = await runDesktopAction(async () => false, { fallback: 'Copy failed' })
  assert.deepEqual(JSON.parse(JSON.stringify(falsy)), { ok: false, error: 'Copy failed' })
  assert.equal(getActionFeedbackSnapshot()?.text, 'Copy failed')

  const reported = []
  const viaActions = await runDesktopAction(
    async () => { throw new Error('RPC failed') },
    { actions: { reportError: (err, where) => reported.push([err.message, where]) }, where: 'test' },
  )
  assert.equal(viaActions.ok, false)
  assert.deepEqual(reported, [['RPC failed', 'test']])
})

test('ErrorToast keeps error alerts visible without auto-dismissing and auto-dismisses non-blocking notices', () => {
  resetRender()
  const dismissed = []
  const actions = { dismissToast: token => dismissed.push(token), openSettings() {} }

  // Error toast: role="alert", no auto-dismiss timer scheduled.
  let tree = expand(react.createElement(ErrorToast, {
    useUi: pick => pick({ toast: { token: 10, text: 'Save failed' } }),
    actions,
  }))
  flushEffects()
  const alert = walk(tree, n => n.props?.role === 'alert')[0]
  assert.ok(alert)
  assert.match(textOf(alert), /Save failed/)
  assert.equal(timers.filter(t => !t.cleared).length, 0, 'error toast must not schedule an auto-dismiss timer')

  // Non-blocking notice: role="status", schedules auto-dismiss timer.
  resetRender()
  tree = expand(react.createElement(ErrorToast, {
    useUi: pick => pick({ toast: { token: 11, text: 'Copied', tone: 'info' } }),
    actions,
  }))
  flushEffects()
  const status = walk(tree, n => n.props?.role === 'status')[0]
  assert.ok(status)
  assert.equal(timers.filter(t => !t.cleared && t.ms === 6000).length, 1, 'info notice should auto-dismiss')

  // Shared action-feedback store toast renders even when useUi toast is null.
  resetRender()
  publishActionFeedback({ text: 'Copy failed', tone: 'error' })
  tree = expand(react.createElement(ErrorToast, {
    useUi: pick => pick({ toast: null }),
    actions,
  }))
  flushEffects()
  const sharedAlert = walk(tree, n => n.props?.role === 'alert')[0]
  assert.ok(sharedAlert)
  assert.match(textOf(sharedAlert), /Copy failed/)

  // Newer uiToast (epoch-ms token > localToast.token) wins over older localToast.
  const localToken = getActionFeedbackSnapshot().token
  tree = expand(react.createElement(ErrorToast, {
    useUi: pick => pick({ toast: { token: localToken + 10, text: 'Newer UI error' } }),
    actions,
  }))
  flushEffects()
  const newerUiAlert = walk(tree, n => n.props?.role === 'alert')[0]
  assert.ok(newerUiAlert)
  assert.match(textOf(newerUiAlert), /Newer UI error/)

  // Older uiToast (epoch-ms token < localToast.token) yields to newer localToast.
  tree = expand(react.createElement(ErrorToast, {
    useUi: pick => pick({ toast: { token: localToken - 10, text: 'Older UI error' } }),
    actions,
  }))
  flushEffects()
  const newerLocalAlert = walk(tree, n => n.props?.role === 'alert')[0]
  assert.ok(newerLocalAlert)
  assert.match(textOf(newerLocalAlert), /Copy failed/)
})

test('SideEntry cancel surfaces rejection instead of swallowing it', async () => {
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
  assert.ok(alert, 'SideEntry should render an error alert when cancelSide rejects')
  assert.match(textOf(alert), /Cancel RPC failed/)
  assert.deepEqual(reported, [['Cancel RPC failed', 'side-cancel']])
})

test('TechnicalDetails and GroupFailureEvent report copy failures when clipboard is missing or rejects', async () => {
  // 1. TechnicalDetails with missing clipboard API
  resetRender()
  clipboardImpl = undefined
  const facts = [['Code', 'Code', 'RATE_LIMIT']]
  let tree = expand(react.createElement(TechnicalDetails, { facts }))
  const copyBtn = walk(tree, n => n.type === 'button' && n.props?.className?.includes('bt-fail-copy'))[0]
  assert.ok(copyBtn)
  copyBtn.props.onClick()
  await tick()
  tree = expand(react.createElement(TechnicalDetails, { facts }))
  assert.ok(walk(tree, n => n.props?.role === 'alert').some(n => /Copy failed/.test(textOf(n))))
  assert.equal(getActionFeedbackSnapshot()?.text, 'Copy failed')

  // 2. GroupFailureEvent with rejecting clipboard writeText
  resetRender()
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
  assert.equal(getActionFeedbackSnapshot()?.text, 'Permission denied')
})
