import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { watchBotCompletions } from '../src/client/bot-completions.js'
import { createSource } from '../src/client/sources.js'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))

const { outputFiles } = await build({
  stdin: { contents: "export { TeamSidebar } from './src/client/sidebar.js'", resolveDir: PLUGIN },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

const react = {
  Component: class {},
  createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
  useContext: ctx => ctx.value,
  useCallback: fn => fn,
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }), Fragment: Symbol('Fragment'),
  useEffect() {}, useLayoutEffect() {}, useState: initial => [initial, () => {}],
  useMemo: make => make(), useRef: current => ({ current }), useId: () => 'id',
}
const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports, window: { innerWidth: 1280 },
  document: { body: {}, documentElement: { hasAttribute: () => false }, querySelector: () => null },
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: child => child } : {}),
})
const { TeamSidebar } = module.exports

const expand = (node) => {
  if (Array.isArray(node)) return node.map(expand)
  if (!node || typeof node !== 'object') return node
  if (typeof node.type === 'function') return expand(node.type(node.props ?? {}))
  return { ...node, props: { ...node.props, children: expand(node.props?.children) } }
}

const walk = (node, match, out = []) => {
  if (Array.isArray(node)) { node.forEach(child => walk(child, match, out)); return out }
  if (!node || typeof node !== 'object') return out
  if (match(node)) out.push(node)
  walk(node.props?.children, match, out)
  return out
}

const textOf = (node) => {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.props?.children)
}

const classes = node => String(node?.props?.className ?? '').split(/\s+/).filter(Boolean)
const noopActions = Object.fromEntries(
  ['openSession', 'openAgent', 'newAgentSession', 'openMenu', 'openPalette', 'openNewChat', 'toggleSidebar', 'clearUnread', 'openTaskDeck', 'saveSection', 'beginSectionRename', 'endSectionRename', 'reportError'].map(name => [name, () => {}]),
)

function renderSidebar({ bots = [], rosterExtra = {}, wide = true } = {}) {
  const byId = Object.fromEntries(bots.flatMap(bot => [[bot.id, bot], ...(bot.sessionId ? [[bot.sessionId, bot]] : [])]))
  const list = { ids: [], byId: {} }
  const statusMap = new Map()
  const snapshot = createSource({})
  watchBotCompletions({ roster: createSource({ bots, rooms: [] }), sessions: createSource(list), statuses: createSource(statusMap), unread: snapshot })
  const roster = {
    bots, rooms: [], agents: [], sections: [], byId, roomsById: {}, agentsById: {},
    exchangeTurns: {}, questions: {}, views: {}, learning: {},
    secretRequests: {}, connectorRequests: {}, mailRequests: {}, prefs: {},
    ready: true, ...rosterExtra,
  }
  return expand(TeamSidebar({
    actions: noopActions,
    useSidebarPref: () => (wide ? 'open' : 'rail'),
    useRoster: pick => pick(roster),
    useUi: pick => pick({ unread: {} }),
    useRegistry: pick => pick({}),
    useSessions: pick => pick(list),
    useBotCompletions: pick => pick(snapshot.getSnapshot()),
    useUpdate: () => ({}),
    useSessionStatus: pick => pick(statusMap),
    useSessionRetainInfo: (id, pick) => pick({}),
    useActivity: pick => pick({}),
    useWork: pick => pick({ waiting: {}, rooms: {}, approvals: [] }),
    useComputer: pick => pick({ asks: {}, holds: {} }),
    useBrowserHolds: pick => pick({}),
  }))
}

const rowOf = (tree, id) => {
  const [row] = walk(tree, node => node.props?.['data-bot-id'] === id)
  assert.ok(row, `row for ${id}`)
  return row
}
const roleLabelsOf = row => walk(row, node => classes(node).includes('bt-row-role-label'))

test('sidebar role label is off by default and off matches the baseline DOM', () => {
  const bot = { id: 'b1', sessionId: 's1', name: 'Chief', role: '幕僚长', createdAt: 1 }
  const normalize = row => JSON.stringify(row).replace(/bt-mark-\d+/g, 'bt-mark-N')
  const omitted = normalize(rowOf(renderSidebar({ bots: [bot], rosterExtra: { prefs: {} } }), 'b1'))
  const explicitOff = normalize(rowOf(renderSidebar({ bots: [bot], rosterExtra: { prefs: { sidebarRoleLabels: false } } }), 'b1'))
  assert.equal(explicitOff, omitted, 'turning the setting off renders exactly the baseline row')
  const row = rowOf(renderSidebar({ bots: [bot], rosterExtra: { prefs: {} } }), 'b1')
  assert.equal(row.props['aria-label'], 'Chief')
  assert.deepEqual(roleLabelsOf(row), [])
  assert.equal(textOf(walk(row, node => classes(node).includes('bt-row-name'))[0]), 'Chief')
})

test('enabled shows a compact role label right of the name on the same row', () => {
  const bot = { id: 'b1', sessionId: 's1', name: 'Chief', role: '幕僚长', createdAt: 1 }
  const row = rowOf(renderSidebar({ bots: [bot], rosterExtra: { prefs: { sidebarRoleLabels: true } } }), 'b1')
  const [name] = walk(row, node => classes(node).includes('bt-row-name'))
  const title = walk(name, node => classes(node).includes('bt-row-title'))
  const role = roleLabelsOf(row)
  assert.equal(title.length, 1)
  assert.equal(textOf(title[0]), 'Chief')
  assert.equal(role.length, 1)
  assert.equal(textOf(role[0]), '幕僚长')
  assert.deepEqual(classes(role[0]), ['bt-tag', 'bt-row-role-label'])
  assert.equal(role[0].props.title, '幕僚长', 'the full role stays in a tooltip when the label is cut')
  assert.equal(role[0].props['aria-hidden'], undefined, 'the role is part of the row name')
  assert.equal(row.props['aria-label'], 'Chief, 幕僚长')
  const nodes = walk(name, node => classes(node).includes('bt-row-title') || classes(node).includes('bt-row-role-label'))
  assert.deepEqual(nodes.map(node => classes(node)[0]), ['bt-row-title', 'bt-tag'], 'role comes after the name')
  assert.equal(textOf(name), 'Chief幕僚长')
})

test('empty and whitespace roles render no label, and long roles keep their full text', () => {
  const bots = [
    { id: 'empty', sessionId: 's1', name: 'Empty', role: '', createdAt: 1 },
    { id: 'blank', sessionId: 's2', name: 'Blank', role: '   ', createdAt: 2 },
    { id: 'none', sessionId: 's3', name: 'None', createdAt: 3 },
  ]
  const tree = renderSidebar({ bots, rosterExtra: { prefs: { sidebarRoleLabels: true } } })
  for (const bot of bots) {
    const row = rowOf(tree, bot.id)
    assert.deepEqual(roleLabelsOf(row), [], `${bot.id} has no role label`)
    assert.equal(row.props['aria-label'], bot.name)
  }
  const long = 'Senior Platform Reliability Engineer, Developer Experience'
  const row = rowOf(renderSidebar({ bots: [{ id: 'long', sessionId: 's4', name: 'Long', role: long, createdAt: 4 }], rosterExtra: { prefs: { sidebarRoleLabels: true } } }), 'long')
  const [label] = roleLabelsOf(row)
  assert.equal(textOf(label), long)
  assert.equal(label.props.title, long)
  const styles = readFileSync(new URL('../src/client/styles.js', import.meta.url), 'utf8')
  assert.ok(styles.includes('.bt-row-name .bt-row-role-label{flex:0 1000 auto;min-width:0}'), 'the name wins the space while the label ellipsizes')
  assert.ok(styles.includes('.bt-tag{flex:none;max-width:96px'), 'the label reuses the compact bt-tag cap')
})

test('rail mode stays avatars only even when the setting is on', () => {
  const bot = { id: 'b1', sessionId: 's1', name: 'Chief', role: '幕僚长', createdAt: 1 }
  const row = rowOf(renderSidebar({ bots: [bot], rosterExtra: { prefs: { sidebarRoleLabels: true } }, wide: false }), 'b1')
  assert.deepEqual(roleLabelsOf(row), [])
  assert.deepEqual(walk(row, node => classes(node).includes('bt-row-body')), [])
  assert.equal(row.props['aria-label'], 'Chief')
})

test('the opt-in label skips CLI Bots that already carry their own role badge', () => {
  const bot = { id: 'c1', sessionId: 's1', name: 'Codex', role: 'Reviewer', engine: 'codex', createdAt: 1 }
  const row = rowOf(renderSidebar({ bots: [bot], rosterExtra: { prefs: { sidebarRoleLabels: true } } }), 'c1')
  assert.deepEqual(roleLabelsOf(row), [])
  assert.equal(row.props['aria-label'].includes('Reviewer'), false)
})

test('the Main Bot tile keeps its existing role chip and gains no row label', () => {
  const bot = { id: 'm1', sessionId: 's1', name: 'Chief', role: '幕僚长', createdAt: 1 }
  const tree = renderSidebar({ bots: [bot], rosterExtra: { mainBotId: 'm1', prefs: { sidebarRoleLabels: true } } })
  const [tile] = walk(tree, node => node.props?.['data-bot-id'] === 'm1')
  assert.ok(classes(tile).includes('bt-tile'))
  assert.deepEqual(roleLabelsOf(tile), [])
  const [chip] = walk(tile, node => classes(node).includes('bt-chip'))
  assert.equal(textOf(chip), '幕僚长')
})
