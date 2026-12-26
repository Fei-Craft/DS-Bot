import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: `
      export { Composer } from './app/ui/src/composer-area.js'
      export { ComposerMenu, composerOptionId } from './app/ui/src/composer-menus.js'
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
    name: 'composer-combobox-a11y-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-llm\/assistant-stream$/ }, () => ({ path: 'assistant-stream.js', namespace: 'cca-stream' }))
      bundler.onLoad({ filter: /.*/, namespace: 'cca-stream' }, () => ({
        contents: 'export const assembleAssistantStream = () => null; export const createAssistantStreamAccumulator = () => ({ apply() {}, snapshot: () => null })',
        loader: 'js',
      }))
      bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({ path: 'dsh-primitives.js', namespace: 'cca-stub' }))
      bundler.onLoad({ filter: /.*/, namespace: 'cca-stub' }, () => ({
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

let current
let effects = []
const slot = (make) => {
  const index = current.index++
  return current.slots[index] ??= make()
}
const depsChanged = (prev, next) => {
  if (!prev || !next || prev.length !== next.length) return true
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true
  }
  return false
}
class MiniComponent {
  constructor(props) { this.props = props; this.state = {} }
  setState(next) { this.state = { ...this.state, ...(typeof next === 'function' ? next(this.state, this.props) : next) } }
}
let idSeq = 0
const react = {
  Component: MiniComponent,
  Fragment: 'fragment',
  memo: fn => fn,
  createContext: value => ({ _v: value, Provider: ({ children }) => children }),
  useContext: ctx => ctx?._v,
  useId: () => slot(() => `cmb-id-${++idSeq}`),
  createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }),
  useState: (initial) => {
    const cell = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }))
    return [cell.value, next => { cell.value = typeof next === 'function' ? next(cell.value) : next }]
  },
  useRef: initial => slot(() => ({ current: initial })),
  useEffect: (fn, deps) => {
    const cell = slot(() => ({ deps: null, cleanup: null }))
    if (cell.deps === null || deps === undefined || depsChanged(cell.deps, deps)) {
      cell.deps = deps ?? []
      effects.push(() => {
        cell.cleanup?.()
        const clean = fn()
        cell.cleanup = typeof clean === 'function' ? clean : null
      })
    }
  },
  useLayoutEffect: (fn, deps) => react.useEffect(fn, deps),
  useMemo: (make, deps) => {
    const cell = slot(() => ({ deps: null, value: undefined }))
    if (cell.deps === null || deps === undefined || depsChanged(cell.deps, deps)) {
      cell.deps = deps ?? []
      cell.value = make()
    }
    return cell.value
  },
  useCallback: (fn, deps) => react.useMemo(() => fn, deps),
  useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
}

const mod = { exports: {} }
const sandbox = {
  module: mod,
  exports: mod.exports,
  require: (name) => {
    if (name === 'react') return react
    if (name === 'react-dom') return { createPortal: node => node }
    throw new Error(`unexpected require ${name}`)
  },
  window: {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener() {},
    removeEventListener() {},
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  },
  document: {
    activeElement: null,
    body: {},
    querySelector: () => null,
    addEventListener() {},
    removeEventListener() {},
  },
  navigator: { platform: 'Linux', userAgent: 'Mozilla/5.0' },
  URL: { createObjectURL: () => 'blob:test/1', revokeObjectURL() {} },
  setTimeout,
  clearTimeout,
  Date,
  Promise,
  console,
}
sandbox.globalThis = sandbox
runInNewContext(outputFiles[0].text, sandbox)
const { Composer, ComposerMenu, composerOptionId } = mod.exports

function mount(Component, initialProps) {
  const fibers = new Map()
  let props = initialProps
  const expand = (node, path) => {
    if (Array.isArray(node)) return node.map((child, idx) => expand(child, `${path}[${idx}]`))
    if (!node || typeof node !== 'object') return node
    if (typeof node.type === 'function') {
      const key = `${path}:${node.type.name || 'fn'}:${node.props?.key ?? ''}`
      let fiber = fibers.get(key)
      if (!fiber) { fiber = { slots: [], index: 0 }; fibers.set(key, fiber) }
      const prev = current
      current = fiber
      fiber.index = 0
      let out
      try {
        out = node.type(node.props ?? {})
      } finally {
        current = prev
      }
      return expand(out, key)
    }
    return {
      ...node,
      props: {
        ...node.props,
        children: (node.props?.children ?? []).map((child, idx) => expand(child, `${path}/${idx}`)),
      },
    }
  }
  const render = (nextProps = props) => {
    props = nextProps
    effects = []
    const tree = expand({ type: Component, props }, 'root')
    const queue = effects
    effects = []
    for (const run of queue) run()
    return tree
  }
  return { render }
}

function findAll(node, pred, out = []) {
  if (Array.isArray(node)) { for (const child of node) findAll(child, pred, out); return out }
  if (!node || typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  for (const child of node.props?.children ?? []) findAll(child, pred, out)
  return out
}

test('Composer textarea exposes full ARIA combobox semantics synced with ComposerMenu listbox and option IDs', () => {
  const bots = [
    { id: 'chief', name: 'Chief', sessionId: 'chief' },
    { id: 'writer', name: 'Writer', sessionId: 'writer' },
    { id: 'coder', name: 'Coder', sessionId: 'coder' },
  ]
  const room = { id: 'room-1', sessionId: 'room-1', name: 'Team', members: ['chief', 'writer', 'coder'], admin: 'chief' }
  const roster = {
    ready: true,
    bots,
    rooms: [room],
    agents: [],
    byId: Object.fromEntries(bots.map(b => [b.id, b])),
    roomsById: { 'room-1': room },
    agentsById: {},
    mainBotIds: ['chief'],
    models: [],
  }
  const props = {
    sessionId: 'room-1',
    disabled: false,
    running: false,
    placeholder: 'Message Team',
    onSend: async () => {},
    actions: { reportError() {}, openSettings() {}, openSession() {}, canReferenceChat: () => false, speech: () => null },
    useUi: sel => sel({}),
    useRoster: sel => sel(roster),
    useWork: sel => sel({}),
    useSessions: sel => sel({ byId: {}, projectionsBySession: {} }),
    useSessionQueues: sel => sel({}),
    useRescuedDrafts: sel => sel({}),
    useConnection: sel => sel({ status: 'connected' }),
  }

  const { render } = mount(Composer, props)
  let tree = render()

  // Closed state: combobox attributes present, aria-expanded=false, no dangling controls/activedescendant.
  let textarea = findAll(tree, n => n.type === 'textarea')[0]
  assert.ok(textarea)
  assert.equal(textarea.props.role, 'combobox')
  assert.equal(textarea.props['aria-autocomplete'], 'list')
  assert.equal(textarea.props['aria-haspopup'], 'listbox')
  assert.equal(textarea.props['aria-expanded'], false)
  assert.equal(textarea.props['aria-controls'], undefined)
  assert.equal(textarea.props['aria-activedescendant'], undefined)
  assert.equal(findAll(tree, n => n.props?.role === 'listbox').length, 0)

  // Typing '@' opens mention popup and wires aria-controls + aria-activedescendant to option 0.
  textarea.props.onChange({ target: { value: '@', selectionStart: 1 } })
  tree = render()
  textarea = findAll(tree, n => n.type === 'textarea')[0]
  const listbox = findAll(tree, n => n.props?.role === 'listbox')[0]
  const options = findAll(listbox, n => n.props?.role === 'option')
  assert.ok(listbox?.props?.id, 'ComposerMenu listbox has a stable id')
  assert.ok(options.length >= 2, 'mention popup renders multiple options')
  assert.equal(textarea.props['aria-expanded'], true)
  assert.equal(textarea.props['aria-controls'], listbox.props.id)
  assert.equal(textarea.props['aria-activedescendant'], options[0].props.id)
  assert.equal(options[0].props['aria-selected'], true)
  assert.equal(options[0].props.id, composerOptionId(listbox.props.id, 0))
  assert.equal(options[1].props.id, composerOptionId(listbox.props.id, 1))

  // IME composition (isComposing / keyCode 229) must not hijack ArrowDown, Tab, Enter, or Escape.
  for (const extra of [{ isComposing: true }, { nativeEvent: { isComposing: true } }, { keyCode: 229 }]) {
    for (const key of ['ArrowDown', 'Tab', 'Enter', 'Escape']) {
      let imePrevented = false
      textarea.props.onKeyDown({ key, ...extra, preventDefault() { imePrevented = true }, stopPropagation() {} })
      assert.equal(imePrevented, false, `Composer must not intercept ${key} during IME composition`)
    }
  }
  tree = render()
  textarea = findAll(tree, n => n.type === 'textarea')[0]
  assert.equal(textarea.props['aria-expanded'], true)
  assert.equal(textarea.props['aria-activedescendant'], options[0].props.id)

  // ArrowDown advances active option and updates aria-activedescendant to option 1.
  let prevented = false
  textarea.props.onKeyDown({ key: 'ArrowDown', preventDefault() { prevented = true }, stopPropagation() {} })
  assert.equal(prevented, true)
  tree = render()
  textarea = findAll(tree, n => n.type === 'textarea')[0]
  const optionsAfterDown = findAll(tree, n => n.props?.role === 'option')
  assert.equal(textarea.props['aria-activedescendant'], optionsAfterDown[1].props.id)
  assert.equal(optionsAfterDown[1].props['aria-selected'], true)

  // Escape closes popup, resets aria-expanded to false, and clears aria-controls + aria-activedescendant.
  textarea.props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} })
  tree = render()
  textarea = findAll(tree, n => n.type === 'textarea')[0]
  assert.equal(textarea.props['aria-expanded'], false)
  assert.equal(textarea.props['aria-controls'], undefined)
  assert.equal(textarea.props['aria-activedescendant'], undefined)
  assert.equal(findAll(tree, n => n.props?.role === 'listbox').length, 0)
})

test('ComposerMenu generates a fallback listbox id and deterministic option ids when rendered standalone', () => {
  const { render } = mount(ComposerMenu, {
    items: [
      { key: 'a', title: 'Alpha' },
      { key: 'b', title: 'Beta' },
    ],
    activeIndex: 1,
    label: 'Commands',
  })
  const tree = render()
  const listbox = findAll(tree, n => n.props?.role === 'listbox')[0]
  const options = findAll(listbox, n => n.props?.role === 'option')
  assert.ok(listbox?.props?.id)
  assert.deepEqual(
    options.map(opt => opt.props.id),
    [composerOptionId(listbox.props.id, 0), composerOptionId(listbox.props.id, 1)],
  )
  assert.equal(options[0].props['aria-selected'], false)
  assert.equal(options[1].props['aria-selected'], true)
})
