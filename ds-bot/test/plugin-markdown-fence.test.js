import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import * as realReact from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const MARKDOWN_FENCE_SLOT = 'conversation.chat.markdown.fence'

const bundled = await build({
  stdin: {
    contents: [
      "export { apply, inject } from './src/client/index.js'",
      "export { AssistantCell, Bubbles, ChatRows, GroupMessage, ThinkingRow } from './src/client/cells.js'",
      "export { SideChatView } from './src/client/side-chat.js'",
      "export { BtwCardView } from './src/client/btw.js'",
      "export { ReaderView } from './src/client/reader-app.js'",
      "export { rememberSession, sessionKey } from './src/client/side-file-registry.js'",
      "export { MarkdownText } from './src/client/dsh-primitives.js'",
      "export { installPluginFenceHost, PluginMarkdownFenceOutlet, resolveFenceLayers } from './src/client/plugin-markdown-fence.js'",
      "export { registerHostNodeSync } from './src/client/chat-room.js'",
      "export { syncDshAncestors } from './src/client/adapter-dsh.js'",
      "export { FOLD_AT, FOLD_HUGE, useFold } from './src/client/fold.js'",
    ].join('\n'),
    resolveDir: root,
  },
  bundle: true,
  format: 'cjs',
  platform: 'node',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

// Stateful React runtime with real class ErrorBoundary lifecycle
// (getDerivedStateFromProps, getDerivedStateFromError, componentDidCatch,
// Context.Provider, useSyncExternalStore) so crashing fence layers and
// streaming-to-settled recovery execute deterministically in Node.
function createReactRuntime() {
  const PROVIDER_TAG = Symbol('ContextProvider')
  const stateSlots = new Map()
  const refSlots = new Map()
  const memoSlots = new Map()
  const instances = new Map()
  let activeKey = null
  let hookIndex = 0
  let notificationCount = 0
  const subscriptions = new Map()

  const sameDeps = (a, b) => {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      if (!Object.is(a[i], b[i])) return false
    }
    return true
  }

  class Component {
    constructor(props) {
      this.props = props
      this.state = {}
    }
    setState(patch) {
      const next = typeof patch === 'function' ? patch(this.state, this.props) : patch
      if (next !== null && next !== undefined) this.state = { ...this.state, ...next }
    }
  }

  const react = {
    Component,
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      const flat = children.flat(Infinity)
      const nextProps = { ...props }
      if (flat.length === 1) nextProps.children = flat[0]
      else if (flat.length > 1) nextProps.children = flat
      return { type, props: nextProps }
    },
    createContext(initial) {
      const ctx = {
        value: initial,
        Provider: ({ value, children }) => ({ type: PROVIDER_TAG, props: { ctx, value, children } }),
      }
      return ctx
    },
    useContext: ctx => ctx.value,
    useEffect() {},
    useLayoutEffect() {},
    useCallback(fn, deps) {
      const key = `${activeKey}:cb:${hookIndex++}`
      const prev = memoSlots.get(key)
      if (prev && deps !== undefined && sameDeps(prev.deps, deps)) return prev.value
      memoSlots.set(key, { deps, value: fn })
      return fn
    },
    useMemo(fn, deps) {
      const key = `${activeKey}:m:${hookIndex++}`
      const prev = memoSlots.get(key)
      if (prev && deps !== undefined && sameDeps(prev.deps, deps)) return prev.value
      const value = fn()
      memoSlots.set(key, { deps, value })
      return value
    },
    memo: component => component,
    useId: () => 'fence-test-id',
    useSyncExternalStore(subscribe, getSnapshot) {
      // Verify reference stability (React throws if getSnapshot returns fresh references without mutation).
      const first = getSnapshot()
      const second = getSnapshot()
      assert.equal(first, second, 'useSyncExternalStore getSnapshot must return a stable reference between mutations')
      if (typeof subscribe === 'function') {
        const key = `${activeKey}:uses:${hookIndex++}`
        const prev = subscriptions.get(key)
        if (!prev || prev.subscribe !== subscribe) {
          try { prev?.unsub?.() } catch {}
          const unsub = subscribe(() => { notificationCount += 1 })
          subscriptions.set(key, { subscribe, unsub })
        }
      }
      return first
    },
    useState(initial) {
      const key = `${activeKey}:s:${hookIndex++}`
      if (!stateSlots.has(key)) stateSlots.set(key, typeof initial === 'function' ? initial() : initial)
      return [stateSlots.get(key), (next) => {
        const prev = stateSlots.get(key)
        stateSlots.set(key, typeof next === 'function' ? next(prev) : next)
      }]
    },
    useRef(initial) {
      const key = `${activeKey}:r:${hookIndex++}`
      if (!refSlots.has(key)) refSlots.set(key, { current: initial })
      return refSlots.get(key)
    },
  }

  const renderNode = (node, path = '0') => {
    if (node === null || node === undefined || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') {
      return node
    }
    if (Array.isArray(node)) {
      return node.map((child, idx) => renderNode(child, `${path}.${idx}`))
    }
    if (node.type === PROVIDER_TAG) {
      const prev = node.props.ctx.value
      node.props.ctx.value = node.props.value
      try {
        return renderNode(node.props.children, `${path}.p`)
      } finally {
        node.props.ctx.value = prev
      }
    }
    if (node.type === react.Fragment) {
      return renderNode(node.props?.children, `${path}.f`)
    }
    if (typeof node.type === 'function' && node.type.prototype instanceof Component) {
      const key = `${path}:${node.type.name}:${node.props?.key ?? ''}`
      let inst = instances.get(key)
      if (!inst) {
        inst = new node.type(node.props)
        instances.set(key, inst)
      } else {
        inst.props = node.props
      }
      if (typeof node.type.getDerivedStateFromProps === 'function') {
        const derived = node.type.getDerivedStateFromProps(inst.props, inst.state)
        if (derived !== null && derived !== undefined) inst.state = { ...inst.state, ...derived }
      }
      try {
        return renderNode(inst.render(), `${path}.c`)
      } catch (error) {
        if (typeof node.type.getDerivedStateFromError === 'function') {
          const patch = node.type.getDerivedStateFromError(error)
          if (patch) inst.state = { ...inst.state, ...patch }
          inst.componentDidCatch?.(error, { componentStack: '' })
          return renderNode(inst.render(), `${path}.fb`)
        }
        throw error
      }
    }
    if (typeof node.type === 'function') {
      const prevKey = activeKey
      const prevHook = hookIndex
      activeKey = `${path}:${node.type.name || 'fn'}:${node.props?.key ?? ''}`
      hookIndex = 0
      try {
        return renderNode(node.type(node.props ?? {}), `${path}.fn`)
      } finally {
        activeKey = prevKey
        hookIndex = prevHook
      }
    }
    return {
      type: node.type,
      props: { ...node.props, children: renderNode(node.props?.children, `${path}.k`) },
    }
  }

  const cleanup = () => {
    for (const rec of subscriptions.values()) {
      try { rec?.unsub?.() } catch {}
    }
    subscriptions.clear()
  }

  return { react, renderNode, cleanup, getNotificationCount: () => notificationCount }
}

function findAll(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) findAll(item, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  findAll(node.props?.children, predicate, out)
  return out
}

function textContent(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textContent).join('')
  return textContent(node.props?.children)
}

// Faithful DSH 0.2.2-rc.5 SlotRegistry mock:
// - Stores real StoredEntry shape `{ component, options, inject, store, locale }`
// - `entriesOfSlot()` returns a FRESH array per call (matching DSH SlotRegistry)
// - `getVersion()` increments on every register/unregister
function createDshSlotRegistry({ rawEntriesOfSlot = false } = {}) {
  const bySlot = new Map()
  const listeners = new Map()
  const versions = new Map()
  const bump = (slot) => {
    versions.set(slot, (versions.get(slot) ?? 0) + 1)
    for (const fn of Array.from(listeners.get(slot) ?? [])) fn()
  }
  const listOf = (slot) => bySlot.get(slot) ?? []

  return {
    register(options, component) {
      const slot = options.name
      if (!bySlot.has(slot)) bySlot.set(slot, [])
      const { inject, store, locale, ...rest } = options
      const entry = {
        component,
        options: rest,
        ...(inject !== undefined ? { inject } : {}),
        ...(store !== undefined ? { store } : {}),
        ...(locale !== undefined ? { locale } : {}),
      }
      bySlot.get(slot).push(entry)
      bump(slot)
      return () => {
        const list = bySlot.get(slot)
        if (!list) return
        const idx = list.indexOf(entry)
        if (idx !== -1) {
          list.splice(idx, 1)
          bump(slot)
        }
      }
    },
    inject(slotName, fn) {
      const disposer = fn()
      return typeof disposer === 'function' ? disposer : () => {}
    },
    entries(slotName) {
      return listOf(slotName)
    },
    entriesOfSlot(slotName) {
      if (rawEntriesOfSlot) return listOf(slotName).slice()
      // Fresh array per call, matching DSH SlotRegistry.entriesOfSlot contract.
      const winners = new Map()
      const out = []
      for (const entry of listOf(slotName)) {
        const key = entry.options?.key
        const id = entry.options?.id
        if (id === undefined) {
          out.push(entry)
          continue
        }
        const cell = `${key ?? '*'}\0${id}`
        const priority = entry.options?.priority ?? 0
        const existing = winners.get(cell)
        if (!existing) {
          const slot = { entry, priority, idx: out.length }
          winners.set(cell, slot)
          out.push(entry)
        } else if (priority < existing.priority) {
          existing.entry = entry
          existing.priority = priority
          out[existing.idx] = entry
        }
      }
      return out
    },
    getVersion(slotName) {
      return versions.get(slotName) ?? 0
    },
    subscribe(slotName, fn) {
      if (!listeners.has(slotName)) listeners.set(slotName, new Set())
      listeners.get(slotName).add(fn)
      return () => { listeners.get(slotName)?.delete(fn) }
    },
    listenerCount(slotName) {
      return listeners.get(slotName)?.size ?? 0
    },
    spec() {
      return { kind: 'hoc', scope: 'session' }
    },
  }
}

// Faithful DSH 0.2.2-rc.5 `@deepseek-ai/dsh-client-ui-primitives` implementation:
// Parses top-level fenced code blocks and delegates via `useMarkdownDelegate().renderCode`
// exactly like `dsh-web-frontend`'s `eK` fence seat.
function createDshPrimitives(react, { withDelegate = true } = {}) {
  const h = react.createElement
  const DelegateContext = react.createContext({})

  function MarkdownDelegateProvider({ children, openExternalLink, openFile, fileImages, getTriggerProps, renderCode }) {
    const value = { openExternalLink, openFile, fileImages, getTriggerProps, renderCode }
    return h(DelegateContext.Provider, { value }, children)
  }

  function useMarkdownDelegate() {
    return react.useContext(DelegateContext)
  }

  function FenceCodeBlock({ lang, code, streaming, labels, diff }) {
    // Strictly read `labels.copyLabel` and `labels.copiedLabel` matching real DSH FenceBlocks.tsx:36-37
    // so omitting `labels` throws TypeError immediately in tests.
    const copyLabel = labels.copyLabel
    const copiedLabel = labels.copiedLabel
    return h('pre', {
      'data-raw-code-block': '',
      'data-code-lang': lang ?? '',
      'data-streaming': String(Boolean(streaming)),
      'data-diff': String(Boolean(diff)),
      'data-copy-label': copyLabel,
      'data-copied-label': copiedLabel,
    }, h('code', { className: lang ? `language-${lang}` : undefined }, code))
  }

  function FenceMathBlock({ code }) {
    return h('div', { 'data-dsh-math-block': '' }, code)
  }

  function parseBlocks(text) {
    const src = String(text ?? '')
    const lines = src.split('\n')
    const blocks = []
    let prose = []
    let open = null
    const flushProse = () => {
      if (prose.length > 0) {
        blocks.push({ kind: 'prose', text: prose.join('\n') })
        prose = []
      }
    }
    for (let i = 0; i < lines.length; i += 1) {
      const rawLine = lines[i].endsWith('\r') ? lines[i].slice(0, -1) : lines[i]
      if (open === null) {
        const m = /^( {0,3})(`{3,}|~{3,})[ \t]*(.*)$/.exec(rawLine)
        if (m && !(m[2][0] === '`' && m[3].includes('`'))) {
          flushProse()
          const info = m[3].trim()
          const langMatch = /^[\w-]+/.exec(info)
          const lang = langMatch ? langMatch[0] : ''
          const meta = langMatch ? info.slice(langMatch[0].length).trim() : ''
          open = { char: m[2][0], len: m[2].length, indent: m[1].length, lang, meta, body: [] }
          continue
        }
        prose.push(rawLine)
      } else {
        const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(rawLine)
        if (closeMatch && closeMatch[1][0] === open.char && closeMatch[1].length >= open.len) {
          blocks.push({ kind: 'fence', lang: open.lang, meta: open.meta, code: open.body.join('\n') })
          open = null
        } else {
          const stripped = open.indent > 0 ? rawLine.replace(new RegExp(`^ {0,${open.indent}}`), '') : rawLine
          open.body.push(stripped)
        }
      }
    }
    if (open !== null) {
      blocks.push({ kind: 'fence', lang: open.lang, meta: open.meta, code: open.body.join('\n') })
    }
    flushProse()
    return blocks
  }

  function MarkdownText({ text, streaming = false, labels }) {
    const delegate = withDelegate ? useMarkdownDelegate() : {}
    const blocks = parseBlocks(text)
    return h('div', { 'data-dsh-markdown': '' }, blocks.map((block, idx) => {
      if (block.kind === 'prose') {
        return h('p', { key: `p:${idx}`, 'data-md-prose': '' }, block.text)
      }
      if (block.code === '') {
        return h('pre', { key: `empty:${idx}` }, h('code', { className: block.lang ? `language-${block.lang}` : undefined }, ''))
      }
      const upstreamCodeLabels = labels?.code ?? { copyLabel: 'Copy', copiedLabel: 'Copied' }
      if (!block.lang) {
        return h(FenceCodeBlock, { key: `bare:${idx}`, code: block.code, streaming, labels: upstreamCodeLabels })
      }
      if (typeof delegate?.renderCode === 'function') {
        return h('div', { key: `seat:${idx}`, 'data-dsh-fence-seat': '' }, delegate.renderCode({
          lang: block.lang.toLowerCase(),
          code: block.code,
          streaming: Boolean(streaming),
          meta: block.meta || undefined,
        }))
      }
      if (!streaming && block.lang === 'math') {
        return h(FenceMathBlock, { key: `math:${idx}`, code: block.code })
      }
      return h(FenceCodeBlock, { key: `code:${idx}`, lang: block.lang, code: block.code, streaming, labels: upstreamCodeLabels })
    }))
  }

  return withDelegate
    ? { MarkdownText, MarkdownDelegateProvider, useMarkdownDelegate, FenceCodeBlock, FenceMathBlock, writeClipboard: async () => true }
    : { MarkdownText, writeClipboard: async () => true }
}

function createMinimalDom() {
  const makeEl = () => ({
    dataset: {},
    style: { setProperty() {}, removeProperty() {}, getPropertyValue: () => '' },
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute() {},
    removeAttribute() {},
    hasAttribute: () => false,
    getAttribute: () => null,
    appendChild() {},
    remove() {},
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    contains: () => false,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600 }),
  })
  const doc = {
    hidden: false,
    title: '',
    styleSheets: [],
    documentElement: makeEl(),
    head: makeEl(),
    body: makeEl(),
    createElement: makeEl,
    createTextNode: () => ({}),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  }
  class NoopObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  const win = {
    document: doc,
    location: { href: 'http://localhost/', origin: 'http://localhost', pathname: '/', search: '', hash: '' },
    navigator: { platform: 'MacIntel', userAgent: 'Mozilla/5.0' },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
    innerWidth: 1280,
    innerHeight: 800,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    MutationObserver: NoopObserver,
    ResizeObserver: NoopObserver,
    IntersectionObserver: NoopObserver,
    getComputedStyle: () => ({ width: '240px', getPropertyValue: () => '' }),
  }
  return { doc, win, NoopObserver }
}

function loadPluginSandbox({
  withDelegate = true,
  localeMap = {},
  localeService: customLocaleService,
  rawEntriesOfSlot = false,
  ctxOverrides = {},
  ctxGetters = {},
  matchMedia,
} = {}) {
  const runtime = createReactRuntime()
  const primitives = createDshPrimitives(runtime.react, { withDelegate })
  const slots = createDshSlotRegistry({ rawEntriesOfSlot })
  const { doc, win, NoopObserver } = createMinimalDom()
  if (typeof matchMedia === 'function') win.matchMedia = matchMedia
  const storageMap = new Map()
  const localStorage = {
    getItem: key => (storageMap.has(key) ? storageMap.get(key) : null),
    setItem: (key, value) => { storageMap.set(key, String(value)) },
    removeItem: key => { storageMap.delete(key) },
  }
  const timers = new Set()
  const mod = { exports: {} }
  class FakeElement {}

  runInNewContext(bundled.outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    console,
    AbortController,
    URL,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ revision: 0, bots: [], rooms: [] }) }),
    window: win,
    document: doc,
    navigator: win.navigator,
    localStorage,
    Element: FakeElement,
    HTMLElement: class extends FakeElement {},
    Node: class {},
    Event: class {},
    CustomEvent: class {},
    MutationObserver: NoopObserver,
    ResizeObserver: NoopObserver,
    IntersectionObserver: NoopObserver,
    getComputedStyle: win.getComputedStyle,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: (fn) => { const id = { fn }; timers.add(id); return id },
    clearInterval: (id) => { timers.delete(id) },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    require(name) {
      if (name === 'react') return runtime.react
      if (name === 'react-dom') return { createPortal: node => node }
      if (name === '@deepseek-ai/dsh-client-ui-primitives') return primitives
      throw new Error(`unexpected platform module ${name}`)
    },
  })

  const disposers = []
  const eventListeners = new Map()
  const injectFibers = new Set()
  const emptySource = (snap) => ({ getSnapshot: () => snap, subscribe: () => () => {} })
  const localeService = customLocaleService === null
    ? undefined
    : customLocaleService ?? {
      getSnapshot: () => ({ locale: 'en', revision: 0 }),
      subscribe: () => () => {},
      bind(ns) {
        return (key, params) => {
          const dict = localeMap[ns]
          const raw = dict?.[key] ?? `${ns}:${key}`
          if (!params) return raw
          return raw.replace(/\{(\w+)\}/g, (_, k) => String(params[k] ?? ''))
        }
      },
    }
  const services = {
    ...(localeService !== undefined ? { locale: localeService } : {}),
    sessions: {
      list: emptySource({ byId: {} }),
      open() {},
      refresh: async () => {},
      refreshProjections() {},
      binding: () => undefined,
    },
    uiWorkspace: {
      sidebar: { active: emptySource(null) },
      openSession() {},
      open() {},
    },
    uiConversation: {
      scroll: { toBottom() {} },
    },
    uiSession: {
      active: emptySource(null),
    },
    theme: {
      current: emptySource('light'),
      subscribe: () => () => {},
      overrideTokens: () => () => {},
    },
    layout: {
      current: emptySource({}),
      subscribe: () => () => {},
      selectPanel() {},
      toggleSidebar() {},
    },
    ...ctxOverrides,
  }
  const readService = (name) => (typeof ctxGetters[name] === 'function' ? ctxGetters[name]() : services[name])
  const teardownFiber = (fiber) => {
    if (!fiber.active) return
    fiber.active = false
    while (fiber.cleanups.length > 0) {
      const fn = fiber.cleanups.pop()
      try { fn() } catch {}
    }
  }
  const reconcileFiber = (fiber) => {
    if (fiber.disposed) {
      teardownFiber(fiber)
      return
    }
    const ready = fiber.deps.every(dep => readService(dep) !== undefined)
    if (ready && !fiber.active) {
      fiber.active = true
      const scope = {
        slots,
        on: (event, fn) => ctx.on(event, fn),
        get: name => readService(name),
        inject: (deps, cb) => ctx.inject(deps, cb),
        effect(fn) {
          const dispose = fn()
          if (typeof dispose === 'function') fiber.cleanups.push(dispose)
          return { dispose: () => { dispose?.() } }
        },
      }
      for (const dep of fiber.deps) {
        Object.defineProperty(scope, dep, {
          enumerable: true,
          configurable: true,
          get: () => readService(dep),
        })
      }
      fiber.cb(scope)
    } else if (!ready && fiber.active) {
      teardownFiber(fiber)
    }
  }
  const ctx = {
    slots,
    on(event, fn) {
      if (!eventListeners.has(event)) eventListeners.set(event, new Set())
      eventListeners.get(event).add(fn)
      return () => { eventListeners.get(event)?.delete(fn) }
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return { dispose: () => { dispose?.() } }
    },
    inject(deps, cb) {
      const normalized = Array.isArray(deps) ? deps.slice() : Object.keys(deps ?? {})
      const fiber = { deps: normalized, cb, active: false, cleanups: [], disposed: false }
      injectFibers.add(fiber)
      reconcileFiber(fiber)
      return {
        dispose() {
          if (fiber.disposed) return
          fiber.disposed = true
          injectFibers.delete(fiber)
          teardownFiber(fiber)
        },
      }
    },
    get(name) {
      return readService(name)
    },
    ...services,
  }
  for (const name of Object.keys(ctxGetters)) {
    Object.defineProperty(ctx, name, {
      enumerable: true,
      configurable: true,
      get: () => readService(name),
    })
  }

  const provideService = (name, value) => {
    services[name] = value
    ctx[name] = value
    for (const fiber of Array.from(injectFibers)) {
      if (fiber.deps.includes(name)) reconcileFiber(fiber)
    }
  }
  const withdrawService = (name) => {
    delete services[name]
    delete ctx[name]
    for (const fiber of Array.from(injectFibers)) {
      if (fiber.deps.includes(name)) reconcileFiber(fiber)
    }
  }
  const emit = (event, ...args) => {
    for (const fn of Array.from(eventListeners.get(event) ?? [])) fn(...args)
  }

  mod.exports.apply(ctx)

  const disposeAll = () => {
    while (disposers.length > 0) {
      const fn = disposers.pop()
      try { fn() } catch {}
    }
    for (const fiber of Array.from(injectFibers)) {
      fiber.disposed = true
      teardownFiber(fiber)
    }
    injectFibers.clear()
    eventListeners.clear()
    runtime.cleanup()
  }

  return {
    exports: mod.exports,
    react: runtime.react,
    renderNode: runtime.renderNode,
    getNotificationCount: runtime.getNotificationCount,
    primitives,
    slots,
    ctx,
    Element: FakeElement,
    provideService,
    withdrawService,
    emit,
    disposeAll,
  }
}

const sampleRoster = {
  bots: [{ id: 'chief', name: 'Chief', color: 'blue' }],
  byId: { chief: { id: 'chief', name: 'Chief', color: 'blue' } },
  roomsById: { room1: { id: 'room1', name: 'Team Room', members: ['chief'] } },
  exchangeTurns: {},
}

function makeAssistantProps(text, { sessionId = 'sess-dm-1', streaming = false } = {}) {
  return {
    node: {
      key: 'n1',
      location: { kind: 'step', turn: { turn: 1, status: streaming ? 'open' : 'closed', end: { time: 1000 } } },
      data: {
        turn: 1,
        step: 1,
        seq: 1,
        status: streaming ? 'running' : 'settled',
        finalNode: { seq: 1, messageId: 'm1' },
        blocks: [{ kind: 'text', text }],
      },
    },
    sessionId,
    useTurnData: () => undefined,
    useRoster: select => select(sampleRoster),
    useUi: () => null,
    useTurnSteps: () => [],
    useTurnContext: () => [],
    actions: { noteLive() {} },
  }
}

function makeGroupProps(text, { sessionId = 'sess-room-1' } = {}) {
  return {
    bot: sampleRoster.byId.chief,
    text,
    room: sampleRoster.roomsById.room1,
    sessionId,
    roster: sampleRoster,
    actions: { noteLive() {} },
    useUi: () => null,
    time: 1000,
  }
}

test('plugin mode Bot DM (AssistantCell) and Group chat (GroupMessage) render third-party dsh-ui fence slot instead of raw JSON', () => {
  const env = loadPluginSandbox({
    withDelegate: true,
    localeMap: { genui: { cardPrefix: 'GenUI' } },
  })
  const h = env.react.createElement
  try {
    let observedStoreVal = ''
    const storeSnap = { theme: 'ocean' }
    const storeSource = {
      getSnapshot: () => storeSnap,
      subscribe: () => () => {},
      actions: { ping: () => 'pong' },
    }
    const injectStore = {
      getSnapshot: () => 'injected-live',
      subscribe: () => () => {},
    }
    env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'dsh-ui',
      id: 'dsh-genui',
      locale: 'genui',
      store: storeSource,
      inject: (sessionId) => ({
        injectedSession: sessionId,
        hooks: { status: injectStore },
      }),
    }, function GenUiCard({ lang, code, streaming, meta, sessionId, injectedSession, useStatus, useStore, t }) {
      const parsed = JSON.parse(code)
      const status = useStatus(v => v)
      observedStoreVal = useStore(s => s.theme)
      return h('section', {
        'data-genui-card': parsed.title,
        'data-lang': lang,
        'data-meta': meta ?? '',
        'data-streaming': String(streaming),
        'data-session': sessionId ?? '',
        'data-injected-session': injectedSession ?? '',
        'data-status': status,
        'data-locale': t('cardPrefix'),
      }, parsed.title)
    })

    const md = [
      'Here is your report:',
      '',
      '```dsh-ui mode=card',
      '{"title":"Q4 Revenue"}',
      '```',
      '',
      '```js',
      'console.log("keep raw js")',
      '```',
    ].join('\n')

    // 1) Bot DM (AssistantCell)
    const dmTree = env.renderNode(h(env.exports.AssistantCell, makeAssistantProps(md, { sessionId: 'sess-dm-42' })))
    const dmCards = findAll(dmTree, n => n.type === 'section' && n.props['data-genui-card'] === 'Q4 Revenue')
    assert.equal(dmCards.length, 1, 'Bot DM must render the third-party dsh-ui card component')
    assert.equal(dmCards[0].props['data-lang'], 'dsh-ui')
    assert.equal(dmCards[0].props['data-meta'], 'mode=card')
    assert.equal(dmCards[0].props['data-streaming'], 'false')
    assert.equal(dmCards[0].props['data-session'], 'sess-dm-42')
    assert.equal(dmCards[0].props['data-injected-session'], 'sess-dm-42')
    assert.equal(dmCards[0].props['data-status'], 'injected-live')
    assert.equal(dmCards[0].props['data-locale'], 'GenUI')
    assert.equal(observedStoreVal, 'ocean')

    const dmSeats = findAll(dmTree, n => String(n.props?.className ?? '').includes('dsb-fence-seat') && n.props['data-fence-lang'] === 'dsh-ui')
    assert.equal(dmSeats.length, 1, 'dsh-ui card wraps in .dsb-fence-seat[data-fence-lang="dsh-ui"]')

    const dmRawCodes = findAll(dmTree, n => n.type === 'pre' && n.props['data-raw-code-block'] === '')
    assert.equal(dmRawCodes.length, 1, 'only the regular js fence renders as a raw code block (not dsh-ui)')
    assert.equal(dmRawCodes[0].props['data-code-lang'], 'js')
    assert.match(textContent(dmRawCodes[0]), /keep raw js/)

    // 2) Group chat (GroupMessage)
    const groupTree = env.renderNode(h(env.exports.GroupMessage, makeGroupProps(md, { sessionId: 'sess-room-7' })))
    const groupCards = findAll(groupTree, n => n.type === 'section' && n.props['data-genui-card'] === 'Q4 Revenue')
    assert.equal(groupCards.length, 1, 'Group chat must render the third-party dsh-ui card component')
    assert.equal(groupCards[0].props['data-session'], 'sess-room-7')
    const groupRawCodes = findAll(groupTree, n => n.type === 'pre' && n.props['data-raw-code-block'] === '')
    assert.equal(groupRawCodes.length, 1, 'Group chat keeps regular js fence as raw code block')
    assert.equal(groupRawCodes[0].props['data-code-lang'], 'js')
  } finally {
    env.disposeAll()
  }
})

test('plugin mode renders third-party dsh-ui fences in SideChatView, BtwCardView, and Tier 2 hosts without MarkdownDelegateProvider', () => {
  const env = loadPluginSandbox({ withDelegate: false })
  const h = env.react.createElement
  try {
    env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'dsh-ui',
      id: 'dsh-genui',
    }, function GenUiCard({ code, meta, sessionId }) {
      const parsed = JSON.parse(code)
      return h('article', {
        'data-genui-tier2': parsed.label,
        'data-meta': meta ?? '',
        'data-session': sessionId ?? '',
      }, parsed.label)
    })

    const nestedAndLive = [
      'Intro prose.',
      '',
      '````markdown',
      '```dsh-ui',
      '{"label":"Nested Example Must Stay Literal"}',
      '```',
      '````',
      '',
      '```dsh-ui variant=compact',
      '{"label":"Real Card"}',
      '```',
      '',
      '```json',
      '{"plain":true}',
      '```',
    ].join('\n')

    // Tier 2 Bot DM: renders Real Card, keeps nested 4-backtick example and json untouched.
    const dmTree = env.renderNode(h(env.exports.AssistantCell, makeAssistantProps(nestedAndLive, { sessionId: 'sess-t2' })))
    const cards = findAll(dmTree, n => n.type === 'article' && n.props['data-genui-tier2'])
    assert.equal(cards.length, 1, 'must extract only the real top-level dsh-ui fence, not nested 4-backtick examples')
    assert.equal(cards[0].props['data-genui-tier2'], 'Real Card')
    assert.equal(cards[0].props['data-meta'], 'variant=compact')
    assert.equal(cards[0].props['data-session'], 'sess-t2')
    assert.match(textContent(dmTree), /Nested Example Must Stay Literal/)
    assert.match(textContent(dmTree), /"plain":true/)

    // Non-ChatView surfaces: SideChatView and BtwCardView
    const sideMd = '```dsh-ui\n{"label":"Side Card"}\n```'
    const sideTree = env.renderNode(h(env.exports.SideChatView, {
      subject: { kind: 'bot', id: 'chief', name: 'Chief', sessionId: 'sess-side-1' },
      chat: { id: 'side-1', entries: [{ id: 't1', question: 'Show chart', answer: sideMd, status: 'done' }] },
      roster: sampleRoster,
      actions: {},
    }))
    assert.equal(findAll(sideTree, n => n.type === 'article' && n.props['data-genui-tier2'] === 'Side Card').length, 1)

    const btwTree = env.renderNode(h(env.exports.BtwCardView, {
      card: { id: 'btw1', question: 'Quick view', answer: '```dsh-ui\n{"label":"Btw Card"}\n```', status: 'done' },
      sessionId: 'sess-btw-1',
      actions: {},
    }))
    assert.equal(findAll(btwTree, n => n.type === 'article' && n.props['data-genui-tier2'] === 'Btw Card').length, 1)
  } finally {
    env.disposeAll()
  }
})

test('group chat keeps long uppercase DSH-UI, CRLF, and dynamically registered third-party UI fences unfolded while folding long js/diff', () => {
  const env = loadPluginSandbox({ withDelegate: true })
  const h = env.react.createElement
  try {
    env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'dsh-ui',
      id: 'dsh-genui',
    }, ({ code }) => h('div', { 'data-rendered-ui': 'dsh-ui' }, `len:${code.length}`))
    env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'my-widget',
      id: 'third-party-widget',
    }, ({ code }) => h('div', { 'data-rendered-ui': 'my-widget' }, `len:${code.length}`))
    env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'diff',
      id: 'chat-diff',
    }, ({ code }) => h('div', { 'data-rendered-diff': 'diff' }, code))

    const bodyLines = Array.from({ length: 35 }, (_, i) => `  "metric_${i}": ${i * 10}`).join(',\n')

    // Uppercase DSH-UI with CRLF line endings (>25 lines)
    const upperCrlf = `Summary:\r\n\r\n\`\`\`DSH-UI\r\n{\r\n${bodyLines.replace(/\n/g, '\r\n')}\r\n}\r\n\`\`\``
    const upperTree = env.renderNode(h(env.exports.GroupMessage, makeGroupProps(upperCrlf)))
    assert.equal(findAll(upperTree, n => n.props?.['data-rendered-ui'] === 'dsh-ui').length, 1, 'long uppercase CRLF DSH-UI stays unfolded and renders card')
    assert.equal(findAll(upperTree, n => String(n.props?.className ?? '').includes('bt-fold-pre')).length, 0)

    // Dynamically registered custom third-party fence language (>25 lines)
    const customLong = `Widget:\n\n\`\`\`my-widget\n{\n${bodyLines}\n}\n\`\`\``
    const customTree = env.renderNode(h(env.exports.GroupMessage, makeGroupProps(customLong)))
    assert.equal(findAll(customTree, n => n.props?.['data-rendered-ui'] === 'my-widget').length, 1, 'long custom registered UI fence stays unfolded and renders card')
    assert.equal(findAll(customTree, n => String(n.props?.className ?? '').includes('bt-fold-pre')).length, 0)

    // Long regular js and diff fences MUST still fold under FOLD_AT in Group chat
    const longJs = `Code:\n\n\`\`\`js\n${Array.from({ length: 35 }, (_, i) => `const x${i} = ${i}`).join('\n')}\n\`\`\``
    const jsTree = env.renderNode(h(env.exports.GroupMessage, makeGroupProps(longJs)))
    assert.equal(findAll(jsTree, n => String(n.props?.className ?? '').includes('bt-fold-pre')).length, 1, 'long js fence still folds under FOLD_AT')

    const longDiff = `Patch:\n\n\`\`\`diff\n${Array.from({ length: 35 }, (_, i) => `+line ${i}`).join('\n')}\n\`\`\``
    const diffTree = env.renderNode(h(env.exports.GroupMessage, makeGroupProps(longDiff)))
    assert.equal(findAll(diffTree, n => String(n.props?.className ?? '').includes('bt-fold-pre')).length, 1, 'long diff fence still folds under FOLD_AT')
  } finally {
    env.disposeAll()
  }
})

test('crashing fence component and throwing inject fall back cleanly to raw code block and recover when streaming JSON completes', () => {
  const env = loadPluginSandbox({ withDelegate: true })
  const h = env.react.createElement
  const origWarn = console.warn
  console.warn = () => {}
  try {
    // 1) Render crash isolation + streaming-to-settled recovery on naive JSON.parse component
    env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'dsh-ui',
      id: 'strict-json-card',
    }, function StrictJsonCard({ code }) {
      const parsed = JSON.parse(code)
      if (parsed.boom) throw new Error('card render explosion')
      return h('section', { 'data-strict-card': parsed.name }, parsed.name)
    })

    // 2) Inject-time crash isolation
    env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'bad-inject',
      id: 'crashing-inject',
      inject() {
        throw new Error('inject exploded')
      },
    }, () => h('section', { 'data-never': '1' }))

    // Multi-fence message: one crashing card + one healthy card + one crashing inject
    const mixed = [
      '```dsh-ui',
      '{"boom":true}',
      '```',
      '',
      '```dsh-ui',
      '{"name":"Healthy Sibling"}',
      '```',
      '',
      '```bad-inject',
      'payload-for-bad-inject',
      '```',
    ].join('\n')

    const mixedTree = env.renderNode(h(env.exports.MarkdownText, { text: mixed, streaming: false }))
    assert.equal(findAll(mixedTree, n => n.props?.['data-strict-card'] === 'Healthy Sibling').length, 1, 'healthy sibling fence still renders')
    const fallbacks = findAll(mixedTree, n => n.type === 'pre' && n.props['data-raw-code-block'] === '')
    assert.equal(fallbacks.length, 2, 'both crashing render and crashing inject fall back to raw code blocks')
    assert.match(textContent(fallbacks[0]), /"boom":true/)
    assert.match(textContent(fallbacks[1]), /payload-for-bad-inject/)

    // Streaming unclosed partial JSON -> throws -> raw code fallback, then settles -> recovers to card!
    const partialStream = '```dsh-ui\n{"name":"Recov'
    const streamingTree = env.renderNode(h(env.exports.MarkdownText, { text: partialStream, streaming: true }))
    assert.equal(findAll(streamingTree, n => n.props?.['data-strict-card']).length, 0)
    const streamingFallback = findAll(streamingTree, n => n.type === 'pre' && n.props['data-raw-code-block'] === '')
    assert.equal(streamingFallback.length, 1, 'partial streaming JSON crash falls back cleanly to raw code block')
    assert.match(textContent(streamingFallback[0]), /\{"name":"Recov/)

    const completeSettled = '```dsh-ui\n{"name":"Recovered Card"}\n```'
    const recoveredTree = env.renderNode(h(env.exports.MarkdownText, { text: completeSettled, streaming: false }))
    assert.equal(findAll(recoveredTree, n => n.props?.['data-strict-card'] === 'Recovered Card').length, 1, 'ErrorBoundary resets once complete JSON arrives')
  } finally {
    console.warn = origWarn
    env.disposeAll()
  }
})

test('multi-fence interleaving and DSH HOC layer resolution (order, priority shadowing, exact-key overriding wildcard id)', () => {
  // Pass rawEntriesOfSlot: true so BOTH winner and loser arrive from entriesOfSlot
  // and `resolveFenceLayers` itself is tested for priority shadowing!
  const env = loadPluginSandbox({ withDelegate: true, rawEntriesOfSlot: true })
  const h = env.react.createElement
  try {
    // Wildcard layer (id: 'frame', order: 10)
    env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      id: 'frame',
      order: 10,
    }, ({ children }) => h('div', { 'data-layer': 'wildcard-frame' }, children))

    // Exact-key layer with SAME id 'frame' for dsh-ui -> replaces wildcard 'frame'
    env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'dsh-ui',
      id: 'frame',
      order: 10,
    }, ({ children }) => h('div', { 'data-layer': 'exact-frame' }, children))

    // Outer decorator (order: 1)
    env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'dsh-ui',
      id: 'outer-chrome',
      order: 1,
    }, ({ children }) => h('div', { 'data-layer': 'outer-chrome' }, children))

    // Priority shadowing on (key: 'dsh-ui', id: 'renderer'): priority -10 beats priority 0
    env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'dsh-ui',
      id: 'renderer',
      order: 20,
      priority: 0,
    }, () => h('span', { 'data-layer': 'loser' }, 'loser'))
    env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'dsh-ui',
      id: 'renderer',
      order: 20,
      priority: -10,
    }, ({ code }) => h('span', { 'data-layer': 'winner' }, code.trim()))

    const md = [
      'Before',
      '',
      '```dsh-ui',
      'card-1',
      '```',
      '',
      '```js',
      'const a = 1',
      '```',
      '',
      '```dsh-ui',
      'card-2',
      '```',
      '',
      'After',
    ].join('\n')

    const tree = env.renderNode(h(env.exports.MarkdownText, { text: md, streaming: false }))
    const seats = findAll(tree, n => String(n.props?.className ?? '').includes('dsb-fence-seat'))
    assert.equal(seats.length, 3, 'two dsh-ui seats and one wildcard-wrapped js seat')

    // First dsh-ui seat: outer-chrome -> exact-frame -> winner (NOT wildcard-frame, NOT loser)
    const firstSeat = seats[0]
    assert.equal(firstSeat.props['data-fence-lang'], 'dsh-ui')
    assert.equal(findAll(firstSeat, n => n.props?.['data-layer'] === 'outer-chrome').length, 1)
    assert.equal(findAll(firstSeat, n => n.props?.['data-layer'] === 'exact-frame').length, 1)
    assert.equal(findAll(firstSeat, n => n.props?.['data-layer'] === 'wildcard-frame').length, 0)
    assert.equal(findAll(firstSeat, n => n.props?.['data-layer'] === 'winner').length, 1)
    assert.equal(findAll(firstSeat, n => n.props?.['data-layer'] === 'loser').length, 0)
    assert.equal(textContent(firstSeat), 'card-1')

    // Second seat (js): wrapped by wildcard-frame around raw code block
    assert.equal(seats[1].props['data-fence-lang'], 'js')
    assert.equal(findAll(seats[1], n => n.props?.['data-layer'] === 'wildcard-frame').length, 1)
    assert.equal(findAll(seats[1], n => n.type === 'pre' && n.props['data-raw-code-block'] === '').length, 1)

    // Third seat: second dsh-ui card
    assert.equal(seats[2].props['data-fence-lang'], 'dsh-ui')
    assert.equal(textContent(seats[2]), 'card-2')
  } finally {
    env.disposeAll()
  }
})

test('when host ChatView already provides MarkdownDelegateProvider.renderCode, PluginMarkdownText passes through with zero double-rendering', () => {
  const env = loadPluginSandbox({ withDelegate: true })
  const h = env.react.createElement
  try {
    let hostRenderCalls = 0
    let slotRenderCalls = 0
    env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'dsh-ui',
      id: 'dsh-genui',
    }, () => {
      slotRenderCalls += 1
      return h('div', { 'data-slot-direct': '1' })
    })

    const hostRenderCode = ({ lang, code }) => {
      hostRenderCalls += 1
      return h('div', { 'data-host-chatview-rendered': lang }, code)
    }

    const tree = env.renderNode(
      h(env.primitives.MarkdownDelegateProvider, { renderCode: hostRenderCode },
        h(env.exports.AssistantCell, makeAssistantProps('```dsh-ui\n{"ok":true}\n```'))),
    )

    assert.equal(hostRenderCalls, 1, 'host ChatView renderCode runs exactly once')
    assert.equal(slotRenderCalls, 0, 'plugin bridge must NOT double-render when host ChatView already supplies renderCode')
    assert.equal(findAll(tree, n => n.props?.['data-host-chatview-rendered'] === 'dsh-ui').length, 1)
    assert.equal(findAll(tree, n => String(n.props?.className ?? '').includes('dsb-fence-seat')).length, 0)
  } finally {
    env.disposeAll()
  }
})

test('unregistering fence slot or disposing apply(ctx) cleanly restores plain code block rendering', () => {
  const env = loadPluginSandbox({ withDelegate: true })
  const h = env.react.createElement
  const off = env.slots.register({
    name: MARKDOWN_FENCE_SLOT,
    key: 'dsh-ui',
    id: 'dsh-genui',
  }, ({ code }) => h('div', { 'data-live-card': '1' }, code))

  const md = '```dsh-ui\n{"hello":"world"}\n```'
  const before = env.renderNode(h(env.exports.MarkdownText, { text: md }))
  assert.equal(findAll(before, n => n.props?.['data-live-card'] === '1').length, 1)

  // Unregister the slot -> falls back to plain code block with zero fence-seat wrapper
  off()
  const afterUnreg = env.renderNode(h(env.exports.MarkdownText, { text: md }))
  assert.equal(findAll(afterUnreg, n => n.props?.['data-live-card'] === '1').length, 0)
  assert.equal(findAll(afterUnreg, n => String(n.props?.className ?? '').includes('dsb-fence-seat')).length, 0)
  assert.equal(findAll(afterUnreg, n => n.type === 'pre' && n.props['data-raw-code-block'] === '').length, 1)

  // Re-register then dispose entire plugin host -> restores plain code block
  env.slots.register({
    name: MARKDOWN_FENCE_SLOT,
    key: 'dsh-ui',
    id: 'dsh-genui',
  }, ({ code }) => h('div', { 'data-live-card': '2' }, code))
  const rereg = env.renderNode(h(env.exports.MarkdownText, { text: md }))
  assert.equal(findAll(rereg, n => n.props?.['data-live-card'] === '2').length, 1)

  env.disposeAll()
  const afterDispose = env.renderNode(h(env.exports.MarkdownText, { text: md }))
  assert.equal(findAll(afterDispose, n => n.props?.['data-live-card'] === '2').length, 0)
  assert.equal(findAll(afterDispose, n => n.type === 'pre' && n.props['data-raw-code-block'] === '').length, 1)
})

test('real React 19 renderToStaticMarkup: hooks, memo, useSyncExternalStore, nested MarkdownText, and Tier 2 streaming edge cases', () => {
  const { doc, win, NoopObserver } = createMinimalDom()
  const slots = createDshSlotRegistry()
  const primitives = createDshPrimitives(realReact, { withDelegate: true })
  const mod = { exports: {} }
  const storageMap = new Map()
  runInNewContext(bundled.outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    console,
    AbortController,
    URL,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ revision: 0, bots: [], rooms: [] }) }),
    window: win,
    document: doc,
    navigator: win.navigator,
    localStorage: {
      getItem: key => (storageMap.has(key) ? storageMap.get(key) : null),
      setItem: (key, value) => { storageMap.set(key, String(value)) },
      removeItem: key => { storageMap.delete(key) },
    },
    Element: class {},
    HTMLElement: class {},
    Node: class {},
    Event: class {},
    CustomEvent: class {},
    MutationObserver: NoopObserver,
    ResizeObserver: NoopObserver,
    IntersectionObserver: NoopObserver,
    getComputedStyle: win.getComputedStyle,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    require(name) {
      if (name === 'react') return realReact
      if (name === 'react-dom') return { createPortal: node => node }
      if (name === '@deepseek-ai/dsh-client-ui-primitives') return primitives
      throw new Error(`unexpected platform module ${name}`)
    },
  })

  const disposers = []
  const emptySource = snap => ({ getSnapshot: () => snap, subscribe: () => () => {} })
  mod.exports.apply({
    slots,
    on: () => () => {},
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return { dispose: () => { dispose?.() } }
    },
    inject: () => ({ dispose() {} }),
    get: () => undefined,
    sessions: { list: emptySource({ byId: {} }), open() {}, refresh: async () => {}, refreshProjections() {}, binding: () => undefined },
    uiWorkspace: { sidebar: { active: emptySource(null) }, openSession() {}, open() {} },
    uiConversation: { scroll: { toBottom() {} } },
    uiSession: { active: emptySource(null) },
    theme: { current: emptySource('light'), subscribe: () => () => {}, overrideTokens: () => () => {} },
    layout: { current: emptySource({}), subscribe: () => () => {}, selectPanel() {}, toggleSidebar() {} },
  })

  try {
    // Card that renders nested MarkdownText inside itself (no infinite recursion or duplicate provider).
    slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'dsh-ui',
      id: 'nested-md-card',
    }, function NestedMdCard({ code, streaming }) {
      return realReact.createElement('section', { 'data-real-react-card': String(streaming) },
        realReact.createElement(mod.exports.MarkdownText, { text: `Card body: ${code.trim()}` }))
    })

    const html = renderToStaticMarkup(realReact.createElement(mod.exports.MarkdownText, {
      text: 'Lead.\n\n```dsh-ui\nhello-card\n```\n\n```js\nconst n = 1\n```',
      streaming: false,
      sessionId: 'sess-real-react',
    }))
    assert.match(html, /dsb-fence-seat dsb-dsh-plugin-surface/)
    assert.match(html, /data-fence-lang="dsh-ui"/)
    assert.match(html, /data-real-react-card="false"/)
    assert.match(html, /Card body: hello-card/)
    assert.match(html, /data-code-lang="js"/)

    // Unclosed streaming fence still renders with streaming="true"
    const streamHtml = renderToStaticMarkup(realReact.createElement(mod.exports.MarkdownText, {
      text: '```dsh-ui\npartial-payload',
      streaming: true,
    }))
    assert.match(streamHtml, /data-real-react-card="true"/)
    assert.match(streamHtml, /Card body: partial-payload/)
  } finally {
    while (disposers.length > 0) {
      try { disposers.pop()() } catch {}
    }
  }
})

test('Tier 2 fence splitter handles unclosed streaming fences, empty fences, tilde fences, and indented fences', () => {
  const env = loadPluginSandbox({ withDelegate: false })
  const h = env.react.createElement
  try {
    env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'dsh-ui',
      id: 'tier2-edge',
    }, ({ code, streaming }) => h('div', { 'data-t2-card': code, 'data-t2-streaming': String(streaming) }))

    // Unclosed fence follows `props.streaming` (P2-3): settled truncated messages must NOT stay stuck in streaming!
    const unclosedSettled = env.renderNode(h(env.exports.MarkdownText, { text: '```dsh-ui\n{"partial":1', streaming: false }))
    const unclosedSettledCards = findAll(unclosedSettled, n => n.props?.['data-t2-card'] !== undefined)
    assert.equal(unclosedSettledCards.length, 1)
    assert.equal(unclosedSettledCards[0].props['data-t2-card'], '{"partial":1')
    assert.equal(unclosedSettledCards[0].props['data-t2-streaming'], 'false', 'settled truncated unclosed fence must receive streaming=false')

    const unclosedStreaming = env.renderNode(h(env.exports.MarkdownText, { text: '```dsh-ui\n{"partial":1', streaming: true }))
    const unclosedStreamingCards = findAll(unclosedStreaming, n => n.props?.['data-t2-card'] !== undefined)
    assert.equal(unclosedStreamingCards.length, 1)
    assert.equal(unclosedStreamingCards[0].props['data-t2-streaming'], 'true', 'active streaming unclosed fence receives streaming=true')

    // Empty fence (` ```dsh-ui\n``` `) and bare opening line (` ```dsh-ui`) -> NOT extracted (stays raw)
    const empty = env.renderNode(h(env.exports.MarkdownText, { text: '```dsh-ui\n```' }))
    assert.equal(findAll(empty, n => n.props?.['data-t2-card'] !== undefined).length, 0)
    const bareOpen = env.renderNode(h(env.exports.MarkdownText, { text: '```dsh-ui' }))
    assert.equal(findAll(bareOpen, n => n.props?.['data-t2-card'] !== undefined).length, 0)

    // Tilde fence + 2-space indented fence -> strips opening indent cleanly
    const tildeAndIndented = [
      '~~~dsh-ui',
      'tilde-body',
      '~~~',
      '',
      '  ```dsh-ui',
      '  indented-body',
      '  ```',
    ].join('\n')
    const both = env.renderNode(h(env.exports.MarkdownText, { text: tildeAndIndented }))
    const cards = findAll(both, n => n.props?.['data-t2-card'] !== undefined)
    assert.equal(cards.length, 2)
    assert.equal(cards[0].props['data-t2-card'], 'tilde-body')
    assert.equal(cards[1].props['data-t2-card'], 'indented-body')
  } finally {
    env.disposeAll()
  }
})

// ---------------------------------------------------------------------------
// R1 Audit Falsifiable Tests (P1-1 .. P1-7 & P2-1 .. P2-5)
// ---------------------------------------------------------------------------

function makeStoreHandle(initialCount = 0) {
  let createCalls = 0
  const createdScopes = []
  const handle = {
    spec: { init: () => ({ count: initialCount }) },
    create(scopeKey) {
      createCalls += 1
      createdScopes.push(scopeKey)
      let snap = { count: initialCount, tag: scopeKey ?? 'root' }
      const listeners = new Set()
      const notify = () => { for (const fn of Array.from(listeners)) fn() }
      return {
        getSnapshot() { return snap },
        subscribe(fn) {
          listeners.add(fn)
          return () => { listeners.delete(fn) }
        },
        actions: {
          inc(delta = 1) {
            snap = { ...snap, count: snap.count + delta }
            notify()
          },
        },
      }
    },
    get createCalls() { return createCalls },
    get createdScopes() { return createdScopes },
  }
  return handle
}

test('P1-1: StoreFactory mints once per entry, StoreHandle isolates per (handle, sessionId), shares across entries, and clears on host dispose', () => {
  const env = loadPluginSandbox({ withDelegate: true })
  const h = env.react.createElement
  try {
    // 1) Shared StoreHandle across two HOC layers: shared within same sessionId, isolated across sessionIds.
    const sharedHandle = makeStoreHandle(10)
    const capturedShared = { outer: {}, inner: {} }
    env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'shared-card',
      id: 'outer',
      order: 1,
      store: sharedHandle,
    }, ({ useStore, actions, sessionId, children }) => {
      const count = useStore(s => s.count)
      capturedShared.outer[sessionId] = { useStore, actions, count }
      return h('div', { 'data-outer-count': String(count) }, children)
    })
    env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'shared-card',
      id: 'inner',
      order: 2,
      store: sharedHandle,
    }, ({ useStore, actions, sessionId }) => {
      const count = useStore(s => s.count)
      capturedShared.inner[sessionId] = { useStore, actions, count }
      return h('span', { 'data-inner-count': String(count) }, String(count))
    })

    const mdShared = '```shared-card\n{}\n```'
    env.renderNode(h(env.exports.MarkdownText, { text: mdShared, sessionId: 'sess-A' }))
    assert.equal(sharedHandle.createCalls, 1, 'shared handle creates ONE instance for sess-A across both entries')
    assert.deepEqual(sharedHandle.createdScopes, ['sess-A'])
    assert.equal(capturedShared.outer['sess-A'].actions, capturedShared.inner['sess-A'].actions, 'both entries share the exact same actions instance')
    assert.equal(capturedShared.outer['sess-A'].useStore, capturedShared.inner['sess-A'].useStore, 'both entries share the exact same useStore hook')

    // Mutate sess-A store -> visible to both layers in sess-A, NOT in sess-B!
    capturedShared.outer['sess-A'].actions.inc(5)
    const treeA = env.renderNode(h(env.exports.MarkdownText, { text: mdShared, sessionId: 'sess-A' }))
    assert.equal(findAll(treeA, n => n.props?.['data-outer-count'] === '15').length, 1)
    assert.equal(findAll(treeA, n => n.props?.['data-inner-count'] === '15').length, 1)

    const treeB = env.renderNode(h(env.exports.MarkdownText, { text: mdShared, sessionId: 'sess-B' }))
    assert.equal(sharedHandle.createCalls, 2, 'sess-B gets its own handle.create("sess-B") instance')
    assert.deepEqual(sharedHandle.createdScopes, ['sess-A', 'sess-B'])
    assert.equal(findAll(treeB, n => n.props?.['data-outer-count'] === '10').length, 1, 'sess-B starts clean at initial count 10')
    assert.notEqual(capturedShared.outer['sess-A'].actions, capturedShared.outer['sess-B'].actions)

    // 2) Exclusive StoreFactory (`() => StoreHandle`) sequentially mints once per entry THEN calls handle.create(sessionId).
    let factoryCalls = 0
    const mintedHandles = []
    const exclusiveFactory = () => {
      factoryCalls += 1
      const handle = makeStoreHandle(factoryCalls * 100)
      mintedHandles.push(handle)
      return handle
    }
    const capturedExcl = { e1: {}, e2: {} }
    env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'excl-card',
      id: 'e1',
      order: 1,
      store: exclusiveFactory,
      inject: (sessionId, actions) => ({ injectActions: actions, injectSession: sessionId }),
    }, ({ useStore, actions, injectActions, sessionId, children }) => {
      const count = useStore(s => s.count)
      assert.equal(injectActions, actions, 'inject(sessionId, actions) receives the exact same cached store actions')
      capturedExcl.e1[sessionId] = { actions, count }
      return h('div', { 'data-e1': String(count) }, children)
    })
    env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'excl-card',
      id: 'e2',
      order: 2,
      store: exclusiveFactory,
    }, ({ useStore, actions, sessionId }) => {
      const count = useStore(s => s.count)
      capturedExcl.e2[sessionId] = { actions, count }
      return h('span', { 'data-e2': String(count) }, String(count))
    })

    const mdExcl = '```excl-card\n{}\n```'
    env.renderNode(h(env.exports.MarkdownText, { text: mdExcl, sessionId: 'sess-A' }))
    env.renderNode(h(env.exports.MarkdownText, { text: mdExcl, sessionId: 'sess-A' }))
    assert.equal(factoryCalls, 2, 'StoreFactory must mint ONCE per entry across repeated renders')
    assert.notEqual(capturedExcl.e1['sess-A'].actions, capturedExcl.e2['sess-A'].actions, 'exclusive entries must not share instances')

    // Mutate e1 in sess-A -> isolated from e1 in sess-B AND from e2 in sess-A!
    capturedExcl.e1['sess-A'].actions.inc(7)
    env.renderNode(h(env.exports.MarkdownText, { text: mdExcl, sessionId: 'sess-A' }))
    env.renderNode(h(env.exports.MarkdownText, { text: mdExcl, sessionId: 'sess-B' }))
    assert.equal(factoryCalls, 2, 'StoreFactory must NOT re-mint when switching sessions')
    assert.equal(capturedExcl.e1['sess-A'].count, 107)
    assert.equal(capturedExcl.e1['sess-B'].count, 100, 'StoreFactory handle isolates instances per sessionId')
    assert.equal(capturedExcl.e2['sess-A'].count, 200)

    // 3) Disposing host clears store caches so a newly installed host starts with fresh instances.
    env.disposeAll()
    const offNewHost = env.exports.installPluginFenceHost({ slots: env.slots })
    try {
      const treeAfterReinstall = env.renderNode(h(env.exports.MarkdownText, { text: mdShared, sessionId: 'sess-A' }))
      assert.equal(sharedHandle.createCalls, 3, 're-installed host creates fresh store instance instead of leaking old host cache')
      assert.equal(findAll(treeAfterReinstall, n => n.props?.['data-outer-count'] === '10').length, 1)
    } finally {
      offNewHost()
    }
  } finally {
    env.disposeAll()
  }
})

test('P1-2: LocaleFace revision subscription uses stable subscribe reference and changes t identity iff revision advances', () => {
  let activeLocale = 'en'
  let revision = 0
  let subscribeCalls = 0
  const listeners = new Set()
  const dicts = {
    chat: {
      en: { copy: 'Copy', extra: 'EN-Extra' },
      zh: { copy: '复制' },
    },
  }
  const boundByNs = new Map()
  // Real DSH LocaleRuntime.bind(ns) returns a STABLE function reference across locale switches!
  const localeService = {
    getSnapshot() { return { active: activeLocale, revision } },
    subscribe(fn) {
      subscribeCalls += 1
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
    bind(ns) {
      if (!boundByNs.has(ns)) {
        boundByNs.set(ns, key => dicts[ns]?.[activeLocale]?.[key] ?? key)
      }
      return boundByNs.get(ns)
    },
  }
  const bumpLocale = (nextLocale) => {
    activeLocale = nextLocale
    revision += 1
    for (const fn of Array.from(listeners)) fn()
  }
  const registerLateDict = (ns, locale, entries) => {
    dicts[ns][locale] = { ...dicts[ns][locale], ...entries }
    revision += 1
    for (const fn of Array.from(listeners)) fn()
  }

  const env = loadPluginSandbox({ withDelegate: true, localeService })
  const h = env.react.createElement
  // `apply(ctx)` calls `installLocale(localeService)` once; measure outlet subscriptions beyond that baseline.
  const baseSubscribes = subscribeCalls
  try {
    const seenTs = []
    let memoRecomputes = 0
    // Mirrors DSH DiffFenceLayer: `useMemo(() => ({ copy: t('copy'), extra: t('extra') }), [t])`
    env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'diff',
      id: 'dsh-diff-layer',
      locale: 'chat',
    }, function DiffLikeLayer({ t }) {
      seenTs.push(t)
      const labels = env.react.useMemo(() => {
        memoRecomputes += 1
        return { copy: t('copy'), extra: t('extra') }
      }, [t])
      return h('div', { 'data-copy': labels.copy, 'data-extra': labels.extra })
    })

    const md = '```diff\n+hello\n```'
    const r1 = env.renderNode(h(env.exports.MarkdownText, { text: md }))
    const r2 = env.renderNode(h(env.exports.MarkdownText, { text: md }))
    assert.equal(findAll(r1, n => n.props?.['data-copy'] === 'Copy').length, 1)
    assert.equal(findAll(r2, n => n.props?.['data-copy'] === 'Copy').length, 1)
    assert.equal(seenTs[0], seenTs[1], 't identity must remain stable within the same revision')
    assert.equal(memoRecomputes, 1, 'useMemo(..., [t]) must not churn when revision is unchanged')
    assert.equal(subscribeCalls - baseSubscribes, 1, 'locale subscribe must be called once with a stable subscribe function')

    // Switch locale -> revision advances -> NEW t wrapper -> useMemo recomputes!
    bumpLocale('zh')
    const r3 = env.renderNode(h(env.exports.MarkdownText, { text: md }))
    assert.notEqual(seenTs[2], seenTs[1], 't identity MUST change when locale revision advances')
    assert.equal(memoRecomputes, 2, 'useMemo(..., [t]) must recompute on locale switch')
    assert.equal(findAll(r3, n => n.props?.['data-copy'] === '复制' && n.props?.['data-extra'] === 'extra').length, 1)
    assert.equal(subscribeCalls - baseSubscribes, 1, 'locale subscribe must NOT churn across renders or locale switches')

    // Late dictionary registration -> revision advances -> NEW t wrapper -> useMemo picks up new copy!
    registerLateDict('chat', 'zh', { extra: '中文补充' })
    const r4 = env.renderNode(h(env.exports.MarkdownText, { text: md }))
    assert.notEqual(seenTs[3], seenTs[2], 't identity MUST change on late dictionary registration')
    assert.equal(memoRecomputes, 3)
    assert.equal(findAll(r4, n => n.props?.['data-extra'] === '中文补充').length, 1)
    assert.equal(subscribeCalls - baseSubscribes, 1)
  } finally {
    env.disposeAll()
  }
})

test('P1-3: bindObservableHook, bindKeyedObservableHook, and useStore share stable WeakMap subscribe, preserve this, support (key, member) and equal comparator', () => {
  const env = loadPluginSandbox({ withDelegate: true })
  const h = env.react.createElement
  try {
    // Method-based observable class that relies on `this` and counts subscribe calls.
    class CountingObservable {
      constructor(initial) {
        this._snap = initial
        this._listeners = new Set()
        this.subscribeCalls = 0
      }
      getSnapshot() { return this._snap }
      subscribe(fn) {
        this.subscribeCalls += 1
        this._listeners.add(fn)
        return () => { this._listeners.delete(fn) }
      }
      set(next) {
        this._snap = next
        for (const fn of Array.from(this._listeners)) fn()
      }
    }

    const hookSource = new CountingObservable({ count: 1, noise: 'a' })
    const keyedSources = new Map([
      ['item-1', new CountingObservable({ count: 10, noise: 'x' })],
      ['sess-1:read', new CountingObservable(true)],
      ['sess-1:write', new CountingObservable(false)],
    ])
    const storeInstance = new CountingObservable({ count: 100, noise: 's' })
    storeInstance.actions = {
      bumpNoise: () => storeInstance.set({ ...storeInstance.getSnapshot(), noise: `${storeInstance.getSnapshot().noise}!` }),
      bumpCount: () => storeInstance.set({ ...storeInstance.getSnapshot(), count: storeInstance.getSnapshot().count + 1 }),
    }
    const keyedResolverCalls = []
    const keyedResolver = (...args) => {
      keyedResolverCalls.push(args)
      return args.length === 2 ? keyedSources.get(`${args[0]}:${args[1]}`) : keyedSources.get(args[0])
    }

    const observed = { hookVals: [], keyedVals: [], storeVals: [], memberVals: [] }
    env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'obs-card',
      id: 'obs-layer',
      store: { create: () => storeInstance },
      inject: () => ({
        hooks: { status: hookSource },
        keyedHooks: { access: keyedResolver },
      }),
    }, ({ useStatus, useAccess, useStore }) => {
      const hv = useStatus(s => ({ c: s.count }), (a, b) => a.c === b.c)
      const kv = useAccess('item-1', s => ({ c: s.count }), (a, b) => a.c === b.c)
      const sv = useStore(s => ({ c: s.count }), (a, b) => a.c === b.c)
      const canRead = useAccess('sess-1', 'read')
      const canWrite = useAccess('sess-1', 'write')
      observed.hookVals.push(hv)
      observed.keyedVals.push(kv)
      observed.storeVals.push(sv)
      observed.memberVals.push([canRead, canWrite])
      return h('div', { 'data-obs': `${hv.c}:${kv.c}:${sv.c}:${canRead}:${canWrite}` })
    })

    const md = '```obs-card\n{}\n```'
    const t1 = env.renderNode(h(env.exports.MarkdownText, { text: md, sessionId: 'sess-1' }))
    assert.equal(findAll(t1, n => n.props?.['data-obs'] === '1:10:100:true:false').length, 1)
    assert.deepEqual(keyedResolverCalls.slice(0, 3), [['item-1'], ['sess-1', 'read'], ['sess-1', 'write']], 'keyedHook must pass (key, member) as 2 args for string 2nd arg and (key) as 1 arg otherwise')

    // Mutate ONLY unrelated `noise` fields -> `equal` comparator keeps exact `===` object identity across ALL 3 hooks!
    hookSource.set({ count: 1, noise: 'b' })
    keyedSources.get('item-1').set({ count: 10, noise: 'y' })
    storeInstance.actions.bumpNoise()
    env.renderNode(h(env.exports.MarkdownText, { text: md, sessionId: 'sess-1' }))
    assert.equal(observed.hookVals[1], observed.hookVals[0], 'hooks equal comparator must preserve selected object identity')
    assert.equal(observed.keyedVals[1], observed.keyedVals[0], 'keyedHooks equal comparator must preserve selected object identity')
    assert.equal(observed.storeVals[1], observed.storeVals[0], 'useStore equal comparator must preserve selected object identity')

    // Verify zero subscribe churn (subscribe called ONCE per source across multiple renders!).
    assert.equal(hookSource.subscribeCalls, 1, 'hooks subscribe must stay reference-stable (no .bind in render)')
    assert.equal(keyedSources.get('item-1').subscribeCalls, 1, 'keyedHooks subscribe must stay reference-stable')
    assert.equal(keyedSources.get('sess-1:read').subscribeCalls, 1, 'keyedHooks (key, member) subscribe must stay reference-stable')
    assert.equal(storeInstance.subscribeCalls, 1, 'useStore subscribe must stay reference-stable')

    // Mutate selected `count` fields -> new objects returned!
    hookSource.set({ count: 2, noise: 'b' })
    keyedSources.get('item-1').set({ count: 20, noise: 'y' })
    storeInstance.actions.bumpCount()
    const t3 = env.renderNode(h(env.exports.MarkdownText, { text: md, sessionId: 'sess-1' }))
    assert.equal(findAll(t3, n => n.props?.['data-obs'] === '2:20:101:true:false').length, 1)
    assert.notEqual(observed.hookVals[2], observed.hookVals[1])
    assert.notEqual(observed.keyedVals[2], observed.keyedVals[1])
    assert.notEqual(observed.storeVals[2], observed.storeVals[1])
    assert.equal(hookSource.subscribeCalls, 1)
    assert.equal(storeInstance.subscribeCalls, 1)
  } finally {
    env.disposeAll()
  }
})

test('P1-4: PluginFenceLayerBoundary mounts healthy entry immediately on same-id swap (HMR / priority fallback) and sessionId switch', () => {
  const env = loadPluginSandbox({ withDelegate: true, rawEntriesOfSlot: true })
  const h = env.react.createElement
  const origWarn = console.warn
  console.warn = () => {}
  try {
    // 1) Same-id replacement: crashed priority -10 winner removed -> healthy priority 0 fallback with SAME id mounts immediately!
    const offCrasher = env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'swap-card',
      id: 'same-id',
      priority: -10,
    }, () => { throw new Error('winner boom') })
    const offHealthy = env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'swap-card',
      id: 'same-id',
      priority: 0,
    }, ({ code }) => h('div', { 'data-healthy-fallback': code.trim() }, code.trim()))

    const md = '```swap-card\npayload\n```'
    const crashedTree = env.renderNode(h(env.exports.MarkdownText, { text: md, sessionId: 'sess-1' }))
    assert.equal(findAll(crashedTree, n => n.props?.['data-healthy-fallback']).length, 0)
    assert.equal(findAll(crashedTree, n => n.type === 'pre' && n.props['data-raw-code-block'] === '').length, 1)

    // Unregister crashed winner -> healthy fallback has IDENTICAL id/lang/code/meta/streaming/sessionId
    offCrasher()
    const recoveredTree = env.renderNode(h(env.exports.MarkdownText, { text: md, sessionId: 'sess-1' }))
    assert.equal(findAll(recoveredTree, n => n.props?.['data-healthy-fallback'] === 'payload').length, 1, 'boundary keyed by entry identity must mount healthy same-id fallback immediately')
    offHealthy()

    // 2) Session switch recovery: component throws only in sess-bad -> switching to sess-good with identical markdown recovers!
    env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'sess-card',
      id: 'sess-sensitive',
    }, ({ sessionId }) => {
      if (sessionId === 'sess-bad') throw new Error('broken session')
      return h('div', { 'data-sess-ok': sessionId }, sessionId)
    })

    const mdSess = '```sess-card\nsame-payload\n```'
    const badTree = env.renderNode(h(env.exports.MarkdownText, { text: mdSess, sessionId: 'sess-bad' }))
    assert.equal(findAll(badTree, n => n.props?.['data-sess-ok']).length, 0)
    assert.equal(findAll(badTree, n => n.type === 'pre' && n.props['data-raw-code-block'] === '').length, 1)

    const goodTree = env.renderNode(h(env.exports.MarkdownText, { text: mdSess, sessionId: 'sess-good' }))
    assert.equal(findAll(goodTree, n => n.props?.['data-sess-ok'] === 'sess-good').length, 1, 'boundary keyed by sessionId must recover immediately when session changes')
  } finally {
    console.warn = origWarn
    env.disposeAll()
  }
})

test('P1-5: overlapping installPluginFenceHost uses a live stack and never restores a disposed host', () => {
  const env = loadPluginSandbox({ withDelegate: true })
  const h = env.react.createElement
  try {
    // Dispose the sandbox's default apply() host first so we control hosts A and B cleanly.
    env.disposeAll()

    const slotsA = createDshSlotRegistry()
    const slotsB = createDshSlotRegistry()
    slotsA.register({ name: MARKDOWN_FENCE_SLOT, key: 'stack-card', id: 'a' }, () => h('div', { 'data-host': 'A' }))
    slotsB.register({ name: MARKDOWN_FENCE_SLOT, key: 'stack-card', id: 'b' }, () => h('div', { 'data-host': 'B' }))

    const md = '```stack-card\nhi\n```'

    // Out-of-order dispose: install A -> install B -> dispose A -> dispose B -> must be inactive (NOT dead A!)
    const offA = env.exports.installPluginFenceHost({ slots: slotsA })
    assert.equal(slotsA.listenerCount(MARKDOWN_FENCE_SLOT), 1)
    assert.equal(findAll(env.renderNode(h(env.exports.MarkdownText, { text: md })), n => n.props?.['data-host'] === 'A').length, 1)

    const offB = env.exports.installPluginFenceHost({ slots: slotsB })
    assert.equal(slotsA.listenerCount(MARKDOWN_FENCE_SLOT), 0, 'shadowed host A must unsubscribe from its slot registry')
    assert.equal(slotsB.listenerCount(MARKDOWN_FENCE_SLOT), 1)
    assert.equal(findAll(env.renderNode(h(env.exports.MarkdownText, { text: md })), n => n.props?.['data-host'] === 'B').length, 1)

    // Dispose A while B is on top: B stays active.
    offA()
    assert.equal(slotsB.listenerCount(MARKDOWN_FENCE_SLOT), 1)
    assert.equal(findAll(env.renderNode(h(env.exports.MarkdownText, { text: md })), n => n.props?.['data-host'] === 'B').length, 1)

    // Dispose B: must NOT resurrect dead A!
    offB()
    assert.equal(slotsA.listenerCount(MARKDOWN_FENCE_SLOT), 0)
    assert.equal(slotsB.listenerCount(MARKDOWN_FENCE_SLOT), 0)
    const afterBoth = env.renderNode(h(env.exports.MarkdownText, { text: md }))
    assert.equal(findAll(afterBoth, n => n.props?.['data-host']).length, 0, 'dead host A must never be restored')
    assert.equal(findAll(afterBoth, n => n.type === 'pre' && n.props['data-raw-code-block'] === '').length, 1)

    // LIFO dispose: install A2 -> install B2 -> dispose B2 -> cleanly restores live A2 and re-subscribes!
    const offA2 = env.exports.installPluginFenceHost({ slots: slotsA })
    const offB2 = env.exports.installPluginFenceHost({ slots: slotsB })
    assert.equal(slotsA.listenerCount(MARKDOWN_FENCE_SLOT), 0)
    offB2()
    assert.equal(slotsA.listenerCount(MARKDOWN_FENCE_SLOT), 1, 'restored host A2 must re-subscribe to slotsA')
    assert.equal(findAll(env.renderNode(h(env.exports.MarkdownText, { text: md })), n => n.props?.['data-host'] === 'A').length, 1)
    offA2()
    assert.equal(slotsA.listenerCount(MARKDOWN_FENCE_SLOT), 0)
  } finally {
    env.disposeAll()
  }
})

test('P1-6: Tier 1 supplies safe default codeLabels when omitted and passes plain FenceCodeBlock (not FenceMathBlock) to math HOC layers & crash fallbacks', () => {
  const env = loadPluginSandbox({ withDelegate: true })
  const h = env.react.createElement
  const origWarn = console.warn
  console.warn = () => {}
  try {
    // 1) Missing `props.labels` must NOT throw TypeError inside strict FenceCodeBlock.
    const noLabelsTree = env.renderNode(h(env.exports.MarkdownText, { text: '```js\nconst a = 1\n```' }))
    const codeBlocks = findAll(noLabelsTree, n => n.type === 'pre' && n.props['data-raw-code-block'] === '')
    assert.equal(codeBlocks.length, 1)
    assert.equal(codeBlocks[0].props['data-copy-label'], 'Copy')
    assert.equal(codeBlocks[0].props['data-copied-label'], 'Copied')
    assert.equal(codeBlocks[0].props['data-diff'], 'false')

    // 2) Settled math with NO matching layer -> renders FenceMathBlock.
    const mathMd = '```math\nE = mc^2\n```'
    const unmatchedMathTree = env.renderNode(h(env.exports.MarkdownText, { text: mathMd, streaming: false }))
    assert.equal(findAll(unmatchedMathTree, n => n.props?.['data-dsh-math-block'] === '').length, 1, 'unmatched settled math renders FenceMathBlock')
    assert.equal(findAll(unmatchedMathTree, n => n.type === 'pre' && n.props['data-raw-code-block'] === '').length, 0)

    // 3) Settled math WITH a registered HOC layer -> HOC `children` MUST be plain FenceCodeBlock (matching DSH ChatView.tsx:114-119).
    const offPassthrough = env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'math',
      id: 'math-inspector',
    }, ({ children }) => h('div', { 'data-math-wrapper': '1' }, children))

    const wrappedMathTree = env.renderNode(h(env.exports.MarkdownText, { text: mathMd, streaming: false }))
    assert.equal(findAll(wrappedMathTree, n => n.props?.['data-math-wrapper'] === '1').length, 1)
    assert.equal(findAll(wrappedMathTree, n => n.type === 'pre' && n.props['data-raw-code-block'] === '' && n.props['data-diff'] === 'false').length, 1, 'math HOC layer must receive plain FenceCodeBlock as children')
    assert.equal(findAll(wrappedMathTree, n => n.props?.['data-dsh-math-block'] === '').length, 0, 'math HOC layer children must NOT be FenceMathBlock')
    offPassthrough()

    // 4) Crashing math HOC layer -> ErrorBoundary fallback MUST be plain FenceCodeBlock (NOT FenceMathBlock!).
    env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'math',
      id: 'math-crasher',
    }, () => { throw new Error('katex exploded') })

    const crashedMathTree = env.renderNode(h(env.exports.MarkdownText, { text: mathMd, streaming: false }))
    assert.equal(findAll(crashedMathTree, n => n.type === 'pre' && n.props['data-raw-code-block'] === '').length, 1, 'crashing math layer falls back to plain FenceCodeBlock')
    assert.equal(findAll(crashedMathTree, n => n.props?.['data-dsh-math-block'] === '').length, 0)
  } finally {
    console.warn = origWarn
    env.disposeAll()
  }
})

test('P1-7: exposes session/global standard props safely from host ctx and follows DSH prop merge precedence', () => {
  const mkSource = (snap) => ({ getSnapshot: () => snap, subscribe: () => () => {} })
  const sessionSnap = { running: true, title: 'Sprint Plan' }
  const sessionsListSnap = { byId: { 'sess-std': { id: 'sess-std', cwd: '/repo' } } }
  const chatSnap = { order: ['n1', 'n2'] }
  const workspacesSnap = { items: [{ workspaceId: 'ws-1' }] }
  const statusSnap = new Map([['sess-std', { running: true, completionUnread: false }]])
  const projections = {
    faceOf: key => (key === 'inbox' ? mkSource({ pending: 3 }) : undefined),
  }
  const sessionObservable = { ...mkSource(sessionSnap), projections }
  const sessionBinding = { sessionId: 'sess-std', session: sessionObservable }
  const bindingSourceCalls = []
  const inputActions = { submit: () => 'submitted' }
  const uiSessionBindingSource = mkSource({
    props: { inputActions },
    hooks: { input: mkSource({ draft: 'hello draft' }) },
    keyedHooks: { customBinding: key => mkSource(`bound:${key}`) },
  })
  const remoteAccess = {
    source: (kind, id, action) => mkSource(`${kind}:${id}:${action}`),
  }

  const env = loadPluginSandbox({
    withDelegate: true,
    localeMap: { kitns: { hi: 'Hello' } },
    ctxOverrides: {
      sessions: {
        list: mkSource(sessionsListSnap),
        open() {},
        refresh: async () => {},
        refreshProjections() {},
        binding: id => (id === 'sess-std' ? sessionBinding : undefined),
        retainInfo: id => mkSource({ retainedBy: { mainView: id === 'sess-std' ? 1 : 0 } }),
      },
      uiConversation: {
        scroll: { toBottom() {} },
        binding: () => ({
          snapshot: mkSource({ view: 'chat' }),
          target: name => (name === 'chat' ? mkSource(chatSnap) : undefined),
        }),
      },
      uiSession: {
        active: mkSource('sess-std'),
        sessionStatus: mkSource(statusSnap),
        bindingSource(ref) {
          bindingSourceCalls.push(ref)
          assert.equal(ref.sessionId, 'sess-std')
          assert.equal(ref.binding, sessionBinding)
          return uiSessionBindingSource
        },
      },
      workspaces: {
        list: mkSource(workspacesSnap),
      },
      remoteAccess,
    },
  })
  const h = env.react.createElement
  try {
    // 1) Standard props kit receives all session & global hooks from ctx + uiSession.bindingSource.
    let capturedStd = null
    env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'std-card',
      id: 'std-reader',
    }, (props) => {
      capturedStd = {
        sessionId: props.sessionId,
        running: props.useSession(s => s.running),
        cwd: props.useSessions(s => s.byId['sess-std'].cwd),
        chatOrderLen: props.useChat(s => s.order.length),
        inboxPending: props.useProjection('inbox', v => v.pending),
        wsId: props.useWorkspaces(s => s.items[0].workspaceId),
        statusRunning: props.useSessionStatus(m => m.get('sess-std')?.running),
        retainMain: props.useSessionRetainInfo(r => r.retainedBy.mainView),
        accessEdit: props.useAccess('edit'),
        sessionAccessRead: props.useSessionAccess('sess-std', 'read'),
        inputDraft: props.useInput(s => s.draft),
        inputSubmit: props.inputActions.submit(),
        customBindingVal: props.useCustomBinding('alpha'),
        hasUseContextMenu: typeof props.useContextMenu === 'function',
      }
      return h('div', { 'data-std-ok': '1' })
    })

    const stdTree = env.renderNode(h(env.exports.MarkdownText, { text: '```std-card\n{}\n```', sessionId: 'sess-std' }))
    assert.equal(findAll(stdTree, n => n.props?.['data-std-ok'] === '1').length, 1)
    assert.equal(bindingSourceCalls.length, 1, 'uiSession.bindingSource must be queried for active session binding')
    assert.deepEqual(capturedStd, {
      sessionId: 'sess-std',
      running: true,
      cwd: '/repo',
      chatOrderLen: 2,
      inboxPending: 3,
      wsId: 'ws-1',
      statusRunning: true,
      retainMain: 1,
      accessEdit: 'session:sess-std:edit',
      sessionAccessRead: 'session:sess-std:read',
      inputDraft: 'hello draft',
      inputSubmit: 'submitted',
      customBindingVal: 'bound:alpha',
      hasUseContextMenu: true,
    })

    // 2) Exact DSH prop merge precedence: standardProps < storeProps < localeProps < injectProps < ownerProps, children last.
    const customActions = { custom: () => 'from-inject' }
    const customT = () => 'from-inject-t'
    const customUseSessions = () => 'from-inject-sessions'
    let mergeResult = null
    env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'merge-card',
      id: 'merge-check',
      locale: 'kitns',
      store: { create: () => ({ ...mkSource({ v: 1 }), actions: { fromStore: true } }) },
      inject: () => ({
        useSessions: customUseSessions,
        actions: customActions,
        t: customT,
        // Owner props MUST still override inject!
        lang: 'hijacked-lang',
        code: 'hijacked-code',
        sessionId: 'hijacked-session',
        children: 'hijacked-children',
      }),
    }, (props) => {
      mergeResult = {
        useSessions: props.useSessions,
        actions: props.actions,
        t: props.t,
        lang: props.lang,
        code: props.code,
        sessionId: props.sessionId,
        hasElementChildren: typeof props.children === 'object' && props.children !== null,
      }
      return h('div', { 'data-merge-ok': '1' })
    })

    env.renderNode(h(env.exports.MarkdownText, { text: '```merge-card\nreal-code\n```', sessionId: 'sess-std' }))
    assert.equal(mergeResult.useSessions, customUseSessions, 'inject must override standardProps')
    assert.equal(mergeResult.actions, customActions, 'inject must override storeProps')
    assert.equal(mergeResult.t, customT, 'inject must override localeProps')
    assert.equal(mergeResult.lang, 'merge-card', 'owner lang must override inject')
    assert.equal(mergeResult.code, 'real-code', 'owner code must override inject')
    assert.equal(mergeResult.sessionId, 'sess-std', 'owner sessionId must override inject')
    assert.equal(mergeResult.hasElementChildren, true, 'HOC children must override inject')
  } finally {
    env.disposeAll()
  }
})

test('P2: tapTools syncs host ancestors and excludes [data-bt-slot="conversation.chat.markdown.fence"], ThinkingRow/EarlierUser/ReadingBody forward sessionId, and injectCache is bounded + cleared on dispose', () => {
  const env = loadPluginSandbox({
    withDelegate: true,
    matchMedia: query => ({ matches: query === '(hover: none)', addEventListener() {}, removeEventListener() {} }),
  })
  const h = env.react.createElement
  try {
    // 1) P2-1: Bubble tapTools mirrors Tier 0 native DSH [data-slot="conversation.chat.markdown.fence"]
    //    via syncHostAncestors -> [data-bt-slot="conversation.chat.markdown.fence"] without referencing
    //    DSH-private data-slot selectors in desktop-loaded cells.js.
    const bubbleProps = {
      texts: ['Hello touch world'],
      roster: sampleRoster,
      selfId: 'chief',
      actions: { noteLive() {} },
      sessionId: 'sess-touch',
      useUi: () => null,
    }
    const bubbleTree = env.renderNode(h(env.exports.Bubbles, bubbleProps))
    const msgRow = findAll(bubbleTree, n => n.type === 'div' && n.props?.className === 'bt-msg')[0]
    assert.ok(msgRow && typeof msgRow.props.onClick === 'function')

    const unregisterSync = env.exports.registerHostNodeSync(env.exports.syncDshAncestors)
    try {
      const slotAttrs = new Map([['data-slot', MARKDOWN_FENCE_SLOT]])
      const slotHost = Object.assign(new env.Element(), {
        nodeType: 1,
        parentElement: null,
        hasAttribute: name => slotAttrs.has(name),
        getAttribute: name => (slotAttrs.has(name) ? slotAttrs.get(name) : null),
        setAttribute: (name, value) => { slotAttrs.set(name, String(value)) },
        removeAttribute: name => { slotAttrs.delete(name) },
        matches: () => false,
        querySelector: () => null,
      })
      let checkedSelector = ''
      const slotTarget = Object.assign(new env.Element(), {
        nodeType: 1,
        parentElement: slotHost,
        hasAttribute: () => false,
        getAttribute: () => null,
        setAttribute() {},
        removeAttribute() {},
        matches: () => false,
        querySelector: () => null,
        closest(sel) {
          checkedSelector = sel
          return sel.includes('[data-bt-slot="conversation.chat.markdown.fence"]')
            && slotAttrs.get('data-bt-slot') === MARKDOWN_FENCE_SLOT
            ? slotHost
            : null
        },
      })
      msgRow.props.onClick({ target: slotTarget })
      assert.equal(slotAttrs.get('data-bt-slot'), MARKDOWN_FENCE_SLOT, 'syncHostAncestors must mirror data-slot to data-bt-slot before closest()')
      assert.match(checkedSelector, /\[data-bt-slot="conversation\.chat\.markdown\.fence"\]/)
      assert.doesNotMatch(checkedSelector, /\[data-slot=/)
      const afterSlotTap = env.renderNode(h(env.exports.Bubbles, bubbleProps))
      const toolsAfterSlotTap = findAll(afterSlotTap, n => n.type === 'div' && n.props?.className === 'bt-tools')[0]
      assert.equal(toolsAfterSlotTap.props['data-open'], undefined, 'tapping inside Tier 0 DSH fence slot must NOT open message tools')
    } finally {
      unregisterSync()
    }

    const proseTarget = Object.assign(new env.Element(), { closest: () => null })
    msgRow.props.onClick({ target: proseTarget })
    const afterProseTap = env.renderNode(h(env.exports.Bubbles, bubbleProps))
    const toolsAfterProseTap = findAll(afterProseTap, n => n.type === 'div' && n.props?.className === 'bt-tools')[0]
    assert.equal(toolsAfterProseTap.props['data-open'], true, 'tapping plain prose still opens message tools')

    // 2) P2-2: ThinkingRow, EarlierUser, and ReadingBody forward sessionId to fence layers and inject(sessionId).
    const seenSessions = []
    env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'sess-probe',
      id: 'probe',
      inject: sid => ({ injectedSid: sid }),
    }, ({ sessionId, injectedSid }) => {
      seenSessions.push({ sessionId, injectedSid })
      return h('div', { 'data-probe-sid': `${sessionId}:${injectedSid}` })
    })

    const fenceMd = '```sess-probe\nok\n```'

    // ThinkingRow: open disclosure so MarkdownText renders
    const closedThink = env.renderNode(h(env.exports.ThinkingRow, { text: fenceMd, viewKey: 'think-sid', sessionId: 'sess-think' }))
    closedThink.props.onToggle({ currentTarget: { open: true } })
    const openThink = env.renderNode(h(env.exports.ThinkingRow, { text: fenceMd, viewKey: 'think-sid', sessionId: 'sess-think' }))
    assert.equal(findAll(openThink, n => n.props?.['data-probe-sid'] === 'sess-think:sess-think').length, 1, 'ThinkingRow must forward sessionId')

    // EarlierUser (via ChatRows)
    const earlierTree = env.renderNode(h(env.exports.ChatRows, {
      items: [{ kind: 'user', seq: 1, turn: 1, text: fenceMd }],
      sessionId: 'sess-earlier',
      roster: sampleRoster,
      actions: { openSession() {} },
    }))
    assert.equal(findAll(earlierTree, n => n.props?.['data-probe-sid'] === 'sess-earlier:sess-earlier').length, 1, 'EarlierUser must forward sessionId')

    // ReadingBody (via ReaderView with primed workspace file session)
    const readerTab = { key: 'tab-1', sessionId: 'sess-reader', displayPath: 'notes.md', path: '/repo/notes.md' }
    const readySnap = { status: 'ready', text: fenceMd, revision: 'r1', base: fenceMd, baseRevision: 'r1', reviewed: false, error: null, truncated: false, updatedAt: 1 }
    env.exports.rememberSession(env.exports.sessionKey(readerTab), {
      getSnapshot: () => readySnap,
      subscribe: () => () => {},
      poll: async () => readySnap,
      delay: () => 2000,
      markReviewed() {},
    })
    const readerTree = env.renderNode(h(env.exports.ReaderView, {
      tab: readerTab,
      mode: 'preview',
      onMode() {},
      visible: true,
      actions: {},
      openFile() {},
    }))
    assert.equal(findAll(readerTree, n => n.props?.['data-probe-sid'] === 'sess-reader:sess-reader').length, 1, 'ReadingBody must forward sessionId')

    // 3) P2-4: injectResultCache is bounded (LRU cap 128) AND cleared on host dispose.
    let injectInvocations = 0
    const invokedFor = []
    env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'lru-card',
      id: 'lru-inject',
      inject(sid) {
        injectInvocations += 1
        invokedFor.push(sid)
        return { sid }
      },
    }, ({ sid }) => h('div', { 'data-lru': sid }))

    const lruMd = '```lru-card\nx\n```'
    for (let i = 0; i < 135; i += 1) {
      env.renderNode(h(env.exports.MarkdownText, { text: lruMd, sessionId: `lru-s-${i}` }))
    }
    assert.equal(injectInvocations, 135)
    // Recent session (`lru-s-134`) is still cached -> no new invocation.
    env.renderNode(h(env.exports.MarkdownText, { text: lruMd, sessionId: 'lru-s-134' }))
    assert.equal(injectInvocations, 135, 'hot session stays cached in bounded injectCache')
    // Oldest evicted session (`lru-s-0`) was evicted by the 128-entry LRU bound -> recomputes!
    env.renderNode(h(env.exports.MarkdownText, { text: lruMd, sessionId: 'lru-s-0' }))
    assert.equal(injectInvocations, 136, 'oldest session must be evicted so injectCache stays bounded')

    // Disposing host clears injectCache completely -> re-installing host invokes inject again even for hot session!
    env.disposeAll()
    const offFresh = env.exports.installPluginFenceHost({ slots: env.slots })
    try {
      env.renderNode(h(env.exports.MarkdownText, { text: lruMd, sessionId: 'lru-s-134' }))
      assert.equal(injectInvocations, 137, 'host dispose must clear injectCache')
    } finally {
      offFresh()
    }
  } finally {
    env.disposeAll()
  }
})

// ---------------------------------------------------------------------------
// R2 Dual-Review Falsifiable Tests (P1 & P2-1 .. P2-6)
// ---------------------------------------------------------------------------

function makeRemoteAccessController(initialGrants = {}) {
  const grants = new Map(Object.entries(initialGrants))
  const watchers = new Map() // action -> Set<{ cb, disposeEffect }>
  let whenAccessCalls = 0
  let activeWatcherCount = 0

  const setGrant = (action, allowed) => {
    const prev = Boolean(grants.get(action))
    const next = Boolean(allowed)
    grants.set(action, next)
    if (prev === next) return
    for (const rec of Array.from(watchers.get(action) ?? [])) {
      if (next) {
        rec.disposeEffect = rec.cb()
      } else {
        const d = rec.disposeEffect
        rec.disposeEffect = undefined
        d?.()
      }
    }
  }

  const service = {
    source(kind, id, action) {
      return {
        getSnapshot: () => `${kind}:${id}:${action}`,
        subscribe: () => () => {},
      }
    },
    whenAccess(action, cb) {
      whenAccessCalls += 1
      activeWatcherCount += 1
      if (!watchers.has(action)) watchers.set(action, new Set())
      const rec = { cb, disposeEffect: undefined }
      watchers.get(action).add(rec)
      if (grants.get(action) === true) {
        rec.disposeEffect = cb()
      }
      let stopped = false
      return () => {
        if (stopped) return
        stopped = true
        activeWatcherCount -= 1
        watchers.get(action)?.delete(rec)
        const d = rec.disposeEffect
        rec.disposeEffect = undefined
        d?.()
      }
    },
  }

  return {
    service,
    setGrant,
    get whenAccessCalls() { return whenAccessCalls },
    get activeWatcherCount() { return activeWatcherCount },
  }
}

test('R2-P1: exposes GlobalStandardProps useRemoteAccess (live whenAccess tracking + cleanup) and useContextMenu (trigger bindings + fallback)', () => {
  const remoteCtrl = makeRemoteAccessController({ 'workspace/create': true, 'session/delete': false })
  const openCalls = []
  const contextMenus = {
    open(target, point) {
      assert.equal(this, contextMenus, 'contextMenus.open must preserve this binding')
      openCalls.push({ target, point })
    },
  }

  const env = loadPluginSandbox({
    withDelegate: true,
    ctxOverrides: {
      remoteAccess: remoteCtrl.service,
      contextMenus,
    },
  })
  const h = env.react.createElement
  try {
    const snapshots = []
    const menuHooks = []
    const menuBindings = []
    env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'global-props',
      id: 'global-props-layer',
    }, (props) => {
      assert.equal(typeof props.useRemoteAccess, 'function', 'useRemoteAccess must be provided')
      assert.equal(typeof props.useContextMenu, 'function', 'useContextMenu must be provided')
      const canCreate = props.useRemoteAccess('workspace/create')
      const canDelete = props.useRemoteAccess('session/delete')
      const bindings = props.useContextMenu()
      menuHooks.push(props.useContextMenu)
      menuBindings.push(bindings)
      snapshots.push({ canCreate, canDelete })
      return h('div', { 'data-global-props': `${canCreate}:${canDelete}` })
    })

    const md = '```global-props\n{}\n```'
    const t1 = env.renderNode(h(env.exports.MarkdownText, { text: md, sessionId: 'sess-g1' }))
    assert.equal(findAll(t1, n => n.props?.['data-global-props'] === 'true:false').length, 1)
    assert.equal(remoteCtrl.whenAccessCalls, 2)
    assert.equal(remoteCtrl.activeWatcherCount, 2)

    // Flip both authorizations -> reactive subscribers wake up and re-render reflects new grants.
    const beforeNotify = env.getNotificationCount()
    remoteCtrl.setGrant('workspace/create', false)
    remoteCtrl.setGrant('session/delete', true)
    assert.ok(env.getNotificationCount() > beforeNotify, 'authorization flips must notify useSyncExternalStore subscribers')

    const t2 = env.renderNode(h(env.exports.MarkdownText, { text: md, sessionId: 'sess-g1' }))
    assert.equal(findAll(t2, n => n.props?.['data-global-props'] === 'false:true').length, 1)
    assert.equal(remoteCtrl.whenAccessCalls, 2, 'whenAccess must stay cached per action with zero churn')

    // Re-grant workspace/create -> flips back to true.
    remoteCtrl.setGrant('workspace/create', true)
    const t3 = env.renderNode(h(env.exports.MarkdownText, { text: md, sessionId: 'sess-g1' }))
    assert.equal(findAll(t3, n => n.props?.['data-global-props'] === 'true:true').length, 1)

    assert.equal(snapshots.length, 3)
    assert.equal(snapshots[0].canCreate, true)
    assert.equal(snapshots[0].canDelete, false)
    assert.equal(snapshots[1].canCreate, false)
    assert.equal(snapshots[1].canDelete, true)
    assert.equal(snapshots[2].canCreate, true)
    assert.equal(snapshots[2].canDelete, true)

    // useContextMenu stability + trigger binding contract (matching dsh-client-ui-context-menu/trigger.ts).
    assert.equal(menuHooks[0], menuHooks[1], 'useContextMenu hook identity must be stable across renders')
    assert.equal(menuBindings[0], menuBindings[1], 'useContextMenu() bindings object identity must be stable')
    const { getTriggerProps } = menuBindings[0]
    assert.equal(typeof getTriggerProps, 'function')

    const passthrough = { tabIndex: -1 }
    assert.equal(getTriggerProps(undefined, passthrough), passthrough, 'undefined target returns existing handlers untouched')

    const target = { kind: 'url', value: { sessionId: 'sess-g1', url: 'https://example.com' } }
    let existingCalled = 0
    let focusedOpts = null
    let prevented = false
    let stopped = false
    const triggerProps = getTriggerProps(target, {
      onContextMenu() { existingCalled += 1 },
    })
    assert.equal(triggerProps.tabIndex, 0)
    triggerProps.onContextMenu({
      clientX: 120,
      clientY: 240,
      defaultPrevented: false,
      preventDefault() { prevented = true },
      stopPropagation() { stopped = true },
      currentTarget: {
        focus(opts) { focusedOpts = opts },
        getBoundingClientRect: () => ({ left: 10, bottom: 20 }),
      },
    })
    assert.equal(existingCalled, 1)
    assert.equal(prevented, true)
    assert.equal(stopped, true)
    assert.equal(focusedOpts?.preventScroll, true)
    assert.equal(openCalls.length, 1)
    assert.equal(openCalls[0].target, target)
    assert.equal(openCalls[0].point.x, 120)
    assert.equal(openCalls[0].point.y, 240)

    // Existing handler calling preventDefault() suppresses contextMenus.open.
    const canceledProps = getTriggerProps(target, {
      onContextMenu(e) { e.defaultPrevented = true },
    })
    canceledProps.onContextMenu({
      clientX: 50,
      clientY: 60,
      defaultPrevented: false,
      preventDefault() {},
      stopPropagation() {},
      currentTarget: { focus() {}, getBoundingClientRect: () => ({ left: 0, bottom: 0 }) },
    })
    assert.equal(openCalls.length, 1, 'preventDefault in existing handler must cancel menu open')

    // Keyboard Shift+F10 with deferred target factory uses trigger bounding rect bottom-left.
    const lazyTarget = { kind: 'file', value: { sessionId: 'sess-g1', path: '/a.md' } }
    const keyProps = getTriggerProps(() => lazyTarget)
    keyProps.onKeyDown({
      key: 'F10',
      shiftKey: true,
      repeat: false,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      defaultPrevented: false,
      nativeEvent: { isComposing: false },
      preventDefault() {},
      stopPropagation() {},
      currentTarget: { focus() {}, getBoundingClientRect: () => ({ left: 32, bottom: 88 }) },
    })
    assert.equal(openCalls.length, 2)
    assert.equal(openCalls[1].target, lazyTarget)
    assert.equal(openCalls[1].point.x, 32)
    assert.equal(openCalls[1].point.y, 88)

    // Host dispose tears down all whenAccess watchers and deactivates retained contextMenu handlers.
    env.disposeAll()
    assert.equal(remoteCtrl.activeWatcherCount, 0, 'host dispose must stop all whenAccess watchers')
    triggerProps.onContextMenu({
      clientX: 1,
      clientY: 2,
      defaultPrevented: false,
      preventDefault() {},
      stopPropagation() {},
      currentTarget: { focus() {}, getBoundingClientRect: () => ({ left: 0, bottom: 0 }) },
    })
    assert.equal(openCalls.length, 2, 'disposed host must not invoke contextMenus.open')
  } finally {
    env.disposeAll()
  }

  // Fallback when contextMenus service is absent from ctx: safe no-op getTriggerProps.
  const noMenuEnv = loadPluginSandbox({ withDelegate: true })
  try {
    let fallbackBindings = null
    noMenuEnv.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'nomenu-card',
      id: 'nomenu-layer',
    }, ({ useContextMenu }) => {
      fallbackBindings = useContextMenu()
      return noMenuEnv.react.createElement('div', { 'data-nomenu-ok': '1' })
    })
    const tree = noMenuEnv.renderNode(noMenuEnv.react.createElement(noMenuEnv.exports.MarkdownText, { text: '```nomenu-card\n{}\n```' }))
    assert.equal(findAll(tree, n => n.props?.['data-nomenu-ok'] === '1').length, 1)
    const handlers = { tabIndex: 2 }
    assert.equal(fallbackBindings.getTriggerProps({ kind: 'url', value: { url: 'https://x' } }, handlers), handlers)
  } finally {
    noMenuEnv.disposeAll()
  }
})

test('R2-P2-1: Cordis traceable Proxy returning fresh wrapper per ctx.get() preserves hook & resolver identity and this binding', () => {
  const CORDIS_ORIGINAL = Symbol.for('cordis.original')
  const wrapCordisProxy = (target, createdProxies) => {
    const proxy = new Proxy(target, {
      get(t, prop, receiver) {
        if (prop === CORDIS_ORIGINAL) return t
        const val = Reflect.get(t, prop, receiver)
        if (typeof val === 'function') {
          return function proxyBoundMethod(...args) {
            assert.equal(this, proxy, `method ${String(prop)} must be invoked on the Cordis proxy receiver`)
            return val.apply(proxy, args)
          }
        }
        return val
      },
    })
    createdProxies.add(proxy)
    return proxy
  }

  const remoteCtrl = makeRemoteAccessController({ 'global/op': true })
  const sourceCache = new Map()
  let sourceSubscribeCalls = 0
  const stableSource = (key) => {
    if (!sourceCache.has(key)) {
      sourceCache.set(key, {
        getSnapshot: () => key,
        subscribe() {
          sourceSubscribeCalls += 1
          return () => {}
        },
      })
    }
    return sourceCache.get(key)
  }
  const rawRemoteAccess = {
    source(kind, id, action) { return stableSource(`${kind}:${id}:${action}`) },
    whenAccess(action, cb) { return remoteCtrl.service.whenAccess(action, cb) },
  }
  const rawResources = {
    source(addr) { return stableSource(`res:${addr}`) },
  }
  const rawContextMenus = {
    openCalls: [],
    open(target, point) { this.openCalls.push({ target, point }) },
  }
  const sessionsList = { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} }
  const rawSessions = {
    list: sessionsList,
    open() {},
    refresh: async () => {},
    refreshProjections() {},
    binding: () => undefined,
    retainInfo(id) { return stableSource(`retain:${id}`) },
  }

  const remoteProxies = new Set()
  const sessionProxies = new Set()
  const resourceProxies = new Set()
  const menuProxies = new Set()

  const env = loadPluginSandbox({
    withDelegate: true,
    ctxGetters: {
      remoteAccess: () => wrapCordisProxy(rawRemoteAccess, remoteProxies),
      sessions: () => wrapCordisProxy(rawSessions, sessionProxies),
      resources: () => wrapCordisProxy(rawResources, resourceProxies),
      contextMenus: () => wrapCordisProxy(rawContextMenus, menuProxies),
    },
  })
  const h = env.react.createElement
  try {
    const seen = []
    env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'proxy-card',
      id: 'proxy-layer',
    }, (props) => {
      seen.push({
        useRemoteAccess: props.useRemoteAccess,
        useSessionAccess: props.useSessionAccess,
        useWorkspaceAccess: props.useWorkspaceAccess,
        useAccess: props.useAccess,
        useSessionRetainInfo: props.useSessionRetainInfo,
        useResource: props.useResource,
        useContextMenu: props.useContextMenu,
        globalVal: props.useRemoteAccess('global/op'),
        sessAccessVal: props.useSessionAccess('sess-p', 'read'),
        wsAccessVal: props.useWorkspaceAccess('ws-p', 'write'),
        accessVal: props.useAccess('run'),
        retainVal: props.useSessionRetainInfo('sess-p'),
        resVal: props.useResource('res://item'),
      })
      return h('div', { 'data-proxy-ok': '1' })
    })

    const md = '```proxy-card\n{}\n```'
    env.renderNode(h(env.exports.MarkdownText, { text: md, sessionId: 'sess-p' }))
    env.renderNode(h(env.exports.MarkdownText, { text: md, sessionId: 'sess-p' }))
    env.renderNode(h(env.exports.MarkdownText, { text: md, sessionId: 'sess-p' }))

    assert.ok(remoteProxies.size >= 3, 'ctx.get("remoteAccess") returned a fresh Cordis proxy per call')
    assert.equal(seen.length, 3)
    for (const key of [
      'useRemoteAccess',
      'useSessionAccess',
      'useWorkspaceAccess',
      'useAccess',
      'useSessionRetainInfo',
      'useResource',
      'useContextMenu',
    ]) {
      assert.equal(seen[1][key], seen[0][key], `${key} must stay identity-stable across fresh Cordis proxies`)
      assert.equal(seen[2][key], seen[0][key], `${key} must stay identity-stable on 3rd render`)
    }
    assert.equal(seen[0].globalVal, true)
    assert.equal(seen[0].sessAccessVal, 'session:sess-p:read')
    assert.equal(seen[0].wsAccessVal, 'workspace:ws-p:write')
    assert.equal(seen[0].accessVal, 'session:sess-p:run')
    assert.equal(seen[0].retainVal, 'retain:sess-p')
    assert.equal(seen[0].resVal, 'res:res://item')
    assert.equal(remoteCtrl.whenAccessCalls, 1, 'whenAccess must be called once across repeated renders')
    assert.equal(sourceSubscribeCalls, 5, 'each of the 5 keyed sources must subscribe exactly once')

    // Triggering contextMenu through the Cordis proxy must pass active() even when ctx.get('contextMenus')
    // returns a fresh Proxy on every call, and invoke contextMenus.open with the proxy receiver.
    const menuTarget = { kind: 'url', value: { sessionId: 'sess-p', url: 'https://proxy.example' } }
    const triggerProps = seen[0].useContextMenu().getTriggerProps(menuTarget)
    triggerProps.onContextMenu({
      clientX: 40,
      clientY: 80,
      defaultPrevented: false,
      preventDefault() {},
      stopPropagation() {},
      currentTarget: { focus() {}, getBoundingClientRect: () => ({ left: 0, bottom: 0 }) },
    })
    assert.equal(rawContextMenus.openCalls.length, 1, 'active() must recognize fresh Cordis proxy via serviceIdentity')
    assert.equal(rawContextMenus.openCalls[0].target, menuTarget)
    assert.ok(menuProxies.size >= 4, 'ctx.get("contextMenus") returned fresh Cordis proxies across renders and active() check')
  } finally {
    env.disposeAll()
  }
})

test('R2-P2-2: useAbsentObservable and useAbsentKeyedObservable return undefined without invoking selector(undefined)', () => {
  const env = loadPluginSandbox({ withDelegate: true })
  const h = env.react.createElement
  try {
    let selectorCalls = 0
    let observedOpt = 'sentinel'
    let observedKeyed = 'sentinel'
    env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'absent-card',
      id: 'absent-layer',
      inject: () => ({
        hooks: { opt: undefined },
        keyedHooks: { optKeyed: undefined },
      }),
    }, ({ useOpt, useOptKeyed }) => {
      observedOpt = useOpt((s) => {
        selectorCalls += 1
        return s.running
      })
      observedKeyed = useOptKeyed('any-key', (s) => {
        selectorCalls += 1
        return s.running
      })
      return h('div', { 'data-absent-ok': `${String(observedOpt)}:${String(observedKeyed)}` })
    })

    const tree = env.renderNode(h(env.exports.MarkdownText, { text: '```absent-card\n{}\n```' }))
    assert.equal(findAll(tree, n => n.props?.['data-absent-ok'] === 'undefined:undefined').length, 1, 'component must render cleanly without crashing into fallback')
    assert.equal(observedOpt, undefined)
    assert.equal(observedKeyed, undefined)
    assert.equal(selectorCalls, 0, 'selector must never be invoked on an absent observable hook')
  } finally {
    env.disposeAll()
  }
})

test('R2-P2-4: resolveInjectProps validates cached.actions === actions after storeInstances LRU eviction', () => {
  const env = loadPluginSandbox({ withDelegate: true })
  const h = env.react.createElement
  try {
    const sharedHandle = makeStoreHandle(0)
    const injectLog = []
    let lastCardA = null

    env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'evict-a',
      id: 'evict-a-layer',
      store: sharedHandle,
      inject: (sid, actions) => {
        injectLog.push({ sid, actions })
        return {
          capturedActions: actions,
          bumpViaInject: () => actions.inc(1),
        }
      },
    }, ({ useStore, actions, capturedActions, bumpViaInject }) => {
      const count = useStore(s => s.count)
      lastCardA = { count, actions, capturedActions, bumpViaInject }
      return h('div', { 'data-evict-a': String(count) })
    })

    env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'evict-b',
      id: 'evict-b-layer',
      store: sharedHandle,
    }, ({ useStore }) => h('div', { 'data-evict-b': String(useStore(s => s.count)) }))

    // 1) Render evict-a on sess-0 -> populates both storeInstances(sess-0) and injectCache(evict-a, sess-0).
    env.renderNode(h(env.exports.MarkdownText, { text: '```evict-a\n{}\n```', sessionId: 'sess-0' }))
    const first = lastCardA
    assert.equal(first.capturedActions, first.actions)
    assert.equal(injectLog.length, 1)
    first.bumpViaInject()
    env.renderNode(h(env.exports.MarkdownText, { text: '```evict-a\n{}\n```', sessionId: 'sess-0' }))
    assert.equal(lastCardA.count, 1)
    assert.equal(injectLog.length, 1, 'inject stays cached while store actions remain identical')

    // 2) Render evict-b across 130 distinct sessions -> evicts sess-0 from sharedHandle's 128-entry LRU
    //    WITHOUT touching evict-a's injectCache (which still holds sess-0)!
    for (let i = 1; i <= 130; i += 1) {
      env.renderNode(h(env.exports.MarkdownText, { text: '```evict-b\n{}\n```', sessionId: `sess-other-${i}` }))
    }

    // 3) Re-render evict-a on sess-0 -> fresh store instance with NEW actions -> inject MUST recompute!
    env.renderNode(h(env.exports.MarkdownText, { text: '```evict-a\n{}\n```', sessionId: 'sess-0' }))
    assert.notEqual(lastCardA.actions, first.actions, 'sess-0 store instance was evicted and recreated')
    assert.equal(injectLog.length, 2, 'resolveInjectProps must re-run inject when cached.actions !== actions')
    assert.equal(lastCardA.capturedActions, lastCardA.actions, 'inject must receive the fresh live store actions')
    lastCardA.bumpViaInject()
    env.renderNode(h(env.exports.MarkdownText, { text: '```evict-a\n{}\n```', sessionId: 'sess-0' }))
    assert.equal(lastCardA.count, 1, 'freshly injected bumpViaInject must mutate the new live store instance')
  } finally {
    env.disposeAll()
  }
})

test('R2-P2-5: storeInstances releases handles on unregister (HMR), preserves multi-holder handles until last unregisters, and drops sessions on archive/unmount', () => {
  const scopeCleanups = new Map()
  const makeScopeCtx = (sid) => ({
    effect(fn) {
      const cleanup = fn()
      scopeCleanups.set(sid, cleanup)
      return () => { cleanup?.() }
    },
  })
  const scopedBindings = new Map([
    ['sess-scoped', { sessionId: 'sess-scoped', ctx: makeScopeCtx('sess-scoped') }],
  ])

  const env = loadPluginSandbox({
    withDelegate: true,
    ctxOverrides: {
      sessions: {
        list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} },
        open() {},
        refresh: async () => {},
        refreshProjections() {},
        binding: id => scopedBindings.get(id),
      },
    },
  })
  const h = env.react.createElement
  try {
    // 1) Single-entry unregister -> re-register same sharedHandle gets a fresh store instance (HMR).
    const hmrHandle = makeStoreHandle(10)
    let hmrActions = null
    const off1 = env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'hmr-card',
      id: 'hmr-1',
      store: hmrHandle,
    }, ({ useStore, actions }) => {
      hmrActions = actions
      return h('div', { 'data-hmr': String(useStore(s => s.count)) })
    })

    const mdHmr = '```hmr-card\n{}\n```'
    env.renderNode(h(env.exports.MarkdownText, { text: mdHmr, sessionId: 'sess-1' }))
    hmrActions.inc(5)
    const mutated = env.renderNode(h(env.exports.MarkdownText, { text: mdHmr, sessionId: 'sess-1' }))
    assert.equal(findAll(mutated, n => n.props?.['data-hmr'] === '15').length, 1)
    assert.equal(hmrHandle.createCalls, 1)

    off1()
    const off2 = env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'hmr-card',
      id: 'hmr-1',
      store: hmrHandle,
    }, ({ useStore }) => h('div', { 'data-hmr': String(useStore(s => s.count)) }))

    const freshAfterHmr = env.renderNode(h(env.exports.MarkdownText, { text: mdHmr, sessionId: 'sess-1' }))
    assert.equal(hmrHandle.createCalls, 2, 'unregister -> re-register must create a fresh store instance')
    assert.equal(findAll(freshAfterHmr, n => n.props?.['data-hmr'] === '10').length, 1)
    off2()

    // 2) Multi-holder shared handle stays alive until LAST registered holder unregisters.
    const multiHandle = makeStoreHandle(10)
    let multiActions = null
    const offM1 = env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'multi-a',
      id: 'm1',
      store: multiHandle,
    }, ({ useStore, actions }) => {
      multiActions = actions
      return h('div', { 'data-m1': String(useStore(s => s.count)) })
    })
    const offM2 = env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'multi-b',
      id: 'm2',
      store: multiHandle,
    }, ({ useStore }) => h('div', { 'data-m2': String(useStore(s => s.count)) }))

    env.renderNode(h(env.exports.MarkdownText, { text: '```multi-a\n{}\n```', sessionId: 'sess-m' }))
    multiActions.inc(7)
    offM1() // m2 is STILL registered -> shared handle must NOT be pruned yet!
    const m2Tree = env.renderNode(h(env.exports.MarkdownText, { text: '```multi-b\n{}\n```', sessionId: 'sess-m' }))
    assert.equal(multiHandle.createCalls, 1, 'remaining sibling holder must keep shared handle alive')
    assert.equal(findAll(m2Tree, n => n.props?.['data-m2'] === '17').length, 1)

    offM2() // Last holder unregistered -> handle pruned!
    const offM3 = env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'multi-b',
      id: 'm3',
      store: multiHandle,
    }, ({ useStore }) => h('div', { 'data-m3': String(useStore(s => s.count)) }))
    const m3Tree = env.renderNode(h(env.exports.MarkdownText, { text: '```multi-b\n{}\n```', sessionId: 'sess-m' }))
    assert.equal(multiHandle.createCalls, 2, 'pruned handle must create fresh instance once re-registered')
    assert.equal(findAll(m3Tree, n => n.props?.['data-m3'] === '10').length, 1)
    offM3()

    // 3) workspace/session-archived releases only the archived session's store & inject state.
    const archHandle = makeStoreHandle(10)
    const archActions = {}
    let archInjectCalls = 0
    const offArch = env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'arch-card',
      id: 'arch-1',
      store: archHandle,
      inject: (sid, actions) => {
        archInjectCalls += 1
        return { injectActions: actions, injectSid: sid }
      },
    }, ({ useStore, actions, injectActions, sessionId }) => {
      assert.equal(injectActions, actions)
      archActions[sessionId] = actions
      return h('div', { 'data-arch': `${sessionId}:${useStore(s => s.count)}` })
    })

    const mdArch = '```arch-card\n{}\n```'
    env.renderNode(h(env.exports.MarkdownText, { text: mdArch, sessionId: 'sess-keep' }))
    env.renderNode(h(env.exports.MarkdownText, { text: mdArch, sessionId: 'sess-gone' }))
    archActions['sess-keep'].inc(10)
    archActions['sess-gone'].inc(20)
    assert.equal(archHandle.createCalls, 2)
    assert.equal(archInjectCalls, 2)

    env.emit('workspace/session-archived', { sessionId: 'sess-gone' })

    const keepTree = env.renderNode(h(env.exports.MarkdownText, { text: mdArch, sessionId: 'sess-keep' }))
    assert.equal(findAll(keepTree, n => n.props?.['data-arch'] === 'sess-keep:20').length, 1, 'non-archived session keeps its store')

    const goneTree = env.renderNode(h(env.exports.MarkdownText, { text: mdArch, sessionId: 'sess-gone' }))
    assert.equal(archHandle.createCalls, 3, 'archived session must get a fresh store instance if opened again')
    assert.equal(archInjectCalls, 3, 'archived session inject cache must also refresh')
    assert.equal(findAll(goneTree, n => n.props?.['data-arch'] === 'sess-gone:10').length, 1)
    offArch()

    // 4) binding.ctx session unmount releases that session's store automatically.
    const scopedHandle = makeStoreHandle(10)
    let scopedActions = null
    const offScoped = env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'scoped-card',
      id: 'scoped-1',
      store: scopedHandle,
    }, ({ useStore, actions }) => {
      scopedActions = actions
      return h('div', { 'data-scoped': String(useStore(s => s.count)) })
    })
    const mdScoped = '```scoped-card\n{}\n```'
    env.renderNode(h(env.exports.MarkdownText, { text: mdScoped, sessionId: 'sess-scoped' }))
    scopedActions.inc(32)
    const beforeUnmount = env.renderNode(h(env.exports.MarkdownText, { text: mdScoped, sessionId: 'sess-scoped' }))
    assert.equal(findAll(beforeUnmount, n => n.props?.['data-scoped'] === '42').length, 1)
    assert.equal(typeof scopeCleanups.get('sess-scoped'), 'function', 'binding.ctx.effect must be registered')

    // Simulate DSH session unmount firing binding.ctx cleanup.
    scopeCleanups.get('sess-scoped')()
    const afterUnmount = env.renderNode(h(env.exports.MarkdownText, { text: mdScoped, sessionId: 'sess-scoped' }))
    assert.equal(scopedHandle.createCalls, 2, 'binding.ctx disposal must release session store instances')
    assert.equal(findAll(afterUnmount, n => n.props?.['data-scoped'] === '10').length, 1)
    offScoped()
  } finally {
    env.disposeAll()
  }
})

test('R2-P2-6: ctx.inject(["locale"], cb) wakes up when locale arrives late and tears down cleanly when withdrawn', () => {
  const env = loadPluginSandbox({ withDelegate: true, localeService: null })
  const h = env.react.createElement
  try {
    env.slots.register({
      name: MARKDOWN_FENCE_SLOT,
      key: 'late-i18n',
      id: 'late-i18n-layer',
      locale: 'widgets',
    }, ({ t }) => h('div', { 'data-i18n-text': t('title', { n: 3 }) }))

    const md = '```late-i18n\n{}\n```'
    // 1) Initial render with NO locale service -> fallbackTranslate returns raw key.
    const beforeLocale = env.renderNode(h(env.exports.MarkdownText, { text: md }))
    assert.equal(findAll(beforeLocale, n => n.props?.['data-i18n-text'] === 'title').length, 1)

    // 2) Late arrival of locale service -> ctx.inject(['locale']) wakes up & notifies host subscribers.
    let activeLocaleSubCount = 0
    const lateLocale = {
      getSnapshot: () => ({ active: 'en', revision: 1 }),
      subscribe() {
        activeLocaleSubCount += 1
        return () => { activeLocaleSubCount -= 1 }
      },
      bind: ns => (key, params) => {
        if (ns === 'widgets' && key === 'title') return `Widget #${params?.n ?? ''}`
        return key
      },
    }
    const notifyBeforeProvide = env.getNotificationCount()
    env.provideService('locale', lateLocale)
    assert.ok(env.getNotificationCount() > notifyBeforeProvide, 'late locale arrival must wake up ctx.inject(["locale"]) and notify fence outlets')

    const afterProvide = env.renderNode(h(env.exports.MarkdownText, { text: md }))
    assert.equal(findAll(afterProvide, n => n.props?.['data-i18n-text'] === 'Widget #3').length, 1)
    assert.ok(activeLocaleSubCount >= 1, 'outlet must subscribe to late-arriving locale service')

    // 3) Locale withdrawal -> scope.effect cleanup runs & notifies host subscribers; outlet falls back cleanly.
    const notifyBeforeWithdraw = env.getNotificationCount()
    env.withdrawService('locale')
    assert.ok(env.getNotificationCount() > notifyBeforeWithdraw, 'locale withdrawal must trigger scope.effect cleanup and notify fence outlets')

    const afterWithdraw = env.renderNode(h(env.exports.MarkdownText, { text: md }))
    assert.equal(findAll(afterWithdraw, n => n.props?.['data-i18n-text'] === 'title').length, 1)

    // 4) Dispose host -> locale watch fiber is disposed so subsequent provides do not notify.
    env.disposeAll()
    const notifyAfterDispose = env.getNotificationCount()
    env.provideService('locale', lateLocale)
    assert.equal(env.getNotificationCount(), notifyAfterDispose, 'disposed host must not wake up on subsequent locale provide')
  } finally {
    env.disposeAll()
  }
})
