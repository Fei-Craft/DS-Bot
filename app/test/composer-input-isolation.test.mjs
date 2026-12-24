// Performance & behavioral regression suite for ComposerInput state isolation:
// Verifies with real React 19 + mini-dom:
//   1. Typing characters into an existing non-empty single-line draft renders only
//      `ComposerInput` (0 renders of `Composer` and all 8 memoized sibling controls).
//   2. Caret movement (`click` / `keyUp` / `select`) without an active `@`/`/` trigger
//      triggers 0 renders of `Composer`, `ComposerInput`, and all sibling controls.
//   3. Coarse boolean transitions (`hasText`, `isMultiline`) update `canSend`,
//      `showContinueButton`, and `data-multiline` while memoized siblings with unchanged
//      props still bail out (0 renders).
//   4. When `CSS.supports('field-sizing', 'content')` is true, typing triggers 0 writes
//      to `textarea.style.height` and 0 reads of `textarea.scrollHeight`.
//   5. When `CSS.supports('field-sizing', 'content')` is false, the guarded JS resize
//      fallback skips `'auto'` resets on single-line edits while accurately resizing on
//      line additions, line deletions, soft-wrap/unwrap, and draft clears.
//   6. Imperative bridge (`insertTextRef`), `@`/`/` trigger menus, and submit work cleanly.
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'
import { installMiniDom } from './mini-dom.mjs'

installMiniDom()

globalThis.IS_REACT_ACT_ENVIRONMENT = true
globalThis.requestAnimationFrame = (cb) => {
  cb(Date.now())
  return 1
}
globalThis.cancelAnimationFrame = () => {}
if (globalThis.window) {
  globalThis.window.requestAnimationFrame = globalThis.requestAnimationFrame
  globalThis.window.cancelAnimationFrame = globalThis.cancelAnimationFrame
}

const appDir = fileURLToPath(new URL('..', import.meta.url))
const dsBotClientDir = fileURLToPath(new URL('../../ds-bot/src/client', import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 'dsb-composer-isolation-test-'))

const renderCounts = new Map()
globalThis.__onRender = (name) => {
  renderCounts.set(name, (renderCounts.get(name) ?? 0) + 1)
}
const resetCounts = () => renderCounts.clear()
const countOf = name => renderCounts.get(name) ?? 0

const realComposerArea = join(appDir, 'ui/src/composer-area.js')
const realComposerMenus = join(appDir, 'ui/src/composer-menus.js')
const realDeepViewBridge = join(appDir, 'ui/src/lazy-client/deep-view-host-bridge.js')
const realFailedSendBar = join(appDir, 'ui/src/failed-send-bar.js')
const realComposerRails = join(appDir, 'ui/src/composer-rails.js')
const realClassicControls = join(appDir, 'ui/src/classic-controls.js')
const realSlots = join(appDir, 'ui/src/slots.js')
const realDsBotComposer = join(dsBotClientDir, 'composer.js')

const wrapMemoHelper = `
  import { memo as __reactMemo } from 'react'
  function __spyMemo(name, comp) {
    const fn = typeof comp === 'function' ? comp : comp?.type
    const compare = typeof comp === 'object' && comp !== null ? comp.compare : undefined
    if (typeof fn !== 'function') return comp
    const wrapped = function __Spy(props) {
      globalThis.__onRender(name)
      return fn(props)
    }
    return __reactMemo(wrapped, compare)
  }
`

const shims = {
  'shim-failed-send-bar': `
    export * from ${JSON.stringify(realFailedSendBar)}
    import { FailedSendBar as __Orig } from ${JSON.stringify(realFailedSendBar)}
    ${wrapMemoHelper}
    export const FailedSendBar = __spyMemo('FailedSendBar', __Orig)
  `,
  'shim-composer-rails': `
    export * from ${JSON.stringify(realComposerRails)}
    import {
      ComposerQuotes as __OrigQuotes,
      ComposerAttachments as __OrigAttachments,
      AgentComposerPlus as __OrigAgentPlus,
    } from ${JSON.stringify(realComposerRails)}
    ${wrapMemoHelper}
    export const ComposerQuotes = __spyMemo('ComposerQuotes', __OrigQuotes)
    export const ComposerAttachments = __spyMemo('ComposerAttachments', __OrigAttachments)
    export const AgentComposerPlus = __spyMemo('AgentComposerPlus', __OrigAgentPlus)
  `,
  'shim-classic-controls': `
    export * from ${JSON.stringify(realClassicControls)}
    import {
      ClassicControls as __OrigClassic,
      ContextMeter as __OrigMeter,
    } from ${JSON.stringify(realClassicControls)}
    ${wrapMemoHelper}
    export const ClassicControls = __spyMemo('ClassicControls', __OrigClassic)
    export const ContextMeter = __spyMemo('ContextMeter', __OrigMeter)
  `,
  'shim-slots': `
    export * from ${JSON.stringify(realSlots)}
    import { SlotEntryView as __OrigSlot } from ${JSON.stringify(realSlots)}
    ${wrapMemoHelper}
    export const SlotEntryView = __spyMemo('SlotEntryView', __OrigSlot)
  `,
  'shim-dsbot-composer': `
    export * from ${JSON.stringify(realDsBotComposer)}
    import {
      ComposerPlus as __OrigPlus,
      ComposerVoice as __OrigVoice,
    } from ${JSON.stringify(realDsBotComposer)}
    ${wrapMemoHelper}
    export const ComposerPlus = __spyMemo('ComposerPlus', __OrigPlus)
    export const ComposerVoice = __spyMemo('ComposerVoice', __OrigVoice)
  `,
  'shim-composer-menus': `
    export * from ${JSON.stringify(realComposerMenus)}
    import * as __OrigMenus from ${JSON.stringify(realComposerMenus)}
    export function loadComposerMenus() {
      if (typeof globalThis.__mockLoadComposerMenus === 'function') {
        return globalThis.__mockLoadComposerMenus(__OrigMenus)
      }
      return __OrigMenus.loadComposerMenus()
    }
  `,
  'shim-deep-view-bridge': `
    export * from ${JSON.stringify(realDeepViewBridge)}
    import { setDeepViewDraftSnapshot as __OrigSetDraft } from ${JSON.stringify(realDeepViewBridge)}
    export function setDeepViewDraftSnapshot(text, kind) {
      globalThis.__onDeepViewDraft?.(text, kind)
      return __OrigSetDraft(text, kind)
    }
  `,
}

const entryCode = `
  export { createElement, act, Profiler } from 'react'
  export { createRoot } from 'react-dom/client'
  export * from ${JSON.stringify(realComposerArea)}
  export { slots, CONVERSATION_INPUT_RIGHT_SLOT } from ${JSON.stringify(realSlots)}
`

const outFile = join(dir, 'bundle.mjs')
const { outputFiles } = await build({
  stdin: { contents: entryCode, resolveDir: appDir, loader: 'js' },
  bundle: true,
  format: 'esm',
  platform: 'browser',
  nodePaths: [join(appDir, 'node_modules')],
  alias: {
    react: join(appDir, 'node_modules/react'),
    'react-dom': join(appDir, 'node_modules/react-dom'),
    'react-dom/client': join(appDir, 'node_modules/react-dom/client'),
  },
  write: false,
  logLevel: 'silent',
  plugins: [{
    name: 'composer-isolation-spy',
    setup(bundler) {
      const intercept = (target, shimName) => {
        bundler.onResolve({ filter: /\.js$/ }, (args) => {
          if (args.importer && args.importer.includes(shimName)) return null
          const resolved = join(args.resolveDir, args.path)
          if (resolved === target) return { path: shimName, namespace: 'spy-shim' }
          return null
        })
      }
      intercept(realFailedSendBar, 'shim-failed-send-bar')
      intercept(realComposerMenus, 'shim-composer-menus')
      intercept(realDeepViewBridge, 'shim-deep-view-bridge')
      intercept(realComposerRails, 'shim-composer-rails')
      intercept(realClassicControls, 'shim-classic-controls')
      intercept(realSlots, 'shim-slots')
      intercept(realDsBotComposer, 'shim-dsbot-composer')
      bundler.onResolve({ filter: /(src\/client\/(model-menu|dsh-primitives)|ui\/src\/primitives)\.js$|^\.\/(dsh-)?primitives\.js$/ }, (args) => {
        const name = args.path.split('/').pop()
        return { path: name === 'dsh-primitives.js' ? 'primitives.js' : name, namespace: 'stub' }
      })
      bundler.onResolve({ filter: /^\.\/model-menu\.js$/ }, (args) => {
        if (!args.resolveDir.replace(/\\/g, '/').endsWith('/ds-bot/src/client')) return null
        return { path: 'model-menu.js', namespace: 'stub' }
      })
      bundler.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
        if (args.path === 'model-menu.js') {
          return {
            contents: `
              export const ModelChoiceTail = () => null
              export const ModelKeyCard = () => null
              export const ModelMenu = () => null
              export const Caret = () => null
              export const useAnchoredMenu = () => ({ open: false, setOpen() {}, triggerRef: { current: null }, menuRef: { current: null }, style: {} })
              export const modelOf = () => null
              export const manageModels = () => undefined
            `,
            loader: 'js',
          }
        }
        return {
          contents: `
            import { createElement as h } from 'react'
            export const FishLogo = () => null
            export const MarkdownText = ({ text }) => h('div', { className: 'stub-md' }, text)
            export const JsonBlock = ({ value }) => h('pre', null, JSON.stringify(value))
            export const writeClipboard = async () => true
            export const fileExtension = name => /\\.([^./\\\\]+)$/.exec(String(name ?? ''))?.[1] ?? ''
            export const fileSizeText = bytes => (Number.isFinite(bytes) ? bytes + ' B' : '')
          `,
          resolveDir: appDir,
          loader: 'js',
        }
      })
      bundler.onLoad({ filter: /.*/, namespace: 'spy-shim' }, args => ({
        contents: shims[args.path],
        resolveDir: appDir,
        loader: 'js',
      }))
      // Spy on Composer and ComposerInput directly inside composer-area.js
      bundler.onLoad({ filter: /composer-area\.js$/ }, async (args) => {
        if (args.path !== realComposerArea) return null
        const { readFileSync } = await import('node:fs')
        let src = readFileSync(args.path, 'utf8')
        src = src.replace(
          'const [text, setText] = useState(',
          'globalThis.__onRender("ComposerInput");\n  const [text, setText] = useState(',
        )
        src = src.replace(
          'const roster = useRoster(value => value)',
          'globalThis.__onRender("Composer");\n  const roster = useRoster(value => value)',
        )
        return { contents: src, resolveDir: join(appDir, 'ui/src'), loader: 'js' }
      })
    },
  }],
})

writeFileSync(outFile, outputFiles[0].text)
const mod = await import(pathToFileURL(outFile).href)
const { createElement: h, act, createRoot, Composer, supportsFieldSizing, slots, CONVERSATION_INPUT_RIGHT_SLOT } = mod

after(() => {
  rmSync(dir, { recursive: true, force: true })
})

function findInTree(node, predicate) {
  if (!node || typeof node !== 'object') return null
  if (predicate(node)) return node
  for (const child of node.childNodes ?? []) {
    const hit = findInTree(child, predicate)
    if (hit) return hit
  }
  return null
}

function setReactInputValue(node, value, selectionStart = value.length) {
  node.value = value
  node.selectionStart = selectionStart
  node.selectionEnd = selectionStart
  const propsKey = Object.keys(node).find(k => k.startsWith('__reactProps$'))
  assert.ok(propsKey, 'expected React props on textarea node')
  node[propsKey].onChange?.({ target: node, currentTarget: node })
}

function fireReactEvent(node, handlerName, event = {}) {
  const propsKey = Object.keys(node).find(k => k.startsWith('__reactProps$'))
  assert.ok(propsKey, 'expected React props on node')
  node[propsKey][handlerName]?.({
    target: node,
    currentTarget: node,
    preventDefault() {},
    stopPropagation() {},
    ...event,
  })
}

function makeStores({ agent = false } = {}) {
  const roster = agent
    ? {
        ready: true,
        byId: {},
        roomsById: {},
        agentOf: { 'sess-1': 'agent-1' },
        prefs: { enterToSend: true },
        bots: [],
      }
    : {
        ready: true,
        byId: { 'bot-1': { id: 'bot-1', name: 'Alpha', sessionId: 'sess-1' } },
        roomsById: {},
        agentOf: {},
        prefs: { enterToSend: true },
        bots: [{ id: 'bot-1', name: 'Alpha', sessionId: 'sess-1' }],
      }
  const sessions = [{ id: 'sess-1', title: 'Test Chat' }]
  const ui = { locale: 'en' }
  const work = { bots: {} }
  const queues = {}
  const conn = { status: 'connected' }
  return {
    useRoster: sel => sel(roster),
    useSessions: sel => sel(sessions),
    useUi: sel => sel(ui),
    useWork: sel => sel(work),
    useSessionQueues: sel => sel(queues),
    useConnection: sel => sel(conn),
  }
}

function mountComposer(extraProps = {}, { agent = false } = {}) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const stores = makeStores({ agent })
  const sent = []
  const actions = {
    speech: () => ({}),
    canReferenceChat: () => false,
    sessionControls: async () => ({ contextPressure: { used: 100, limit: 1000 } }),
    sessionCommands: async () => ({ commands: [{ name: 'compact', description: 'Compact context' }] }),
    sessionSkills: async () => ({ skills: [] }),
    sessionFiles: async () => ({ files: ['src/index.js'] }),
    ...(extraProps.actions ?? {}),
  }
  const baseProps = {
    sessionId: 'sess-1',
    placeholder: 'Ask anything',
    disabled: false,
    running: false,
    onSend: async (text) => { sent.push(text) },
    onStop: async () => {},
    ...stores,
    ...extraProps,
    actions,
  }
  act(() => {
    root.render(h(Composer, baseProps))
  })
  const getTextarea = () => findInTree(container, n => n.tagName === 'TEXTAREA')
  const getComposerBox = () => findInTree(container, n => n.getAttribute?.('data-bt-composer') === '')
  const getSendBtn = () => findInTree(container, n => n.tagName === 'BUTTON' && n.className === 'dsb-send')
  const getContinueBtn = () => findInTree(container, n => n.tagName === 'BUTTON' && n.className === 'dsb-continue-btn')
  const unmount = () => {
    act(() => root.unmount())
    container.remove()
  }
  return { container, root, sent, getTextarea, getComposerBox, getSendBtn, getContinueBtn, unmount, rerender: next => act(() => root.render(h(Composer, { ...baseProps, ...next }))) }
}

test('typing regular characters renders only ComposerInput and 0 times for Composer and all memoized siblings (Bot DM + SlotEntryView)', () => {
  globalThis.CSS = { supports: () => true }
  const offSlot = slots.register(
    CONVERSATION_INPUT_RIGHT_SLOT,
    () => h('span', { className: 'test-slot' }, 'S'),
    { id: 'test-slot-btn', order: 1 },
  )
  const mounted = mountComposer({
    retryableFailure: { paused: false, message: 'retry me' },
    onContinueFailure: async () => {},
  }, { agent: false })
  try {
    const ta = mounted.getTextarea()
    assert.ok(ta, 'textarea mounted')

    // Prime non-empty single-line draft
    act(() => { setReactInputValue(ta, 'h', 1) })
    resetCounts()

    // Type 20 more single-line characters
    const phrase = 'hello world composer!'
    for (let i = 2; i <= phrase.length; i++) {
      act(() => { setReactInputValue(ta, phrase.slice(0, i), i) })
    }

    assert.equal(ta.value, phrase)
    assert.equal(countOf('ComposerInput'), phrase.length - 1, 'ComposerInput should render once per keystroke')
    assert.equal(countOf('Composer'), 0, 'Composer must render 0 times on single-line character edits')
    assert.equal(countOf('FailedSendBar'), 0, 'FailedSendBar must render 0 times')
    assert.equal(countOf('ComposerQuotes'), 0, 'ComposerQuotes must render 0 times')
    assert.equal(countOf('ComposerAttachments'), 0, 'ComposerAttachments must render 0 times')
    assert.equal(countOf('ContextMeter'), 0, 'ContextMeter must render 0 times')
    assert.equal(countOf('ComposerPlus'), 0, 'ComposerPlus must render 0 times')
    assert.equal(countOf('ComposerVoice'), 0, 'ComposerVoice must render 0 times')
    assert.equal(countOf('SlotEntryView'), 0, 'SlotEntryView must render 0 times')

    // Caret moves without active @ or / trigger must render 0 times across the entire subtree
    resetCounts()
    for (const pos of [0, 3, 7, 12, phrase.length]) {
      ta.selectionStart = pos
      ta.selectionEnd = pos
      act(() => {
        fireReactEvent(ta, 'onClick')
        fireReactEvent(ta, 'onKeyUp', { key: 'ArrowRight' })
        fireReactEvent(ta, 'onSelect')
      })
    }
    assert.equal(countOf('ComposerInput'), 0, 'non-trigger caret moves should not re-render ComposerInput')
    assert.equal(countOf('Composer'), 0, 'non-trigger caret moves should not re-render Composer')
    assert.equal(countOf('ComposerVoice'), 0, 'non-trigger caret moves should not re-render siblings')
  } finally {
    mounted.unmount()
    offSlot()
  }
})

test('typing regular characters renders 0 times for ClassicControls and AgentComposerPlus in Classic Agent mode', () => {
  globalThis.CSS = { supports: () => true }
  const mounted = mountComposer({
    externalControls: { model: 'deepseek-chat', contextPressure: { used: 50, limit: 1000 } },
    onExternalControlsChange: () => {},
  }, { agent: true })
  try {
    const ta = mounted.getTextarea()
    act(() => { setReactInputValue(ta, 'a', 1) })
    resetCounts()

    for (const next of ['ab', 'abc', 'abcd', 'abcde']) {
      act(() => { setReactInputValue(ta, next, next.length) })
    }
    assert.equal(countOf('ComposerInput'), 4)
    assert.equal(countOf('Composer'), 0)
    assert.equal(countOf('ClassicControls'), 0, 'ClassicControls must render 0 times while typing')
    assert.equal(countOf('AgentComposerPlus'), 0, 'AgentComposerPlus must render 0 times while typing')
    assert.equal(countOf('FailedSendBar'), 0)
    assert.equal(countOf('ComposerQuotes'), 0)
    assert.equal(countOf('ComposerAttachments'), 0)
    assert.equal(countOf('ComposerVoice'), 0)
  } finally {
    mounted.unmount()
  }
})

test('coarse boolean transitions update canSend, showContinueButton, and data-multiline while memoized siblings stay skipped', () => {
  globalThis.CSS = { supports: () => true }
  const offSlot = slots.register(
    CONVERSATION_INPUT_RIGHT_SLOT,
    () => h('span', { className: 'test-slot' }, 'S'),
    { id: 'test-slot-coarse', order: 1 },
  )
  const mounted = mountComposer({
    retryableFailure: { paused: false, message: 'retry me' },
    onContinueFailure: async () => {},
  }, { agent: false })
  try {
    const ta = mounted.getTextarea()
    assert.equal(mounted.getSendBtn().disabled, true, 'send disabled when empty')
    assert.ok(mounted.getContinueBtn(), 'continue button visible when empty with retryableFailure')
    assert.equal(mounted.getComposerBox().hasAttribute('data-multiline'), false)

    resetCounts()
    // empty -> non-empty
    act(() => { setReactInputValue(ta, 'x', 1) })
    assert.equal(mounted.getSendBtn().disabled, false, 'send enabled when non-empty')
    assert.equal(mounted.getContinueBtn(), null, 'continue button hidden when draft has text')
    assert.equal(countOf('Composer'), 1, 'Composer renders once on empty -> non-empty transition')
    assert.equal(countOf('FailedSendBar'), 0, 'memoized FailedSendBar skips render on coarse transition')
    assert.equal(countOf('ComposerQuotes'), 0, 'memoized ComposerQuotes skips render on coarse transition')
    assert.equal(countOf('ComposerAttachments'), 0, 'memoized ComposerAttachments skips render on coarse transition')
    assert.equal(countOf('ComposerPlus'), 0, 'memoized ComposerPlus skips render on coarse transition')
    assert.equal(countOf('ComposerVoice'), 0, 'memoized ComposerVoice skips render on coarse transition')
    assert.equal(countOf('SlotEntryView'), 0, 'memoized SlotEntryView skips render on coarse transition')

    // single-line -> multiline
    resetCounts()
    act(() => { setReactInputValue(ta, 'x\ny', 3) })
    assert.equal(mounted.getComposerBox().hasAttribute('data-multiline'), true, 'data-multiline set when text has newline')
    assert.equal(countOf('Composer'), 1)

    // still multiline -> 0 Composer renders
    resetCounts()
    act(() => { setReactInputValue(ta, 'x\nyz', 4) })
    assert.equal(countOf('Composer'), 0, 'typing on multiline draft renders Composer 0 times')

    // multiline -> single-line
    resetCounts()
    act(() => { setReactInputValue(ta, 'x', 1) })
    assert.equal(mounted.getComposerBox().hasAttribute('data-multiline'), false, 'data-multiline cleared on single-line')
    assert.equal(countOf('Composer'), 1)

    // non-empty -> empty
    resetCounts()
    act(() => { setReactInputValue(ta, '', 0) })
    assert.equal(mounted.getSendBtn().disabled, true, 'send disabled again when cleared')
    assert.ok(mounted.getContinueBtn(), 'continue button restored when cleared')
    assert.equal(countOf('Composer'), 1)
  } finally {
    mounted.unmount()
    offSlot()
  }
})

test('CSS field-sizing: content fast path triggers 0 style.height writes and 0 scrollHeight reads', () => {
  globalThis.CSS = { supports: (prop, val) => prop === 'field-sizing' && val === 'content' }
  assert.equal(supportsFieldSizing(), true)

  const mounted = mountComposer({ sessionId: 'bot-1', chatId: 'bot-1', chatKey: 'bot:bot-1' }, { agent: false })
  try {
    const ta = mounted.getTextarea()
    let heightWrites = 0
    let scrollHeightReads = 0
    let rawHeight = ''
    Object.defineProperty(ta.style, 'height', {
      configurable: true,
      get() { return rawHeight },
      set(v) { heightWrites += 1; rawHeight = v },
    })
    Object.defineProperty(ta, 'scrollHeight', {
      configurable: true,
      get() { scrollHeightReads += 1; return 24 },
    })

    act(() => { setReactInputValue(ta, 'hello', 5) })
    act(() => { setReactInputValue(ta, 'hello\nworld', 11) })
    act(() => { setReactInputValue(ta, 'hello', 5) })
    act(() => { setReactInputValue(ta, '', 0) })

    assert.equal(heightWrites, 0, 'must not write textarea.style.height when field-sizing: content is supported')
    assert.equal(scrollHeightReads, 0, 'must not read textarea.scrollHeight when field-sizing: content is supported')
  } finally {
    mounted.unmount()
  }
})

test('guarded JS resize fallback skips auto reset on single-line edits and resizes accurately on multiline, wrap/unwrap, and clear', () => {
  globalThis.CSS = { supports: () => false }
  assert.equal(supportsFieldSizing(), false)

  const mounted = mountComposer({ sessionId: 'bot-1', chatId: 'bot-1', chatKey: 'bot:bot-1' }, { agent: false })
  try {
    const ta = mounted.getTextarea()
    const writes = []
    let rawHeight = ''
    let simulatedScrollHeight = 24
    Object.defineProperty(ta.style, 'height', {
      configurable: true,
      get() { return rawHeight },
      set(v) { writes.push(v); rawHeight = v },
    })
    Object.defineProperty(ta, 'clientHeight', {
      configurable: true,
      get() { return 24 },
    })
    Object.defineProperty(ta, 'scrollHeight', {
      configurable: true,
      get() { return simulatedScrollHeight },
    })

    // Single-line typing (no wrap, height stays 24)
    act(() => { setReactInputValue(ta, 'a', 1) })
    act(() => { setReactInputValue(ta, 'ab', 2) })
    act(() => { setReactInputValue(ta, 'abc', 3) })
    act(() => { setReactInputValue(ta, 'ab', 2) })
    assert.equal(writes.filter(w => w === 'auto').length, 0, 'single-line edits must skip height = "auto" reset')

    // Soft-wrap on long single line -> grows to 48px without auto reset
    writes.length = 0
    simulatedScrollHeight = 48
    act(() => { setReactInputValue(ta, 'a'.repeat(80), 80) })
    assert.equal(writes.filter(w => w === 'auto').length, 0, 'growing via soft-wrap should not reset to auto')
    assert.equal(ta.style.height, '48px', 'should grow to wrapped scrollHeight')

    // Unwrap back to single line -> resets auto and shrinks to 24px
    writes.length = 0
    simulatedScrollHeight = 24
    act(() => { setReactInputValue(ta, 'short', 5) })
    assert.ok(writes.includes('auto'), 'unwrapping must reset height to auto to measure shrunk height')
    assert.equal(ta.style.height, '24px', 'should shrink back to 24px')

    // Equal-length ASCII -> wide CJK replacement that soft-wraps must still measure and grow.
    writes.length = 0
    simulatedScrollHeight = 48
    act(() => { setReactInputValue(ta, '中文中文中', 5) })
    assert.equal(writes.filter(w => w === 'auto').length, 0, 'growing via CJK soft-wrap should not reset to auto')
    assert.equal(ta.style.height, '48px', 'equal-length CJK replacement must grow to wrapped scrollHeight')

    // Reset back to single line for subsequent line-addition checks
    writes.length = 0
    simulatedScrollHeight = 24
    act(() => { setReactInputValue(ta, 'short', 5) })
    assert.equal(ta.style.height, '24px')

    // Line addition -> grows to 72px without auto reset
    writes.length = 0
    simulatedScrollHeight = 72
    act(() => { setReactInputValue(ta, 'line1\nline2\nline3', 17) })
    assert.equal(writes.filter(w => w === 'auto').length, 0, 'adding lines should not reset to auto')
    assert.equal(ta.style.height, '72px')

    // Line deletion -> resets auto and shrinks to 48px
    writes.length = 0
    simulatedScrollHeight = 48
    act(() => { setReactInputValue(ta, 'line1\nline2', 11) })
    assert.ok(writes.includes('auto'), 'deleting lines must reset height to auto')
    assert.equal(ta.style.height, '48px')

    // Draft clear -> clears inline height to ''
    writes.length = 0
    simulatedScrollHeight = 24
    act(() => { setReactInputValue(ta, '', 0) })
    assert.equal(ta.style.height, '', 'clearing draft must reset inline height to empty string')
  } finally {
    mounted.unmount()
  }
})

test('imperative bridge (insertTextRef) and submit read/clear ComposerInput text accurately', async () => {
  globalThis.CSS = { supports: () => true }
  const insertTextRef = { current: undefined }
  const mounted = mountComposer({ insertTextRef }, { agent: false })
  try {
    const ta = mounted.getTextarea()
    act(() => { setReactInputValue(ta, 'hello ', 6) })
    assert.equal(typeof insertTextRef.current, 'function')

    act(() => { insertTextRef.current('world') })
    assert.equal(ta.value, 'hello world')
    assert.equal(mounted.getSendBtn().disabled, false)

    await act(async () => {
      fireReactEvent(mounted.getSendBtn(), 'onClick')
      await Promise.resolve()
      await Promise.resolve()
    })

    assert.deepEqual(mounted.sent, ['hello world'])
    assert.equal(ta.value, '', 'submit must clear ComposerInput text')
    assert.equal(mounted.getSendBtn().disabled, true, 'send button must disable after submit clears draft')
  } finally {
    mounted.unmount()
  }
})

test('bare-slash submit guards against double-Enter concurrency and draft/chat staleness across await loadComposerMenus()', async () => {
  globalThis.CSS = { supports: () => true }

  // (a) Double-Enter while loadComposerMenus is pending executes matched command once
  //     and sends unmatched bare slash once (never duplicate matched.run or onSend).
  let pendingResolve = null
  let commandRuns = 0
  let loadCalls = 0
  globalThis.__mockLoadComposerMenus = (orig) => {
    loadCalls += 1
    return new Promise((resolve) => {
      pendingResolve = () => resolve({
        ...orig,
        buildSlashCommands: () => [{
          name: '/details',
          kind: 'action',
          run: () => { commandRuns += 1 },
        }],
      })
    })
  }
  const mounted = mountComposer({ sessionId: 'bot-1', chatId: 'bot-1', chatKey: 'bot:bot-1' }, { agent: false })
  try {
    const ta = mounted.getTextarea()
    act(() => { setReactInputValue(ta, '/details', 8) })

    // Fire two rapid Enter presses (after dismissing any open slash menu) while loadComposerMenus is pending.
    act(() => { fireReactEvent(ta, 'onBlur') })
    act(() => {
      fireReactEvent(ta, 'onKeyDown', { key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false })
      fireReactEvent(ta, 'onKeyDown', { key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false })
    })
    assert.equal(loadCalls, 1, 'second Enter must be ignored while bare-slash load is in flight')
    await act(async () => {
      pendingResolve?.()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    assert.equal(commandRuns, 1, 'matched bare-slash command must run exactly once')
    assert.equal(mounted.sent.length, 0, 'matched bare-slash command must not fall through to onSend')
    assert.equal(ta.value, '', 'matched bare-slash command clears draft')

    // Unmatched bare slash `/unknown` with rapid double-Enter falls through to onSend exactly once.
    loadCalls = 0
    act(() => { setReactInputValue(ta, '/unknown', 8) })
    act(() => { fireReactEvent(ta, 'onBlur') })
    act(() => {
      fireReactEvent(ta, 'onKeyDown', { key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false })
      fireReactEvent(ta, 'onKeyDown', { key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false })
    })
    assert.equal(loadCalls, 1, 'second Enter on unmatched bare slash must be gated while loadComposerMenus is pending')
    await act(async () => {
      pendingResolve?.()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    assert.deepEqual(mounted.sent, ['/unknown'], 'unmatched bare slash must send exactly once')

    // (b) Editing the draft while loadComposerMenus is pending cancels stale submit and preserves new draft.
    commandRuns = 0
    mounted.sent.length = 0
    act(() => { setReactInputValue(ta, '/details', 8) })
    act(() => { fireReactEvent(ta, 'onBlur') })
    act(() => {
      fireReactEvent(ta, 'onKeyDown', { key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false })
    })
    act(() => { setReactInputValue(ta, 'actually keep typing this', 25) })
    await act(async () => {
      pendingResolve?.()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    assert.equal(commandRuns, 0, 'stale matched bare-slash must cancel after draft edit')
    assert.equal(mounted.sent.length, 0, 'stale bare-slash must not send after draft edit')
    assert.equal(ta.value, 'actually keep typing this', 'edited draft must not be wiped')

    // (c) Switching chat while loadComposerMenus is pending cancels stale submit and preserves new chat draft.
    act(() => { setReactInputValue(ta, '/details', 8) })
    act(() => { fireReactEvent(ta, 'onBlur') })
    act(() => {
      fireReactEvent(ta, 'onKeyDown', { key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false })
    })
    act(() => { mounted.rerender({ sessionId: 'b2', chatId: 'b2', chatKey: 'bot:b2' }) })
    const ta2 = mounted.getTextarea()
    act(() => { setReactInputValue(ta2, 'draft in b2', 11) })
    await act(async () => {
      pendingResolve?.()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    assert.equal(commandRuns, 0, 'stale bare-slash must cancel after chat switch')
    assert.equal(ta2.value, 'draft in b2', 'new chat draft must not be wiped by stale bare-slash completion')
  } finally {
    delete globalThis.__mockLoadComposerMenus
    mounted.unmount()
  }
})

test('JS textarea resize fallback recalculates height when composer width changes', () => {
  globalThis.CSS = { supports: () => false }
  const origRO = globalThis.ResizeObserver
  let roCallback = null
  let roCreated = 0
  let roDisconnects = 0
  globalThis.ResizeObserver = class MockResizeObserver {
    constructor(cb) { roCreated += 1; roCallback = cb }
    observe() {}
    disconnect() { roDisconnects += 1; roCallback = null }
  }
  const mounted = mountComposer({ sessionId: 'bot-1', chatId: 'bot-1', chatKey: 'bot:bot-1' }, { agent: false })
  try {
    const ta = mounted.getTextarea()
    let simulatedWidth = 600
    let simulatedScrollHeight = 24
    const writes = []
    let rawHeight = ''
    Object.defineProperty(ta.style, 'height', {
      configurable: true,
      get() { return rawHeight },
      set(val) { writes.push(val); rawHeight = val },
    })
    Object.defineProperty(ta, 'clientWidth', { configurable: true, get() { return simulatedWidth } })
    Object.defineProperty(ta, 'clientHeight', { configurable: true, get() { return 24 } })
    Object.defineProperty(ta, 'scrollHeight', { configurable: true, get() { return simulatedScrollHeight } })

    // Empty composer must not allocate an idle ResizeObserver.
    assert.equal(roCreated, 0, 'empty composer should not create ResizeObserver')
    assert.equal(roCallback, null)

    // Typing attaches ResizeObserver and initial same-width callback does not force auto-shrink.
    act(() => { setReactInputValue(ta, 'a long sentence that wraps when narrowed', 40) })
    assert.equal(roCreated, 1, 'non-empty draft should attach ResizeObserver')
    assert.equal(typeof roCallback, 'function')
    act(() => { roCallback?.([{ contentRect: { width: 600 } }]) })
    assert.equal(writes.filter(w => w === 'auto').length, 0)

    // Narrowing composer causes soft-wrap (24 -> 48) and triggers recalculation.
    writes.length = 0
    simulatedWidth = 280
    simulatedScrollHeight = 48
    act(() => { roCallback?.([{ contentRect: { width: 280 } }]) })
    assert.ok(writes.includes('auto'), 'width change must reset height to auto to re-measure')
    assert.equal(ta.style.height, '48px', 'narrowed composer must grow to wrapped height')

    // Widening composer unwraps text (48 -> 24) and shrinks back down.
    writes.length = 0
    simulatedWidth = 600
    simulatedScrollHeight = 24
    act(() => { roCallback?.([{ contentRect: { width: 600 } }]) })
    assert.ok(writes.includes('auto'), 'widening composer must reset height to auto to shrink')
    assert.equal(ta.style.height, '24px', 'widened composer must shrink back to single-line height')

    // Clearing the draft disconnects the ResizeObserver immediately.
    act(() => { setReactInputValue(ta, '', 0) })
    assert.equal(roDisconnects, 1, 'clearing composer draft must disconnect ResizeObserver')
    assert.equal(roCallback, null)

    // Hidden -> visible (0 -> 600) after draft arrives while hidden must measure height on reveal.
    simulatedWidth = 0
    simulatedScrollHeight = 0
    act(() => { setReactInputValue(ta, 'line one\nline two\nline three', 28) })
    assert.equal(roCreated, 2)
    assert.equal(ta.style.height, '', 'hidden textarea (scrollHeight=0) starts unmeasured')
    simulatedWidth = 600
    simulatedScrollHeight = 72
    act(() => { roCallback?.([{ contentRect: { width: 600 } }]) })
    assert.equal(ta.style.height, '72px', 'revealing hidden textarea with draft must measure height')

    // Visible -> hidden -> draft grows while hidden -> revealed at same width (600) must re-measure.
    simulatedWidth = 0
    simulatedScrollHeight = 0
    act(() => { roCallback?.([{ contentRect: { width: 0 } }]) })
    act(() => { setReactInputValue(ta, 'line one\nline two\nline three\nline four', 38) })
    simulatedWidth = 600
    simulatedScrollHeight = 96
    act(() => { roCallback?.([{ contentRect: { width: 600 } }]) })
    assert.equal(ta.style.height, '96px', 're-revealing at same width after hidden draft edit must re-measure')
  } finally {
    mounted.unmount()
    globalThis.ResizeObserver = origRO
  }
  assert.equal(roDisconnects, 2, 'ResizeObserver must disconnect on unmount')
})

test('stale @file mention results from previous query are cleared while next query is in flight', async () => {
  globalThis.CSS = { supports: () => true }
  const resolvers = new Map()
  const mounted = mountComposer({
    actions: {
      sessionFiles: (_sid, query) => new Promise((resolve) => {
        resolvers.set(query, resolve)
      }),
    },
  }, { agent: true })
  try {
    const ta = mounted.getTextarea()
    act(() => { setReactInputValue(ta, '@foo', 4) })
    await act(async () => {
      resolvers.get('foo')?.({ files: [{ path: 'src/foo-alpha.js', isDir: false }] })
      await Promise.resolve()
      await Promise.resolve()
    })
    const optsFoo = Array.from(document.body.querySelectorAll('[role="option"]'))
    assert.ok(optsFoo.some(el => el.textContent.includes('foo-alpha.js')), '@foo result renders when resolved')

    // Change query to @bar while @bar request is still pending: stale @foo candidate must vanish immediately.
    act(() => { setReactInputValue(ta, '@bar', 4) })
    const optsPending = Array.from(document.body.querySelectorAll('[role="option"]'))
    assert.equal(
      optsPending.some(el => el.textContent.includes('foo-alpha.js')),
      false,
      'stale @foo file candidate must not remain selectable while @bar is in flight',
    )

    // Resolving @bar renders only @bar candidates.
    await act(async () => {
      resolvers.get('bar')?.({ files: [{ path: 'src/bar-beta.js', isDir: false }] })
      await Promise.resolve()
      await Promise.resolve()
    })
    const optsBar = Array.from(document.body.querySelectorAll('[role="option"]'))
    assert.ok(optsBar.some(el => el.textContent.includes('bar-beta.js')), '@bar result renders once resolved')
    assert.equal(optsBar.some(el => el.textContent.includes('foo-alpha.js')), false)
  } finally {
    mounted.unmount()
  }
})

test('switching from Bot DM draft ("/" or "@secret_query") into cold Classic session or another chat fires zero stale RPCs and preserves drafts', async () => {
  globalThis.CSS = { supports: () => true }
  const origStorage = globalThis.localStorage
  const storeMap = new Map()
  globalThis.localStorage = {
    getItem: k => (storeMap.has(k) ? storeMap.get(k) : null),
    setItem: (k, v) => { storeMap.set(k, String(v)) },
    removeItem: k => { storeMap.delete(k) },
    clear: () => { storeMap.clear() },
    key: i => Array.from(storeMap.keys())[i] ?? null,
    get length() { return storeMap.size },
  }
  const commandCalls = []
  const skillCalls = []
  const fileCalls = []
  const deepViewSnapshots = []
  let activeSession = 'bot-1'
  globalThis.__onDeepViewDraft = (text) => {
    deepViewSnapshots.push({ sessionId: activeSession, text })
  }

  const sharedRoster = {
    ready: true,
    byId: {
      'bot-1': { id: 'bot-1', name: 'Alpha', sessionId: 'bot-1', parts: ['bot-1'] },
      'bot-2': { id: 'bot-2', name: 'Beta', sessionId: 'bot-2', parts: ['bot-2'] },
    },
    roomsById: {},
    agentOf: { 'classic-cold': 'agent-1' },
    prefs: { enterToSend: true },
    bots: [
      { id: 'bot-1', name: 'Alpha', sessionId: 'bot-1', parts: ['bot-1'] },
      { id: 'bot-2', name: 'Beta', sessionId: 'bot-2', parts: ['bot-2'] },
    ],
  }
  const useRoster = sel => sel(sharedRoster)
  const actions = {
    sessionCommands: async (sid, opts) => {
      commandCalls.push({ sid, opts })
      return { commands: [{ name: 'compact', description: 'Compact' }] }
    },
    sessionSkills: async (sid) => {
      skillCalls.push(sid)
      return { skills: [] }
    },
    sessionFiles: async (sid, query) => {
      fileCalls.push({ sid, query })
      return { files: [] }
    },
  }
  const mounted = mountComposer({
    sessionId: 'bot-1',
    useRoster,
    actions,
  }, { agent: false })

  try {
    // Seed a saved draft in bot-2 first, then switch back to bot-1.
    activeSession = 'bot-2'
    mounted.rerender({ sessionId: 'bot-2', useRoster })
    act(() => { setReactInputValue(mounted.getTextarea(), 'saved in bot-2', 14) })
    assert.equal(mounted.getTextarea().value, 'saved in bot-2')

    activeSession = 'bot-1'
    mounted.rerender({ sessionId: 'bot-1', useRoster })
    act(() => { setReactInputValue(mounted.getTextarea(), '@secret_query', 13) })

    // Clear call logs before switching to cold Classic session.
    commandCalls.length = 0
    skillCalls.length = 0
    fileCalls.length = 0
    deepViewSnapshots.length = 0

    // 1. Switch from bot-1 ("@secret_query") -> cold Classic session "classic-cold".
    activeSession = 'classic-cold'
    mounted.rerender({ sessionId: 'classic-cold', useRoster })
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    assert.deepEqual(commandCalls, [], 'switching with @secret_query must not wake classic-cold sessionCommands')
    assert.deepEqual(skillCalls, [], 'switching with @secret_query must not call classic-cold sessionSkills')
    assert.deepEqual(fileCalls, [], 'switching with @secret_query must not leak query to classic-cold sessionFiles')
    assert.equal(
      deepViewSnapshots.some(s => s.sessionId === 'classic-cold' && s.text.includes('secret_query')),
      false,
      'stale bot-1 draft must not flash into classic-cold DeepView snapshot',
    )
    assert.equal(mounted.getTextarea().value, '', 'classic-cold starts with empty composer')

    // 2. Switch back to bot-1: original "@secret_query" draft was preserved; change it to "/".
    activeSession = 'bot-1'
    mounted.rerender({ sessionId: 'bot-1', useRoster })
    assert.equal(mounted.getTextarea().value, '@secret_query', 'bot-1 draft preserved across switch')
    act(() => { setReactInputValue(mounted.getTextarea(), '/', 1) })

    commandCalls.length = 0
    skillCalls.length = 0
    fileCalls.length = 0
    deepViewSnapshots.length = 0

    // 3. Switch from bot-1 ("/") -> cold Classic session "classic-cold".
    activeSession = 'classic-cold'
    mounted.rerender({ sessionId: 'classic-cold', useRoster })
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    assert.deepEqual(commandCalls, [], 'switching with "/" must not call sessionCommands(classic-cold, { wake: true })')
    assert.deepEqual(skillCalls, [], 'switching with "/" must not call sessionSkills(classic-cold)')
    assert.deepEqual(fileCalls, [], 'switching with "/" must not call sessionFiles(classic-cold)')
    assert.equal(
      deepViewSnapshots.some(s => s.sessionId === 'classic-cold' && s.text === '/'),
      false,
      'stale "/" draft must not flash into classic-cold DeepView snapshot',
    )

    // 4. Typing "/" intentionally inside classic-cold wakes sessionCommands exactly once (deduplication intact).
    act(() => { setReactInputValue(mounted.getTextarea(), '/', 1) })
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    assert.deepEqual(commandCalls, [{ sid: 'classic-cold', opts: { wake: true } }])

    // 5. Switch from bot-1 ("/") -> bot-2 ("saved in bot-2"): hydrates bot-2 draft with zero stale RPCs.
    activeSession = 'bot-1'
    mounted.rerender({ sessionId: 'bot-1', useRoster })
    assert.equal(mounted.getTextarea().value, '/')
    commandCalls.length = 0
    skillCalls.length = 0
    fileCalls.length = 0
    activeSession = 'bot-2'
    mounted.rerender({ sessionId: 'bot-2', useRoster })
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    assert.equal(mounted.getTextarea().value, 'saved in bot-2', 'bot-2 saved draft hydrates cleanly')
    assert.deepEqual(commandCalls, [])
    assert.deepEqual(skillCalls, [])
    assert.deepEqual(fileCalls, [])
  } finally {
    delete globalThis.__onDeepViewDraft
    globalThis.localStorage = origStorage
    mounted.unmount()
  }
})

test('switching to an unscoped session does not leave a dangling skipNextSaveRef, and rolled-over Bot roster resolution keeps pre-roster draft', async () => {
  globalThis.CSS = { supports: () => true }
  const origStorage = globalThis.localStorage
  const store = new Map()
  globalThis.localStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)) },
    removeItem: k => { store.delete(k) },
    clear: () => { store.clear() },
    get length() { return store.size },
    key: i => Array.from(store.keys())[i] ?? null,
  }

  let rosterState = {
    ready: true,
    byId: { 'bot-1': { id: 'bot-1', name: 'Alpha', sessionId: 'bot-1' } },
    roomsById: {},
    agentOf: {},
    prefs: { enterToSend: true },
    bots: [{ id: 'bot-1', name: 'Alpha', sessionId: 'bot-1' }],
  }
  const useRoster = sel => sel(rosterState)

  // (a) Scoped bot-1 -> unscoped new Classic session (draftScopeId=null) -> type draft ->
  //     roster.agentOf resolves draftScopeId='classic-new' -> draft MUST persist across chat switches.
  const mountedA = mountComposer({ sessionId: 'bot-1', useRoster }, { agent: false })
  try {
    act(() => { setReactInputValue(mountedA.getTextarea(), 'bot1 draft', 10) })
    // Switch to 'classic-new' while agentOf does NOT yet contain it (draftScopeId === null).
    mountedA.rerender({ sessionId: 'classic-new', useRoster })
    assert.equal(mountedA.getTextarea().value, '')
    act(() => { setReactInputValue(mountedA.getTextarea(), 'persist me please', 17) })

    // Now roster.agentOf resolves 'classic-new' -> draftScopeId transitions null -> 'classic-new'.
    rosterState = { ...rosterState, agentOf: { 'classic-new': 'agent-1' } }
    mountedA.rerender({ sessionId: 'classic-new', useRoster: sel => sel(rosterState) })
    await act(async () => { await Promise.resolve() })

    // Switch away to bot-1 and back to classic-new: draft must survive via localStorage!
    mountedA.rerender({ sessionId: 'bot-1', useRoster: sel => sel(rosterState) })
    assert.equal(mountedA.getTextarea().value, 'bot1 draft')
    mountedA.rerender({ sessionId: 'classic-new', useRoster: sel => sel(rosterState) })
    assert.equal(mountedA.getTextarea().value, 'persist me please', 'draft typed before draftScopeId resolved must be saved and restored')
  } finally {
    mountedA.unmount()
  }

  // (b) Open rolled-over Bot DM ('bot-1-part-2') BEFORE roster resolves (chatId=null, chatKey='bot-1-part-2'),
  //     type a draft, then resolve roster (chatId='bot-1', chatKey='bot-1', same sessionId):
  //     draft MUST NOT be wiped and MUST persist under 'bot-1'.
  store.clear()
  let bootRoster = {
    ready: false,
    byId: {},
    roomsById: {},
    agentOf: {},
    prefs: { enterToSend: true },
    bots: [],
  }
  const mountedB = mountComposer({ sessionId: 'bot-1-part-2', useRoster: sel => sel(bootRoster) }, { agent: false })
  try {
    act(() => { setReactInputValue(mountedB.getTextarea(), 'typed during startup', 20) })
    assert.equal(mountedB.getTextarea().value, 'typed during startup')

    // Roster finishes loading: part 'bot-1-part-2' belongs to bot 'bot-1'.
    bootRoster = {
      ready: true,
      byId: {
        'bot-1': { id: 'bot-1', name: 'Alpha', sessionId: 'bot-1-part-2', parts: ['bot-1'] },
        'bot-1-part-2': { id: 'bot-1', name: 'Alpha', sessionId: 'bot-1-part-2', parts: ['bot-1'] },
        'bot-2': { id: 'bot-2', name: 'Beta', sessionId: 'bot-2' },
      },
      roomsById: {},
      agentOf: {},
      prefs: { enterToSend: true },
      bots: [
        { id: 'bot-1', name: 'Alpha', sessionId: 'bot-1-part-2', parts: ['bot-1'] },
        { id: 'bot-2', name: 'Beta', sessionId: 'bot-2' },
      ],
    }
    mountedB.rerender({ sessionId: 'bot-1-part-2', useRoster: sel => sel(bootRoster) })
    await act(async () => { await Promise.resolve() })
    assert.equal(mountedB.getTextarea().value, 'typed during startup', 'pre-roster draft on rolled-over Bot must not be wiped when roster loads')

    // Switching away and back verifies the preserved draft was saved under resolved bot-1.
    mountedB.rerender({ sessionId: 'bot-2', useRoster: sel => sel(bootRoster) })
    assert.equal(mountedB.getTextarea().value, '')
    mountedB.rerender({ sessionId: 'bot-1-part-2', useRoster: sel => sel(bootRoster) })
    assert.equal(mountedB.getTextarea().value, 'typed during startup', 'pre-roster draft must persist under resolved bot-1 scope')
  } finally {
    mountedB.unmount()
  }

  // (c) With roster.ready === true, opening an unknown rolled-over Bot part starts with
  //     isAgentChat === true and remounts ComposerInput when roster maps it to a Bot (isAgentChat: true -> false).
  //     syncOwnerChatKey must restore the visible textarea value from textRef instead of rendering blank.
  store.clear()
  let readyRoster = {
    ready: true,
    byId: { 'bot-2': { id: 'bot-2', name: 'Beta', sessionId: 'bot-2' } },
    roomsById: {},
    agentOf: {},
    prefs: { enterToSend: true },
    bots: [{ id: 'bot-2', name: 'Beta', sessionId: 'bot-2' }],
  }
  const mountedC = mountComposer({ sessionId: 'bot-9-part-2', useRoster: sel => sel(readyRoster) }, { agent: false })
  try {
    act(() => { setReactInputValue(mountedC.getTextarea(), 'keep across remount', 19) })
    assert.equal(mountedC.getTextarea().value, 'keep across remount')

    readyRoster = {
      ...readyRoster,
      byId: {
        ...readyRoster.byId,
        'bot-9': { id: 'bot-9', name: 'Gamma', sessionId: 'bot-9-part-2', parts: ['bot-9'] },
        'bot-9-part-2': { id: 'bot-9', name: 'Gamma', sessionId: 'bot-9-part-2', parts: ['bot-9'] },
      },
      bots: [...readyRoster.bots, { id: 'bot-9', name: 'Gamma', sessionId: 'bot-9-part-2', parts: ['bot-9'] }],
    }
    mountedC.rerender({ sessionId: 'bot-9-part-2', useRoster: sel => sel(readyRoster) })
    await act(async () => { await Promise.resolve() })
    assert.equal(mountedC.getTextarea().value, 'keep across remount', 'visible textarea value must survive isAgentChat true->false remount')

    mountedC.rerender({ sessionId: 'bot-2', useRoster: sel => sel(readyRoster) })
    assert.equal(mountedC.getTextarea().value, '')
    mountedC.rerender({ sessionId: 'bot-9-part-2', useRoster: sel => sel(readyRoster) })
    assert.equal(mountedC.getTextarea().value, 'keep across remount', 'preserved draft must persist after remount resolution')
  } finally {
    globalThis.localStorage = origStorage
    mountedC.unmount()
  }
})


