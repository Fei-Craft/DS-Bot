import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import * as acorn from 'acorn'
import { build } from 'esbuild'
import * as TUPLE_IDX from '../ui/src/composer-tuple-indices.js'

async function loadComposerSubmitWithSlashStub() {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        export { executeNewPartStage, runComposerSubmit } from './app/ui/src/composer-submit.js'
      `,
      resolveDir: fileURLToPath(new URL('../..', import.meta.url)),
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
      name: 'composer-submit-slash-stub',
      setup(bundler) {
        bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({ path: 'dsh-primitives.js', namespace: 'stub' }))
        bundler.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: `export const fileSizeText = () => '0 B'; export const fileExtension = () => ''`,
          loader: 'js',
        }))
        bundler.onResolve({ filter: /^\.\/retryable-lazy\.js$/ }, () => ({
          path: 'retryable-lazy.js',
          namespace: 'lazy-stub',
        }))
        bundler.onLoad({ filter: /.*/, namespace: 'lazy-stub' }, () => ({
          contents: `
            export function createChunkLoader(importFn, chunkPattern) {
              return (attempt = 0) => {
                const state = globalThis.__slashStubState
                state.attempts.push({ attempt, pattern: String(chunkPattern) })
                if (state.failNext > 0) {
                  state.failNext -= 1
                  return Promise.reject(new Error('Failed to fetch dynamically imported module'))
                }
                if (typeof state.delayImport === 'function') {
                  return state.delayImport().then(() => importFn())
                }
                return importFn()
              }
            }
          `,
          loader: 'js',
        }))
        bundler.onResolve({ filter: /^\.\/composer-submit-slash\.js$/ }, () => ({
          path: 'composer-submit-slash.js',
          namespace: 'slash-stub',
        }))
        bundler.onLoad({ filter: /.*/, namespace: 'slash-stub' }, () => ({
          contents: `
            const state = globalThis.__slashStubState
            export async function executeNewPartStage(ctx, effectiveLine) {
              state.newPartCalls.push(effectiveLine)
              return true
            }
            export async function runSlashCommandStages(ctx, snap) {
              state.slashCalls.push(snap[1])
              if (typeof state.onSlashStages === 'function') {
                return state.onSlashStages(ctx, snap)
              }
              return true
            }
          `,
          loader: 'js',
        }))
      },
    }],
  })

  const slashStubState = { attempts: [], failNext: 0, delayImport: null, onSlashStages: null, newPartCalls: [], slashCalls: [] }
  const module = { exports: {} }
  const sandbox = {
    module,
    exports: module.exports,
    require: (id) => {
      if (id === 'react') return { createElement: () => null, lazy: fn => fn, Suspense: () => null, useRef: v => ({ current: v }) }
      if (id === 'react-dom') return { createPortal: x => x }
      throw new Error(`Unexpected require: ${id}`)
    },
    console,
    setTimeout,
    clearTimeout,
    URL,
    Date,
    Promise,
    Error,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Math,
    __slashStubState: slashStubState,
  }
  sandbox.globalThis = sandbox
  sandbox.window = sandbox
  runInNewContext(outputFiles[0].text, sandbox, { filename: 'composer-submit.test.cjs' })
  return { ...module.exports, slashStubState }
}

async function loadRealSlashModule() {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        export { runSlashCommandStages } from './app/ui/src/composer-submit-slash.js'
      `,
      resolveDir: fileURLToPath(new URL('../..', import.meta.url)),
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
      name: 'real-slash-stubs',
      setup(bundler) {
        bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({ path: 'dsh-primitives.js', namespace: 'stub' }))
        bundler.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: `export const fileSizeText = () => '0 B'; export const fileExtension = () => ''`,
          loader: 'js',
        }))
        bundler.onResolve({ filter: /side-model\.js$/ }, () => ({ path: 'side-model.js', namespace: 'side-stub' }))
        bundler.onLoad({ filter: /.*/, namespace: 'side-stub' }, () => ({
          contents: `
            export const parseSideLine = (line) => line.startsWith('/side') ? { args: line.slice(5).trim(), bare: false } : null
            export const matchSideEnter = async () => ({ claim: true })
            export const submitSide = async (payload) => {
              globalThis.__realSlashState.sideSubmits.push(payload)
              return { kind: 'success' }
            }
          `,
          loader: 'js',
        }))
        bundler.onResolve({ filter: /^\.\/composer-menus\.js$/ }, () => ({ path: 'composer-menus.js', namespace: 'menus-stub' }))
        bundler.onLoad({ filter: /.*/, namespace: 'menus-stub' }, () => ({
          contents: `
            export const loadComposerMenus = async () => {
              const state = globalThis.__realSlashState
              if (typeof state.delayMenus === 'function') await state.delayMenus()
              return { buildSlashCommands: () => state.bareCommands ?? [] }
            }
            export const resolveClassicCommand = (token, commands) => (commands ?? []).find(c => c.name === token) ?? null
          `,
          loader: 'js',
        }))
      },
    }],
  })

  const realSlashState = { sideSubmits: [], delayMenus: null, bareCommands: [] }
  const module = { exports: {} }
  const sandbox = {
    module,
    exports: module.exports,
    require: (id) => {
      if (id === 'react') return { createElement: () => null, lazy: fn => fn, Suspense: () => null, useRef: v => ({ current: v }) }
      if (id === 'react-dom') return { createPortal: x => x }
      throw new Error(`Unexpected require: ${id}`)
    },
    console,
    setTimeout,
    clearTimeout,
    URL,
    Date,
    Promise,
    Error,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Math,
    __realSlashState: realSlashState,
  }
  sandbox.globalThis = sandbox
  sandbox.window = sandbox
  runInNewContext(outputFiles[0].text, sandbox, { filename: 'composer-submit-slash.test.cjs' })
  return { ...module.exports, realSlashState }
}

function makeSubmitCtx({
  text = '/side hello',
  mounted = true,
  chatKey = 'chat-1',
  isAgentChat = false,
  actions = {},
  items = [],
  onSend,
  setError,
  setText = () => {},
  setCaret = () => {},
  setQuotes = () => {},
  setAttachments = () => {},
}) {
  const rt = { mounted, chatKey, roster: null, lastSubmitAt: 0 }
  const dr = []
  dr[1] = setText
  dr[2] = { current: text }
  dr[3] = setCaret
  dr[5] = { current: [] }
  dr[11] = setQuotes
  dr[12] = { current: 1 }
  dr[13] = { current: 1 }
  dr[14] = { current: null }
  dr[15] = { current: 0 }
  dr[16] = { current: false }
  dr[17] = () => {}
  const att = []
  att[1] = { current: items }
  att[9] = setAttachments
  att[11] = { current: new Set(items.map(i => i.previewUrl).filter(Boolean)) }
  att[12] = { current: new Map() }
  att[14] = { current: new Map() }
  const cl = []
  cl[20] = () => {}
  // [rt, originSessionId, originChatId, originDraftId, originChatKey, disabled, isAgentChat, actions, onSend, setError, dr, att, fs, cl]
  return [rt, 'sess-1', 'chat-1', 'chat-1', chatKey, false, isAgentChat, actions, onSend, setError, dr, att, [], cl]
}

test('runComposerSubmit catches slash-chunk load failure, surfaces error, and retries cleanly on next submit', async () => {
  const { runComposerSubmit, slashStubState } = await loadComposerSubmitWithSlashStub()
  slashStubState.failNext = 1

  const errors = []
  let sendCalls = 0
  const ctx = makeSubmitCtx({
    text: '/side test question',
    onSend: async () => { sendCalls += 1 },
    setError: msg => errors.push(msg),
  })

  // First submit fails dynamic import: must not reject, must show error, must not fall through to onSend.
  await runComposerSubmit(ctx)
  assert.equal(sendCalls, 0)
  assert.equal(slashStubState.slashCalls.length, 0)
  assert.ok(
    errors.some(e => typeof e === 'string' && e.includes('Failed to fetch dynamically imported module')),
    `expected chunk load error to be surfaced via setError, got: ${JSON.stringify(errors)}`,
  )

  // Second submit retries via createChunkLoader and succeeds.
  errors.length = 0
  await runComposerSubmit(ctx)
  assert.equal(sendCalls, 0)
  assert.deepEqual(slashStubState.slashCalls, ['/side test question'])
  assert.deepEqual(slashStubState.attempts.map(a => a.attempt), [0, 1])
  assert.deepEqual(errors, [null])
})

test('executeNewPartStage catches slash-chunk load failure, surfaces error, and retries cleanly on next call', async () => {
  const { executeNewPartStage, slashStubState } = await loadComposerSubmitWithSlashStub()
  slashStubState.failNext = 1

  const errors = []
  const ctx = makeSubmitCtx({
    text: '/new-part @Bot',
    onSend: async () => {},
    setError: msg => errors.push(msg),
  })

  // First call fails dynamic import: must not reject, must surface error, must return true.
  const handledOnFailure = await executeNewPartStage(ctx, '/new-part @Bot')
  assert.equal(handledOnFailure, true)
  assert.equal(slashStubState.newPartCalls.length, 0)
  assert.ok(
    errors.some(e => typeof e === 'string' && e.includes('Failed to fetch dynamically imported module')),
    `expected chunk load error to be surfaced via setError, got: ${JSON.stringify(errors)}`,
  )

  // Second call retries via createChunkLoader and succeeds.
  const handledOnRetry = await executeNewPartStage(ctx, '/new-part @Bot')
  assert.equal(handledOnRetry, true)
  assert.deepEqual(slashStubState.newPartCalls, ['/new-part @Bot'])
  assert.deepEqual(slashStubState.attempts.map(a => a.attempt), [0, 1])
})

test('runComposerSubmit aborts without clearing draft or calling onSend if chat switches or draft edits during slash chunk load', async () => {
  const { runComposerSubmit, slashStubState } = await loadComposerSubmitWithSlashStub()
  let releaseImport
  slashStubState.delayImport = () => new Promise((resolve) => { releaseImport = resolve })
  slashStubState.onSlashStages = async () => false

  const clearedTexts = []
  let sendCalls = 0
  const ctx = makeSubmitCtx({
    text: '/not-a-command',
    onSend: async () => { sendCalls += 1 },
    setError: () => {},
    setText: v => clearedTexts.push(v),
  })

  const pending = runComposerSubmit(ctx)
  // User switches to chat-2 and types new text while slash chunk is still loading.
  ctx[0].chatKey = 'chat-2'
  ctx[10][2].current = 'new draft in chat 2'
  releaseImport()
  await pending

  assert.equal(sendCalls, 0)
  assert.equal(slashStubState.slashCalls.length, 0)
  assert.deepEqual(clearedTexts, [])
  assert.equal(ctx[10][2].current, 'new draft in chat 2')

  // Also verify editSeq change in the same chat aborts before Stage 5.
  slashStubState.delayImport = null
  slashStubState.onSlashStages = async (c) => {
    c[10][12].current += 1
    c[10][2].current = 'edited while resolving'
    return false
  }
  const ctx2 = makeSubmitCtx({
    text: '/unknown-cmd',
    onSend: async () => { sendCalls += 1 },
    setError: () => {},
    setText: v => clearedTexts.push(v),
  })
  await runComposerSubmit(ctx2)
  assert.equal(sendCalls, 0)
  assert.deepEqual(clearedTexts, [])
  assert.equal(ctx2[10][2].current, 'edited while resolving')
})

test('tryClassicSlashStage aborts /permission and /feedback without clearing live draft or opening pickers when stale after ensureClassicCommands', async () => {
  const { runSlashCommandStages } = await loadRealSlashModule()

  for (const [cmd, pickerIdx] of [['/permission', 27], ['/feedback', 29]]) {
    let releaseCommands
    const clearedTexts = []
    let pickerOpened = 0
    const ctx = makeSubmitCtx({
      text: cmd,
      isAgentChat: true,
      actions: { runSessionCommand: async () => true },
      onSend: async () => {},
      setError: () => {},
      setText: v => clearedTexts.push(v),
    })
    ctx[13][22] = { current: [] }
    ctx[13][23] = { current: null }
    ctx[13][24] = { current: null }
    ctx[13][25] = () => new Promise((resolve) => { releaseCommands = resolve })
    ctx[13][pickerIdx] = () => { pickerOpened += 1 }

    const snap = [cmd, cmd, [], cmd, [], 'chat-1', 'chat-1', 'chat-1', 'sess-1']
    const pending = runSlashCommandStages(ctx, snap, () => {}, 1, 0)
    // User edits draft while ensureClassicCommands is in flight.
    ctx[10][12].current = 2
    ctx[10][2].current = 'in-progress edit'
    releaseCommands([{ name: cmd.slice(1) }])
    const handled = await pending

    assert.equal(handled, true)
    assert.equal(pickerOpened, 0)
    assert.deepEqual(clearedTexts, [])
    assert.equal(ctx[10][2].current, 'in-progress edit')
  }
})

test('trySideCommandStage passes items to clearUntouchedCommandDraft so attachments and preview URLs are cleaned up', async () => {
  const { runSlashCommandStages, realSlashState } = await loadRealSlashModule()

  const items = [{ id: 'att-1', name: 'pic.png', previewUrl: 'blob:side-1' }]
  const revoked = []
  const attachmentClears = []
  const ctx = makeSubmitCtx({
    text: '/side quick question',
    items,
    onSend: async () => {},
    setError: () => {},
    setAttachments: v => attachmentClears.push(v),
  })
  const snap = ['/side quick question', '/side quick question', [], '/side quick question', items, 'chat-1', 'chat-1', 'chat-1', 'sess-1']

  const handled = await runSlashCommandStages(ctx, snap, url => revoked.push(url), 1, 0)
  assert.equal(handled, true)
  assert.equal(realSlashState.sideSubmits.length, 1)
  assert.deepEqual(revoked, ['blob:side-1'])
  assert.equal(ctx[11][1].current.length, 0)
  assert.equal(attachmentClears.length, 1)
  assert.equal(attachmentClears[0].length, 0)
  assert.equal(ctx[11][11].current.has('blob:side-1'), false)
})

async function loadRealComposerHarness() {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        export { Composer, clearFailedSends } from './app/ui/src/composer-area.js'
        export { ClassicSessionFeedbackDialog } from './app/ui/src/classic-feedback.js'
        export { FailedSendBar } from './app/ui/src/failed-send-bar.js'
      `,
      resolveDir: fileURLToPath(new URL('../..', import.meta.url)),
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
      name: 'real-composer-integration-stubs',
      setup(bundler) {
        bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({ path: 'dsh-primitives.js', namespace: 'prim-stub' }))
        bundler.onLoad({ filter: /.*/, namespace: 'prim-stub' }, () => ({
          contents: `
            export const fileExtension = name => /\\.([^./\\\\]+)$/.exec(String(name ?? ''))?.[1] ?? ''
            export const fileSizeText = bytes => (Number.isFinite(bytes) ? bytes + ' B' : '')
            export const writeClipboard = async () => true
            export const MarkdownText = ({ text }) => text
            export const CopyableText = ({ text }) => text
            export const Shimmer = ({ children }) => children
            export const Spinner = () => null
            export const FishLogo = () => null
            export const InlineNotice = ({ children }) => children
            export const Pill = ({ children }) => children
            export const Button = ({ children }) => children
            export const Tooltip = ({ children }) => children
            export const formatDuration = ms => ms + 'ms'
          `,
          loader: 'js',
        }))
      },
    }],
  })

  let activeTree = null
  let effects = []
  let idSeq = 0
  const depsChanged = (prev, next) => {
    if (!prev || !next || prev.length !== next.length) return true
    for (let i = 0; i < prev.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true
    }
    return false
  }
  const slot = (make) => {
    const idx = activeTree.index++
    return activeTree.slots[idx] ??= make()
  }
  class MiniComponent {
    constructor(props) { this.props = props; this.state = {} }
    setState(next) { this.state = { ...this.state, ...(typeof next === 'function' ? next(this.state, this.props) : next) } }
  }
  const react = {
    Component: MiniComponent,
    Fragment: 'fragment',
    memo: fn => fn,
    lazy: fn => fn,
    Suspense: ({ children }) => children,
    createContext: value => ({ _v: value, Provider: ({ children }) => children }),
    useContext: ctx => ctx?._v,
    useId: () => slot(() => `cs-id-${++idSeq}`),
    createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }),
    useState: (initial) => {
      const cell = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }))
      return [cell.value, next => { cell.value = typeof next === 'function' ? next(cell.value) : next }]
    },
    useRef: initial => slot(() => ({ current: initial })),
    useEffect: (fn, deps) => {
      const cell = slot(() => ({ deps: null, cleanup: null }))
      if (cell.deps === null || deps === undefined || depsChanged(cell.deps, deps)) {
        cell.deps = deps ?? null
        effects.push(() => {
          cell.cleanup?.()
          const c = fn()
          cell.cleanup = typeof c === 'function' ? c : null
        })
      }
    },
    useLayoutEffect: (fn, deps) => react.useEffect(fn, deps),
    useMemo: (fn, deps) => {
      const cell = slot(() => ({ deps: null, value: undefined }))
      if (cell.deps === null || deps === undefined || depsChanged(cell.deps, deps)) {
        cell.deps = deps ?? null
        cell.value = fn()
      }
      return cell.value
    },
    useCallback: (fn, deps) => react.useMemo(() => fn, deps),
    useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
  }

  const storageMap = new Map()
  const localStorage = {
    getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => { storageMap.set(k, String(v)) },
    removeItem: k => { storageMap.delete(k) },
    clear: () => { storageMap.clear() },
  }
  const blobUrls = new Set()
  const revokedUrls = []
  const FakeURL = class extends URL {}
  FakeURL.createObjectURL = () => {
    const u = `blob:real-${blobUrls.size + 1}`
    blobUrls.add(u)
    return u
  }
  FakeURL.revokeObjectURL = (u) => {
    revokedUrls.push(u)
    blobUrls.delete(u)
  }

  const mod = { exports: {} }
  const sandbox = {
    module: mod,
    exports: mod.exports,
    require: (id) => {
      if (id === 'react') return react
      if (id === 'react-dom') return { createPortal: x => x }
      throw new Error(`Unexpected require: ${id}`)
    },
    console,
    window: null,
    document: {
      activeElement: null,
      body: {},
      documentElement: {},
      querySelector: () => null,
      addEventListener() {},
      removeEventListener() {},
    },
    localStorage,
    navigator: { platform: 'Linux', userAgent: 'node' },
    URL: FakeURL,
    Blob,
    File: class FakeFile {
      constructor(parts, name, opts = {}) {
        this._buf = Buffer.concat(parts.map(p => (typeof p === 'string' ? Buffer.from(p) : Buffer.from(p))))
        this.name = name
        this.type = opts.type ?? ''
        this.size = this._buf.length
      }
      async arrayBuffer() { return this._buf.buffer.slice(this._buf.byteOffset, this._buf.byteOffset + this._buf.byteLength) }
    },
    Uint8Array,
    TextEncoder,
    TextDecoder,
    btoa: str => Buffer.from(str, 'binary').toString('base64'),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: fn => { fn(); return 1 },
    cancelAnimationFrame() {},
    fetch: async () => new Response(JSON.stringify({ ok: true, value: { id: 'staged-1' } }), { status: 200 }),
    Date,
    Promise,
    Error,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Math,
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox
  sandbox.addEventListener = () => {}
  sandbox.removeEventListener = () => {}
  runInNewContext(outputFiles[0].text, sandbox, { filename: 'real-composer-submit.test.cjs' })

  const mount = (Component, initialProps) => {
    const states = new Map()
    const renderNode = (node, path) => {
      if (node === null || node === undefined || typeof node !== 'object') return node
      if (Array.isArray(node)) return node.map((child, i) => renderNode(child, `${path}.${i}`))
      if (typeof node.type === 'function') {
        if (node.type.prototype && typeof node.type.prototype.render === 'function') {
          const key = `${path}:${node.type.name || 'cls'}:${node.props?.key ?? ''}`
          let inst = states.get(key)
          if (!inst) {
            inst = new node.type(node.props ?? {})
            states.set(key, inst)
          } else {
            inst.props = node.props ?? {}
          }
          return renderNode(inst.render(), key)
        }
        const key = `${path}:${node.type.name || 'fn'}:${node.props?.key ?? ''}`
        let inst = states.get(key)
        if (!inst) {
          inst = { slots: [], index: 0 }
          states.set(key, inst)
        }
        inst.index = 0
        const prev = activeTree
        activeTree = inst
        let rendered
        try {
          rendered = node.type(node.props ?? {})
        } finally {
          activeTree = prev
        }
        return renderNode(rendered, key)
      }
      if (node.props?.children) {
        return { ...node, props: { ...node.props, children: renderNode(node.props.children, path) } }
      }
      return node
    }
    let props = initialProps
    return {
      render(nextProps = props) {
        props = nextProps
        effects = []
        const out = renderNode({ type: Component, props }, 'root')
        for (const run of effects.splice(0)) run()
        return out
      },
      unmount() {
        for (const inst of states.values()) {
          for (const s of inst.slots ?? []) s?.cleanup?.()
        }
        states.clear()
      },
    }
  }

  const findNodes = (node, predicate, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (Array.isArray(node)) {
      for (const item of node) findNodes(item, predicate, out)
      return out
    }
    if (predicate(node)) out.push(node)
    if (node.props?.children) findNodes(node.props.children, predicate, out)
    return out
  }

  const textOf = (node) => {
    if (node === null || node === undefined || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textOf).join('')
    if (typeof node === 'object' && node.props?.children) return textOf(node.props.children)
    return ''
  }

  return { ...mod.exports, sandbox, mount, findNodes, textOf, revokedUrls }
}

test('real Composer hooks wire dr/att/fs/cl tuples end-to-end into runComposerSubmit and composer-submit-slash', async () => {
  const { Composer, clearFailedSends, sandbox, mount, findNodes, textOf } = await loadRealComposerHarness()
  clearFailedSends()

  // 1. Draft -> Enter submit -> onSend receives payload -> transport failure surfaces via real useComposerFailedSends.
  const sentPayloads = []
  let failNextSend = false
  const baseProps = (overrides = {}) => ({
    sessionId: 'sess-real-1',
    running: false,
    disabled: false,
    onSend: async (value, files, options) => {
      sentPayloads.push({ text: value, files, options })
      if (failNextSend) {
        const err = new sandbox.Error('network lost')
        err.code = 'NETWORK'
        err.transport = true
        throw err
      }
    },
    onStop: async () => {},
    actions: {
      canReferenceChat: () => false,
      speech: () => null,
      canOpenFiles: () => false,
      canOpenTerminal: () => false,
      listSessionCommands: async () => [],
      listSessionSkills: async () => [],
      listSessionFiles: async () => [],
      getSessionControls: async () => null,
      runSessionCommand: async () => true,
      submitSessionFeedback: async () => true,
    },
    feed: { on: () => () => {}, subscribe: () => () => {} },
    useUi: sel => sel({}),
    useRoster: sel => sel({
      ready: true,
      prefs: {},
      byId: { 'sess-real-1': { id: 'chat-real-1', botId: 'bot-1', parts: ['sess-real-1'] } },
      roomsById: {},
      agentOf: {},
    }),
    useWork: sel => sel({ bots: {}, approvals: [] }),
    useSessions: sel => sel({ ids: [], byId: {} }),
    useSessionQueues: sel => sel({}),
    useRescuedDrafts: () => '',
    useConnection: sel => sel({ status: 'connected' }),
    ...overrides,
  })

  const flush = () => new Promise(resolve => setTimeout(resolve, 10))
  const inst = mount(Composer, baseProps())
  let tree = inst.render()
  const textarea = () => findNodes(tree, n => n.type === 'textarea')[0]

  // Type and submit a normal message through real useComposerDrafts -> runComposerSubmit.
  textarea().props.onChange({ target: { value: 'hello real hooks', selectionStart: 16 } })
  tree = inst.render()
  assert.equal(textarea().props.value, 'hello real hooks')

  textarea().props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} })
  await flush()
  tree = inst.render()
  assert.equal(sentPayloads.length, 1)
  assert.equal(sentPayloads[0].text, 'hello real hooks')
  assert.equal(textarea().props.value, '', 'real useComposerDrafts tuple must clear textarea on submit')

  // Trigger a transport failure and verify real useComposerFailedSends receives fs[5] pushFailedSend.
  failNextSend = true
  textarea().props.onChange({ target: { value: 'will fail over wire', selectionStart: 19 } })
  tree = inst.render()
  textarea().props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} })
  await flush()
  tree = inst.render()
  assert.equal(sentPayloads.length, 2)
  assert.ok(textOf(tree).includes('will fail over wire'), 'real useComposerFailedSends tuple must record and render failed send')
  inst.unmount()

  // 2. Real Classic slash command (/feedback) through real useComposerClassicControls + real composer-submit-slash.js:
  //    Verify both untouched execution (opens ClassicSessionFeedbackDialog) and editSeq staleness abort.
  let releaseCommands
  let commandsCalls = 0
  const classicProps = baseProps({
    sessionId: 'classic-sess-1',
    actions: {
      canReferenceChat: () => false,
      speech: () => null,
      canOpenFiles: () => false,
      canOpenTerminal: () => false,
      sessionCommands: () => {
        commandsCalls += 1
        return new Promise((resolve) => { releaseCommands = resolve })
      },
      sessionSkills: async () => ({ skills: [] }),
      sessionFiles: async () => ({ files: [] }),
      sessionControls: async () => null,
      runSessionCommand: async () => true,
      submitSessionFeedback: async () => true,
    },
    useRoster: sel => sel({
      ready: true,
      prefs: {},
      byId: {},
      roomsById: {},
      agentOf: { 'classic-sess-1': 'agent-1' },
    }),
  })
  const classicInst = mount(Composer, classicProps)
  tree = classicInst.render()
  const classicTextarea = () => findNodes(tree, n => n.type === 'textarea')[0]

  // 2a. Edit while ensureClassicCommands is in flight -> real dr[12] editSeqRef increments and aborts opening dialog.
  classicTextarea().props.onChange({ target: { value: '/feedback', selectionStart: 9 } })
  tree = classicInst.render()
  classicTextarea().props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} })
  for (let i = 0; i < 10 && !releaseCommands; i += 1) await flush()
  assert.ok(releaseCommands, 'real cl[25] ensureClassicCommands must be invoked by real composer-submit-slash.js')
  classicTextarea().props.onChange({ target: { value: '/feedback edited draft', selectionStart: 22 } })
  tree = classicInst.render()
  releaseCommands({ commands: [{ name: 'feedback' }] })
  await flush()
  tree = classicInst.render()
  assert.equal(classicTextarea().props.value, '/feedback edited draft', 'real dr[12] editSeqRef must protect edited draft')
  assert.equal(
    findNodes(tree, n => n.props?.role === 'dialog').length,
    0,
    'stale /feedback submit must not open ClassicSessionFeedbackDialog',
  )

  // 2b. Untouched /feedback submit -> real cl[29] opens ClassicSessionFeedbackDialog and clears draft.
  classicTextarea().props.onChange({ target: { value: '/feedback', selectionStart: 9 } })
  tree = classicInst.render()
  classicTextarea().props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} })
  await flush()
  tree = classicInst.render()
  assert.equal(classicTextarea().props.value, '', 'untouched /feedback must clear real draft')
  assert.ok(
    findNodes(tree, n => n.props?.role === 'dialog').length >= 1,
    'real cl[29] openSessionFeedback must open ClassicSessionFeedbackDialog',
  )
  assert.equal(commandsCalls, 1)
  classicInst.unmount()

  // 3. Real useComposerAttachments upload guard: pending upload blocks submit via att[1]/att[14] and shows error.
  let releaseUpload
  sandbox.fetch = () => new Promise((resolve) => {
    releaseUpload = () => resolve(new Response(JSON.stringify({ ok: true, value: { id: 'staged-99' } }), { status: 200 }))
  })
  const attInst = mount(Composer, baseProps({ sessionId: 'sess-att-1', onSend: async () => { sentPayloads.push('unexpected') } }))
  tree = attInst.render()
  const fileInput = findNodes(tree, n => n.type === 'input' && n.props?.type === 'file')[0]
  assert.ok(fileInput, 'real Composer renders file input wired to useComposerAttachments')
  const fakeFile = new sandbox.File(['hello'], 'note.txt', { type: 'text/plain' })
  fileInput.props.onChange({ target: { files: [fakeFile], value: 'note.txt' } })
  await flush()
  tree = attInst.render()
  const attTextarea = findNodes(tree, n => n.type === 'textarea')[0]
  attTextarea.props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} })
  await flush()
  tree = attInst.render()
  assert.ok(
    textOf(tree).includes('Still uploading'),
    `expected real att tuple to block submit while uploading, got: ${textOf(tree)}`,
  )
  assert.equal(sentPayloads.includes('unexpected'), false)
  releaseUpload?.()
  attInst.unmount()

  // 4. Rapid double submit (Enter + Send click before React re-render) on `/` text must send only once.
  const rapidPayloads = []
  const rapidInst = mount(Composer, baseProps({
    sessionId: 'sess-rapid-1',
    onSend: async (value, files, options) => {
      rapidPayloads.push({ text: value, requestId: options?.request?.requestId })
    },
  }))
  tree = rapidInst.render()
  const rapidTextarea = () => findNodes(tree, n => n.type === 'textarea')[0]
  rapidTextarea().props.onChange({ target: { value: '/etc/hosts', selectionStart: 10 } })
  tree = rapidInst.render()
  const sendBtn = findNodes(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0]
  assert.ok(sendBtn, 'real Composer renders send button')
  rapidTextarea().props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} })
  sendBtn.props.onClick()
  await flush()
  tree = rapidInst.render()
  assert.equal(rapidPayloads.length, 1, 'rapid Enter + click on /etc/hosts must dispatch onSend only once')
  assert.equal(rapidPayloads[0].text, '/etc/hosts')
  assert.equal(rapidTextarea().props.value, '')
  rapidInst.unmount()
})

test('runComposerSubmit drops rapid re-entrant slash submits during ensureSubmitSlash and increments draftEditSeqRef on clear', async () => {
  const { runComposerSubmit, slashStubState } = await loadComposerSubmitWithSlashStub()
  let releaseImport
  slashStubState.delayImport = () => new Promise((resolve) => { releaseImport = resolve })
  slashStubState.onSlashStages = async () => false

  const sent = []
  const ctx = makeSubmitCtx({
    text: '/etc/hosts',
    onSend: async (value, _items, options) => {
      sent.push({ value, requestId: options?.request?.requestId })
    },
    setError: () => {},
  })

  const first = runComposerSubmit(ctx)
  const second = runComposerSubmit(ctx)
  releaseImport()
  await Promise.all([first, second])

  assert.equal(sent.length, 1, 'rapid double submit on /etc/hosts must only send once')
  assert.equal(sent[0].value, '/etc/hosts')
  assert.equal(slashStubState.slashCalls.length, 1)
  assert.equal(ctx[10][12].current, 2, 'clearComposerOptimistically must increment dr[12].current')
  assert.equal(ctx[0].submittingSlash, null, 'rt.submittingSlash must be cleared after submit finishes')
})

test('concurrent runSlashCommandStages calls execute Classic local commands and Bot bare slash commands only once', async () => {
  const { runSlashCommandStages, realSlashState } = await loadRealSlashModule()

  // Classic local /terminal command: first clearUntouchedCommandDraft increments dr[12].current so second call aborts.
  let terminalOpens = 0
  const classicCtx = makeSubmitCtx({
    text: '/terminal',
    isAgentChat: true,
    actions: {
      canOpenTerminal: () => true,
      newTerminal: () => { terminalOpens += 1 },
    },
    onSend: async () => {},
    setError: () => {},
  })
  const classicSnap = ['/terminal', '/terminal', [], '/terminal', [], 'chat-1', 'chat-1', 'chat-1', 'sess-1']
  const [r1, r2] = await Promise.all([
    runSlashCommandStages(classicCtx, classicSnap, () => {}, 1, 0),
    runSlashCommandStages(classicCtx, classicSnap, () => {}, 1, 0),
  ])
  assert.equal(r1, true)
  assert.equal(r2, true)
  assert.equal(terminalOpens, 1, 'Classic /terminal must execute only once')
  assert.equal(classicCtx[10][12].current, 2, 'clearUntouchedCommandDraft must increment dr[12].current')

  // Bot bare /details command across async loadComposerMenus(): second call sees incremented dr[12].current and aborts.
  let releaseMenus
  let detailsRuns = 0
  realSlashState.delayMenus = () => new Promise((resolve) => {
    if (!releaseMenus) {
      const p = new Promise(r => { releaseMenus = r })
      realSlashState._menusPromise = p
    }
    realSlashState._menusPromise.then(resolve)
  })
  realSlashState.bareCommands = [{ name: '/details', kind: 'action', run: async () => { detailsRuns += 1 } }]
  const botCtx = makeSubmitCtx({
    text: '/details',
    isAgentChat: false,
    onSend: async () => {},
    setError: () => {},
  })
  const botSnap = ['/details', '/details', [], '/details', [], 'chat-1', 'chat-1', 'chat-1', 'sess-1']
  const p1 = runSlashCommandStages(botCtx, botSnap, () => {}, 1, 0)
  const p2 = runSlashCommandStages(botCtx, botSnap, () => {}, 1, 0)
  releaseMenus()
  const [b1, b2] = await Promise.all([p1, p2])
  assert.equal(b1, true)
  assert.equal(b2, true)
  assert.equal(detailsRuns, 1, 'Bot bare /details must execute only once')
  assert.equal(botCtx[10][12].current, 2, 'clearUntouchedCommandDraft must increment dr[12].current')
})

test('composer-tuple-indices constants match producer return tuples and no hardcoded numeric tuple indices remain', () => {
  const parse = (relPath) => acorn.parse(readFileSync(new URL(relPath, import.meta.url), 'utf8'), {
    ecmaVersion: 'latest',
    sourceType: 'module',
  })

  const extractHookReturnNames = (relPath, fnName) => {
    const ast = parse(relPath)
    let targetFn = null
    for (const node of ast.body) {
      const decl = node.type === 'ExportNamedDeclaration' ? node.declaration : node
      if (decl?.type === 'FunctionDeclaration' && decl.id?.name === fnName) {
        targetFn = decl
        break
      }
    }
    assert.ok(targetFn, `expected exported function ${fnName} in ${relPath}`)
    const ret = [...targetFn.body.body].reverse().find(stmt => stmt.type === 'ReturnStatement')
    assert.equal(ret?.argument?.type, 'ArrayExpression', `${fnName} must return an array tuple`)
    return ret.argument.elements.map(el => el.name)
  }

  const extractSubmitCtxNames = () => {
    const ast = parse('../ui/src/composer-area.js')
    let composerFn = null
    for (const node of ast.body) {
      const decl = node.type === 'ExportNamedDeclaration' ? node.declaration : node
      if (decl?.type === 'FunctionDeclaration' && decl.id?.name === 'Composer') {
        composerFn = decl
        break
      }
      if (decl?.type === 'VariableDeclaration') {
        for (const d of decl.declarations) {
          if (d.id?.name !== 'Composer') continue
          const init = d.init
          if (init?.type === 'CallExpression' && init.arguments?.[0]?.type === 'FunctionExpression') {
            composerFn = init.arguments[0]
            break
          }
          if (init?.type === 'FunctionExpression' || init?.type === 'ArrowFunctionExpression') {
            composerFn = init
            break
          }
        }
      }
      if (composerFn) break
    }
    assert.ok(composerFn, 'expected Composer function in composer-area.js')
    for (const stmt of composerFn.body.body) {
      if (stmt.type !== 'VariableDeclaration') continue
      for (const d of stmt.declarations) {
        if (d.id?.name === 'submitCtx' && d.init?.type === 'ArrayExpression') {
          return d.init.elements.map(el => el.name)
        }
      }
    }
    assert.fail('expected const submitCtx = [...] in Composer')
  }

  const assertTupleContract = (names, mapping, label) => {
    const entries = Object.entries(mapping)
    assert.equal(names.length, entries.length, `${label} tuple length mismatch`)
    for (const [constName, expectedIdent] of entries) {
      const idx = TUPLE_IDX[constName]
      assert.equal(typeof idx, 'number', `${constName} must be a numeric index constant`)
      assert.equal(names[idx], expectedIdent, `${label}[${constName}=${idx}] must be ${expectedIdent}, got ${names[idx]}`)
    }
  }

  assertTupleContract(extractHookReturnNames('../ui/src/composer-draft-store.js', 'useComposerDrafts'), {
    DR_TEXT: 'text',
    DR_SET_TEXT: 'setText',
    DR_TEXT_REF: 'textRef',
    DR_SET_CARET: 'setCaret',
    DR_QUOTES: 'quotes',
    DR_QUOTES_REF: 'quotesRef',
    DR_NOTE_TEXT_EDIT: 'noteTextEdit',
    DR_REMOVE_QUOTE: 'removeQuote',
    DR_UPDATE_QUOTE_NOTE: 'updateQuoteNote',
    DR_INPUT_ACTIONS: 'inputActions',
    DR_CARET: 'caret',
    DR_SET_QUOTES: 'setQuotes',
    DR_EDIT_SEQ_REF: 'draftEditSeqRef',
    DR_TEXT_EDIT_SEQ_REF: 'textEditSeqRef',
    DR_HYDRATED_CHAT_REF: 'hydratedChatRef',
    DR_VIEW_REF: 'draftViewRef',
    DR_SKIP_NEXT_SAVE_REF: 'skipNextSaveRef',
    DR_SYNC_SAVED_QUOTES: 'syncSavedQuotes',
    DR_PERSIST_CURRENT_QUOTES: 'persistCurrentQuotes',
  }, 'useComposerDrafts')

  assertTupleContract(extractHookReturnNames('../ui/src/composer-attachments.js', 'useComposerAttachments'), {
    ATT_ITEMS: 'attachments',
    ATT_ITEMS_REF: 'attachmentsRef',
    ATT_ZOOMED: 'zoomedAttachment',
    ATT_SET_ZOOMED: 'setZoomedAttachment',
    ATT_REMOVE: 'removeAttachment',
    ATT_RETRY: 'retryAttachment',
    ATT_PUT_BACK_PASTE: 'putBackPaste',
    ATT_ON_FILE_PICK: 'onFilePick',
    ATT_ON_PASTE: 'onPaste',
    ATT_SET_ITEMS: 'setAttachments',
    ATT_SEQ_REF: 'seqRef',
    ATT_OWNED_URLS_REF: 'ownedUrlsRef',
    ATT_UPLOAD_PROMISES_REF: 'uploadPromisesRef',
    ATT_UPLOAD_RESULTS_REF: 'uploadResultsRef',
    ATT_UPLOAD_TOKENS_REF: 'uploadTokensRef',
    ATT_ABORT_ALL_UPLOADS: 'abortAllUploads',
    ATT_ABORT_UPLOAD: 'abortUpload',
    ATT_START_UPLOAD: 'startAttachmentUpload',
    ATT_START_UPLOAD_REF: 'startAttachmentUploadRef',
    ATT_BUILD_ENTRIES: 'buildAttachmentEntries',
  }, 'useComposerAttachments')

  assertTupleContract(extractHookReturnNames('../ui/src/composer-failed-sends.js', 'useComposerFailedSends'), {
    FS_ITEMS: 'failedSends',
    FS_RETRY: 'retryFailedSend',
    FS_RESTORE: 'restoreFailedSend',
    FS_REMOVE: 'removeFailedSend',
    FS_SYNC_CURRENT_CHAT: 'syncFailedForCurrentChat',
    FS_PUSH: 'pushFailedSend',
  }, 'useComposerFailedSends')

  assertTupleContract(extractHookReturnNames('../ui/src/composer-classic-commands.js', 'useComposerClassicControls'), {
    CL_CONTROLS: 'classicControls',
    CL_SET_CONTROLS: 'setClassicControls',
    CL_RUN_COMMAND: 'runClassicCommand',
    CL_OPEN_MODEL_REF: 'openModelRef',
    CL_OPEN_PERMISSION_REF: 'openPermissionRef',
    CL_FEEDBACK_OPEN: 'sessionFeedbackOpen',
    CL_SET_FEEDBACK_OPEN: 'setSessionFeedbackOpen',
    CL_FEEDBACK_BUSY: 'sessionFeedbackBusy',
    CL_FEEDBACK_ERROR: 'sessionFeedbackError',
    CL_SET_FEEDBACK_ERROR: 'setSessionFeedbackError',
    CL_SUBMIT_FEEDBACK: 'submitSessionFeedback',
    CL_COMMAND_NOTICE: 'commandNotice',
    CL_SET_COMMAND_NOTICE: 'setCommandNotice',
    CL_MENU_ITEMS: 'menuItems',
    CL_CLAMPED_MENU_INDEX: 'clampedMenuIndex',
    CL_SET_MENU_INDEX: 'setMenuIndex',
    CL_MENU_OPEN_REF: 'menuOpenRef',
    CL_MENU_LABEL: 'menuLabel',
    CL_MENU_BREADCRUMB: 'menuBreadcrumb',
    CL_CLOSE_MENU: 'closeMenu',
    CL_RESET_MENU_STATE: 'resetMenuState',
    CL_SELECT_MENU_ITEM: 'selectMenuItem',
    CL_COMMANDS_REF: 'classicCommandsRef',
    CL_COMMANDS_LOADED_FOR_REF: 'commandsLoadedForRef',
    CL_RUNNING_COMMAND_FOR_REF: 'runningCommandForRef',
    CL_ENSURE_COMMANDS: 'ensureClassicCommands',
    CL_OPEN_MODEL_PICKER: 'openModelPicker',
    CL_OPEN_PERMISSION_PICKER: 'openPermissionPicker',
    CL_OPEN_FILE_PICKER: 'openFilePicker',
    CL_OPEN_SESSION_FEEDBACK: 'openSessionFeedback',
  }, 'useComposerClassicControls')

  assertTupleContract(extractSubmitCtxNames(), {
    CTX_RT: 'rt',
    CTX_SESSION_ID: 'sessionId',
    CTX_CHAT_ID: 'chatId',
    CTX_DRAFT_SCOPE_ID: 'draftScopeId',
    CTX_CHAT_KEY: 'chatKey',
    CTX_DISABLED: 'disabled',
    CTX_IS_AGENT_CHAT: 'isAgentChat',
    CTX_ACTIONS: 'actions',
    CTX_ON_SEND: 'onSend',
    CTX_SET_ERROR: 'setError',
    CTX_DR: 'dr',
    CTX_ATT: 'att',
    CTX_FS: 'fs',
    CTX_CL: 'cl',
  }, 'submitCtx')

  for (const relPath of [
    '../ui/src/composer-area.js',
    '../ui/src/composer-attachments.js',
    '../ui/src/composer-submit.js',
    '../ui/src/composer-submit-slash.js',
  ]) {
    const src = readFileSync(new URL(relPath, import.meta.url), 'utf8')
    assert.doesNotMatch(
      src,
      /\b(?:dr|att|fs|cl|ctx|rt\.drafts)(?:\?\.)?\[\d+\]/,
      `${relPath} must use named constants from composer-tuple-indices.js instead of hardcoded numeric indices`,
    )
  }
})
