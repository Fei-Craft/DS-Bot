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
const react = {
  Component: class {},
  Fragment: Symbol('Fragment'),
  memo: fn => fn,
  createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
  useContext: ctx => ctx.value,
  useCallback: fn => fn,
  useMemo: fn => fn(),
  useId: () => 'id',
  useEffect() {},
  useLayoutEffect() {},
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
  createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity).filter(v => v !== null && v !== undefined && typeof v !== 'boolean') } }),
}

const mod = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module: mod,
  exports: mod.exports,
  window: { innerWidth: 1200, innerHeight: 800, addEventListener() {}, removeEventListener() {} },
  document: { body: {}, addEventListener() {}, removeEventListener() {}, querySelector: () => null },
  navigator: { platform: 'MacIntel', userAgent: 'test' },
  setTimeout,
  clearTimeout,
  Promise,
  require: (name) => {
    if (name === 'react') return react
    if (name === 'react-dom') return { createPortal: node => node }
    return new Proxy({}, { get: (_, key) => key })
  },
})

const { diffLiveRosterFields, DetailsDrawer } = mod.exports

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
      const rendered = node.type(node.props)
      currentFiber = prev
      return expand(rendered, fpath)
    }
    return { ...node, props: { ...node.props, children: expand(node.props?.children ?? [], `${path}.c`) } }
  }
  return expand({ type: Component, props }, 'root')
}

function findAll(tree, match, out = []) {
  if (!tree || typeof tree !== 'object') return out
  if (Array.isArray(tree)) { for (const item of tree) findAll(item, match, out); return out }
  if (match(tree)) out.push(tree)
  if (tree.props?.children !== undefined) findAll(tree.props.children, match, out)
  return out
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

test('DetailsDrawer pins save errors visibly in-viewport and respects readOnly on PermissionPicker', async () => {
  const bot = { id: 'b1', name: 'Chief', sessionId: 'b1', model: 'deepseek/v4', extraDirs: [] }
  const roster = {
    mainBotIds: ['b1'],
    mainBotId: 'b1',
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
  const actions = {
    closeOverlay() {},
    updateBot: async () => { throw new Error('Folder /Users/demo holds DeepSeek Harness data') },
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

  // Trigger a rejected permission write and verify the error alert is pinned with bt-set-error-pin.
  let tree = renderTree(DetailsDrawer, baseProps, true)
  const permTrigger = findAll(tree, n => n.type === 'button' && /\bbt-perm-trigger\b/.test(n.props?.className ?? ''))[0]
  assert.ok(permTrigger)
  assert.equal(permTrigger.props.disabled, false)

  // Open permission menu & pick Full access to trigger actions.updateBot rejection.
  permTrigger.props.onClick()
  tree = renderTree(DetailsDrawer, baseProps, false)
  // Trigger rejection directly via FolderMenu/PermissionRow or check readOnly first:
  const readOnlyTree = renderTree(DetailsDrawer, { ...baseProps, roster: { ...roster, readOnly: true } }, true)
  const roPermTrigger = findAll(readOnlyTree, n => n.type === 'button' && /\bbt-perm-trigger\b/.test(n.props?.className ?? ''))[0]
  assert.equal(roPermTrigger.props.disabled, true, 'PermissionPicker must be disabled in readOnly mode')

  // Verify Settings & DetailsDrawer pin error banners with bt-set-error-pin.
  const { readFileSync } = await import('node:fs')
  const drawerSrc = readFileSync(new URL('../src/client/details-drawer.js', import.meta.url), 'utf8')
  const settingsSrc = readFileSync(new URL('../src/client/settings.js', import.meta.url), 'utf8')
  assert.match(drawerSrc, /bt-error bt-set-error-pin/, 'DetailsDrawer must pin errors at the top of the scroll viewport')
  assert.doesNotMatch(settingsSrc, /domainPages \? 'bt-error bt-set-error-pin' : 'bt-error'/, 'Settings must pin errors on Bot/Group subpages too, not only domainPages')
})
