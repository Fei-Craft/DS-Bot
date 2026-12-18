import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: [
      "export { diffLiveRosterFields, LIVE_ROSTER_FIELDS } from './src/client/team-core/pull.js'",
      "export { DetailsDrawer } from './src/client/details-drawer.js'",
      "export { SettingsDialog } from './src/client/settings.js'",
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

const fibers = new Map()
let currentFiber = null
let pendingEffects = []
const react = {
  Component: class {
    constructor(props) { this.props = props; this.state = {} }
    render() { return this.props.children ?? null }
  },
  Fragment: Symbol('Fragment'),
  memo: fn => fn,
  forwardRef: fn => (props => fn(props, props?.ref ?? null)),
  createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
  useContext: ctx => ctx.value,
  useCallback: fn => fn,
  useMemo: fn => fn(),
  useId: () => 'id',
  useEffect() {},
  useLayoutEffect(fn) { pendingEffects.push(fn) },
  useSyncExternalStore: (_sub, snap) => snap(),
  useRef(initial) {
    const i = currentFiber.index++
    if (!(i in currentFiber.slots)) currentFiber.slots[i] = { current: initial }
    return currentFiber.slots[i]
  },
  useState(initial) {
    const i = currentFiber.index++
    if (!(i in currentFiber.slots)) currentFiber.slots[i] = typeof initial === 'function' ? initial() : initial
    const fiber = currentFiber
    return [fiber.slots[i], (next) => {
      fiber.slots[i] = typeof next === 'function' ? next(fiber.slots[i]) : next
    }]
  },
  createElement: (type, props, ...children) => ({
    type,
    props: { ...props, children: children.flat(Infinity).filter(v => v !== null && v !== undefined && typeof v !== 'boolean') },
  }),
}

const noopElement = {
  addEventListener() {},
  removeEventListener() {},
  querySelector: () => null,
  querySelectorAll: () => [],
  classList: { add() {}, remove() {}, toggle() {} },
  setAttribute() {},
  removeAttribute() {},
  style: {},
}

const mod = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module: mod,
  exports: mod.exports,
  window: {
    innerWidth: 1200,
    innerHeight: 800,
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    getSelection: () => null,
  },
  document: {
    body: noopElement,
    documentElement: noopElement,
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    activeElement: null,
  },
  navigator: { platform: 'MacIntel', userAgent: 'test' },
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  setTimeout,
  clearTimeout,
  requestAnimationFrame: cb => setTimeout(cb, 0),
  cancelAnimationFrame: clearTimeout,
  Promise,
  URL,
  require: (name) => {
    if (name === 'react') return react
    if (name === 'react-dom') return { createPortal: node => node }
    return new Proxy({}, { get: (_, key) => key })
  },
})

const { diffLiveRosterFields, DetailsDrawer, SettingsDialog } = mod.exports

function renderTree(Component, props, reset = true) {
  if (reset) fibers.clear()
  const expand = (node, path) => {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return node.map((child, idx) => expand(child, `${path}.${idx}`))
    if (typeof node.type === 'function') {
      const key = node.props?.key ?? path
      const fpath = `${path}:${node.type.name || 'anon'}:${key}`
      const fiber = fibers.get(fpath) ?? { slots: [], index: 0 }
      fibers.set(fpath, fiber)
      fiber.index = 0
      const prev = currentFiber
      currentFiber = fiber
      const rendered = node.type.prototype?.isReactComponent || node.type.prototype instanceof react.Component
        ? new node.type(node.props).render()
        : node.type(node.props)
      currentFiber = prev
      return expand(rendered, fpath)
    }
    return { ...node, props: { ...node.props, children: expand(node.props?.children ?? [], `${path}.c`) } }
  }
  pendingEffects = []
  const out = expand({ type: Component, props }, 'root')
  for (const fn of pendingEffects) { try { fn() } catch {} }
  return out
}

function findAll(tree, match, out = []) {
  if (!tree || typeof tree !== 'object') return out
  if (Array.isArray(tree)) { for (const item of tree) findAll(item, match, out); return out }
  if (match(tree)) out.push(tree)
  if (tree.props?.children !== undefined) findAll(tree.props.children, match, out)
  return out
}

const textOf = (node) => {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.props?.children)
}

const settle = () => new Promise(resolve => setImmediate(resolve))

const plain = value => JSON.parse(JSON.stringify(value))

function triggerPermissionPick(tree, rerender, label) {
  const trigger = findAll(tree, n => n.type === 'button' && /\bbt-perm-trigger\b/.test(n.props?.className ?? ''))[0]
  assert.ok(trigger, 'PermissionPicker trigger button must be present')
  if (trigger.props.ref) {
    trigger.props.ref.current = {
      getBoundingClientRect: () => ({ left: 400, right: 620, top: 180, bottom: 212, width: 220, height: 32 }),
      focus() {},
    }
  }
  trigger.props.onClick()
  tree = rerender()
  tree = rerender()
  const option = findAll(tree, n => n.type === 'button' && n.props?.role === 'menuitemradio' && textOf(n).includes(label))[0]
  assert.ok(option, `PermissionPicker option "${label}" must render when menu opens`)
  return option.props.onClick()
}

function triggerInstructionsSave(tree, rerender, nextText) {
  const field = findAll(tree, n => n.type === 'textarea' && n.props?.['aria-label'] === 'Instructions')[0]
  assert.ok(field, 'Instructions textarea must render in BotSettingsForm')
  field.props.onChange({ target: { value: nextText } })
  tree = rerender()
  const updatedField = findAll(tree, n => n.type === 'textarea' && n.props?.['aria-label'] === 'Instructions')[0]
  return updatedField.props.onBlur()
}

test('diffLiveRosterFields propagates permissions defaultPreset changes on unchanged-revision live pulls', () => {
  const base = {
    permissions: {
      defaultPreset: 'workspace-write',
      options: [{ value: 'workspace-write' }, { value: 'danger-full-access' }],
    },
  }
  const incoming = {
    permissions: {
      defaultPreset: 'danger-full-access',
      options: [{ value: 'workspace-write' }, { value: 'danger-full-access' }],
    },
  }
  const diff = diffLiveRosterFields(incoming, base)
  assert.deepEqual(diff.permissions, incoming.permissions)
})

test('DetailsDrawer overview and settings view pin rejected updateBot errors as role=alert and respect readOnly', async () => {
  const errMsg = 'Bot settings changed while saving. Try again.'
  const bot = { id: 'b1', name: 'Chief', sessionId: 'b1', model: 'deepseek/v4', extraDirs: [] }
  const roster = {
    mainBotIds: ['b1'],
    mainBotId: 'b1',
    bots: [bot],
    rooms: [],
    readOnly: false,
    byId: { b1: bot },
    roomsById: {},
    models: [{ ref: 'deepseek/v4', name: 'V4', provider: 'deepseek' }],
    permissions: {
      defaultPreset: 'workspace-write',
      options: [
        { value: 'workspace-write', description: 'Workspace' },
        { value: 'danger-full-access', description: 'Full access' },
      ],
    },
  }
  const updateCalls = []
  const actions = {
    closeOverlay() {},
    updateBot: async (id, patch) => {
      updateCalls.push({ id, patch })
      throw Object.assign(new Error(errMsg), { code: 'bot/stale' })
    },
  }
  const baseProps = {
    sessionId: 'b1',
    roster,
    actions,
    useSessions: fn => fn({ list: [], byId: {} }),
    useSessionStatus: fn => fn(new Map()),
    useActivity: fn => fn({}),
    useWork: fn => fn({ bots: {}, approvals: [] }),
    useBrowserTabs: fn => fn({}),
    useBrowserPages: fn => fn({}),
    useBrowserHolds: fn => fn({}),
    useComputer: fn => fn({}),
  }

  // 1) Overview: real click on Full access -> Confirm -> actions.updateBot rejects -> pinned alert renders.
  let tree = renderTree(DetailsDrawer, baseProps, true)
  const permTrigger = findAll(tree, n => n.type === 'button' && /\bbt-perm-trigger\b/.test(n.props?.className ?? ''))[0]
  assert.equal(permTrigger.props.disabled, false)

  await triggerPermissionPick(tree, () => renderTree(DetailsDrawer, baseProps, false), 'Full access')
  await settle()
  tree = renderTree(DetailsDrawer, baseProps, false)
  assert.deepEqual(plain(updateCalls), [{ id: 'b1', patch: { permission: 'danger-full-access' } }])
  const overviewAlert = findAll(tree, n => n.props?.role === 'alert' && /\bbt-error\b/.test(n.props?.className ?? ''))[0]
  assert.ok(overviewAlert, 'DetailsDrawer overview must render role="alert" when updateBot rejects')
  assert.match(overviewAlert.props.className, /\bbt-set-error-pin\b/)
  assert.match(textOf(overviewAlert), /Bot settings changed while saving/)

  // 2) DetailsDrawer settings sub-view: open gear -> edit Instructions -> blur triggers rejected updateBot -> pinned alert renders.
  let settingsTree = renderTree(DetailsDrawer, baseProps, true)
  const gearBtn = findAll(settingsTree, n => n.type === 'button' && n.props?.['data-info-row'] === 'settings')[0]
  assert.ok(gearBtn)
  gearBtn.props.onClick()
  settingsTree = renderTree(DetailsDrawer, baseProps, false)
  assert.equal(findAll(settingsTree, n => n.props?.role === 'alert' && /\bbt-error\b/.test(n.props?.className ?? '')).length, 0)
  await triggerInstructionsSave(settingsTree, () => renderTree(DetailsDrawer, baseProps, false), 'New instructions')
  await settle()
  settingsTree = renderTree(DetailsDrawer, baseProps, false)
  assert.deepEqual(plain(updateCalls.at(-1)), { id: 'b1', patch: { instructions: 'New instructions' } })
  const settingsAlert = findAll(settingsTree, n => n.props?.role === 'alert' && /\bbt-error\b/.test(n.props?.className ?? ''))[0]
  assert.ok(settingsAlert, 'DetailsDrawer settings sub-view must render pinned role="alert" on rejected updateBot')
  assert.match(settingsAlert.props.className, /\bbt-set-error-pin\b/)
  assert.match(textOf(settingsAlert), /Bot settings changed while saving/)

  // 3) readOnly mode disables PermissionPicker in DetailsDrawer.
  const readOnlyTree = renderTree(DetailsDrawer, { ...baseProps, roster: { ...roster, readOnly: true } }, true)
  const roPermTrigger = findAll(readOnlyTree, n => n.type === 'button' && /\bbt-perm-trigger\b/.test(n.props?.className ?? ''))[0]
  assert.equal(roPermTrigger.props.disabled, true, 'PermissionPicker must be disabled in readOnly mode')
})

test('SettingsDialog Bot subpage pins rejected updateBot errors with bt-set-error-pin and role=alert', async () => {
  const errMsg = 'Folder /Users/demo holds DeepSeek Harness data'
  const bot = { id: 'b1', name: 'Chief', sessionId: 'b1', model: 'deepseek/v4', extraDirs: [] }
  const roster = {
    mainBotIds: ['b1'],
    mainBotId: 'b1',
    bots: [bot],
    rooms: [],
    readOnly: false,
    byId: { b1: bot },
    roomsById: {},
    prefs: {},
    models: [{ ref: 'deepseek/v4', name: 'V4', provider: 'deepseek' }],
    permissions: {
      defaultPreset: 'workspace-write',
      options: [
        { value: 'workspace-write', description: 'Workspace' },
        { value: 'danger-full-access', description: 'Full access' },
      ],
    },
  }
  const updateCalls = []
  const actions = {
    closeOverlay() {},
    openSettings() {},
    updateBot: async (id, patch) => {
      updateCalls.push({ id, patch })
      throw new Error(errMsg)
    },
  }
  const props = {
    page: 'bots',
    id: 'b1',
    roster,
    actions,
    useUpdate: fn => fn({}),
  }

  let tree = renderTree(SettingsDialog, props, true)
  assert.equal(findAll(tree, n => n.props?.role === 'alert' && /\bbt-error\b/.test(n.props?.className ?? '')).length, 0)
  await triggerInstructionsSave(tree, () => renderTree(SettingsDialog, props, false), 'Updated via Settings subpage')
  await settle()
  tree = renderTree(SettingsDialog, props, false)

  assert.deepEqual(plain(updateCalls), [{ id: 'b1', patch: { instructions: 'Updated via Settings subpage' } }])
  const alertEl = findAll(tree, n => n.props?.role === 'alert' && /\bbt-error\b/.test(n.props?.className ?? ''))[0]
  assert.ok(alertEl, 'SettingsDialog Bot subpage must render role="alert" when updateBot rejects')
  assert.match(alertEl.props.className, /\bbt-set-error-pin\b/, 'SettingsDialog Bot subpage must pin the error with bt-set-error-pin')
  assert.match(textOf(alertEl), /holds DeepSeek Harness data/)
})
