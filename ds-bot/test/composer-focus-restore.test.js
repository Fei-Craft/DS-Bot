import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

// The reference picker takes focus while it is open; when it closes the caret must come
// back to the draft through the host's InputActions.focus(). A bare `focus` identifier
// used to bind the browser global `window.focus`, throw Illegal invocation, and drop the
// caret to <body>, so this pins the real transition (open -> closed) end to end.
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/client/composer.js', import.meta.url))],
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom'],
})

// A tiny React that keeps hook slots per component instance: a second render sees the
// refs and state the first render left, and effect callbacks run with real dep gating so
// only the effect whose dependency changed re-runs, exactly like React's commit phase.
function makeReact() {
  const slots = []
  let idx = 0
  let pending = []
  const eq = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
  const React = {
    Fragment: 'fragment',
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState(init) {
      const i = idx++
      if (!(i in slots)) slots[i] = { v: typeof init === 'function' ? init() : init }
      const cell = slots[i]
      return [cell.v, (next) => { cell.v = typeof next === 'function' ? next(cell.v) : next }]
    },
    useRef(init) { const i = idx++; if (!(i in slots)) slots[i] = { current: init }; return slots[i] },
    useMemo(fn, deps) { const i = idx++; if (!(i in slots) || !eq(slots[i].deps, deps)) slots[i] = { deps, v: fn() }; return slots[i].v },
    useCallback(fn, deps) { return React.useMemo(() => fn, deps) },
    useEffect(fn, deps) {
      const i = idx++
      if (!(i in slots)) slots[i] = { deps: undefined }
      const cell = slots[i]
      if (deps === undefined || !eq(cell.deps, deps)) { cell.deps = deps; pending.push(fn) }
    },
    useLayoutEffect(fn, deps) { React.useEffect(fn, deps) },
    useSyncExternalStore(_sub, get) { return get() },
    createContext(v) { return { Provider: ({ children }) => children, _v: v } },
    useContext(c) { return c?._v },
  }
  return { React, begin() { idx = 0; pending = [] }, commit() { const run = pending; pending = []; for (const fn of run) fn() } }
}

function mount() {
  const env = makeReact()
  const listeners = new Map()
  const win = {
    addEventListener(t, fn) { const l = listeners.get(t) ?? []; l.push(fn); listeners.set(t, l) },
    removeEventListener() {},
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  }
  const body = {}
  const doc = { body, activeElement: body, addEventListener() {}, removeEventListener() {}, querySelector: () => null }
  const mod = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module: mod, exports: mod.exports, window: win, document: doc,
    setTimeout, clearTimeout, console, navigator: { platform: 'Linux' },
    require: (name) => (name === 'react' ? env.React : name === 'react-dom' ? { createPortal: (node) => node } : {}),
  })
  return { ComposerPlus: mod.exports.ComposerPlus, env, doc, body }
}

const roster = { byId: { chief: { id: 'chief', sessionId: 'chief' } }, roomsById: {}, prefs: {} }
function render(m, ui, inputActions) {
  m.env.begin()
  m.ComposerPlus({
    sessionId: 'chief',
    useRoster: (select) => select(roster),
    useInput: (select) => select({ phase: 'plain', draft: '', attachmentIds: [], queue: [] }),
    useUi: (select) => select(ui),
    useWork: (select) => select({}),
    actions: { clearChatReference() {}, reportError() {} },
    inputActions,
  })
  m.env.commit()
}

test('closing the reference picker restores focus through InputActions.focus()', () => {
  const m = mount()
  let focused = 0
  const inputActions = { focus: () => { focused += 1 }, insertText: () => true }
  // First render: the picker is open in this chat.
  render(m, { palette: { mode: 'reference', owner: 'chief', token: 't' }, chatRef: null }, inputActions)
  assert.equal(focused, 0, 'an open picker does not move focus')
  // Second render: the picker closed and nothing else holds focus.
  render(m, { palette: null, chatRef: null }, inputActions)
  assert.equal(focused, 1, 'closing the picker calls InputActions.focus() to restore the caret')
})

test('closing the picker leaves focus alone when another field already holds it', () => {
  const m = mount()
  let focused = 0
  const inputActions = { focus: () => { focused += 1 }, insertText: () => true }
  render(m, { palette: { mode: 'reference', owner: 'chief', token: 't' }, chatRef: null }, inputActions)
  // Something else grabbed focus while the picker was open.
  m.doc.activeElement = {}
  render(m, { palette: null, chatRef: null }, inputActions)
  assert.equal(focused, 0, 'focus is not stolen from another field')
})
