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
      "export { AssistantCell, Bubbles, GroupMessage } from './src/client/cells.js'",
      "export { SideChatView } from './src/client/side-chat.js'",
      "export { BtwCardView } from './src/client/btw.js'",
      "export { MarkdownText } from './src/client/dsh-primitives.js'",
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
  const instances = new Map()
  let activeKey = null
  let hookIndex = 0
  const subscriptions = new Map()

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
    useCallback: fn => fn,
    useMemo: fn => fn(),
    memo: component => component,
    useId: () => 'fence-test-id',
    useSyncExternalStore(subscribe, getSnapshot) {
      // Verify reference stability (React throws if getSnapshot returns fresh references without mutation).
      const first = getSnapshot()
      const second = getSnapshot()
      assert.equal(first, second, 'useSyncExternalStore getSnapshot must return a stable reference between mutations')
      if (typeof subscribe === 'function') {
        const key = `${activeKey}:uses:${hookIndex++}`
        if (!subscriptions.has(key)) {
          subscriptions.set(key, subscribe(() => {}))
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
      const key = `${path}:${node.type.name}:${node.props?.key ?? node.props?.entryId ?? ''}`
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
    for (const unsub of subscriptions.values()) {
      try { unsub?.() } catch {}
    }
    subscriptions.clear()
  }

  return { react, renderNode, cleanup }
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
function createDshSlotRegistry() {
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
    return h('pre', {
      'data-raw-code-block': '',
      'data-code-lang': lang ?? '',
      'data-streaming': String(Boolean(streaming)),
      'data-diff': String(Boolean(diff)),
      'data-copy-label': labels?.copyLabel ?? '',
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
      if (!block.lang) {
        return h(FenceCodeBlock, { key: `bare:${idx}`, code: block.code, streaming, labels: labels?.code })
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
      return h(FenceCodeBlock, { key: `code:${idx}`, lang: block.lang, code: block.code, streaming, labels: labels?.code })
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

function loadPluginSandbox({ withDelegate = true, localeMap = {} } = {}) {
  const runtime = createReactRuntime()
  const primitives = createDshPrimitives(runtime.react, { withDelegate })
  const slots = createDshSlotRegistry()
  const { doc, win, NoopObserver } = createMinimalDom()
  const storageMap = new Map()
  const localStorage = {
    getItem: key => (storageMap.has(key) ? storageMap.get(key) : null),
    setItem: (key, value) => { storageMap.set(key, String(value)) },
    removeItem: key => { storageMap.delete(key) },
  }
  const timers = new Set()
  const mod = { exports: {} }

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
  const emptySource = (snap) => ({ getSnapshot: () => snap, subscribe: () => () => {} })
  const localeService = {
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
  const ctx = {
    slots,
    on: () => () => {},
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return { dispose: () => { dispose?.() } }
    },
    inject() {
      return { dispose() {} }
    },
    get(name) {
      if (name === 'locale') return localeService
      return undefined
    },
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
  }

  mod.exports.apply(ctx)

  const disposeAll = () => {
    while (disposers.length > 0) {
      const fn = disposers.pop()
      try { fn() } catch {}
    }
    runtime.cleanup()
  }

  return {
    exports: mod.exports,
    react: runtime.react,
    renderNode: runtime.renderNode,
    primitives,
    slots,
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
  const env = loadPluginSandbox({ withDelegate: true })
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

    // Unclosed fence with body -> extracted with streaming=true
    const unclosed = env.renderNode(h(env.exports.MarkdownText, { text: '```dsh-ui\n{"partial":1', streaming: false }))
    const unclosedCards = findAll(unclosed, n => n.props?.['data-t2-card'] !== undefined)
    assert.equal(unclosedCards.length, 1)
    assert.equal(unclosedCards[0].props['data-t2-card'], '{"partial":1')
    assert.equal(unclosedCards[0].props['data-t2-streaming'], 'true')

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
