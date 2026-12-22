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
      if (name === 'FailedSendBar') globalThis.__lastFailedSendBarProps = props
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
}

const entryCode = `
  export { createElement, act, Profiler } from 'react'
  export { createRoot } from 'react-dom/client'
  export * from ${JSON.stringify(realComposerArea)}
  export { slots, CONVERSATION_INPUT_RIGHT_SLOT } from ${JSON.stringify(realSlots)}
  export { keepDraftText } from ${JSON.stringify(join(dsBotClientDir, 'draft-keep.js'))}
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
          'const [text, setText] = useState(initText)',
          'globalThis.__onRender("ComposerInput");\n  const [text, setText] = useState(initText)',
        )
        src = src.replace(
          'const roster = useRoster(value => value)',
          'globalThis.__onRender("Composer");\n  const roster = useRoster(value => value)',
        )
        src = src.replace(
          "() => import('./composer-actions.js'),",
          "() => (globalThis.__loadComposerActions ? globalThis.__loadComposerActions(() => import('./composer-actions.js')) : import('./composer-actions.js')),",
        )
        src += '\nexport function __resetComposerActionsCache() { composerActionsMod = null; composerActionsPromise = null; composerActionsAttempt = 0 }\n'
        return { contents: src, resolveDir: join(appDir, 'ui/src'), loader: 'js' }
      })
    },
  }],
})

writeFileSync(outFile, outputFiles[0].text)
const mod = await import(pathToFileURL(outFile).href)
const {
  createElement: h,
  act,
  createRoot,
  Composer,
  supportsFieldSizing,
  slots,
  CONVERSATION_INPUT_RIGHT_SLOT,
  keepDraftText,
  __resetComposerActionsCache,
} = mod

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
        byId: { 'sess-1': { id: 'sess-1', name: 'Alpha', sessionId: 'sess-1' } },
        roomsById: {},
        agentOf: {},
        prefs: { enterToSend: true },
        bots: [
          { id: 'sess-1', name: 'Alpha', sessionId: 'sess-1' },
          { id: 'bot-2', name: 'Beta', sessionId: 'sess-2' },
        ],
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
    assert.ok(countOf('ComposerPlus') >= 1, 'Bot DM must mount ComposerPlus')
    assert.ok(countOf('ContextMeter') >= 1, 'Bot DM must mount ContextMeter')
    assert.equal(countOf('AgentComposerPlus'), 0, 'Bot DM must not mount AgentComposerPlus')
    assert.equal(countOf('ClassicControls'), 0, 'Bot DM must not mount ClassicControls')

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
    assert.ok(countOf('ClassicControls') >= 1, 'Classic Agent must mount ClassicControls')
    assert.ok(countOf('AgentComposerPlus') >= 1, 'Classic Agent must mount AgentComposerPlus')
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
    assert.ok(countOf('ComposerPlus') >= 1, 'Bot DM must mount ComposerPlus before coarse transition check')
    assert.ok(countOf('ContextMeter') >= 1, 'Bot DM must mount ContextMeter before coarse transition check')

    resetCounts()
    // empty -> non-empty
    act(() => { setReactInputValue(ta, 'x', 1) })
    assert.equal(mounted.getSendBtn().disabled, false, 'send enabled when non-empty')
    assert.equal(mounted.getContinueBtn(), null, 'continue button hidden when draft has text')
    assert.equal(countOf('Composer'), 1, 'Composer renders once on empty -> non-empty transition')
    assert.equal(countOf('FailedSendBar'), 0, 'memoized FailedSendBar skips render on coarse transition')
    assert.equal(countOf('ComposerQuotes'), 0, 'memoized ComposerQuotes skips render on coarse transition')
    assert.equal(countOf('ComposerAttachments'), 0, 'memoized ComposerAttachments skips render on coarse transition')
    assert.equal(countOf('ContextMeter'), 0, 'memoized ContextMeter skips render on coarse transition')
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

  const mounted = mountComposer({}, { agent: false })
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

  const mounted = mountComposer({}, { agent: false })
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

    // Equal-length wide-character (CJK / emoji) replacement that soft-wraps -> must measure scrollHeight and grow!
    writes.length = 0
    simulatedScrollHeight = 24
    act(() => { setReactInputValue(ta, 'aaaa', 4) })
    assert.equal(writes.filter(w => w === 'auto').length, 0)
    writes.length = 0
    simulatedScrollHeight = 48
    act(() => { setReactInputValue(ta, '中文中文', 4) })
    assert.equal(writes.filter(w => w === 'auto').length, 0, 'growing via equal-length CJK wrap should not reset to auto')
    assert.equal(ta.style.height, '48px', 'equal-length CJK replacement that wraps must grow to 48px')

    // Replacing wrapped CJK with longer-but-narrower ASCII that unwraps -> must reset auto and shrink!
    writes.length = 0
    simulatedScrollHeight = 24
    act(() => { setReactInputValue(ta, 'aaaaa', 5) })
    assert.ok(writes.includes('auto'), 'replacing wrapped CJK with narrower ASCII must reset height to auto')
    assert.equal(ta.style.height, '24px', 'should shrink back to 24px after unwrapping')

    // Shorter-length emoji replacement that soft-wraps -> must also measure scrollHeight and grow!
    writes.length = 0
    simulatedScrollHeight = 24
    act(() => { setReactInputValue(ta, 'aaaaaaaaaa', 10) })
    writes.length = 0
    simulatedScrollHeight = 48
    act(() => { setReactInputValue(ta, '😀😀😀😀', 8) })
    assert.equal(ta.style.height, '48px', 'shorter-length emoji replacement that wraps must grow to 48px')

    // Unwrap back to single line before testing line addition from base height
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

    // Multiline first measurement -> delete newline leaving soft-wrap (48px) -> delete to short (24px) must shrink!
    writes.length = 0
    simulatedScrollHeight = 72
    act(() => { setReactInputValue(ta, 'foo\nbar baz qux quux', 20) })
    assert.equal(ta.style.height, '72px')

    writes.length = 0
    simulatedScrollHeight = 48
    act(() => { setReactInputValue(ta, 'foo bar baz qux quux', 20) })
    assert.ok(writes.includes('auto'), 'deleting newline must reset height to auto')
    assert.equal(ta.style.height, '48px')

    writes.length = 0
    simulatedScrollHeight = 24
    act(() => { setReactInputValue(ta, 'foo', 3) })
    assert.ok(writes.includes('auto'), 'deleting soft-wrapped text after multiline start must still reset height to auto')
    assert.equal(ta.style.height, '24px', 'must shrink back to single-line height instead of staying stuck at 48px')
  } finally {
    mounted.unmount()
  }
})

test('guarded JS resize fallback recalculates height on container width changes via ResizeObserver', () => {
  globalThis.CSS = { supports: () => false }
  const origRO = globalThis.ResizeObserver
  const callbacks = []
  globalThis.ResizeObserver = class MockResizeObserver {
    constructor(cb) { this.cb = cb }
    observe() { callbacks.push(this.cb) }
    disconnect() {}
  }
  const mounted = mountComposer({}, { agent: false })
  try {
    const ta = mounted.getTextarea()
    const writes = []
    let rawHeight = ''
    let simulatedWidth = 400
    let simulatedScrollHeight = 24
    Object.defineProperty(ta.style, 'height', {
      configurable: true,
      get() { return rawHeight },
      set(v) { writes.push(v); rawHeight = v },
    })
    Object.defineProperty(ta, 'clientHeight', { configurable: true, get: () => 24 })
    Object.defineProperty(ta, 'clientWidth', { configurable: true, get: () => simulatedWidth })
    Object.defineProperty(ta, 'scrollHeight', { configurable: true, get: () => simulatedScrollHeight })

    act(() => { setReactInputValue(ta, 'some text that wraps when narrow', 32) })
    assert.equal(ta.style.height, '')
    assert.ok(callbacks.length > 0, 'ResizeObserver should be attached in JS fallback mode')

    // Narrow container -> wraps to 48px
    writes.length = 0
    simulatedWidth = 200
    simulatedScrollHeight = 48
    act(() => { for (const cb of callbacks) cb() })
    assert.equal(ta.style.height, '48px', 'narrowing container must grow textarea to wrapped height')

    // Widen container -> unwraps back to 24px via auto reset
    writes.length = 0
    simulatedWidth = 500
    simulatedScrollHeight = 24
    act(() => { for (const cb of callbacks) cb() })
    assert.ok(writes.includes('auto'), 'widening container must reset height to auto to shrink')
    assert.equal(ta.style.height, '24px', 'widening container must shrink textarea back to 24px')
  } finally {
    mounted.unmount()
    if (origRO === undefined) delete globalThis.ResizeObserver
    else globalThis.ResizeObserver = origRO
  }
})

test('ComposerMenu portals into .dsb-composer-wrap (outside .dsb-composer) so it does not cover error/notice banners', async () => {
  globalThis.CSS = { supports: () => true }

  for (const agent of [false, true]) {
    const mounted = mountComposer({
      onSend: async () => { throw new Error('send failed banner') },
      actions: {
        sessionFiles: async () => ({ files: [{ path: 'src/index.js', kind: 'file' }] }),
        sessionCommands: async () => ({ commands: [{ name: 'compact', description: 'Compact context' }] }),
      },
    }, { agent })
    try {
      const ta = mounted.getTextarea()
      const wrap = findInTree(mounted.container, n => n.className === 'dsb-composer-wrap')
      const card = mounted.getComposerBox()
      assert.ok(wrap, 'expected .dsb-composer-wrap')
      assert.ok(card, 'expected .dsb-composer')

      // Trigger an error banner inside .dsb-composer-wrap
      act(() => { setReactInputValue(ta, 'hello', 5) })
      await act(async () => {
        fireReactEvent(mounted.getSendBtn(), 'onClick')
        await Promise.resolve()
        await Promise.resolve()
      })
      const errorBanner = findInTree(wrap, n => n.className === 'dsb-composer-error')
      assert.ok(errorBanner, `expected .dsb-composer-error banner in ${agent ? 'Classic' : 'Bot DM'} mode`)

      // Trigger @ mention (Bot DM) or / command (Classic) menu
      await act(async () => {
        setReactInputValue(ta, agent ? '/' : '@', 1)
        await new Promise(resolve => setTimeout(resolve, 20))
      })
      const menu = findInTree(wrap, n => n.getAttribute?.('role') === 'listbox')
      assert.ok(menu, `expected ComposerMenu listbox in ${agent ? 'Classic' : 'Bot DM'} mode`)
      assert.equal(menu.parentNode, wrap, 'ComposerMenu must be a direct child of .dsb-composer-wrap')
      assert.equal(findInTree(card, n => n.getAttribute?.('role') === 'listbox'), null, 'ComposerMenu must NOT be rendered inside .dsb-composer')
    } finally {
      mounted.unmount()
    }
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

function withMemoryLocalStorage(fn) {
  const prev = globalThis.localStorage
  const store = new Map()
  const ls = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(String(k), String(v)) },
    removeItem: k => { store.delete(String(k)) },
    clear: () => { store.clear() },
    get length() { return store.size },
    key: i => Array.from(store.keys())[i] ?? null,
  }
  globalThis.localStorage = ls
  if (globalThis.window) globalThis.window.localStorage = ls
  const restore = () => {
    if (prev === undefined) {
      delete globalThis.localStorage
      if (globalThis.window) delete globalThis.window.localStorage
    } else {
      globalThis.localStorage = prev
      if (globalThis.window) globalThis.window.localStorage = prev
    }
  }
  try {
    const result = fn()
    if (result && typeof result.finally === 'function') return result.finally(restore)
    restore()
    return result
  } catch (err) {
    restore()
    throw err
  }
}

test('restoring a saved draft ending with / or @ initializes caret to 0 so trigger menu does not hijack Enter', () => withMemoryLocalStorage(async () => {
  globalThis.CSS = { supports: () => true }
  keepDraftText({ chatId: 'sess-1', part: 'sess-1', text: '@Beta' })
  const mounted = mountComposer({}, { agent: false })
  try {
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    const ta = mounted.getTextarea()
    assert.equal(ta.value, '@Beta')
    const menu = findInTree(mounted.container, n => n.getAttribute?.('role') === 'listbox')
    assert.equal(menu, null, 'trigger menu must NOT open on initial mount for restored @Beta draft')

    await act(async () => {
      fireReactEvent(ta, 'onKeyDown', { key: 'Enter' })
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    assert.deepEqual(mounted.sent, ['@Beta'], 'Enter on restored @Beta draft must submit instead of selecting menu item')
  } finally {
    mounted.unmount()
    keepDraftText({ chatId: 'sess-1', part: 'sess-1', text: '' })
  }
}))

test('submit failure preserves failure classification (transport -> FailedSendBar, bot/read-only -> composer) even when composer-actions chunk fails to load, and restoreFailedSend deduplicates concurrent clicks', () => withMemoryLocalStorage(async () => {
  globalThis.CSS = { supports: () => true }
  __resetComposerActionsCache()
  globalThis.__loadComposerActions = async () => {
    throw new Error('chunk 404')
  }
  let nextFailure = Object.assign(new Error('read only'), { code: 'bot/read-only' })
  const mounted = mountComposer({
    onSend: async () => { throw nextFailure },
  }, { agent: false })
  try {
    const ta = mounted.getTextarea()
    // 1. Non-transport host refusal (bot/read-only) must restore into empty composer, NOT FailedSendBar
    act(() => { setReactInputValue(ta, 'restore me to composer', 22) })
    await act(async () => {
      fireReactEvent(mounted.getSendBtn(), 'onClick')
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    assert.equal(ta.value, 'restore me to composer', 'bot/read-only failure must restore draft to empty composer instead of FailedSendBar')
    assert.equal(globalThis.__lastFailedSendBarProps?.items?.length ?? 0, 0, 'bot/read-only must not create FailedSendBar entry')
    const errorBanner1 = findInTree(mounted.container, n => n.className === 'dsb-composer-error')
    assert.ok(errorBanner1, 'bot/read-only error must be displayed')

    // 2. Transport failure must preserve message in FailedSendBar even when composer-actions chunk fails to load
    nextFailure = Object.assign(new Error('network timeout'), { code: 'NETWORK', transport: true })
    act(() => { setReactInputValue(ta, 'do not lose this message', 24) })
    await act(async () => {
      fireReactEvent(mounted.getSendBtn(), 'onClick')
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    const failedProps = globalThis.__lastFailedSendBarProps
    assert.ok(Array.isArray(failedProps?.items) && failedProps.items.length === 1, 'transport failed message must be preserved in FailedSendBar even when composer-actions chunk fails to load')
    assert.equal(failedProps.items[0].text, 'do not lose this message')
    assert.equal(failedProps.items[0].transport, true)
    assert.equal(failedProps.items[0].phase, 'delivered-unknown')

    // 3. Defer chunk load and invoke onRestore twice on the failed entry — must only restore once!
    __resetComposerActionsCache()
    let releaseChunk
    let restoreCalls = 0
    globalThis.__loadComposerActions = (realImport) => new Promise((resolve) => {
      releaseChunk = async () => {
        const real = await realImport()
        resolve({
          ...real,
          restoreFailedSendAction(args) {
            restoreCalls += 1
            return real.restoreFailedSendAction(args)
          },
        })
      }
    })
    const failedEntry = failedProps.items[0]
    await act(async () => {
      failedProps.onRestore(failedEntry)
      failedProps.onRestore(failedEntry)
      await Promise.resolve()
    })
    assert.equal(typeof releaseChunk, 'function', 'expected deferred composer-actions loader to be invoked')
    assert.equal(restoreCalls, 0)
    await act(async () => {
      await releaseChunk()
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    assert.equal(restoreCalls, 1, 'concurrent Restore clicks during chunk load must invoke restoreFailedSendAction only once')
    assert.equal(ta.value, 'do not lose this message')
  } finally {
    delete globalThis.__loadComposerActions
    __resetComposerActionsCache()
    mounted.unmount()
  }
}))

test('Classic /terminal command deduplicates concurrent submits while composer-actions chunk is loading', async () => {
  globalThis.CSS = { supports: () => true }
  __resetComposerActionsCache()
  let releaseChunk
  globalThis.__loadComposerActions = (realImport) => new Promise((resolve) => {
    releaseChunk = () => resolve(realImport())
  })
  let terminalOpens = 0
  const mounted = mountComposer({
    actions: {
      canOpenTerminal: () => true,
      newTerminal: () => { terminalOpens += 1 },
    },
  }, { agent: true })
  try {
    const ta = mounted.getTextarea()
    act(() => { setReactInputValue(ta, '/terminal', 9) })
    // Rapidly trigger submit twice while composer-actions.js is still pending
    await act(async () => {
      fireReactEvent(mounted.getSendBtn(), 'onClick')
      fireReactEvent(mounted.getSendBtn(), 'onClick')
      await Promise.resolve()
    })
    assert.equal(typeof releaseChunk, 'function', 'expected deferred composer-actions loader to be invoked')
    assert.equal(terminalOpens, 0, 'should not run before chunk resolves')
    await act(async () => {
      releaseChunk()
      await new Promise(resolve => setTimeout(resolve, 20))
    })
    assert.equal(terminalOpens, 1, 'concurrent /terminal submits during chunk load must invoke newTerminal only once')
  } finally {
    delete globalThis.__loadComposerActions
    __resetComposerActionsCache()
    mounted.unmount()
  }
})

test('Classic / command per-submit token prevents duplicate execution across subagent session switch (A -> B -> A)', () => withMemoryLocalStorage(async () => {
  globalThis.CSS = { supports: () => true }
  __resetComposerActionsCache()
  let releaseChunk
  globalThis.__loadComposerActions = (realImport) => new Promise((resolve) => {
    releaseChunk = () => resolve(realImport())
  })
  let terminalOpens = 0
  const mounted = mountComposer({
    actions: {
      canOpenTerminal: () => true,
      newTerminal: () => { terminalOpens += 1 },
      runSessionCommand: async () => ({ matched: false }),
    },
  }, { agent: true })
  try {
    const ta = mounted.getTextarea()
    // 1. Submit /terminal in session A while composer-actions chunk is pending
    act(() => { setReactInputValue(ta, '/terminal', 9) })
    await act(async () => {
      fireReactEvent(mounted.getSendBtn(), 'onClick')
      await Promise.resolve()
    })
    // 2. Switch same Composer instance to subagent session B and submit /files
    mounted.rerender({ sessionId: 'sess-sub', isSubagent: true })
    act(() => { setReactInputValue(mounted.getTextarea(), '/files', 6) })
    await act(async () => {
      fireReactEvent(mounted.getSendBtn(), 'onClick')
      await Promise.resolve()
    })
    // 3. Switch back to session A (draft '/terminal' restored without incrementing draftEditSeq) and submit again
    mounted.rerender({ sessionId: 'sess-1', isSubagent: false })
    assert.equal(mounted.getTextarea().value, '/terminal')
    await act(async () => {
      fireReactEvent(mounted.getSendBtn(), 'onClick')
      await Promise.resolve()
    })
    assert.equal(terminalOpens, 0)
    await act(async () => {
      releaseChunk()
      await new Promise(resolve => setTimeout(resolve, 30))
    })
    assert.equal(terminalOpens, 1, 'A -> B -> A session switch during chunk load must invoke newTerminal only once')

    // 4. Same A -> B -> A interleaving for unrecognized /foo must send only once
    __resetComposerActionsCache()
    releaseChunk = null
    globalThis.__loadComposerActions = (realImport) => new Promise((resolve) => {
      releaseChunk = () => resolve(realImport())
    })
    act(() => { setReactInputValue(mounted.getTextarea(), '/foo', 4) })
    await act(async () => {
      fireReactEvent(mounted.getSendBtn(), 'onClick')
      await Promise.resolve()
    })
    mounted.rerender({ sessionId: 'sess-sub', isSubagent: true })
    act(() => { setReactInputValue(mounted.getTextarea(), '/bar', 4) })
    await act(async () => {
      fireReactEvent(mounted.getSendBtn(), 'onClick')
      await Promise.resolve()
    })
    mounted.rerender({ sessionId: 'sess-1', isSubagent: false })
    assert.equal(mounted.getTextarea().value, '/foo')
    await act(async () => {
      fireReactEvent(mounted.getSendBtn(), 'onClick')
      await Promise.resolve()
    })
    await act(async () => {
      releaseChunk()
      await new Promise(resolve => setTimeout(resolve, 30))
    })
    assert.deepEqual(mounted.sent, ['/foo'], 'A -> B -> A session switch for unrecognized /foo must send only once')
  } finally {
    delete globalThis.__loadComposerActions
    __resetComposerActionsCache()
    mounted.unmount()
  }
}))
