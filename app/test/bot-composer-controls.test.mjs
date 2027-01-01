import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import React from 'react'
import ReactDOM from 'react-dom'
import { createRoot } from 'react-dom/client'
import { installMiniDom } from './mini-dom.mjs'

const assistantStream = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-llm/assistant-stream'))
const utilValues = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-util-values'))

const stubs = {
  'cells.js': `
    export const Bubbles = ({ texts }) => ({ type: 'bubbles', props: { texts, children: texts } })
    export const ThinkingRow = ({ text }) => ({ type: 'thinking', props: { text, children: [text] } })
    export const AgentActivityRow = ({ items }) => ({ type: 'agent-activity', props: { items, children: items ?? [] } })
    export const EarlierParts = () => null
    export const PartLine = () => null
    export const NewDivider = () => ({ type: 'new-divider', props: { className: 'bt-new-sep', children: [] } })
    export const unseenSince = () => false
    export const ChatRows = (props) => ({ type: 'chat-rows', props: { ...props, children: [] } })
    export const Shimmer = () => null
    export const Elapsed = () => null
    export const workPhrase = () => ''
    export const ToolCell = () => null
    export const isBotTool = () => false
  `,
  'widget-cell.js': 'export const WidgetCell = () => null\nexport const ViewTail = () => null\nexport const AnsweredReply = () => null\n',
  'api.js': 'export const call = (...args) => globalThis.__testCall?.(...args)\n',
  'primitives.js': `
    export const FishLogo = ({ size, className }) => ({ type: 'fish-logo', props: { size, className, children: [] } })
    export const MarkdownText = ({ text }) => ({ type: 'markdown', props: { text, children: [text] } })
    export const JsonBlock = ({ value }) => ({ type: 'json-block', props: { value, children: [] } })
    export const writeClipboard = async () => true
    export const fileExtension = name => /\\.([^./\\\\]+)$/.exec(String(name ?? ''))?.[1] ?? ''
    export const fileSizeText = bytes => (Number.isFinite(bytes) ? bytes + ' B' : '')
  `,
  'popover.js': `
    import { useRef, useState } from 'react'
    export const Collapse = ({ open, children }) => (open ? children : null)
    export const useInlineMenu = () => {
      const [isOpen, setOpen] = useState(false)
      return { isOpen, root: useRef(null), button: useRef(null), menu: useRef(null), open: () => setOpen(true), close: () => setOpen(false) }
    }
    export const useAnchoredMenu = (width = 240, align = 'right', onDismiss) => {
      const [isOpen, setOpen] = useState(false)
      const dismissRef = useRef(onDismiss)
      dismissRef.current = onDismiss
      return {
        isOpen,
        shownPlace: isOpen ? { left: 12, bottom: 52, minWidth: width, align } : null,
        leaving: false,
        button: useRef(null),
        menu: useRef(null),
        open: () => {
          setOpen(true)
          globalThis.__lastAnchoredDismiss = (reason) => {
            setOpen(false)
            if (reason && typeof dismissRef.current === 'function') dismissRef.current(reason)
          }
        },
        close: (reason) => {
          setOpen(false)
          if (reason && typeof dismissRef.current === 'function') dismissRef.current(reason)
        },
      }
    }
  `,
}

const entryCode = `
  export { Composer, ComposerArea } from './ui/src/composer-area.js'
  export { BotControls } from './ui/src/bot-controls.js'
  export { buildSlashCommands, buildComposerMenuItems } from './ui/src/composer-menus.js'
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
    name: 'bot-controls-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-llm\/assistant-stream$/ }, () => ({ path: assistantStream }))
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-util-values$/ }, () => ({ path: utilValues }))
      bundler.onResolve({ filter: /(src\/client\/(cells|widget-cell|api|dsh-primitives)|ui\/src\/primitives)\.js$|^\.\/(dsh-)?primitives\.js$/ }, (args) => {
        const name = args.path.split('/').pop()
        return { path: name === 'dsh-primitives.js' ? 'primitives.js' : name, namespace: 'bot-controls-stub' }
      })
      bundler.onResolve({ filter: /^\.\/(cells|widget-cell|api)\.js$/ }, (args) => {
        if (!args.resolveDir.replace(/\\/g, '/').endsWith('/ds-bot/src/client')) return null
        return { path: args.path.slice(2), namespace: 'bot-controls-stub' }
      })
      bundler.onResolve({ filter: /^\.\/ui\/popover\.js$/ }, (args) => {
        if (!args.resolveDir.replace(/\\/g, '/').endsWith('/ds-bot/src/client')) return null
        return { path: 'popover.js', namespace: 'bot-controls-stub' }
      })
      bundler.onLoad({ filter: /.*/, namespace: 'bot-controls-stub' }, args => ({ contents: stubs[args.path], loader: 'js' }))
    },
  }],
})

let current
const slot = (make) => {
  const bucket = current.fiber
  const index = bucket.index++
  return bucket.slots[index] ??= make()
}
const effect = (make, deps) => {
  const cell = slot(() => ({}))
  if (!cell.deps || deps === undefined || deps.some((value, index) => value !== cell.deps[index])) {
    current.effects.push(() => { cell.stop?.(); cell.stop = make(); cell.deps = deps })
  }
}
const field = {
  style: {}, scrollHeight: 0, selectionStart: 0, selectionEnd: 0, focused: false, focusCount: 0,
  focus() { this.focused = true; this.focusCount += 1 },
  setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b },
  closest: () => null, contains: () => false,
  addEventListener() {}, removeEventListener() {},
}
class TestComponent {
  constructor(props) { this.props = props; this.state = {} }
  setState(next) { this.state = { ...this.state, ...(typeof next === 'function' ? next(this.state, this.props) : next) } }
}
const MEMO_TYPE = Symbol.for('react.memo')
const react = {
  Component: TestComponent,
  Fragment: 'fragment',
  memo: fn => ({ $$typeof: MEMO_TYPE, type: fn }),
  createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat() } }),
  useState: (initial) => {
    const cell = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }))
    return [cell.value, next => { cell.value = typeof next === 'function' ? next(cell.value) : next }]
  },
  useReducer: (reduce, initial, init) => {
    const cell = slot(() => ({ value: init ? init(initial) : initial }))
    return [cell.value, action => { cell.value = reduce(cell.value, action) }]
  },
  useRef: (initial) => slot(() => ({ current: initial })),
  useId: () => slot(() => `id-${Math.random().toString(36).slice(2, 8)}`),
  useMemo: (make, deps) => {
    const cell = slot(() => ({}))
    if (!cell.deps || deps === undefined || deps.some((value, index) => value !== cell.deps[index])) {
      cell.value = make()
      cell.deps = deps
    }
    return cell.value
  },
  useCallback: (fn, deps) => react.useMemo(() => fn, deps),
  useEffect: effect,
  useLayoutEffect: effect,
  useSyncExternalStore: (_sub, get) => get(),
  createContext: (def) => ({ _currentValue: def, Provider: ({ children }) => children }),
  useContext: (ctx) => ctx._currentValue,
}
const reactDom = { createPortal: (node) => node }

const sandbox = {
  console, setTimeout, clearTimeout, queueMicrotask, Promise, URL, URLSearchParams, Map, Set, Symbol,
  Math, Date, JSON, Object, Array, String, Number, Boolean, RegExp, Error, TypeError, RangeError,
  Uint8Array, AbortController,
  requestAnimationFrame: fn => { fn(); return 0 },
  cancelAnimationFrame() {},
  navigator: { platform: 'MacIntel', userAgent: 'Mozilla/5.0' },
  window: {
    addEventListener() {},
    removeEventListener() {},
    innerWidth: 1280,
    innerHeight: 800,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  },
  document: {
    body: { nodeType: 1 },
    documentElement: { nodeType: 1 },
    activeElement: null,
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
  },
  localStorage: {
    _data: new Map(),
    getItem(k) { return this._data.has(k) ? this._data.get(k) : null },
    setItem(k, v) { this._data.set(k, String(v)) },
    removeItem(k) { this._data.delete(k) },
  },
  require: id => (id === 'react' ? react : id === 'react-dom' ? reactDom : (() => { throw new Error(`unexpected require: ${id}`) })()),
  module: { exports: {} },
  exports: {},
}
sandbox.globalThis = sandbox
runInNewContext(outputFiles[0].text, sandbox)
const mod = sandbox.module.exports

function mount(Component, initialProps, options = {}) {
  const fibers = new Map()
  let props = initialProps
  const runTree = (node, path) => {
    if (node === null || node === undefined || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return node.map((child, idx) => runTree(child, `${path}[${idx}]`))
    if (typeof node.type === 'object' && node.type?.$$typeof === MEMO_TYPE) {
      return runTree({ type: node.type.type, props: node.props }, path)
    }
    if (typeof node.type === 'function') {
      if (options.suspend?.(node.type)) return null
      if (options.throwIn?.(node.type)) throw new Error(`simulated crash in ${node.type.name || 'component'}`)
      const key = `${path}:${node.type.name || 'anon'}:${node.props?.key ?? ''}`
      let fiber = fibers.get(key)
      if (!fiber) {
        fiber = { slots: [], index: 0 }
        fibers.set(key, fiber)
      }
      fiber.index = 0
      const isClass = node.type.prototype instanceof TestComponent
      const isBoundary = isClass && (typeof node.type.getDerivedStateFromError === 'function' || typeof node.type.prototype.componentDidCatch === 'function')
      const prev = current
      current = { fiber, effects: [] }
      let rendered
      let effects = []
      try {
        if (isClass) {
          const inst = fiber.instance ?? (fiber.instance = new node.type(node.props))
          inst.props = node.props
          if (typeof node.type.getDerivedStateFromProps === 'function') {
            const derived = node.type.getDerivedStateFromProps(node.props, inst.state)
            if (derived) inst.state = { ...inst.state, ...derived }
          }
          rendered = inst.render()
        } else {
          rendered = node.type(node.props)
        }
      } finally {
        effects = current.effects
        current = prev
      }
      let tree
      if (isBoundary) {
        try {
          tree = runTree(rendered, key)
        } catch (err) {
          const inst = fiber.instance
          if (typeof node.type.getDerivedStateFromError === 'function') {
            const derived = node.type.getDerivedStateFromError(err)
            if (derived) inst.state = { ...inst.state, ...derived }
          }
          inst.componentDidCatch?.(err, { componentStack: '' })
          tree = runTree(inst.render(), key)
        }
      } else {
        tree = runTree(rendered, key)
      }
      for (const fn of effects) fn()
      return tree
    }
    if (node.type === 'textarea' && node.props?.ref && typeof node.props.ref === 'object') {
      node.props.ref.current = field
    }
    const children = node.props?.children !== undefined ? runTree(node.props.children, `${path}/${String(node.type)}`) : undefined
    return { ...node, props: { ...node.props, children } }
  }
  const render = (nextProps) => {
    if (nextProps !== undefined) props = nextProps
    return runTree({ type: Component, props }, 'root')
  }
  return { render }
}

const walk = (node, visit) => {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) { for (const child of node) walk(child, visit); return }
  visit(node)
  if (node.props?.children !== undefined) walk(node.props.children, visit)
}
const findAll = (tree, pred) => {
  const out = []
  walk(tree, node => { if (pred(node)) out.push(node) })
  return out
}
const findOne = (tree, pred) => findAll(tree, pred)[0]
const textOf = (node) => {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.props?.children)
}

function makeRoster(overrides = {}) {
  const bot = {
    id: 'bot-research',
    name: 'Research Bot',
    model: 'deepseek/deepseek-v3.2',
    effort: 'medium',
    permission: 'workspace-write',
    workDir: '/repo/ds-bot',
    extraDirs: [],
    waiting: false,
    ...(overrides.bot ?? {}),
  }
  const room = {
    id: 'room-1',
    name: 'Design Room',
    members: ['bot-research'],
    ...(overrides.room ?? {}),
  }
  return {
    ready: true,
    readOnly: Boolean(overrides.readOnly),
    bots: [bot],
    byId: { [bot.id]: bot },
    rooms: [room],
    roomsById: { [room.id]: room },
    agentOf: {},
    models: [
      {
        ref: 'deepseek/deepseek-v3.2',
        id: 'deepseek-v3.2',
        name: 'DeepSeek V3.2',
        provider: 'deepseek',
        providerName: 'DeepSeek',
        reasoning: {
          defaultEffort: 'medium',
          efforts: [
            { id: 'low', name: 'Low' },
            { id: 'medium', name: 'Medium' },
            { id: 'high', name: 'High' },
          ],
        },
      },
      {
        ref: 'anthropic/claude-sonnet-4',
        id: 'claude-sonnet-4',
        name: 'Claude Sonnet 4',
        provider: 'anthropic',
        providerName: 'Anthropic',
      },
    ],
    permissions: {
      defaultPreset: 'workspace-write',
      options: [
        { value: 'read-only', name: 'Read only' },
        { value: 'workspace-write', name: 'Workspace' },
        { value: 'danger-full-access', name: 'Full access' },
      ],
    },
    prefs: {},
  }
}

function makeActions(updates = []) {
  return {
    updateBot: async (id, patch) => { updates.push({ id, patch: JSON.parse(JSON.stringify(patch)) }); return true },
    folders: async () => ({
      team: '/repo/team-workspace',
      picker: 'browse',
      folders: [
        { path: '/repo/ds-bot', title: 'ds-bot' },
        { path: '/repo/other-app', title: 'other-app' },
      ],
    }),
    canReferenceChat: () => true,
    referenceChat: () => {},
    showDetails: () => {},
    openShortcuts: () => {},
    refreshModels: async () => {},
    speech: () => ({ asr: false, tts: false }),
    reportError: () => {},
  }
}

test('Bot DM composer renders compact Model, Permission, and Working folder pills and saves via actions.updateBot with focus return', async () => {
  const updates = []
  let roster = makeRoster()
  const actions = makeActions(updates)
  const useRoster = sel => sel(roster)
  const useUi = sel => sel({})
  const useWork = sel => sel({})
  const useSessions = sel => sel({})

  const mounted = mount(mod.Composer, {
    sessionId: 'bot-research',
    placeholder: 'Message Research Bot',
    disabled: false,
    running: false,
    onSend: async () => {},
    actions,
    useUi,
    useRoster,
    useWork,
    useSessions,
  })
  let tree = mounted.render()

  const composerEl = findOne(tree, n => n.props?.className === 'dsb-composer')
  assert.ok(composerEl, 'renders .dsb-composer')
  assert.equal(composerEl.props['data-bot-footer'], true, 'marks Bot DM composer with data-bot-footer')
  assert.ok(findOne(tree, n => String(n.props?.className ?? '').includes('dsb-bot-footer')), 'renders .dsb-bot-footer')
  assert.ok(findOne(tree, n => n.props?.className === 'bt-plus'), 'keeps ComposerPlus in the footer')

  const modelBtn = findOne(tree, n => String(n.props?.className ?? '').includes('bt-model-trigger-compact'))
  const permBtn = findOne(tree, n => String(n.props?.className ?? '').includes('bt-perm-trigger'))
  const folderBtn = findOne(tree, n => String(n.props?.className ?? '').includes('bt-folder-trigger'))
  assert.ok(modelBtn && permBtn && folderBtn, 'renders Model, Permission, and Working folder pills')
  assert.match(textOf(modelBtn), /DeepSeek V3\.2/)
  assert.match(textOf(modelBtn), /Medium/)
  assert.match(textOf(permBtn), /Workspace/)
  assert.match(textOf(folderBtn), /ds-bot/)

  // 1. Click Model pill -> select Claude Sonnet 4 -> persists via actions.updateBot & returns focus
  field.focusCount = 0
  modelBtn.props.onClick()
  tree = mounted.render()
  const modelMenu = findOne(tree, n => n.props?.role === 'menu' && String(n.props?.className ?? '').includes('bt-model-menu'))
  assert.ok(modelMenu, 'opens anchored model popover')
  const anthropicGroup = findOne(tree, n => n.props?.className?.includes('bt-model-group-toggle') && textOf(n).includes('Anthropic'))
  if (anthropicGroup) {
    anthropicGroup.props.onClick()
    tree = mounted.render()
  }
  const sonnetItem = findOne(tree, n => n.props?.role === 'menuitemradio' && textOf(n).includes('Claude Sonnet 4'))
  assert.ok(sonnetItem, 'shows Claude Sonnet 4 in model menu')
  sonnetItem.props.onClick()
  tree = mounted.render()
  assert.deepEqual(updates.at(-1), { id: 'bot-research', patch: { model: 'anthropic/claude-sonnet-4' } })
  assert.ok(field.focusCount > 0, 'returns focus to composer textarea after model pick')

  // 2. Click Permission pill -> select Read only -> persists via actions.updateBot & returns focus
  field.focusCount = 0
  findOne(tree, n => String(n.props?.className ?? '').includes('bt-perm-trigger')).props.onClick()
  tree = mounted.render()
  const readOnlyOpt = findOne(tree, n => n.props?.role === 'menuitemradio' && n.props?.['data-value'] === 'read-only')
  assert.ok(readOnlyOpt, 'opens permission popover with Read only option')
  readOnlyOpt.props.onClick()
  tree = mounted.render()
  assert.deepEqual(updates.at(-1), { id: 'bot-research', patch: { permission: 'read-only' } })
  assert.ok(field.focusCount > 0, 'returns focus to composer textarea after permission pick')

  // 3. Click Working folder pill -> select other-app -> persists via actions.updateBot & returns focus
  field.focusCount = 0
  findOne(tree, n => String(n.props?.className ?? '').includes('bt-folder-trigger')).props.onClick()
  await Promise.resolve()
  tree = mounted.render()
  const otherFolderOpt = findOne(tree, n => n.props?.role === 'menuitemradio' && textOf(n).includes('other-app'))
  assert.ok(otherFolderOpt, 'opens working folder popover with other-app')
  otherFolderOpt.props.onClick()
  await Promise.resolve()
  tree = mounted.render()
  assert.deepEqual(updates.at(-1), { id: 'bot-research', patch: { workDir: '/repo/other-app', extraDirs: [] } })
  assert.ok(field.focusCount > 0, 'returns focus to composer textarea after folder pick')

  // 4. Roster updates from DetailsDrawer reflect immediately in the footer pills
  roster = makeRoster({
    bot: { model: 'anthropic/claude-sonnet-4', permission: 'read-only', workDir: '/repo/other-app' },
  })
  tree = mounted.render()
  assert.match(textOf(findOne(tree, n => String(n.props?.className ?? '').includes('bt-model-trigger-compact'))), /Claude Sonnet 4/)
  assert.match(textOf(findOne(tree, n => String(n.props?.className ?? '').includes('bt-perm-trigger'))), /Read only/)
  assert.match(textOf(findOne(tree, n => String(n.props?.className ?? '').includes('bt-folder-trigger'))), /other-app/)
})

test('waitingForModel highlights Model pill, allows picking a model while locked, and clears waiting state', () => {
  const updates = []
  let roster = makeRoster({ bot: { model: undefined, waiting: true } })
  const actions = makeActions(updates)
  const mounted = mount(mod.Composer, {
    sessionId: 'bot-research',
    placeholder: 'Pick a model and Research Bot can start.',
    disabled: true,
    waitingForModel: true,
    readOnly: false,
    running: false,
    onSend: async () => {},
    actions,
    useUi: sel => sel({}),
    useRoster: sel => sel(roster),
    useWork: sel => sel({}),
    useSessions: sel => sel({}),
  })
  let tree = mounted.render()

  const modelBtn = findOne(tree, n => String(n.props?.className ?? '').includes('bt-model-trigger-compact'))
  const permBtn = findOne(tree, n => String(n.props?.className ?? '').includes('bt-perm-trigger'))
  const folderBtn = findOne(tree, n => String(n.props?.className ?? '').includes('bt-folder-trigger'))
  assert.equal(modelBtn.props.disabled, false, 'Model pill stays interactive when waitingForModel is true')
  assert.equal(modelBtn.props['data-attention'], '', 'Model pill carries accent attention attribute')
  assert.match(textOf(modelBtn), /Pick a model/)
  assert.equal(modelBtn.props['aria-label'], 'Model: Pick a model', 'waitingForModel aria-label includes visible Pick a model label')
  assert.equal(permBtn.props.disabled, true, 'Permission pill remains disabled while composer is locked')
  assert.equal(folderBtn.props.disabled, true, 'Folder pill remains disabled while composer is locked')

  // Pick a model directly from the footer
  modelBtn.props.onClick()
  tree = mounted.render()
  const unsetRadio = findOne(tree, n => n.props?.role === 'menuitemradio' && textOf(n).includes('Pick a model'))
  assert.equal(unsetRadio, undefined, 'waitingForModel does not render a Pick a model pick(null) option in the menu')
  const dsOpt = findOne(tree, n => n.props?.role === 'menuitemradio' && textOf(n).includes('DeepSeek V3.2'))
  assert.ok(dsOpt, 'model popover opens from highlighted Model pill')
  dsOpt.props.onClick()
  assert.deepEqual(updates, [{ id: 'bot-research', patch: { model: 'deepseek/deepseek-v3.2' } }])

  // Once roster updates, waiting state clears and attention disappears
  roster = makeRoster({ bot: { model: 'deepseek/deepseek-v3.2', waiting: false } })
  tree = mounted.render({
    sessionId: 'bot-research',
    placeholder: 'Message Research Bot',
    disabled: false,
    waitingForModel: false,
    readOnly: false,
    running: false,
    onSend: async () => {},
    actions,
    useUi: sel => sel({}),
    useRoster: sel => sel(roster),
    useWork: sel => sel({}),
    useSessions: sel => sel({}),
  })
  const updatedModelBtn = findOne(tree, n => String(n.props?.className ?? '').includes('bt-model-trigger-compact'))
  assert.equal(updatedModelBtn.props['data-attention'], undefined)
  assert.match(textOf(updatedModelBtn), /DeepSeek V3\.2/)
})

test('read-only Bot DM displays active values as disabled indicators without opening popovers', () => {
  const roster = makeRoster({ readOnly: true })
  const actions = makeActions()
  const mounted = mount(mod.Composer, {
    sessionId: 'bot-research',
    placeholder: 'Message Research Bot',
    disabled: true,
    readOnly: true,
    running: false,
    onSend: async () => {},
    actions,
    useUi: sel => sel({}),
    useRoster: sel => sel(roster),
    useWork: sel => sel({}),
    useSessions: sel => sel({}),
  })
  let tree = mounted.render()

  const modelBtn = findOne(tree, n => String(n.props?.className ?? '').includes('bt-model-trigger-compact'))
  const permBtn = findOne(tree, n => String(n.props?.className ?? '').includes('bt-perm-trigger'))
  const folderBtn = findOne(tree, n => String(n.props?.className ?? '').includes('bt-folder-trigger'))
  assert.equal(modelBtn.props.disabled, true)
  assert.equal(permBtn.props.disabled, true)
  assert.equal(folderBtn.props.disabled, true)
  assert.match(textOf(modelBtn), /DeepSeek V3\.2/)
  assert.match(textOf(permBtn), /Workspace/)
  assert.match(textOf(folderBtn), /ds-bot/)

  modelBtn.props.onClick()
  permBtn.props.onClick()
  folderBtn.props.onClick()
  tree = mounted.render()
  assert.equal(findOne(tree, n => n.props?.role === 'menu'), undefined, 'no popover opens in read-only mode')
})

test('Bot DM slash commands /model, /permission, and /folder open inline popovers and clear the draft; Group chats stay uncluttered', async () => {
  const roster = makeRoster()
  const actions = makeActions()

  // Bot DM slash menu includes /model, /permission, /folder
  const opened = []
  const dmItems = mod.buildComposerMenuItems({
    mode: 'command',
    query: '',
    roster,
    sessions: {},
    sessionId: 'bot-research',
    actions,
    onOpenModel: () => opened.push('model'),
    onOpenPermission: () => opened.push('permission'),
    onOpenFolder: () => opened.push('folder'),
  })
  assert.ok(dmItems.some(item => item.code === '/model'), 'Bot DM slash menu registers /model')
  assert.ok(dmItems.some(item => item.code === '/permission'), 'Bot DM slash menu registers /permission')
  assert.ok(dmItems.some(item => item.code === '/folder'), 'Bot DM slash menu registers /folder')

  // Group chat slash menu omits /model, /permission, /folder and keeps /details
  const roomItems = mod.buildComposerMenuItems({
    mode: 'command',
    query: '',
    roster,
    sessions: {},
    sessionId: 'room-1',
    actions,
    onOpenModel: () => opened.push('model'),
    onOpenPermission: () => opened.push('permission'),
    onOpenFolder: () => opened.push('folder'),
  })
  assert.equal(roomItems.some(item => item.code === '/model'), false, 'Group slash menu omits /model')
  assert.equal(roomItems.some(item => item.code === '/permission'), false, 'Group slash menu omits /permission')
  assert.equal(roomItems.some(item => item.code === '/folder'), false, 'Group slash menu omits /folder')
  assert.ok(roomItems.some(item => item.code === '/details'), 'Group slash menu keeps /details')

  // Group chat composer renders without .dsb-bot-footer or [data-bot-controls]
  const roomMounted = mount(mod.Composer, {
    sessionId: 'room-1',
    placeholder: 'Message Design Room',
    disabled: false,
    running: false,
    onSend: async () => {},
    actions,
    useUi: sel => sel({}),
    useRoster: sel => sel(roster),
    useWork: sel => sel({}),
    useSessions: sel => sel({}),
  })
  const roomTree = roomMounted.render()
  assert.equal(findOne(roomTree, n => String(n.props?.className ?? '').includes('dsb-bot-footer')), undefined)
  assert.equal(findOne(roomTree, n => n.props?.['data-bot-controls'] !== undefined), undefined)

  // End-to-end typing `/model`, `/permission`, `/folder` in Bot DM composer opens the matching popover and clears draft
  const dmMounted = mount(mod.Composer, {
    sessionId: 'bot-research',
    placeholder: 'Message Research Bot',
    disabled: false,
    running: false,
    onSend: async () => {},
    actions,
    useUi: sel => sel({}),
    useRoster: sel => sel(roster),
    useWork: sel => sel({}),
    useSessions: sel => sel({}),
  })
  let tree = dmMounted.render()

  for (const [cmd, expectedMenuClass] of [
    ['/model', 'bt-model-menu'],
    ['/permission', 'bt-perm-menu'],
    ['/folder', 'bt-folder-menu'],
  ]) {
    const textarea = findOne(tree, n => n.type === 'textarea')
    textarea.props.onChange({ target: { value: cmd, selectionStart: cmd.length } })
    tree = dmMounted.render()
    const option = findOne(tree, n => n.props?.role === 'option' && textOf(n).includes(cmd))
    assert.ok(option, `slash menu shows ${cmd}`)
    option.props.onClick()
    await Promise.resolve()
    tree = dmMounted.render()
    assert.equal(findOne(tree, n => n.type === 'textarea').props.value, '', `selecting ${cmd} clears the draft`)
    const pop = findOne(tree, n => n.props?.role === 'menu' && String(n.props?.className ?? '').includes(expectedMenuClass))
    assert.ok(pop, `selecting ${cmd} opens ${expectedMenuClass}`)
    // Close via trigger toggle before next command
    const openTrigger = findOne(tree, n => n.props?.['aria-expanded'] === true && typeof n.props?.onClick === 'function')
    openTrigger?.props.onClick()
    tree = dmMounted.render()
  }
})

test('PermissionPicker and FolderMenu keep openRef handler stable across open/close toggles', () => {
  const roster = makeRoster()
  const actions = makeActions()
  const openPermissionRef = { current: undefined }
  const openFolderRef = { current: undefined }
  const mounted = mount(mod.BotControls, {
    bot: roster.byId['bot-research'],
    roster,
    actions,
    openPermissionRef,
    openFolderRef,
  })
  let tree = mounted.render()
  const initialPermOpen = openPermissionRef.current
  const initialFolderOpen = openFolderRef.current
  assert.equal(typeof initialPermOpen, 'function')
  assert.equal(typeof initialFolderOpen, 'function')

  // Open and close PermissionPicker
  initialPermOpen()
  tree = mounted.render()
  assert.ok(findOne(tree, n => n.props?.role === 'menu' && String(n.props?.className ?? '').includes('bt-perm-menu')))
  assert.equal(openPermissionRef.current, initialPermOpen, 'PermissionPicker openRef stays stable when opened')
  findOne(tree, n => String(n.props?.className ?? '').includes('bt-perm-trigger')).props.onClick()
  tree = mounted.render()
  assert.equal(openPermissionRef.current, initialPermOpen, 'PermissionPicker openRef stays stable when closed')

  // Open and close FolderMenu
  initialFolderOpen()
  tree = mounted.render()
  assert.ok(findOne(tree, n => n.props?.role === 'menu' && String(n.props?.className ?? '').includes('bt-folder-menu')))
  assert.equal(openFolderRef.current, initialFolderOpen, 'FolderMenu openRef stays stable when opened')
  findOne(tree, n => String(n.props?.className ?? '').includes('bt-folder-trigger')).props.onClick()
  tree = mounted.render()
  assert.equal(openFolderRef.current, initialFolderOpen, 'FolderMenu openRef stays stable when closed')
})

test('cold-start Bot DM slash command queues and opens once lazy BotControls finishes mounting', async () => {
  const roster = makeRoster()
  const actions = makeActions()
  let suspended = true
  const dmMounted = mount(mod.Composer, {
    sessionId: 'bot-research',
    placeholder: 'Message Research Bot',
    disabled: false,
    running: false,
    onSend: async () => {},
    actions,
    useUi: sel => sel({}),
    useRoster: sel => sel(roster),
    useWork: sel => sel({}),
    useSessions: sel => sel({}),
  }, {
    suspend: fn => suspended && fn.name === 'BotControls',
  })

  // Initial render while BotControls lazy chunk is still suspended (fallback: null)
  let tree = dmMounted.render()
  assert.equal(findOne(tree, n => n.props?.['data-bot-controls'] !== undefined), undefined)

  // Trigger `/folder` before BotControls has mounted
  const textarea = findOne(tree, n => n.type === 'textarea')
  textarea.props.onChange({ target: { value: '/folder', selectionStart: 7 } })
  tree = dmMounted.render()
  const option = findOne(tree, n => n.props?.role === 'option' && textOf(n).includes('/folder'))
  assert.ok(option, 'slash menu still offers /folder during cold start')
  option.props.onClick()
  await Promise.resolve()
  tree = dmMounted.render()
  assert.equal(findOne(tree, n => n.type === 'textarea').props.value, '', 'draft is cleared')
  assert.equal(findOne(tree, n => n.props?.role === 'menu'), undefined, 'no menu yet while BotControls chunk is still loading')

  // Lazy chunk resolves and BotControls mounts -> queued /folder picker opens immediately
  suspended = false
  dmMounted.render()
  tree = dmMounted.render()
  assert.ok(
    findOne(tree, n => n.props?.role === 'menu' && String(n.props?.className ?? '').includes('bt-folder-menu')),
    'queued /folder popover opens automatically once BotControls mounts',
  )
})

test('SilentErrorBoundary isolates BotControls crashes without breaking composer typing/sending and resets on bot switch', () => {
  const roster = makeRoster()
  roster.byId['bot-other'] = {
    ...roster.byId['bot-research'],
    id: 'bot-other',
    name: 'Other Bot',
  }
  const telemetryErrors = []
  const actions = {
    ...makeActions(),
    telemetryClientError: (payload) => { telemetryErrors.push(payload) },
  }
  let shouldCrash = true
  const origConsoleError = console.error
  console.error = () => {}
  try {
    const dmMounted = mount(mod.Composer, {
      sessionId: 'bot-research',
      placeholder: 'Message Research Bot',
      disabled: false,
      running: false,
      onSend: async () => {},
      actions,
      useUi: sel => sel({}),
      useRoster: sel => sel(roster),
      useWork: sel => sel({}),
      useSessions: sel => sel({}),
    }, {
      throwIn: fn => shouldCrash && fn.name === 'BotControls',
    })

    let tree = dmMounted.render()
    assert.equal(findOne(tree, n => n.props?.['data-bot-controls'] !== undefined), undefined, 'crashing BotControls degrades cleanly to null')
    const textarea = findOne(tree, n => n.type === 'textarea')
    assert.ok(textarea, 'composer textarea remains mounted and usable')
    assert.equal(telemetryErrors.length, 1)
    assert.equal(telemetryErrors[0].where, 'ui.bot-controls')

    // Switching to another Bot resets the boundary via resetKey
    shouldCrash = false
    tree = dmMounted.render({
      sessionId: 'bot-other',
      placeholder: 'Message Other Bot',
      disabled: false,
      running: false,
      onSend: async () => {},
      actions,
      useUi: sel => sel({}),
      useRoster: sel => sel(roster),
      useWork: sel => sel({}),
      useSessions: sel => sel({}),
    })
    assert.ok(findOne(tree, n => n.props?.['data-bot-controls'] !== undefined), 'BotControls recovers when switching to another Bot')
  } finally {
    console.error = origConsoleError
  }
})

test('PopupModelMenu keeps focus in menu while adjusting effort and returns focus via onAfterPick on close', () => {
  const roster = makeRoster()
  const updates = []
  const actions = makeActions(updates)
  let afterPickCount = 0
  const mounted = mount(mod.BotControls, {
    bot: roster.byId['bot-research'],
    roster,
    actions,
    onSelectDone: () => { afterPickCount += 1 },
  })

  // Open model menu and close without changing effort -> onAfterPick should NOT fire
  let tree = mounted.render()
  findOne(tree, n => String(n.props?.className ?? '').includes('bt-model-trigger')).props.onClick()
  tree = mounted.render()
  assert.ok(findOne(tree, n => String(n.props?.className ?? '').includes('bt-model-menu')))
  findOne(tree, n => String(n.props?.className ?? '').includes('bt-model-trigger')).props.onClick()
  tree = mounted.render()
  assert.equal(afterPickCount, 0, 'closing without picking model or effort does not steal focus')

  // Open model menu, adjust thinking effort via slider -> menu stays open and focus is not stolen yet
  findOne(tree, n => String(n.props?.className ?? '').includes('bt-model-trigger')).props.onClick()
  tree = mounted.render()
  const slider = findOne(tree, n => n.props?.role === 'slider')
  assert.ok(slider, 'effort slider renders in model menu footer')
  slider.props.onKeyDown({ key: 'End', preventDefault() {}, stopPropagation() {} })
  tree = mounted.render()
  assert.ok(updates.some(u => u.id === 'bot-research' && u.patch.effort === 'high'), 'effort update persisted')
  assert.ok(findOne(tree, n => String(n.props?.className ?? '').includes('bt-model-menu')), 'menu remains open for further adjustments')
  assert.equal(afterPickCount, 0, 'focus is not stolen while menu remains open')

  // Closing the menu after adjusting effort invokes onAfterPick to return focus to composer
  findOne(tree, n => String(n.props?.className ?? '').includes('bt-model-trigger')).props.onClick()
  tree = mounted.render()
  assert.equal(afterPickCount, 1, 'onAfterPick fires when closing menu after effort change')
})

test('cold-start queued slash command does not open on another Bot when switching sessions on the same commit', async () => {
  const roster = makeRoster()
  roster.byId['bot-other'] = {
    ...roster.byId['bot-research'],
    id: 'bot-other',
    name: 'Other Bot',
  }
  const actions = makeActions()
  let suspended = true
  const dmMounted = mount(mod.Composer, {
    sessionId: 'bot-research',
    placeholder: 'Message Research Bot',
    disabled: false,
    running: false,
    onSend: async () => {},
    actions,
    useUi: sel => sel({}),
    useRoster: sel => sel(roster),
    useWork: sel => sel({}),
    useSessions: sel => sel({}),
  }, {
    suspend: fn => suspended && fn.name === 'BotControls',
  })

  // Render Bot A while BotControls is suspended and queue `/folder`
  let tree = dmMounted.render()
  const textarea = findOne(tree, n => n.type === 'textarea')
  textarea.props.onChange({ target: { value: '/folder', selectionStart: 7 } })
  tree = dmMounted.render()
  const option = findOne(tree, n => n.props?.role === 'option' && textOf(n).includes('/folder'))
  assert.ok(option)
  option.props.onClick()
  await Promise.resolve()
  dmMounted.render()

  // Switch to Bot B on the same commit where BotControls finishes loading
  suspended = false
  dmMounted.render({
    sessionId: 'bot-other',
    placeholder: 'Message Other Bot',
    disabled: false,
    running: false,
    onSend: async () => {},
    actions,
    useUi: sel => sel({}),
    useRoster: sel => sel(roster),
    useWork: sel => sel({}),
    useSessions: sel => sel({}),
  })
  tree = dmMounted.render()
  assert.equal(
    findOne(tree, n => n.props?.role === 'menu' && String(n.props?.className ?? '').includes('bt-folder-menu')),
    undefined,
    'stale queued /folder from Bot A must not open on Bot B',
  )
})

test('cold-start queued slash command opens on a rolled-over Bot DM where bot.sessionId !== bot.id', async () => {
  const roster = makeRoster({
    bot: { id: 'bot-research', sessionId: 'part-2' },
  })
  roster.byId['part-2'] = roster.byId['bot-research']
  const actions = makeActions()
  let suspended = true
  const dmMounted = mount(mod.Composer, {
    sessionId: 'part-2',
    placeholder: 'Message Research Bot',
    disabled: false,
    running: false,
    onSend: async () => {},
    actions,
    useUi: sel => sel({}),
    useRoster: sel => sel(roster),
    useWork: sel => sel({}),
    useSessions: sel => sel({}),
  }, {
    suspend: fn => suspended && fn.name === 'BotControls',
  })

  // Render rolled-over Bot DM while BotControls is suspended and queue `/folder`
  let tree = dmMounted.render()
  const textarea = findOne(tree, n => n.type === 'textarea')
  textarea.props.onChange({ target: { value: '/folder', selectionStart: 7 } })
  tree = dmMounted.render()
  const option = findOne(tree, n => n.props?.role === 'option' && textOf(n).includes('/folder'))
  assert.ok(option)
  option.props.onClick()
  await Promise.resolve()
  dmMounted.render()

  // BotControls finishes mounting on the same rolled-over part (`part-2`) -> folder menu opens
  suspended = false
  dmMounted.render()
  tree = dmMounted.render()
  assert.ok(
    findOne(tree, n => n.props?.role === 'menu' && String(n.props?.className ?? '').includes('bt-folder-menu')),
    'queued /folder opens after BotControls mounts when sessionId !== bot.id',
  )
})

test('cold-start queued slash command survives same-Bot part rollover during lazy loading', async () => {
  const roster = makeRoster({
    bot: { id: 'bot-research', sessionId: 'part-1' },
  })
  roster.byId['part-1'] = roster.byId['bot-research']
  const actions = makeActions()
  let suspended = true
  const dmMounted = mount(mod.Composer, {
    sessionId: 'part-1',
    placeholder: 'Message Research Bot',
    disabled: false,
    running: false,
    onSend: async () => {},
    actions,
    useUi: sel => sel({}),
    useRoster: sel => sel(roster),
    useWork: sel => sel({}),
    useSessions: sel => sel({}),
  }, {
    suspend: fn => suspended && fn.name === 'BotControls',
  })

  // Queue `/folder` on `part-1` while BotControls is still lazy-loading
  let tree = dmMounted.render()
  const textarea = findOne(tree, n => n.type === 'textarea')
  textarea.props.onChange({ target: { value: '/folder', selectionStart: 7 } })
  tree = dmMounted.render()
  const option = findOne(tree, n => n.props?.role === 'option' && textOf(n).includes('/folder'))
  assert.ok(option)
  option.props.onClick()
  await Promise.resolve()
  dmMounted.render()

  // Same Bot rolls over from `part-1` to `part-2` before BotControls finishes loading
  const rolledBot = { ...roster.byId['bot-research'], sessionId: 'part-2' }
  const rolledRoster = {
    ...roster,
    byId: { ...roster.byId, 'bot-research': rolledBot, 'part-2': rolledBot },
  }
  dmMounted.render({
    sessionId: 'part-2',
    placeholder: 'Message Research Bot',
    disabled: false,
    running: false,
    onSend: async () => {},
    actions,
    useUi: sel => sel({}),
    useRoster: sel => sel(rolledRoster),
    useWork: sel => sel({}),
    useSessions: sel => sel({}),
  })

  // BotControls finishes mounting on `part-2` of the same Bot -> queued `/folder` still opens
  suspended = false
  dmMounted.render({
    sessionId: 'part-2',
    placeholder: 'Message Research Bot',
    disabled: false,
    running: false,
    onSend: async () => {},
    actions,
    useUi: sel => sel({}),
    useRoster: sel => sel(rolledRoster),
    useWork: sel => sel({}),
    useSessions: sel => sel({}),
  })
  tree = dmMounted.render()
  assert.ok(
    findOne(tree, n => n.props?.role === 'menu' && String(n.props?.className ?? '').includes('bt-folder-menu')),
    'queued /folder still opens when the same Bot rolls over to a new part during lazy loading',
  )
})

test('multi-select FolderMenu calls onAfterPick("outside") when outside-click commits staged changes, but not on escape or no-op dismiss', async () => {
  const updates = []
  const roster = makeRoster()
  const actions = makeActions(updates)
  const afterPickReasons = []
  const mounted = mount(mod.BotControls, {
    bot: roster.byId['bot-research'],
    roster,
    actions,
    onSelectDone: (reason) => { afterPickReasons.push(reason) },
  })
  let tree = mounted.render()

  // 1. Open FolderMenu and dismiss outside with no changes -> onAfterPick does NOT fire
  findOne(tree, n => String(n.props?.className ?? '').includes('bt-folder-trigger')).props.onClick()
  await Promise.resolve()
  tree = mounted.render()
  sandbox.__lastAnchoredDismiss('outside')
  tree = mounted.render()
  assert.equal(updates.length, 0)
  assert.equal(afterPickReasons.length, 0, 'no-op outside dismiss does not steal focus')

  // 2. Open FolderMenu, enable Multiple, stage an extra folder, and dismiss via Escape -> discards without onAfterPick
  findOne(tree, n => String(n.props?.className ?? '').includes('bt-folder-trigger')).props.onClick()
  await Promise.resolve()
  tree = mounted.render()
  const multiSwitch1 = findOne(tree, n => n.props?.role === 'switch')
  assert.ok(multiSwitch1, 'renders Multiple switch in FolderMenu')
  multiSwitch1.props.onClick()
  tree = mounted.render()
  const otherFolder1 = findOne(tree, n => n.props?.role === 'menuitemcheckbox' && textOf(n).includes('other-app'))
  assert.ok(otherFolder1, 'shows other-app checkbox in multi-select mode')
  otherFolder1.props.onClick()
  tree = mounted.render()
  sandbox.__lastAnchoredDismiss('escape')
  tree = mounted.render()
  assert.equal(updates.length, 0, 'escape discards staged selection')
  assert.equal(afterPickReasons.length, 0, 'escape dismiss does not call onAfterPick')

  // 3. Open FolderMenu, enable Multiple, stage an extra folder, and dismiss outside -> commits and reports 'outside' reason
  findOne(tree, n => String(n.props?.className ?? '').includes('bt-folder-trigger')).props.onClick()
  await Promise.resolve()
  tree = mounted.render()
  findOne(tree, n => n.props?.role === 'switch').props.onClick()
  tree = mounted.render()
  findOne(tree, n => n.props?.role === 'menuitemcheckbox' && textOf(n).includes('other-app')).props.onClick()
  tree = mounted.render()
  sandbox.__lastAnchoredDismiss('outside')
  await new Promise(r => setTimeout(r, 0))
  tree = mounted.render()
  assert.deepEqual(updates.at(-1), {
    id: 'bot-research',
    patch: { workDir: '/repo/ds-bot', extraDirs: ['/repo/other-app'] },
  })
  assert.deepEqual(afterPickReasons, ['outside'], 'outside-click commit passes "outside" reason to onAfterPick')
})

test('real popover mousedown + requestAnimationFrame focus restoration respects native focus and prevents losing focus on preventDefault buttons', async () => {
  // Bundle BotControls with the REAL ds-bot/src/client/ui/popover.js (no popover stub)
  const { outputFiles: realFiles } = await build({
    stdin: {
      contents: `export { BotControls } from './ui/src/bot-controls.js'`,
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
      name: 'real-popover-primitives-stub',
      setup(bundler) {
        bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({ path: 'primitives.js', namespace: 'rp-stub' }))
        bundler.onLoad({ filter: /.*/, namespace: 'rp-stub' }, () => ({ contents: stubs['primitives.js'], loader: 'js' }))
      },
    }],
  })

  const { window: win, document: doc } = installMiniDom()
  win.innerWidth = 1280
  win.innerHeight = 800
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const rafQueue = []
  win.requestAnimationFrame = (cb) => { rafQueue.push(cb); return rafQueue.length }
  globalThis.requestAnimationFrame = win.requestAnimationFrame

  const realMod = { exports: {} }
  const realSandbox = {
    module: realMod,
    exports: realMod.exports,
    window: win,
    document: doc,
    Element: doc.body.constructor.__proto__,
    navigator: globalThis.navigator,
    localStorage: globalThis.localStorage,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: () => {},
    require: name => (name === 'react' ? React : name === 'react-dom' ? ReactDOM : {}),
  }
  realSandbox.globalThis = realSandbox
  runInNewContext(realFiles[0].text, realSandbox)
  const { BotControls: RealBotControls } = realMod.exports

  const host = doc.createElement('div')
  const composerTextarea = doc.createElement('textarea')
  const outsideInput = doc.createElement('input')
  const transcriptScroll = doc.createElement('div')
  transcriptScroll.setAttribute('tabindex', '-1')
  transcriptScroll.className = 'dsb-scroll'
  const plusBtn = doc.createElement('button')
  plusBtn.addEventListener('mousedown', (e) => { e.preventDefault() })
  const plainDiv = doc.createElement('div')
  doc.body.appendChild(host)
  doc.body.appendChild(composerTextarea)
  doc.body.appendChild(outsideInput)
  doc.body.appendChild(transcriptScroll)
  doc.body.appendChild(plusBtn)
  doc.body.appendChild(plainDiv)

  const updates = []
  const roster = makeRoster()
  const actions = makeActions(updates)
  const fieldRef = { current: composerTextarea }
  const root = createRoot(host)

  const renderBot = async (extraDirs = []) => {
    await React.act(async () => {
      root.render(React.createElement(RealBotControls, {
        bot: { ...roster.byId['bot-research'], extraDirs },
        roster,
        actions,
        fieldRef,
      }))
    })
  }

  const makeDomEvent = (type) => ({
    type,
    bubbles: true,
    cancelable: true,
    defaultPrevented: false,
    cancelBubble: false,
    preventDefault() { this.defaultPrevented = true },
    stopPropagation() { this.cancelBubble = true },
  })

  const clickDom = async (el) => {
    await React.act(async () => {
      el.dispatchEvent(makeDomEvent('click'))
    })
  }

  const flushRaf = async () => {
    await React.act(async () => {
      while (rafQueue.length) rafQueue.shift()()
    })
  }

  const openAndStageToggle = async (extraDirs) => {
    await renderBot(extraDirs)
    const trigger = host.querySelector('.bt-folder-trigger')
    assert.ok(trigger, 'renders real folder trigger')
    await clickDom(trigger)
    await React.act(async () => { await Promise.resolve() })
    if (extraDirs.length === 0) {
      const multiSwitch = doc.body.querySelector('[role="switch"]')
      assert.ok(multiSwitch, 'renders Multiple switch inside portal menu')
      await clickDom(multiSwitch)
    }
    const checkboxes = doc.body.querySelectorAll('[role="menuitemcheckbox"]')
    const otherCb = checkboxes.find(el => el.textContent.includes('other-app'))
    assert.ok(otherCb, 'renders other-app checkbox')
    otherCb.focus()
    await clickDom(otherCb)
    return otherCb
  }

  // Simulates browser mousedown: element handlers run first (may preventDefault),
  // window bubble listener runs (useAnchoredMenu dismiss), then native focus happens unless defaultPrevented.
  const outsideMouseDown = async (target, nativeFocusTarget) => {
    await React.act(async () => {
      const ev = makeDomEvent('mousedown')
      target.dispatchEvent(ev)
      if (!ev.cancelBubble) {
        for (const listener of Array.from(win._miniListeners?.get('mousedown:0') ?? [])) {
          listener.call(win, ev)
        }
      }
      if (!ev.defaultPrevented) {
        if (nativeFocusTarget) nativeFocusTarget.focus()
        else doc.activeElement = doc.body
      }
    })
    await flushRaf()
  }

  const activeDesc = () => (doc.activeElement ? `${doc.activeElement.tagName}.${doc.activeElement.className}` : String(doc.activeElement))

  // 1. Click outside onto another <input> -> commits, focus stays on <input>
  await openAndStageToggle([])
  await outsideMouseDown(outsideInput, outsideInput)
  assert.deepEqual(updates.at(-1)?.patch.extraDirs, ['/repo/other-app'])
  assert.ok(doc.activeElement === outsideInput, `focus remains on clicked external <input> (got ${activeDesc()})`)

  // 2. Click outside onto [tabindex="-1"] .dsb-scroll -> commits, focus stays on .dsb-scroll
  await openAndStageToggle(['/repo/other-app'])
  await outsideMouseDown(transcriptScroll, transcriptScroll)
  assert.deepEqual(updates.at(-1)?.patch.extraDirs, [])
  assert.ok(doc.activeElement === transcriptScroll, `focus remains on clicked [tabindex="-1"] transcript container (got ${activeDesc()})`)

  // 3. Click outside onto preventDefault() button (e.g. ComposerPlus +) -> focus stayed in leaving menu,
  //    so rAF restores focus to composer textarea instead of letting it drop to document.body on unmount
  await openAndStageToggle([])
  await outsideMouseDown(plusBtn, plusBtn)
  assert.deepEqual(updates.at(-1)?.patch.extraDirs, ['/repo/other-app'])
  assert.ok(doc.activeElement === composerTextarea, `focus returns to composer textarea when preventDefault() button keeps focus in leaving menu (got ${activeDesc()})`)

  // 4. Click outside onto non-focusable <div> -> focus drops to body, rAF restores focus to composer textarea
  await openAndStageToggle(['/repo/other-app'])
  await outsideMouseDown(plainDiv, null)
  assert.deepEqual(updates.at(-1)?.patch.extraDirs, [])
  assert.ok(doc.activeElement === composerTextarea, `focus returns to composer textarea when clicking non-focusable area (got ${activeDesc()})`)

  await React.act(async () => { root.unmount() })
})

test('SilentErrorBoundary failure hides /model, /permission, and /folder from Bot DM slash menu and blocks bare slash fallthrough until reset', async () => {
  const roster = makeRoster()
  roster.byId['bot-other'] = {
    ...roster.byId['bot-research'],
    id: 'bot-other',
    name: 'Other Bot',
  }
  const actions = makeActions()
  let shouldCrash = true
  let sentCount = 0
  const origConsoleError = console.error
  console.error = () => {}
  try {
    const baseProps = {
      sessionId: 'bot-research',
      placeholder: 'Message Research Bot',
      disabled: false,
      running: false,
      onSend: async () => { sentCount += 1 },
      actions,
      useUi: sel => sel({}),
      useRoster: sel => sel(roster),
      useWork: sel => sel({}),
      useSessions: sel => sel({}),
    }
    const dmMounted = mount(mod.Composer, baseProps, {
      throwIn: fn => shouldCrash && fn.name === 'BotControls',
    })

    // First render triggers SilentErrorBoundary -> onError marks BotControls failed
    dmMounted.render()
    let tree = dmMounted.render()
    assert.equal(findOne(tree, n => n.props?.['data-bot-controls'] !== undefined), undefined)

    // Typing `/model`, `/permission`, `/folder` (and Chinese aliases) must not expose unavailable commands
    // AND manually submitting them as bare slash commands must preserve the draft instead of calling onSend.
    for (const cmd of ['/model', '/permission', '/folder', '/模型', '/权限', '/文件夹']) {
      findOne(tree, n => n.type === 'textarea').props.onChange({ target: { value: cmd, selectionStart: cmd.length } })
      tree = dmMounted.render()
      const opt = findOne(tree, n => n.props?.role === 'option' && textOf(n).includes(cmd))
      assert.equal(opt, undefined, `${cmd} is hidden when BotControls failed`)
      const sendBtn = findOne(tree, n => String(n.props?.className ?? '').includes('dsb-send'))
      assert.ok(sendBtn, `renders send button for ${cmd}`)
      await sendBtn.props.onClick()
      await new Promise(resolve => setTimeout(resolve, 0))
      tree = dmMounted.render()
      assert.equal(sentCount, 0, `${cmd} must not fall through to onSend when BotControls failed`)
      assert.equal(findOne(tree, n => n.type === 'textarea').props.value, cmd, `${cmd} draft is preserved when BotControls failed`)
      const errNode = findOne(tree, n => n.props?.role === 'alert')
      assert.ok(errNode && textOf(errNode).includes('Couldn’t run command'), `${cmd} surfaces visible error feedback when BotControls failed`)
    }

    // Switching to another Bot resets the failure state and restores commands
    shouldCrash = false
    dmMounted.render({ ...baseProps, sessionId: 'bot-other', placeholder: 'Message Other Bot' })
    tree = dmMounted.render({ ...baseProps, sessionId: 'bot-other', placeholder: 'Message Other Bot' })
    findOne(tree, n => n.type === 'textarea').props.onChange({ target: { value: '/folder', selectionStart: 7 } })
    tree = dmMounted.render({ ...baseProps, sessionId: 'bot-other', placeholder: 'Message Other Bot' })
    assert.ok(findOne(tree, n => n.props?.role === 'option' && textOf(n).includes('/folder')), '/folder reappears on another Bot')

    // Switching back to the original Bot also allows recovery
    dmMounted.render(baseProps)
    tree = dmMounted.render(baseProps)
    findOne(tree, n => n.type === 'textarea').props.onChange({ target: { value: '/folder', selectionStart: 7 } })
    tree = dmMounted.render(baseProps)
    assert.ok(findOne(tree, n => n.props?.role === 'option' && textOf(n).includes('/folder')), '/folder recovers when switching back to original Bot')
  } finally {
    console.error = origConsoleError
  }
})

test('bot-controls-lazy.js resets RetryableLazy after chunk import rejection so switching Bots re-imports and recovers', async () => {
  const { window: win, document: doc } = installMiniDom()
  win.innerWidth = 1280
  win.innerHeight = 800
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  let importAttempts = 0
  let failNextImport = true
  let crashRenderOnBotId = null
  const RealReactBotControls = ({ bot }) => {
    if (crashRenderOnBotId && bot?.id === crashRenderOnBotId) {
      throw new Error('Synthetic BotControls render error')
    }
    return React.createElement('div', {
      className: 'dsb-bot-controls',
      'data-bot-controls': '',
      'data-bot-id': bot?.id ?? '',
    })
  }

  // Bundle Composer with bot-controls.js aliased to bot-controls-lazy.js and a controllable rejecting dynamic import
  const { outputFiles: realRejectFiles } = await build({
    stdin: {
      contents: `export { Composer } from './ui/src/composer-area.js'`,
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
      name: 'real-lazy-reject-plugin',
      setup(bundler) {
        bundler.onResolve({ filter: /^\.\/bot-controls\.js$/ }, (args) => {
          if (args.importer.endsWith('composer-area.js')) {
            return { path: 'patched-bot-controls-lazy.js', namespace: 'patched-lazy' }
          }
          return null
        })
        bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({ path: 'primitives.js', namespace: 'lc-stub' }))
        bundler.onLoad({ filter: /^patched-bot-controls-lazy\.js$/, namespace: 'patched-lazy' }, async () => {
          const fs = await import('node:fs/promises')
          const src = await fs.readFile(fileURLToPath(new URL('../ui/src/lazy-client/bot-controls-lazy.js', import.meta.url)), 'utf8')
          return {
            contents: src.replace(`() => import('../bot-controls.js')`, `() => globalThis.__importBotControls()`),
            resolveDir: fileURLToPath(new URL('../ui/src/lazy-client', import.meta.url)),
            loader: 'js',
          }
        })
        bundler.onLoad({ filter: /.*/, namespace: 'lc-stub' }, () => ({ contents: stubs['primitives.js'], loader: 'js' }))
      },
    }],
  })

  const localMod = { exports: {} }
  const localSandbox = {
    module: localMod,
    exports: localMod.exports,
    window: win,
    document: doc,
    Element: doc.body.constructor.__proto__,
    navigator: globalThis.navigator,
    localStorage: globalThis.localStorage,
    console: { ...console, error: () => {}, warn: () => {} },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: cb => { cb(); return 1 },
    cancelAnimationFrame: () => {},
    require: name => (name === 'react' ? React : name === 'react-dom' ? ReactDOM : {}),
    __importBotControls: () => {
      importAttempts += 1
      if (failNextImport) {
        return Promise.reject(new Error('ChunkLoadError: Failed to fetch dynamically imported module /assets/bot-controls-abc123.js (502)'))
      }
      return Promise.resolve({ BotControls: RealReactBotControls })
    },
  }
  localSandbox.globalThis = localSandbox
  runInNewContext(realRejectFiles[0].text, localSandbox)
  const { Composer: LazyComposer } = localMod.exports

  const roster = makeRoster()
  roster.byId['bot-other'] = {
    ...roster.byId['bot-research'],
    id: 'bot-other',
    name: 'Other Bot',
  }
  const actions = makeActions()
  let sentCount = 0
  const host = doc.createElement('div')
  doc.body.appendChild(host)
  const root = createRoot(host)
  const origConsoleError = console.error
  console.error = () => {}
  try {
    const baseProps = {
      sessionId: 'bot-research',
      placeholder: 'Message Research Bot',
      disabled: false,
      running: false,
      onSend: async () => { sentCount += 1 },
      actions,
      useUi: sel => sel({}),
      useRoster: sel => sel(roster),
      useWork: sel => sel({}),
      useSessions: sel => sel({}),
    }

    // 1. Initial mount on bot-research -> chunk import rejects -> SilentErrorBoundary catches & resets RetryableLazy
    await React.act(async () => {
      root.render(React.createElement(LazyComposer, baseProps))
    })
    await React.act(async () => { await Promise.resolve(); await Promise.resolve() })
    assert.equal(importAttempts, 1, 'initial chunk load attempted once')
    assert.equal(host.querySelector('[data-bot-controls]'), null, 'BotControls hidden after chunk load rejection')

    // 2. While degraded, submitting bare `/folder` must not send a plain message
    const textarea = host.querySelector('textarea')
    assert.ok(textarea, 'composer textarea remains usable when BotControls chunk fails')
    const reactPropsKey = Object.keys(textarea).find(k => k.startsWith('__reactProps$'))
    await React.act(async () => {
      textarea[reactPropsKey].onChange({ target: { value: '/folder', selectionStart: 7 } })
    })
    const sendBtn = host.querySelector('.dsb-send')
    const sendPropsKey = Object.keys(sendBtn).find(k => k.startsWith('__reactProps$'))
    await React.act(async () => {
      await sendBtn[sendPropsKey].onClick()
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    assert.equal(sentCount, 0, 'degraded bare /folder does not fall through to onSend')
    assert.equal(textarea.value, '/folder', 'degraded bare /folder preserves draft')
    const errAlert = host.querySelector('.dsb-composer-error')
    assert.ok(errAlert && errAlert.getAttribute('role') === 'alert' && errAlert.textContent.includes('Couldn’t run command'), 'degraded bare /folder shows error feedback')

    // 3. Network recovers and user switches to bot-other -> RetryableLazy was reset, so attempt 2 imports and mounts!
    failNextImport = false
    await React.act(async () => {
      root.render(React.createElement(LazyComposer, { ...baseProps, sessionId: 'bot-other', placeholder: 'Message Other Bot' }))
    })
    await React.act(async () => { await Promise.resolve(); await Promise.resolve() })
    assert.equal(importAttempts, 2, 'switching Bot after chunk failure re-invokes chunk loader via RetryableLazy.reset()')
    assert.ok(host.querySelector('[data-bot-controls]'), 'BotControls recovers and renders after chunk load succeeds')

    // 4. Switching back to bot-research also renders recovered BotControls
    await React.act(async () => {
      root.render(React.createElement(LazyComposer, baseProps))
    })
    await React.act(async () => { await Promise.resolve() })
    assert.ok(host.querySelector('[data-bot-controls]'), 'BotControls remains healthy when switching back to original Bot')

    // 5. A runtime render error inside an already-loaded BotControls must NOT invalidate or re-import the chunk
    crashRenderOnBotId = 'bot-other'
    await React.act(async () => {
      root.render(React.createElement(LazyComposer, { ...baseProps, sessionId: 'bot-other', placeholder: 'Message Other Bot' }))
    })
    await React.act(async () => { await Promise.resolve() })
    assert.equal(host.querySelector('[data-bot-controls]'), null, 'SilentErrorBoundary hides BotControls on runtime render error')

    crashRenderOnBotId = null
    await React.act(async () => {
      root.render(React.createElement(LazyComposer, baseProps))
    })
    await React.act(async () => { await Promise.resolve() })
    assert.equal(importAttempts, 2, 'pure render error after chunk load must not reset RetryableLazy or re-import chunk')
    assert.ok(host.querySelector('[data-bot-controls]'), 'BotControls recovers on another Bot without re-fetching chunk')

    await React.act(async () => { root.unmount() })
  } finally {
    console.error = origConsoleError
  }
})

test('PopupModelMenu after effort change preserves trigger focus on Escape, ignores scroll dismiss, and restores composer focus on outside non-focusable dismiss (real popover + fieldRef)', async () => {
  // Bundle BotControls with the REAL ds-bot/src/client/ui/popover.js (no popover stub)
  const { outputFiles: realFiles } = await build({
    stdin: {
      contents: `export { BotControls } from './ui/src/bot-controls.js'`,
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
      name: 'real-popover-model-effort-stub',
      setup(bundler) {
        bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({ path: 'primitives.js', namespace: 'rp-stub' }))
        bundler.onLoad({ filter: /.*/, namespace: 'rp-stub' }, () => ({ contents: stubs['primitives.js'], loader: 'js' }))
      },
    }],
  })

  const { window: win, document: doc } = installMiniDom()
  win.innerWidth = 1280
  win.innerHeight = 800
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const rafQueue = []
  win.requestAnimationFrame = (cb) => { rafQueue.push(cb); return rafQueue.length }
  globalThis.requestAnimationFrame = win.requestAnimationFrame

  const realMod = { exports: {} }
  const realSandbox = {
    module: realMod,
    exports: realMod.exports,
    window: win,
    document: doc,
    Element: doc.body.constructor.__proto__,
    navigator: globalThis.navigator,
    localStorage: globalThis.localStorage,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: () => {},
    require: name => (name === 'react' ? React : name === 'react-dom' ? ReactDOM : {}),
  }
  realSandbox.globalThis = realSandbox
  runInNewContext(realFiles[0].text, realSandbox)
  const { BotControls: RealBotControls } = realMod.exports

  const host = doc.createElement('div')
  const composerTextarea = doc.createElement('textarea')
  const outsideInput = doc.createElement('input')
  const plainDiv = doc.createElement('div')
  doc.body.appendChild(host)
  doc.body.appendChild(composerTextarea)
  doc.body.appendChild(outsideInput)
  doc.body.appendChild(plainDiv)

  const updates = []
  const roster = makeRoster()
  const actions = makeActions(updates)
  const fieldRef = { current: composerTextarea }
  const root = createRoot(host)

  await React.act(async () => {
    root.render(React.createElement(RealBotControls, {
      bot: roster.byId['bot-research'],
      roster,
      actions,
      fieldRef,
    }))
  })

  const makeDomEvent = (type, extra = {}) => ({
    type,
    bubbles: true,
    cancelable: true,
    defaultPrevented: false,
    cancelBubble: false,
    preventDefault() { this.defaultPrevented = true },
    stopPropagation() { this.cancelBubble = true },
    ...extra,
  })

  const flushRaf = async () => {
    await React.act(async () => {
      while (rafQueue.length) rafQueue.shift()()
    })
  }

  const openAndAdjustEffort = async (key) => {
    const trigger = host.querySelector('.bt-model-trigger')
    assert.ok(trigger, 'renders real model trigger')
    await React.act(async () => {
      trigger.dispatchEvent(makeDomEvent('click'))
    })
    await React.act(async () => { await Promise.resolve() })
    const slider = doc.body.querySelector('[role="slider"]')
    assert.ok(slider, 'renders effort slider inside portal menu')
    slider.focus()
    const sliderPropsKey = Object.keys(slider).find(k => k.startsWith('__reactProps$'))
    await React.act(async () => {
      slider[sliderPropsKey].onKeyDown(makeDomEvent('keydown', { key }))
    })
    await React.act(async () => { await Promise.resolve() })
    return { trigger, slider }
  }

  // 1. Adjust effort then press Escape -> useAnchoredMenu focuses model trigger; rAF must NOT steal focus to composerTextarea
  const { trigger: trigger1 } = await openAndAdjustEffort('End')
  assert.equal(updates.length, 1, 'effort update recorded before Escape')
  await React.act(async () => {
    const escEv = makeDomEvent('keydown', { key: 'Escape' })
    for (const listener of Array.from(win._miniListeners?.get('keydown:0') ?? [])) {
      listener.call(win, escEv)
    }
  })
  await flushRaf()
  assert.ok(doc.activeElement === trigger1, 'Escape after effort change keeps focus on model trigger')

  // 2. Adjust effort then click outside onto non-focusable <div> -> focus drops to body, rAF restores focus to composerTextarea
  await openAndAdjustEffort('ArrowLeft')
  assert.equal(updates.length, 2, 'effort update recorded before outside non-focusable click')
  await React.act(async () => {
    const ev = makeDomEvent('mousedown', { target: plainDiv })
    plainDiv.dispatchEvent(ev)
    for (const listener of Array.from(win._miniListeners?.get('mousedown:0') ?? [])) {
      listener.call(win, ev)
    }
    doc.activeElement = doc.body
  })
  await flushRaf()
  assert.ok(doc.activeElement === composerTextarea, 'outside click on non-focusable area after effort change restores focus to composer textarea')

  // 3. Adjust effort then click outside onto external <input> -> focus stays on <input>
  await openAndAdjustEffort('End')
  assert.equal(updates.length, 3, 'effort update recorded before outside input click')
  await React.act(async () => {
    const ev = makeDomEvent('mousedown', { target: outsideInput })
    outsideInput.dispatchEvent(ev)
    for (const listener of Array.from(win._miniListeners?.get('mousedown:0') ?? [])) {
      listener.call(win, ev)
    }
    outsideInput.focus()
  })
  await flushRaf()
  assert.ok(doc.activeElement === outsideInput, 'outside click on external input after effort change preserves input focus')

  // 4. Adjust effort then scroll page -> scroll dismiss must NOT steal focus into composerTextarea
  await openAndAdjustEffort('ArrowLeft')
  assert.equal(updates.length, 4, 'effort update recorded before scroll dismiss')
  await React.act(async () => {
    const scrollEv = makeDomEvent('scroll', { target: doc })
    for (const listener of Array.from(win._miniListeners?.get('scroll:1') ?? [])) {
      listener.call(win, scrollEv)
    }
  })
  await flushRaf()
  assert.notEqual(doc.activeElement, composerTextarea, 'scroll dismiss after effort change must not steal focus to composer textarea')

  await React.act(async () => { root.unmount() })
})

test('async bare slash submit ignores stale completion after part rollover or subagent switch', async () => {
  let resolveMenus = null
  const { outputFiles: lazyMenuFiles } = await build({
    stdin: {
      contents: `
        export { Composer } from './ui/src/composer-area.js'
        export { BotControls } from './ui/src/bot-controls.js'
      `,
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
      name: 'deferred-menus-stub',
      setup(bundler) {
        bundler.onResolve({ filter: /composer-menus\.js$/ }, () => ({ path: 'composer-menus.js', namespace: 'dm-stub' }))
        bundler.onResolve({ filter: /ui\/popover\.js$/ }, () => ({ path: 'popover.js', namespace: 'dm-stub' }))
        bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({ path: 'primitives.js', namespace: 'dm-stub' }))
        bundler.onLoad({ filter: /.*/, namespace: 'dm-stub' }, (args) => {
          if (args.path === 'composer-menus.js') {
            return {
              contents: `
                export const ComposerMenu = () => null
                export const activeComposerTrigger = () => null
                export const applyTriggerText = (text) => ({ text, caret: text.length })
                export const loadComposerMenus = () => globalThis.__waitComposerMenus()
                export const useComposerMenusModule = () => null
                export const resolveClassicCommand = () => null
                export const shouldBypassBareSlash = () => false
              `,
              loader: 'js',
            }
          }
          return { contents: stubs[args.path], loader: 'js' }
        })
      },
    }],
  })

  const localSandbox = {
    ...sandbox,
    module: { exports: {} },
    exports: {},
    __waitComposerMenus: () => new Promise((resolve) => { resolveMenus = resolve }),
  }
  localSandbox.globalThis = localSandbox
  runInNewContext(lazyMenuFiles[0].text, localSandbox)
  const { Composer: LazyMenuComposer } = localSandbox.module.exports

  const roster = makeRoster({ bot: { id: 'bot-research', sessionId: 'part-1' } })
  roster.byId['part-1'] = roster.byId['bot-research']
  const actions = makeActions()
  let sentCount = 0
  let suspended = true
  const baseProps = {
    sessionId: 'part-1',
    placeholder: 'Message Research Bot',
    disabled: false,
    running: false,
    onSend: async () => { sentCount += 1 },
    actions,
    useUi: sel => sel({}),
    useRoster: sel => sel(roster),
    useWork: sel => sel({}),
    useSessions: sel => sel({}),
  }

  const dmMounted = mount(LazyMenuComposer, baseProps, {
    suspend: fn => suspended && fn.name === 'BotControls',
  })

  // Type `/folder` on part-1 and submit via send button (triggers async loadComposerMenus)
  let tree = dmMounted.render()
  findOne(tree, n => n.type === 'textarea').props.onChange({ target: { value: '/folder', selectionStart: 7 } })
  tree = dmMounted.render()
  const sendBtn = findOne(tree, n => String(n.props?.className ?? '').includes('dsb-send'))
  assert.ok(sendBtn, 'renders send button')
  const submitPromise = sendBtn.props.onClick()
  assert.ok(typeof resolveMenus === 'function', 'loadComposerMenus is awaiting')

  // Switch into subagent view before loadComposerMenus resolves, and type a new draft
  const subProps = { ...baseProps, sessionId: 'sub-1', isSubagent: true }
  tree = dmMounted.render(subProps)
  findOne(tree, n => n.type === 'textarea').props.onChange({ target: { value: 'keep subagent draft', selectionStart: 19 } })
  tree = dmMounted.render(subProps)

  // Resolve loadComposerMenus now that context has changed
  resolveMenus({
    buildSlashCommands: ({ onOpenFolder }) => [{ name: '/folder', kind: 'action', run: () => onOpenFolder?.() }],
  })
  await submitPromise
  tree = dmMounted.render(subProps)
  assert.equal(findOne(tree, n => n.type === 'textarea').props.value, 'keep subagent draft', 'stale bare slash submit must not clear new draft')
  assert.equal(sentCount, 0, 'stale bare slash submit must not fall through to send')

  // Return to Bot DM and let BotControls mount -> no stale pending folder menu should pop open
  suspended = false
  dmMounted.render(baseProps)
  tree = dmMounted.render(baseProps)
  assert.equal(
    findOne(tree, n => n.props?.role === 'menu' && String(n.props?.className ?? '').includes('bt-folder-menu')),
    undefined,
    'stale bare slash submit must not queue pendingBotPickerRef for later mount',
  )
})

test('Classic /permission async ensureClassicCommands does not clear Bot DM draft or open Bot DM permission menu after session switch', async () => {
  const roster = makeRoster()
  let resolveCommands = null
  const actions = {
    ...makeActions(),
    sessionCommands: () => new Promise((resolve) => { resolveCommands = resolve }),
    runSessionCommand: async () => ({ ok: true }),
  }
  const classicProps = {
    sessionId: 'agent-1',
    placeholder: 'Message Agent',
    disabled: false,
    running: false,
    onSend: async () => {},
    actions,
    useUi: sel => sel({}),
    useRoster: sel => sel(roster),
    useWork: sel => sel({}),
    useSessions: sel => sel({}),
  }
  const botProps = {
    ...classicProps,
    sessionId: 'bot-research',
    placeholder: 'Message Research Bot',
  }

  const mounted = mount(mod.Composer, classicProps)
  let tree = mounted.render()
  findOne(tree, n => n.type === 'textarea').props.onChange({ target: { value: '/permission', selectionStart: 11 } })
  tree = mounted.render()
  const sendBtn = findOne(tree, n => String(n.props?.className ?? '').includes('dsb-send'))
  assert.ok(sendBtn, 'renders send button in Classic chat')
  const submitPromise = sendBtn.props.onClick()
  assert.ok(typeof resolveCommands === 'function', 'ensureClassicCommands is awaiting host response')

  // Switch to Bot DM (with mounted BotControls sharing openPermissionRef) and type a draft
  tree = mounted.render(botProps)
  assert.ok(findOne(tree, n => n.props?.['data-bot-controls'] !== undefined), 'BotControls mounted in Bot DM')
  findOne(tree, n => n.type === 'textarea').props.onChange({ target: { value: 'hello bot', selectionStart: 9 } })
  tree = mounted.render(botProps)

  // Resolve Classic sessionCommands with /permission
  resolveCommands({ commands: [{ name: 'permission', description: 'Change permission' }] })
  await submitPromise
  tree = mounted.render(botProps)

  assert.equal(findOne(tree, n => n.type === 'textarea').props.value, 'hello bot', 'Classic /permission completion must not clear Bot DM draft')
  assert.equal(
    findOne(tree, n => n.props?.role === 'menu' && String(n.props?.className ?? '').includes('bt-perm-menu')),
    undefined,
    'Classic /permission completion must not open Bot DM permission menu',
  )
})

test('Classic /permission async ensureClassicCommands does not clear target Classic draft or open Classic permission picker after Classic-to-Classic switch', async () => {
  const roster = makeRoster()
  let resolveCommands = null
  let permTriggerClicks = 0
  let runCommandCalls = 0
  const actions = {
    ...makeActions(),
    sessionCommands: () => new Promise((resolve) => { resolveCommands = resolve }),
    runSessionCommand: async () => {
      runCommandCalls += 1
      return { ok: true }
    },
  }
  const classicOneProps = {
    sessionId: 'agent-1',
    placeholder: 'Message Agent 1',
    disabled: false,
    running: false,
    onSend: async () => {},
    actions,
    useUi: sel => sel({}),
    useRoster: sel => sel(roster),
    useWork: sel => sel({}),
    useSessions: sel => sel({}),
  }
  const classicTwoProps = {
    ...classicOneProps,
    sessionId: 'agent-2',
    placeholder: 'Message Agent 2',
  }

  const mounted = mount(mod.Composer, classicOneProps)
  let tree = mounted.render()
  const textareaNode = {
    focus() {},
    closest(selector) {
      if (selector !== '[data-bt-composer]') return null
      return {
        querySelector(sel) {
          if (sel === '[data-classic-controls] .dsb-perm-btn') {
            return {
              focus() {},
              click() { permTriggerClicks += 1 },
            }
          }
          return null
        },
      }
    },
  }
  const attachFieldRef = (renderedTree) => {
    const ref = findOne(renderedTree, n => n.type === 'textarea')?.props?.ref
    if (typeof ref === 'function') ref(textareaNode)
    else if (ref && typeof ref === 'object') ref.current = textareaNode
  }
  attachFieldRef(tree)

  findOne(tree, n => n.type === 'textarea').props.onChange({ target: { value: '/permission', selectionStart: 11 } })
  tree = mounted.render()
  const sendBtn = findOne(tree, n => String(n.props?.className ?? '').includes('dsb-send'))
  assert.ok(sendBtn, 'renders send button in Classic chat 1')
  const submitPromise = sendBtn.props.onClick()
  assert.ok(typeof resolveCommands === 'function', 'ensureClassicCommands is awaiting host response')

  // Switch to another Classic session (isAgentChat stays true, disabled stays false) and type a draft
  tree = mounted.render(classicTwoProps)
  attachFieldRef(tree)
  assert.equal(findOne(tree, n => n.props?.['data-bot-controls'] !== undefined), undefined, 'target session is Classic, not Bot DM')
  findOne(tree, n => n.type === 'textarea').props.onChange({ target: { value: 'keep classic 2 draft', selectionStart: 20 } })
  tree = mounted.render(classicTwoProps)

  // Resolve agent-1 sessionCommands with /permission after switching to agent-2
  resolveCommands({ commands: [{ name: 'permission', description: 'Change permission' }] })
  await submitPromise
  tree = mounted.render(classicTwoProps)

  assert.equal(findOne(tree, n => n.type === 'textarea').props.value, 'keep classic 2 draft', 'stale Classic /permission must not clear target Classic draft')
  assert.equal(permTriggerClicks, 0, 'stale Classic /permission must not click target Classic permission picker')
  assert.equal(runCommandCalls, 0, 'stale Classic /permission must not run session command in target Classic session')
})

test('BotControls resets PermissionPicker, WorkingFolders, and ModelMenu state on bot.id switch and closes open FolderMenu/ModelMenu when disabled', async () => {
  const { outputFiles: realFiles } = await build({
    stdin: {
      contents: `export { BotControls } from './ui/src/bot-controls.js'`,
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
      name: 'real-popover-bot-switch-stub',
      setup(bundler) {
        bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({ path: 'primitives.js', namespace: 'bs-stub' }))
        bundler.onLoad({ filter: /.*/, namespace: 'bs-stub' }, () => ({ contents: stubs['primitives.js'], loader: 'js' }))
      },
    }],
  })

  const { window: win, document: doc } = installMiniDom()
  win.innerWidth = 1280
  win.innerHeight = 800
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const realMod = { exports: {} }
  const realSandbox = {
    module: realMod,
    exports: realMod.exports,
    window: win,
    document: doc,
    Element: doc.body.constructor.__proto__,
    navigator: globalThis.navigator,
    localStorage: globalThis.localStorage,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: cb => { cb(); return 1 },
    cancelAnimationFrame: () => {},
    require: name => (name === 'react' ? React : name === 'react-dom' ? ReactDOM : {}),
  }
  realSandbox.globalThis = realSandbox
  runInNewContext(realFiles[0].text, realSandbox)
  const { BotControls: RealBotControls } = realMod.exports

  const makeDomEvent = (type, extra = {}) => ({
    type,
    bubbles: true,
    cancelable: true,
    defaultPrevented: false,
    cancelBubble: false,
    preventDefault() { this.defaultPrevented = true },
    stopPropagation() { this.cancelBubble = true },
    ...extra,
  })

  const botA = {
    id: 'bot-a',
    name: 'Bot A',
    model: 'anthropic/claude-opus-4-6',
    effort: 'low',
    permission: 'read-only',
    workDir: '/repo/bot-a',
    extraDirs: [],
    private: false,
  }
  const botB = {
    id: 'bot-b',
    name: 'Bot B',
    model: 'openai/gpt-5.4',
    effort: 'high',
    permission: 'read-only',
    workDir: '/repo/bot-b',
    extraDirs: [],
    private: false,
  }
  const roster = makeRoster()
  roster.byId = { 'bot-a': botA, 'bot-b': botB }

  const updates = []
  let resolveBotAPerm = null
  const actions = {
    ...makeActions(updates),
    updateBot: async (id, patch) => {
      updates.push({ id, patch })
      if (id === 'bot-a' && patch.permission === 'danger-full-access') {
        await new Promise((resolve) => { resolveBotAPerm = resolve })
      }
      return { ok: true }
    },
  }

  const host = doc.createElement('div')
  doc.body.appendChild(host)
  const root = createRoot(host)

  // 1. PermissionPicker: start slow danger-full-access RPC on Bot A, switch to Bot B before it resolves
  await React.act(async () => {
    root.render(React.createElement(RealBotControls, { bot: botA, roster, actions }))
  })
  const permTriggerA = host.querySelector('.bt-perm-trigger')
  await React.act(async () => { permTriggerA.dispatchEvent(makeDomEvent('click')) })
  const dangerOpt = Array.from(doc.body.querySelectorAll('.bt-perm-item'))
    .find(el => el.getAttribute('data-value') === 'danger-full-access')
  assert.ok(dangerOpt, 'renders Full access option for Bot A')
  await React.act(async () => { dangerOpt.dispatchEvent(makeDomEvent('click')) })
  assert.ok(typeof resolveBotAPerm === 'function', 'Bot A permission RPC is in flight')
  assert.equal(host.querySelector('.bt-perm-trigger').getAttribute('data-danger'), 'true', 'Bot A optimistically shows danger')

  // Switch to Bot B while Bot A RPC is still pending
  await React.act(async () => {
    root.render(React.createElement(RealBotControls, { bot: botB, roster, actions }))
  })
  const permTriggerB = host.querySelector('.bt-perm-trigger')
  assert.equal(permTriggerB.getAttribute('data-danger'), null, 'Bot B must NOT inherit Bot A pending danger state')
  assert.ok(permTriggerB.textContent.includes('Read only'), 'Bot B displays its own saved Read only permission')

  // Pick workspace-write on Bot B while Bot A RPC is still pending
  await React.act(async () => { permTriggerB.dispatchEvent(makeDomEvent('click')) })
  const wsOptB = Array.from(doc.body.querySelectorAll('.bt-perm-item'))
    .find(el => el.getAttribute('data-value') === 'workspace-write')
  assert.ok(wsOptB, 'renders Workspace option for Bot B')
  await React.act(async () => { wsOptB.dispatchEvent(makeDomEvent('click')) })
  await React.act(async () => { await Promise.resolve() })
  assert.deepEqual(
    updates.filter(u => u.id === 'bot-b' && u.patch.permission).map(u => ({ id: u.id, permission: u.patch.permission })),
    [{ id: 'bot-b', permission: 'workspace-write' }],
    'Bot B permission pick writes immediately to Bot B',
  )

  // Now resolve Bot A's slow RPC -> must NOT replay Bot B's workspace-write onto Bot A
  await React.act(async () => {
    resolveBotAPerm()
    await Promise.resolve()
    await Promise.resolve()
  })
  assert.deepEqual(
    updates.filter(u => u.id === 'bot-a' && u.patch.permission).map(u => ({ id: u.id, permission: u.patch.permission })),
    [{ id: 'bot-a', permission: 'danger-full-access' }],
    'Bot A must NOT receive stale cross-Bot permission replay',
  )

  // 2. WorkingFolders / FolderMenu: open menu & stage extraDir on Bot A, programmatically switch to Bot B
  const updatesBeforeFolder = updates.length
  await React.act(async () => {
    root.render(React.createElement(RealBotControls, { bot: botA, roster, actions }))
  })
  await React.act(async () => { await Promise.resolve() })
  const folderTriggerA = host.querySelector('.bt-folder-trigger')
  await React.act(async () => { folderTriggerA.dispatchEvent(makeDomEvent('click')) })
  await React.act(async () => { await Promise.resolve() })
  const multiSwitchA = doc.body.querySelector('.bt-folder-mode-switch')
  assert.ok(multiSwitchA, 'renders Multiple switch for Bot A')
  await React.act(async () => { multiSwitchA.dispatchEvent(makeDomEvent('click')) })
  const otherFolderBtn = Array.from(doc.body.querySelector('.bt-folder-menu').querySelectorAll('button'))
    .find(b => b.getAttribute('title') === '/repo/other-app')
  assert.ok(otherFolderBtn, 'renders /repo/other-app option')
  await React.act(async () => { otherFolderBtn.dispatchEvent(makeDomEvent('click')) })

  // Switch to Bot B without clicking outside
  await React.act(async () => {
    root.render(React.createElement(RealBotControls, { bot: botB, roster, actions }))
  })
  await React.act(async () => { await Promise.resolve() })
  assert.equal(host.querySelector('.bt-folder-trigger').getAttribute('aria-expanded'), 'false', 'FolderMenu resets closed on Bot switch')
  assert.equal(updates.length, updatesBeforeFolder, 'staged Bot A folder draft must NOT commit to Bot B on switch')

  // Open FolderMenu on Bot B, stage a change, then flip disabled=true -> auto-closes without committing
  const folderTriggerB = host.querySelector('.bt-folder-trigger')
  await React.act(async () => { folderTriggerB.dispatchEvent(makeDomEvent('click')) })
  await React.act(async () => { await Promise.resolve() })
  assert.equal(folderTriggerB.getAttribute('aria-expanded'), 'true', 'FolderMenu opens on Bot B')
  const multiSwitchB = doc.body.querySelector('.bt-folder-mode-switch')
  await React.act(async () => { multiSwitchB.dispatchEvent(makeDomEvent('click')) })
  const otherFolderBtnB = Array.from(doc.body.querySelector('.bt-folder-menu').querySelectorAll('button'))
    .find(b => b.getAttribute('title') === '/repo/other-app')
  await React.act(async () => { otherFolderBtnB.dispatchEvent(makeDomEvent('click')) })
  await React.act(async () => {
    root.render(React.createElement(RealBotControls, { bot: botB, roster, actions, disabled: true }))
  })
  await React.act(async () => { await Promise.resolve() })
  assert.equal(host.querySelector('.bt-folder-trigger').getAttribute('aria-expanded'), 'false', 'FolderMenu auto-closes when disabled becomes true')
  assert.equal(updates.length, updatesBeforeFolder, 'disabling open FolderMenu discards staged changes without committing')

  // 3. ModelMenu: open on Bot A, switch to Bot B -> closes; open on Bot B, flip modelDisabled=true -> auto-closes
  await React.act(async () => {
    root.render(React.createElement(RealBotControls, { bot: botA, roster, actions }))
  })
  await React.act(async () => { await Promise.resolve() })
  const modelTriggerA = host.querySelector('.bt-model-trigger')
  await React.act(async () => { modelTriggerA.dispatchEvent(makeDomEvent('click')) })
  await React.act(async () => { await Promise.resolve() })
  assert.equal(modelTriggerA.getAttribute('aria-expanded'), 'true', 'ModelMenu opens on Bot A')

  await React.act(async () => {
    root.render(React.createElement(RealBotControls, { bot: botB, roster, actions }))
  })
  await React.act(async () => { await Promise.resolve() })
  const modelTriggerB = host.querySelector('.bt-model-trigger')
  assert.equal(modelTriggerB.getAttribute('aria-expanded'), 'false', 'ModelMenu resets closed on Bot switch')

  await React.act(async () => { modelTriggerB.dispatchEvent(makeDomEvent('click')) })
  await React.act(async () => { await Promise.resolve() })
  assert.equal(modelTriggerB.getAttribute('aria-expanded'), 'true', 'ModelMenu opens on Bot B')
  await React.act(async () => {
    root.render(React.createElement(RealBotControls, { bot: botB, roster, actions, modelDisabled: true }))
  })
  await React.act(async () => { await Promise.resolve() })
  assert.equal(host.querySelector('.bt-model-trigger').getAttribute('aria-expanded'), 'false', 'ModelMenu auto-closes when disabled becomes true')

  // 4. BotControls run() preserves resolve(false) so PermissionPicker rolls back optimistic pending state
  const falseActions = {
    ...actions,
    updateBot: async () => false,
  }
  await React.act(async () => {
    root.render(React.createElement(RealBotControls, { bot: botB, roster, actions: falseActions }))
  })
  await React.act(async () => { await Promise.resolve() })
  const permTriggerFalse = host.querySelector('.bt-perm-trigger')
  await React.act(async () => { permTriggerFalse.dispatchEvent(makeDomEvent('click')) })
  await React.act(async () => { await Promise.resolve() })
  const dangerOptFalse = Array.from(doc.body.querySelectorAll('.bt-perm-item'))
    .find(el => el.getAttribute('data-value') === 'danger-full-access')
  assert.ok(dangerOptFalse, 'renders danger-full-access option for rollback check')
  await React.act(async () => {
    dangerOptFalse.dispatchEvent(makeDomEvent('click'))
    await Promise.resolve()
    await Promise.resolve()
  })
  assert.equal(host.querySelector('.bt-perm-trigger').getAttribute('data-danger'), null, 'PermissionPicker rolls back pending state when updateBot resolves false')

  await React.act(async () => { root.unmount() })
})

test('bare /permission and /权限 in Bot DM are blocked locally with an error when permissions catalog is missing or empty', async () => {
  for (const permissions of [undefined, { options: [] }]) {
    const roster = { ...makeRoster(), permissions }
    const actions = makeActions()
    let sentCount = 0
    const dmMounted = mount(mod.Composer, {
      sessionId: 'bot-research',
      placeholder: 'Message Research Bot',
      disabled: false,
      running: false,
      onSend: async () => { sentCount += 1 },
      actions,
      useUi: sel => sel({}),
      useRoster: sel => sel(roster),
      useWork: sel => sel({}),
      useSessions: sel => sel({}),
    })
    let tree = dmMounted.render()
    for (const cmd of ['/permission', '/权限']) {
      findOne(tree, n => n.type === 'textarea').props.onChange({ target: { value: cmd, selectionStart: cmd.length } })
      tree = dmMounted.render()
      const sendBtn = findOne(tree, n => String(n.props?.className ?? '').includes('dsb-send'))
      assert.ok(sendBtn, `renders send button for ${cmd}`)
      await sendBtn.props.onClick()
      await new Promise(resolve => setTimeout(resolve, 0))
      tree = dmMounted.render()
      assert.equal(sentCount, 0, `${cmd} must not be sent as a chat message when permissions catalog is empty`)
      assert.equal(findOne(tree, n => n.type === 'textarea').props.value, cmd, `${cmd} draft is preserved when permissions catalog is empty`)
      const errNode = findOne(tree, n => n.props?.role === 'alert')
      assert.ok(errNode && textOf(errNode).includes('Couldn’t run command'), `${cmd} surfaces local error feedback when permissions catalog is empty`)
    }
  }
})

test('cold-start queued /model, /permission, /folder restore draft and surface error when bot-controls chunk fails to load', async () => {
  const { window: win, document: doc } = installMiniDom()
  win.innerWidth = 1280
  win.innerHeight = 800
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  let rejectChunk = null
  const { outputFiles: deferredFiles } = await build({
    stdin: {
      contents: `
        export { Composer } from './ui/src/composer-area.js'
        export { keepDraft, readDraftQuotes, readDraftText } from '../ds-bot/src/client/draft-keep.js'
      `,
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
      name: 'deferred-lazy-reject-plugin',
      setup(bundler) {
        bundler.onResolve({ filter: /^\.\/bot-controls\.js$/ }, (args) => {
          if (args.importer.endsWith('composer-area.js')) {
            return { path: 'patched-bot-controls-lazy.js', namespace: 'patched-lazy' }
          }
          return null
        })
        bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({ path: 'primitives.js', namespace: 'lc-stub' }))
        bundler.onLoad({ filter: /^patched-bot-controls-lazy\.js$/, namespace: 'patched-lazy' }, async () => {
          const fs = await import('node:fs/promises')
          const src = await fs.readFile(fileURLToPath(new URL('../ui/src/lazy-client/bot-controls-lazy.js', import.meta.url)), 'utf8')
          return {
            contents: src.replace(`() => import('../bot-controls.js')`, `() => globalThis.__importBotControls()`),
            resolveDir: fileURLToPath(new URL('../ui/src/lazy-client', import.meta.url)),
            loader: 'js',
          }
        })
        bundler.onLoad({ filter: /.*/, namespace: 'lc-stub' }, () => ({ contents: stubs['primitives.js'], loader: 'js' }))
      },
    }],
  })

  const storageMap = new Map()
  const localStorageShim = {
    getItem: key => (storageMap.has(String(key)) ? storageMap.get(String(key)) : null),
    setItem: (key, val) => { storageMap.set(String(key), String(val)) },
    removeItem: key => { storageMap.delete(String(key)) },
    clear: () => { storageMap.clear() },
  }

  const localMod = { exports: {} }
  const localSandbox = {
    module: localMod,
    exports: localMod.exports,
    window: win,
    document: doc,
    Element: doc.body.constructor.__proto__,
    navigator: globalThis.navigator,
    localStorage: localStorageShim,
    console: { ...console, error: () => {}, warn: () => {} },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: cb => { cb(); return 1 },
    cancelAnimationFrame: () => {},
    require: name => (name === 'react' ? React : name === 'react-dom' ? ReactDOM : {}),
    __importBotControls: () => new Promise((_, reject) => { rejectChunk = reject }),
  }
  win.localStorage = localStorageShim
  localSandbox.globalThis = localSandbox
  runInNewContext(deferredFiles[0].text, localSandbox)
  const { Composer: LazyComposer, keepDraft, readDraftQuotes, readDraftText } = localMod.exports
  const readPersistedDraft = chatId => readDraftText(chatId)

  const roster = makeRoster()
  roster.byId['bot-other'] = {
    ...roster.byId['bot-research'],
    id: 'bot-other',
    name: 'Other Bot',
  }
  const actions = makeActions()
  let sentCount = 0
  const host = doc.createElement('div')
  doc.body.appendChild(host)
  let root = createRoot(host)
  const origConsoleError = console.error
  console.error = () => {}
  try {
    const baseProps = {
      sessionId: 'bot-research',
      placeholder: 'Message Research Bot',
      disabled: false,
      running: false,
      onSend: async () => { sentCount += 1 },
      actions,
      useUi: sel => sel({}),
      useRoster: sel => sel(roster),
      useWork: sel => sel({}),
      useSessions: sel => sel({}),
    }

    // 1. Bare `/folder` submitted while bot-controls chunk is still suspended -> chunk rejects -> draft restored, persisted, + error shown
    await React.act(async () => {
      root.render(React.createElement(LazyComposer, baseProps))
    })
    assert.equal(host.querySelector('[data-bot-controls]'), null, 'BotControls is still suspended')
    assert.equal(typeof rejectChunk, 'function', 'chunk import is in flight')

    const getTextarea = () => host.querySelector('textarea')
    const getProps = el => el[Object.keys(el).find(k => k.startsWith('__reactProps$'))]
    await React.act(async () => {
      getProps(getTextarea()).onChange({ target: { value: '/folder', selectionStart: 7 } })
    })
    const sendBtn = host.querySelector('.dsb-send')
    await React.act(async () => {
      await getProps(sendBtn).onClick()
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    assert.equal(getTextarea().value, '', 'draft cleared immediately while picker is queued')
    assert.equal(readPersistedDraft('bot-research'), '', 'persisted draft cleared while picker is queued')
    assert.equal(sentCount, 0, 'queued /folder does not send a chat message')

    const failFirst = rejectChunk
    rejectChunk = null
    await React.act(async () => {
      failFirst(new Error('ChunkLoadError: 502 Bad Gateway'))
      await Promise.resolve()
      await Promise.resolve()
    })
    assert.equal(getTextarea().value, '/folder', 'original /folder draft is restored when suspended chunk rejects')
    assert.equal(readPersistedDraft('bot-research'), '/folder', 'writeDraft persists restored /folder draft')
    const errAlert1 = host.querySelector('.dsb-composer-error')
    assert.ok(errAlert1 && errAlert1.getAttribute('role') === 'alert' && errAlert1.textContent.includes('Couldn’t run command'), 'surfaces Couldn’t run command error when queued chunk fails')

    // 2. Bare `/permission` submitted while bot-controls chunk is suspended -> chunk rejects -> draft restored, persisted, + error shown
    await React.act(async () => {
      root.render(React.createElement(LazyComposer, { ...baseProps, sessionId: 'bot-other', placeholder: 'Message Other Bot' }))
    })
    assert.equal(typeof rejectChunk, 'function', 'chunk import retried on Bot switch')
    await React.act(async () => {
      getProps(getTextarea()).onChange({ target: { value: '/permission', selectionStart: 11 } })
    })
    await React.act(async () => {
      await getProps(host.querySelector('.dsb-send')).onClick()
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    assert.equal(getTextarea().value, '', 'draft cleared immediately while /permission is queued')
    const failPerm = rejectChunk
    rejectChunk = null
    await React.act(async () => {
      failPerm(new Error('ChunkLoadError: 502 Bad Gateway'))
      await Promise.resolve()
      await Promise.resolve()
    })
    assert.equal(getTextarea().value, '/permission', 'original /permission draft is restored when suspended chunk rejects')
    assert.equal(readPersistedDraft('bot-other'), '/permission', 'writeDraft persists restored /permission draft')
    const errAlertPerm = host.querySelector('.dsb-composer-error')
    assert.ok(errAlertPerm && errAlertPerm.textContent.includes('Couldn’t run command'), 'surfaces Couldn’t run command for failed /permission')

    // 3. Slash menu `/model` queued while chunk is suspended, then user types new text before chunk rejects
    await React.act(async () => {
      root.render(React.createElement(LazyComposer, baseProps))
    })
    assert.equal(typeof rejectChunk, 'function', 'chunk import retried when switching back')
    await React.act(async () => {
      getProps(getTextarea()).onChange({ target: { value: '/model', selectionStart: 6 } })
    })
    await React.act(async () => { await Promise.resolve() })
    const modelOpt = Array.from(host.querySelectorAll('[role="option"]'))
      .find(el => el.textContent.includes('/model'))
    assert.ok(modelOpt, 'slash menu lists /model while chunk is suspended')
    await React.act(async () => {
      getProps(modelOpt).onClick()
      await Promise.resolve()
    })
    assert.equal(getTextarea().value, '', 'slash menu selection clears /model token while picker is queued')

    // User starts typing a new message before the chunk rejects
    await React.act(async () => {
      getProps(getTextarea()).onChange({ target: { value: 'keep my new draft', selectionStart: 17 } })
    })
    const failModel = rejectChunk
    rejectChunk = null
    await React.act(async () => {
      failModel(new Error('ChunkLoadError: 502 Bad Gateway'))
      await Promise.resolve()
      await Promise.resolve()
    })
    assert.equal(getTextarea().value, 'keep my new draft', 'chunk failure must not clobber text typed after queuing')
    const errAlert2 = host.querySelector('.dsb-composer-error')
    assert.ok(errAlert2 && errAlert2.textContent.includes('Couldn’t run command'), 'still surfaces Couldn’t run command error even when draft was edited')

    // 4. showBotFooter flips true -> false on the same chatKey while /folder is queued -> restores draft + persists + shows error
    await React.act(async () => {
      root.render(React.createElement(LazyComposer, { ...baseProps, sessionId: 'bot-other', placeholder: 'Message Other Bot' }))
    })
    await React.act(async () => {
      getProps(getTextarea()).onChange({ target: { value: '/folder', selectionStart: 7 } })
    })
    await React.act(async () => {
      await getProps(host.querySelector('.dsb-send')).onClick()
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    assert.equal(getTextarea().value, '', '/folder cleared while queued on bot-other')
    await React.act(async () => {
      root.render(React.createElement(LazyComposer, {
        ...baseProps,
        sessionId: 'bot-other',
        placeholder: 'Message Other Bot',
        isSubagent: true,
      }))
    })
    assert.equal(getTextarea().value, '/folder', 'showBotFooter true -> false restores queued /folder draft on same chatKey')
    assert.equal(readPersistedDraft('bot-other'), '/folder', 'showBotFooter true -> false persists restored draft via writeDraft')
    const errAlertSub = host.querySelector('.dsb-composer-error')
    assert.ok(errAlertSub && errAlertSub.textContent.includes('Couldn’t run command'), 'showBotFooter true -> false surfaces Couldn’t run command')

    // 5. Switching Bot while Composer stays mounted (showBotFooter remains true) persists original Bot draft without touching new Bot
    localStorageShim.clear()
    // Seed both Bots with distinct quotes and target Bot with its own saved draft text so
    // cross-Bot switching proves persistPendingBotDraft uses snapshotted quotes/files and chatKey-scoped checks.
    keepDraft({
      chatId: 'bot-research',
      part: 'bot-research',
      text: '',
      quotes: [{ id: 'q-research', quote: 'Research quote', note: '' }],
      files: [],
    })
    keepDraft({
      chatId: 'bot-other',
      part: 'bot-other',
      text: 'other bot draft',
      quotes: [{ id: 'q-other', quote: 'Other quote', note: '' }],
      files: [],
    })
    await React.act(async () => {
      root.render(React.createElement(LazyComposer, { ...baseProps, sessionId: 'bot-other', placeholder: 'Message Other Bot' }))
    })
    await React.act(async () => {
      root.render(React.createElement(LazyComposer, baseProps))
    })
    await React.act(async () => {
      getProps(getTextarea()).onChange({ target: { value: '/folder', selectionStart: 7 } })
    })
    await React.act(async () => { await Promise.resolve() })
    const folderOptSwitch = Array.from(host.querySelectorAll('[role="option"]'))
      .find(el => el.textContent.includes('/folder'))
    assert.ok(folderOptSwitch, 'slash menu lists /folder while chunk is suspended')
    await React.act(async () => {
      getProps(folderOptSwitch).onClick()
      await Promise.resolve()
    })
    assert.equal(readPersistedDraft('bot-research'), '', 'persisted draft cleared while queued on bot-research')
    // Switch from bot-research to bot-other before chunk settles (showBotFooter stays true)
    await React.act(async () => {
      root.render(React.createElement(LazyComposer, { ...baseProps, sessionId: 'bot-other', placeholder: 'Message Other Bot' }))
    })
    assert.equal(readPersistedDraft('bot-research'), '/folder', 'switching Bot while mounted persists queued /folder back to bot-research draft')
    assert.deepEqual(
      Array.from(readDraftQuotes('bot-research'), q => q.id),
      ['q-research'],
      'persisted bot-research draft preserves its own snapshotted quotes without leaking bot-other quotes',
    )
    assert.equal(getTextarea().value, 'other bot draft', 'new Bot textarea hydrates its own draft without being clobbered')
    assert.deepEqual(
      Array.from(readDraftQuotes('bot-other'), q => q.id),
      ['q-other'],
      'bot-other persisted quotes remain intact',
    )
    assert.equal(host.querySelector('.dsb-composer-error'), null, 'new Bot does not display previous Bot error')
    // Switching back to bot-research hydrates the persisted /folder draft and its snapshotted quote
    await React.act(async () => {
      root.render(React.createElement(LazyComposer, baseProps))
    })
    assert.equal(getTextarea().value, '/folder', 'returning to bot-research hydrates restored /folder draft')
    assert.deepEqual(
      Array.from(readDraftQuotes('bot-research'), q => q.id),
      ['q-research'],
      'returning to bot-research keeps its own quote',
    )

    // 5b. Editing the original Bot's draft after queuing /folder marks restoreDraft.edited so switching Bots does not overwrite the user's new draft
    await React.act(async () => {
      await getProps(host.querySelector('.dsb-send')).onClick()
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    assert.equal(readPersistedDraft('bot-research'), '', 'persisted draft cleared while bare /folder is queued')
    await React.act(async () => {
      getProps(getTextarea()).onChange({ target: { value: 'keep my edit', selectionStart: 12 } })
    })
    await React.act(async () => {
      root.render(React.createElement(LazyComposer, { ...baseProps, sessionId: 'bot-other', placeholder: 'Message Other Bot' }))
    })
    assert.equal(readPersistedDraft('bot-research'), 'keep my edit', 'switching Bot after editing original draft preserves the user edit instead of restoring /folder')

    // 6. Unmounting Composer while chunk is still loading persists queued /folder back to original Bot draft
    await React.act(async () => { root.unmount() })
    localStorageShim.clear()
    root = createRoot(host)
    await React.act(async () => {
      root.render(React.createElement(LazyComposer, baseProps))
    })
    await React.act(async () => {
      getProps(getTextarea()).onChange({ target: { value: '/folder', selectionStart: 7 } })
    })
    await React.act(async () => {
      await getProps(host.querySelector('.dsb-send')).onClick()
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    assert.equal(readPersistedDraft('bot-research'), '', 'persisted draft cleared while queued before unmount')
    await React.act(async () => { root.unmount() })
    assert.equal(readPersistedDraft('bot-research'), '/folder', 'unmounting Composer persists queued /folder back to bot-research draft')

    // Remounting a fresh Composer for bot-research hydrates /folder from persisted draft
    root = createRoot(host)
    await React.act(async () => {
      root.render(React.createElement(LazyComposer, baseProps))
    })
    assert.equal(getTextarea().value, '/folder', 'remounting bot-research Composer hydrates persisted /folder draft')

    // 7. Chunk rejects with NO queued command -> stays silent (no error banner)
    const failSilent = rejectChunk
    rejectChunk = null
    await React.act(async () => {
      failSilent(new Error('ChunkLoadError: 502 Bad Gateway'))
      await Promise.resolve()
      await Promise.resolve()
    })
    assert.equal(host.querySelector('.dsb-composer-error'), null, 'silent chunk failure without queued command does not show error banner')

    await React.act(async () => { root.unmount() })
  } finally {
    console.error = origConsoleError
  }
})



