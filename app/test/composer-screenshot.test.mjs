import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const entryCode = `
  export { ComposerPlus } from '../ds-bot/src/client/composer.js'
  export { AgentComposerPlus } from './ui/src/composer-rails.js'
  export { captureResultToFile, runScreenCapture } from '../ds-bot/src/client/screen-capture-client.js'
`

const { outputFiles } = await build({
  stdin: {
    contents: entryCode,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'js',
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  nodePaths: [fileURLToPath(new URL('../node_modules', import.meta.url))],
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom'],
  plugins: [{
    name: 'composer-screenshot-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /(dsh-primitives|primitives)\.js$/ }, () => ({ path: 'primitives.js', namespace: 'stub' }))
      bundler.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: `
          export const fileExtension = name => String(name ?? '').split('.').pop() ?? ''
          export const fileSizeText = bytes => String(bytes) + ' B'
          export const writeClipboard = async () => true
          export const FishLogo = () => null
          export const MarkdownText = () => null
          export const JsonBlock = () => null
        `,
        loader: 'js',
      }))
    },
  }],
})

function findAll(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  if (node.props?.children !== undefined) findAll(node.props.children, predicate, out)
  return out
}

function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!node || typeof node !== 'object') return ''
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.props?.children)
}

function makeHarness(dsBotApp) {
  let fiber = { index: 0, slots: [] }
  const fakeButton = {
    getBoundingClientRect: () => ({ left: 10, top: 400, width: 32, height: 32 }),
    closest: () => ({
      getBoundingClientRect: () => ({ top: 380 }),
      querySelector: () => ({ click() {} }),
    }),
    contains: () => false,
  }
  const react = {
    Component: class { constructor(props) { this.props = props; this.state = {} } },
    Fragment: 'fragment',
    memo: fn => fn,
    createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat() } }),
    useState: (initial) => {
      const idx = fiber.index++
      if (!(idx in fiber.slots)) fiber.slots[idx] = { value: typeof initial === 'function' ? initial() : initial }
      const cell = fiber.slots[idx]
      return [cell.value, next => { cell.value = typeof next === 'function' ? next(cell.value) : next }]
    },
    useRef: (initial) => {
      const idx = fiber.index++
      if (!(idx in fiber.slots)) fiber.slots[idx] = { current: initial === null ? fakeButton : initial }
      return fiber.slots[idx]
    },
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useId: () => 'id-1',
    useSyncExternalStore: (_sub, snap) => snap(),
    createContext: value => ({ _default: value, Provider: ({ children }) => children }),
    useContext: ctx => ctx?._default,
  }
  const reactDom = {
    createPortal: (children) => ({ type: 'portal', props: { children } }),
  }
  class FakeFile {
    constructor(parts, name, opts = {}) {
      this.parts = parts
      this.name = name
      this.type = opts.type ?? ''
      this.size = parts.reduce((sum, p) => sum + (p?.byteLength ?? p?.length ?? 0), 0)
    }
  }
  const win = {
    innerHeight: 800,
    visualViewport: null,
    addEventListener() {},
    removeEventListener() {},
    ...(dsBotApp ? { dsBotApp } : {}),
  }
  const mod = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    require: (id) => (id === 'react' ? react : id === 'react-dom' ? reactDom : {}),
    window: win,
    document: { body: {}, documentElement: {} },
    File: FakeFile,
    Uint8Array,
    ArrayBuffer,
    console,
    setTimeout,
    clearTimeout,
    atob: b64 => Buffer.from(b64, 'base64').toString('binary'),
  })
  const render = (Component, props) => {
    fiber.index = 0
    return Component(props)
  }
  const resetFiber = () => { fiber = { index: 0, slots: [] } }
  return { exports: mod.exports, render, resetFiber, FakeFile }
}

test('ComposerPlus shows Screenshot menu item only when window.dsBotApp.captureScreen is available', () => {
  const roster = {
    prefs: {},
    byId: { 'bot-1': { id: 'bot-1' } },
    roomsById: {},
  }
  const baseProps = {
    sessionId: 'bot-1',
    inputActions: {},
    useRoster: sel => sel(roster),
    actions: { canReferenceChat: () => false, openSettings: () => {} },
  }

  // Desktop environment: captureScreen available
  let captured = 0
  const desktop = makeHarness({ captureScreen: async () => ({ ok: false, canceled: true }) })
  const props = { ...baseProps, onCaptureScreen: () => { captured += 1 } }
  let tree = desktop.render(desktop.exports.ComposerPlus, props)
  const trigger = findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-plus')[0]
  assert.ok(trigger, 'Bot ComposerPlus trigger button renders')
  trigger.props.onClick()
  tree = desktop.render(desktop.exports.ComposerPlus, props)
  const items = findAll(tree, n => n.type === 'button' && n.props?.role === 'menuitem')
  const labels = items.map(textOf)
  assert.ok(labels.includes('Add files'), 'Add files item present')
  assert.ok(labels.includes('Screenshot'), 'Screenshot item present in desktop mode')
  items.find(n => textOf(n) === 'Screenshot').props.onClick()
  assert.equal(captured, 1, 'Clicking Screenshot invokes onCaptureScreen')

  // Disabled composer hides Screenshot menu item (matching AgentComposerPlus)
  desktop.resetFiber()
  const disabledProps = { ...props, disabled: true }
  let disabledTree = desktop.render(desktop.exports.ComposerPlus, disabledProps)
  findAll(disabledTree, n => n.type === 'button' && n.props?.className === 'bt-plus')[0].props.onClick()
  disabledTree = desktop.render(desktop.exports.ComposerPlus, disabledProps)
  const disabledLabels = findAll(disabledTree, n => n.type === 'button' && n.props?.role === 'menuitem').map(textOf)
  assert.equal(disabledLabels.includes('Screenshot'), false, 'Screenshot hidden in Bot mode when composer is disabled')

  // Web-only environment: no window.dsBotApp
  const web = makeHarness(null)
  let webTree = web.render(web.exports.ComposerPlus, props)
  findAll(webTree, n => n.type === 'button' && n.props?.className === 'bt-plus')[0].props.onClick()
  webTree = web.render(web.exports.ComposerPlus, props)
  const webLabels = findAll(webTree, n => n.type === 'button' && n.props?.role === 'menuitem').map(textOf)
  assert.ok(webLabels.includes('Add files'))
  assert.equal(webLabels.includes('Screenshot'), false, 'Screenshot hidden when window.dsBotApp is absent')
})

test('AgentComposerPlus shows Screenshot menu item only when window.dsBotApp.captureScreen is available', () => {
  const baseProps = {
    disabled: false,
    fileInput: { current: { click() {} } },
    actions: { openFiles: () => {}, canOpenTerminal: () => false },
  }

  // Desktop environment
  let captured = 0
  const desktop = makeHarness({ captureScreen: async () => ({ ok: false, canceled: true }) })
  const props = { ...baseProps, onCaptureScreen: () => { captured += 1 } }
  let tree = desktop.render(desktop.exports.AgentComposerPlus, props)
  findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-plus')[0].props.onClick()
  tree = desktop.render(desktop.exports.AgentComposerPlus, props)
  const items = findAll(tree, n => n.type === 'button' && n.props?.role === 'menuitem')
  const labels = items.map(textOf)
  assert.ok(labels.includes('Add files'))
  assert.ok(labels.includes('Screenshot'), 'Screenshot item present in Classic mode on desktop')
  items.find(n => textOf(n) === 'Screenshot').props.onClick()
  assert.equal(captured, 1, 'Clicking Screenshot in Classic mode invokes onCaptureScreen')

  // Web-only environment
  const web = makeHarness(null)
  let webTree = web.render(web.exports.AgentComposerPlus, props)
  findAll(webTree, n => n.type === 'button' && n.props?.className === 'bt-plus')[0].props.onClick()
  webTree = web.render(web.exports.AgentComposerPlus, props)
  const webLabels = findAll(webTree, n => n.type === 'button' && n.props?.role === 'menuitem').map(textOf)
  assert.equal(webLabels.includes('Screenshot'), false, 'Screenshot hidden in Classic mode when window.dsBotApp is absent')
})

test('captureResultToFile converts PNG bytes or base64 capture payloads into image/png File instances', () => {
  const { exports, FakeFile } = makeHarness(null)
  const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
  const fileFromBytes = exports.captureResultToFile({
    ok: true,
    bytes,
    mime: 'image/png',
    name: 'screenshot-1.png',
  })
  assert.ok(fileFromBytes instanceof FakeFile)
  assert.equal(fileFromBytes.name, 'screenshot-1.png')
  assert.equal(fileFromBytes.type, 'image/png')
  assert.equal(fileFromBytes.size, 8)

  const fileFromBase64 = exports.captureResultToFile({
    ok: true,
    base64: Buffer.from(bytes).toString('base64'),
  })
  assert.ok(fileFromBase64 instanceof FakeFile)
  assert.equal(fileFromBase64.name, 'screenshot.png')
  assert.equal(fileFromBase64.type, 'image/png')
  assert.equal(fileFromBase64.size, 8)

  assert.equal(exports.captureResultToFile({ ok: false, canceled: true }), null)
  assert.equal(exports.captureResultToFile({ ok: true, bytes: new Uint8Array(0) }), null)

  // ArrayBuffer view (e.g. DataView) with byteOffset is handled accurately
  const viewBuf = new Uint8Array([0, 0, ...bytes, 0]).buffer
  const fileFromView = exports.captureResultToFile({
    ok: true,
    bytes: new DataView(viewBuf, 2, bytes.length),
    name: 'view.png',
  })
  assert.ok(fileFromView instanceof FakeFile)
  assert.equal(fileFromView.name, 'view.png')
  assert.equal(fileFromView.size, 8)
})

test('ComposerPlus inline fallback passes localized labels and surfaces permission-denied notice', async () => {
  const roster = {
    prefs: {},
    byId: { 'bot-1': { id: 'bot-1' } },
    roomsById: {},
  }
  const calls = []
  const notices = []
  const desktop = makeHarness({
    captureScreen: async (opts) => {
      calls.push(opts)
      return { ok: false, error: 'permission-denied' }
    },
  })
  const props = {
    sessionId: 'bot-1',
    inputActions: {},
    useRoster: sel => sel(roster),
    actions: {
      canReferenceChat: () => false,
      openSettings: () => {},
      notice: (msg, opts) => { notices.push([msg, opts]) },
    },
  }
  let tree = desktop.render(desktop.exports.ComposerPlus, props)
  findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-plus')[0].props.onClick()
  tree = desktop.render(desktop.exports.ComposerPlus, props)
  const items = findAll(tree, n => n.type === 'button' && n.props?.role === 'menuitem')
  items.find(n => textOf(n) === 'Screenshot').props.onClick()
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.labels?.cancel, 'Cancel')
  assert.equal(calls[0]?.labels?.confirm, 'Confirm')
  assert.ok(calls[0]?.labels?.instruction)
  assert.equal(notices.length, 1)
  assert.match(notices[0][0], /Screen Recording/)
  assert.equal(notices[0][1]?.tone, 'warn')
})

test('ComposerVoice toggleMic catches lazy speech chunk rejection and surfaces dictation notice', async () => {
  const { outputFiles: voiceOut } = await build({
    stdin: {
      contents: `export { ComposerVoice } from '../ds-bot/src/client/composer.js'`,
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
      loader: 'js',
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    nodePaths: [fileURLToPath(new URL('../node_modules', import.meta.url))],
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom'],
    plugins: [{
      name: 'voice-chunk-reject-stub',
      setup(bundler) {
        bundler.onResolve({ filter: /\/speech\.js$/ }, () => ({ path: 'speech-reject.js', namespace: 'stub' }))
        bundler.onLoad({ filter: /^speech-reject\.js$/, namespace: 'stub' }, () => ({
          contents: `
            export const openCapture = () => Promise.reject(new Error('ChunkLoadError: speech.js failed'))
            export const startHostDictation = () => Promise.reject(new Error('ChunkLoadError: speech.js failed'))
            export const completeHostDictation = () => Promise.resolve()
          `,
          loader: 'js',
        }))
        bundler.onResolve({ filter: /(dsh-primitives|primitives)\.js$/ }, () => ({ path: 'primitives.js', namespace: 'stub' }))
        bundler.onLoad({ filter: /^primitives\.js$/, namespace: 'stub' }, () => ({
          contents: `
            export const fileExtension = name => String(name ?? '').split('.').pop() ?? ''
            export const fileSizeText = bytes => String(bytes) + ' B'
            export const writeClipboard = async () => true
            export const FishLogo = () => null
            export const MarkdownText = () => null
            export const JsonBlock = () => null
          `,
          loader: 'js',
        }))
      },
    }],
  })

  const notices = []
  let fiber = { index: 0, slots: [] }
  const react = {
    Component: class { constructor(props) { this.props = props; this.state = {} } },
    Fragment: 'fragment',
    memo: fn => fn,
    createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat() } }),
    useState: (initial) => {
      const idx = fiber.index++
      if (!(idx in fiber.slots)) fiber.slots[idx] = { value: typeof initial === 'function' ? initial() : initial }
      const cell = fiber.slots[idx]
      return [cell.value, next => { cell.value = typeof next === 'function' ? next(cell.value) : next }]
    },
    useRef: (initial) => {
      const idx = fiber.index++
      if (!(idx in fiber.slots)) fiber.slots[idx] = { current: initial }
      return fiber.slots[idx]
    },
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useId: () => 'id-v',
    useSyncExternalStore: (_sub, snap) => snap(),
    createContext: value => ({ _default: value, Provider: ({ children }) => children }),
    useContext: ctx => ctx?._default,
  }
  const mod = { exports: {} }
  runInNewContext(voiceOut[0].text, {
    module: mod,
    exports: mod.exports,
    require: id => (id === 'react' ? react : {}),
    window: { dsBotApp: {}, addEventListener() {}, removeEventListener() {} },
    document: { body: {}, documentElement: {}, querySelector: () => null },
    console,
    setTimeout,
    clearTimeout,
    AbortController,
  })

  const tree = mod.exports.ComposerVoice({
    sessionId: 'bot-1',
    inputActions: {},
    useUi: sel => sel({ voice: null, quote: null, draft: null }),
    useRoster: sel => sel({ byId: {}, bots: [] }),
    actions: {
      speech: () => ({}),
      hasPluginMic: () => false,
      notice: (msg, opts) => { notices.push([msg, opts]) },
      clearQuote: () => {},
      clearDraftInsert: () => {},
      openVoice: () => {},
    },
  })
  const micBtn = findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-mic')[0]
  assert.ok(micBtn, 'Mic button renders')
  micBtn.props.onClick()
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(notices.length, 1, 'Chunk load rejection must surface a notice instead of failing silently')
  assert.equal(notices[0][0], "Couldn't start dictation")
  assert.equal(notices[0][1]?.tone, 'warn')
})

test('ComposerVoice finishHostDictation catches lazy speech chunk rejection, cancels capture, and surfaces notice', async () => {
  const { outputFiles: voiceOut } = await build({
    stdin: {
      contents: `export { ComposerVoice } from '../ds-bot/src/client/composer.js'`,
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
      loader: 'js',
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    nodePaths: [fileURLToPath(new URL('../node_modules', import.meta.url))],
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom'],
    plugins: [{
      name: 'voice-finish-chunk-reject-stub',
      setup(bundler) {
        bundler.onResolve({ filter: /\/speech\.js$/ }, () => ({ path: 'speech-finish-reject.js', namespace: 'stub' }))
        bundler.onLoad({ filter: /^speech-finish-reject\.js$/, namespace: 'stub' }, () => ({
          contents: `
            export const openCapture = () => Promise.reject(new Error('ChunkLoadError: speech.js failed'))
            export const startHostDictation = async ({ onStarted }) => {
              onStarted({}, {
                level: () => 0,
                cancel: () => { globalThis.__capCanceled = (globalThis.__capCanceled || 0) + 1 },
                finish: async () => null,
              }, 60000)
            }
            export const completeHostDictation = () => Promise.reject(new Error('ChunkLoadError: speech.js failed'))
          `,
          loader: 'js',
        }))
        bundler.onResolve({ filter: /(dsh-primitives|primitives)\.js$/ }, () => ({ path: 'primitives.js', namespace: 'stub' }))
        bundler.onLoad({ filter: /^primitives\.js$/, namespace: 'stub' }, () => ({
          contents: `
            export const fileExtension = name => String(name ?? '').split('.').pop() ?? ''
            export const fileSizeText = bytes => String(bytes) + ' B'
            export const writeClipboard = async () => true
            export const FishLogo = () => null
            export const MarkdownText = () => null
            export const JsonBlock = () => null
          `,
          loader: 'js',
        }))
      },
    }],
  })

  const notices = []
  let fiber = { index: 0, slots: [] }
  const react = {
    Component: class { constructor(props) { this.props = props; this.state = {} } },
    Fragment: 'fragment',
    memo: fn => fn,
    createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat() } }),
    useState: (initial) => {
      const idx = fiber.index++
      if (!(idx in fiber.slots)) fiber.slots[idx] = { value: typeof initial === 'function' ? initial() : initial }
      const cell = fiber.slots[idx]
      return [cell.value, next => { cell.value = typeof next === 'function' ? next(cell.value) : next }]
    },
    useRef: (initial) => {
      const idx = fiber.index++
      if (!(idx in fiber.slots)) fiber.slots[idx] = { current: initial }
      return fiber.slots[idx]
    },
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useId: () => 'id-v2',
    useSyncExternalStore: (_sub, snap) => snap(),
    createContext: value => ({ _default: value, Provider: ({ children }) => children }),
    useContext: ctx => ctx?._default,
  }
  const sandbox = {
    module: { exports: {} },
    require: id => (id === 'react' ? react : {}),
    window: { dsBotApp: {}, addEventListener() {}, removeEventListener() {} },
    document: { body: {}, documentElement: {}, querySelector: () => null },
    console,
    setTimeout,
    clearTimeout,
    AbortController,
  }
  sandbox.exports = sandbox.module.exports
  sandbox.globalThis = sandbox
  runInNewContext(voiceOut[0].text, sandbox)

  const props = {
    sessionId: 'bot-1',
    inputActions: {},
    useUi: sel => sel({ voice: null, quote: null, draft: null }),
    useRoster: sel => sel({ byId: {}, bots: [] }),
    actions: {
      speech: () => ({}),
      hasPluginMic: () => false,
      notice: (msg, opts) => { notices.push([msg, opts]) },
      clearQuote: () => {},
      clearDraftInsert: () => {},
      openVoice: () => {},
    },
  }
  const render = () => {
    fiber.index = 0
    return sandbox.module.exports.ComposerVoice(props)
  }

  let tree = render()
  const micBtn = findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-mic')[0]
  assert.ok(micBtn, 'Mic button renders')
  micBtn.props.onClick()
  await new Promise(resolve => setImmediate(resolve))

  tree = render()
  const stopBtn = findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-rec-done')[0]
  assert.ok(stopBtn, 'Stop dictation button renders')
  stopBtn.props.onClick()
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(sandbox.__capCanceled, 1, 'Capture is canceled when completeHostDictation rejects')
  assert.equal(notices.length, 1, 'Chunk load rejection on finish must surface a notice')
  assert.equal(notices[0][0], "Couldn't reach the speech service")
  assert.equal(notices[0][1]?.tone, 'warn')
})

test('runScreenCapture forwards chunk load failure to onError and onFinally without unhandled rejection', async () => {
  const { outputFiles: capOut } = await build({
    stdin: {
      contents: `export { runScreenCapture } from '../ds-bot/src/client/composer.js'`,
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
      loader: 'js',
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    nodePaths: [fileURLToPath(new URL('../node_modules', import.meta.url))],
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom'],
    plugins: [{
      name: 'capture-chunk-reject-stub',
      setup(bundler) {
        bundler.onResolve({ filter: /\/screen-capture-client\.js$/ }, () => ({ path: 'capture-reject.js', namespace: 'stub' }))
        bundler.onLoad({ filter: /^capture-reject\.js$/, namespace: 'stub' }, () => ({
          contents: `throw new Error('ChunkLoadError: screen-capture-client failed')`,
          loader: 'js',
        }))
        bundler.onResolve({ filter: /(dsh-primitives|primitives)\.js$/ }, () => ({ path: 'primitives.js', namespace: 'stub' }))
        bundler.onLoad({ filter: /^primitives\.js$/, namespace: 'stub' }, () => ({
          contents: `
            export const fileExtension = name => String(name ?? '').split('.').pop() ?? ''
            export const fileSizeText = bytes => String(bytes) + ' B'
            export const writeClipboard = async () => true
            export const FishLogo = () => null
            export const MarkdownText = () => null
            export const JsonBlock = () => null
          `,
          loader: 'js',
        }))
      },
    }],
  })
  const mod = { exports: {} }
  runInNewContext(capOut[0].text, {
    module: mod,
    exports: mod.exports,
    require: () => ({}),
    window: {},
    console,
  })
  const errors = []
  let finallyCalled = 0
  await mod.exports.runScreenCapture({
    onError: msg => errors.push(msg),
    onFinally: () => { finallyCalled += 1 },
  })
  assert.deepEqual(errors, ['Couldn’t capture screen'])
  assert.equal(finallyCalled, 1)
})

test('ComposerPlus inline fallback ignores capture results/errors after session switch, disabled, or unmount', async () => {
  const roster = {
    prefs: {},
    byId: { 'bot-1': { id: 'bot-1' }, 'bot-2': { id: 'bot-2' } },
    roomsById: {},
  }
  const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
  let pendingResolve = null
  const notices = []
  let dispatchedChanges = 0

  // Custom harness that tracks DataTransfer, fileInput dispatchEvent, and effect cleanups
  let fiber = { index: 0, slots: [] }
  const cleanups = []
  const fakeInput = {
    files: null,
    click() {},
    dispatchEvent(ev) { if (ev?.type === 'change') dispatchedChanges += 1 },
  }
  const fakeButton = {
    getBoundingClientRect: () => ({ left: 10, top: 400, width: 32, height: 32 }),
    closest: () => ({
      getBoundingClientRect: () => ({ top: 380 }),
      querySelector: () => fakeInput,
    }),
    contains: () => false,
  }
  const react = {
    Component: class { constructor(props) { this.props = props; this.state = {} } },
    Fragment: 'fragment',
    memo: fn => fn,
    createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat() } }),
    useState: (initial) => {
      const idx = fiber.index++
      if (!(idx in fiber.slots)) fiber.slots[idx] = { value: typeof initial === 'function' ? initial() : initial }
      const cell = fiber.slots[idx]
      return [cell.value, next => { cell.value = typeof next === 'function' ? next(cell.value) : next }]
    },
    useRef: (initial) => {
      const idx = fiber.index++
      if (!(idx in fiber.slots)) fiber.slots[idx] = { current: initial === null ? fakeButton : initial }
      return fiber.slots[idx]
    },
    useEffect: (fn, deps) => {
      if (Array.isArray(deps) && deps.length === 0 && cleanups.length === 0) {
        const cleanup = fn()
        if (typeof cleanup === 'function') cleanups.push(cleanup)
      }
    },
    useLayoutEffect: () => {},
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useId: () => 'id-guard',
    useSyncExternalStore: (_sub, snap) => snap(),
    createContext: value => ({ _default: value, Provider: ({ children }) => children }),
    useContext: ctx => ctx?._default,
  }
  class FakeFile {
    constructor(parts, name, opts = {}) { this.parts = parts; this.name = name; this.type = opts.type ?? '' }
  }
  class FakeDataTransfer {
    constructor() { this._files = []; this.items = { add: f => this._files.push(f) } }
    get files() { return this._files }
  }
  class FakeEvent {
    constructor(type, opts) { this.type = type; this.bubbles = Boolean(opts?.bubbles) }
  }
  const mod = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    require: id => (id === 'react' ? react : id === 'react-dom' ? { createPortal: c => ({ type: 'portal', props: { children: c } }) } : {}),
    window: {
      innerHeight: 800,
      visualViewport: null,
      addEventListener() {},
      removeEventListener() {},
      dsBotApp: { captureScreen: () => new Promise((resolve) => { pendingResolve = resolve }) },
    },
    document: { body: {}, documentElement: {} },
    File: FakeFile,
    DataTransfer: FakeDataTransfer,
    Event: FakeEvent,
    Uint8Array,
    ArrayBuffer,
    console,
    setTimeout,
    clearTimeout,
  })
  const render = (props) => { fiber.index = 0; return mod.exports.ComposerPlus(props) }
  const baseProps = {
    sessionId: 'bot-1',
    disabled: false,
    inputActions: {},
    useRoster: sel => sel(roster),
    actions: { canReferenceChat: () => false, openSettings: () => {}, notice: (m, o) => notices.push([m, o]) },
  }

  // 1. Switch sessionId while capture is pending -> file must NOT be dispatched
  let tree = render(baseProps)
  findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-plus')[0].props.onClick()
  tree = render(baseProps)
  findAll(tree, n => n.type === 'button' && n.props?.role === 'menuitem').find(n => textOf(n) === 'Screenshot').props.onClick()
  await new Promise(r => setImmediate(r))
  assert.equal(typeof pendingResolve, 'function')
  render({ ...baseProps, sessionId: 'bot-2' })
  pendingResolve({ ok: true, bytes: pngBytes, mime: 'image/png', name: 'chat-a.png' })
  await new Promise(r => setImmediate(r))
  assert.equal(dispatchedChanges, 0, 'screenshot from bot-1 must not land in bot-2 after session switch')

  // 2. Disable composer while capture is pending -> error notice must NOT fire
  pendingResolve = null
  tree = render(baseProps)
  findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-plus')[0].props.onClick()
  tree = render(baseProps)
  findAll(tree, n => n.type === 'button' && n.props?.role === 'menuitem').find(n => textOf(n) === 'Screenshot').props.onClick()
  await new Promise(r => setImmediate(r))
  render({ ...baseProps, disabled: true })
  pendingResolve({ ok: false, error: 'capture-failed' })
  await new Promise(r => setImmediate(r))
  assert.equal(notices.length, 0, 'capture error must not surface after composer becomes disabled')

  // 3. Unmount while capture is pending -> file must NOT be dispatched
  pendingResolve = null
  tree = render(baseProps)
  findAll(tree, n => n.type === 'button' && n.props?.className === 'bt-plus')[0].props.onClick()
  tree = render(baseProps)
  findAll(tree, n => n.type === 'button' && n.props?.role === 'menuitem').find(n => textOf(n) === 'Screenshot').props.onClick()
  await new Promise(r => setImmediate(r))
  for (const cleanup of cleanups) cleanup()
  pendingResolve({ ok: true, bytes: pngBytes, mime: 'image/png', name: 'unmounted.png' })
  await new Promise(r => setImmediate(r))
  assert.equal(dispatchedChanges, 0, 'screenshot must not dispatch after ComposerPlus unmounts')
})

test('runScreenCapture invokes onError when main process returns ok:true with empty or invalid bytes', async () => {
  const errors = []
  const files = []
  let finallyCount = 0
  const harness = makeHarness({
    captureScreen: async () => ({ ok: true, bytes: new Uint8Array(0), mime: 'image/png', name: 'empty.png' }),
  })
  await harness.exports.runScreenCapture({
    onFile: (f) => { files.push(f) },
    onError: (msg) => { errors.push(msg) },
    onFinally: () => { finallyCount += 1 },
  })
  assert.equal(files.length, 0)
  assert.equal(errors.length, 1)
  assert.equal(errors[0], 'Couldn’t capture screen')
  assert.equal(finallyCount, 1)

  const invalidHarness = makeHarness({
    captureScreen: async () => ({ ok: true, bytes: 'not-bytes' }),
  })
  const invalidErrors = []
  await invalidHarness.exports.runScreenCapture({
    onFile: (f) => { files.push(f) },
    onError: (msg) => { invalidErrors.push(msg) },
  })
  assert.equal(files.length, 0)
  assert.deepEqual(invalidErrors, ['Couldn’t capture screen'])
})

test('runScreenCapture invokes onFinally even when window.dsBotApp.captureScreen is absent', async () => {
  let finallyCount = 0
  const errors = []
  const webHarness = makeHarness(null)
  await webHarness.exports.runScreenCapture({
    onError: (msg) => { errors.push(msg) },
    onFinally: () => { finallyCount += 1 },
  })
  assert.equal(errors.length, 0)
  assert.equal(finallyCount, 1, 'onFinally must run when window.dsBotApp is absent')

  const noFnHarness = makeHarness({})
  await noFnHarness.exports.runScreenCapture({
    onError: (msg) => { errors.push(msg) },
    onFinally: () => { finallyCount += 1 },
  })
  assert.equal(errors.length, 0)
  assert.equal(finallyCount, 2, 'onFinally must run when captureScreen is not a function')
})


