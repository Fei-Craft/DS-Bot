import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))

// The sidebar's row components run as plain functions over a minimal React stand-in,
// as in sidebar-switch.test.js.
const { outputFiles } = await build({
  stdin: { contents: "export { TeamSidebar } from './src/client/sidebar.js'", resolveDir: PLUGIN },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
let mounted
const react = {
  createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
  useContext: ctx => ctx.value,
  useCallback: fn => fn,
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }), Fragment: Symbol('Fragment'),
  useEffect() {}, useLayoutEffect() {}, useState: initial => {
    if (!mounted) return [initial, () => {}]
    const cell = mounted.slots[mounted.index++] ??= { value: typeof initial === 'function' ? initial() : initial }
    return [cell.value, next => { cell.value = typeof next === 'function' ? next(cell.value) : next }]
  },
  useMemo: make => make(), useRef: current => ({ current }), useId: () => 'id',
}
const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports, window: { innerWidth: 1280 },
  require: name => (name === 'react' ? react : {}),
})
const { TeamSidebar } = module.exports

const walk = (node, match, out = []) => {
  if (Array.isArray(node)) { node.forEach(child => walk(child, match, out)); return out }
  if (!node || typeof node !== 'object') return out
  if (match(node)) out.push(node)
  walk(node.props?.children, match, out)
  return out
}
const classes = node => String(node.props?.className ?? '').split(' ')

function mountSidebar(wide, byId = { session: {} }, statuses = new Map(), overrides = {}) {
  const ids = Object.keys(byId)
  const agent = { id: 'agent', name: 'DSH Agent', sessions: ids, createdAt: 3 }
  const mainBot = { id: 'chief', name: 'Chief' }
  const teammate = { id: 'writer', name: 'Writer' }
  const roster = {
    bots: [mainBot, teammate], rooms: [], agents: [agent],
    byId: { chief: mainBot, writer: teammate }, roomsById: {},
    agentOf: Object.fromEntries(ids.map(id => [id, agent.id])), mainBotId: mainBot.id, ready: true,
  }
  const actions = Object.fromEntries(['openSession', 'openAgent', 'openAgentSession', 'newAgentSession', 'openMenu', 'toggleSidebar'].map(name => [name, () => {}]))
  Object.assign(actions, overrides)
  const slots = []
  const render = () => {
    mounted = { slots, index: 0 }
    try {
      return TeamSidebar({
        actions, renderPluginRows: () => react.createElement('div', { 'data-test-plugin-row': true }),
        useSidebarPref: () => wide ? 'open' : 'rail',
        useRoster: pick => pick(roster), useUi: pick => pick({ unread: {} }), useRegistry: pick => pick({}),
        useSessions: pick => pick({ ids, byId }), useUpdate: () => ({}), useSessionStatus: pick => pick(statuses),
      })
    } finally { mounted = undefined }
  }
  const row = () => {
    const [component] = walk(render(), node => node.type?.name === 'AgentRow')
    assert.ok(component !== undefined, 'the sidebar draws the DSH Agent row')
    return component.type(component.props)
  }
  return { render, row }
}

const agentRow = (...args) => mountSidebar(...args).row()
const groupButton = row => walk(row, node => node.props?.['data-agent-id'] === 'agent')[0]
const sessionList = tree => walk(tree, node => node.type?.name === 'AgentSessionList')[0]

test('on the rail the DSH Agent wrapper holds only the icon row, so the list can centre it', () => {
  const root = agentRow(false)
  assert.ok(classes(root).includes('bt-agent'))
  const children = root.props.children.flat().filter(Boolean)
  assert.equal(children.length, 1)
  assert.ok(classes(children[0]).includes('bt-row'))
  assert.deepEqual(walk(root, node => classes(node).includes('bt-agent-sub')), [])
  // The hidden Session list also had buttons the keyboard could land on.
  assert.deepEqual(walk(root, node => node.type === 'button' && classes(node).includes('bt-agent-sub-row')), [])
})

test('the group opens a second-level list and Back returns to the root', () => {
  const view = mountSidebar(true)
  const botRows = tree => walk(tree, node => node.type?.name === 'BotRow').map(node => node.props.bot.id)
  assert.equal(sessionList(view.render()), undefined)
  assert.deepEqual(botRows(view.render()), ['chief', 'writer'])
  assert.deepEqual(walk(view.row(), node => classes(node).includes('bt-agent-sub-row')), [])
  groupButton(view.row()).props.onClick()
  const list = sessionList(view.render())
  assert.ok(list)
  assert.deepEqual(botRows(view.render()), ['chief'])
  assert.equal(walk(view.render(), node => node.props?.['data-test-plugin-row'] === true).length, 1)
  assert.equal(walk(view.render(), node => node.type?.name === 'AgentRow').length, 0)
  const contents = list.type(list.props)
  const [header] = walk(contents, node => node.type?.name === 'SessionListActions')
  assert.equal(typeof header.props.onNew, 'function')
  assert.equal(walk(contents, node => node.type?.name === 'SessionListArchive').length, 1)
  header.props.onBack()
  assert.equal(sessionList(view.render()), undefined)
  assert.ok(groupButton(view.row()))
  assert.deepEqual(botRows(view.render()), ['chief', 'writer'])
})

test('the rail opens the drawer when entering a session group', () => {
  const toggles = []
  const view = mountSidebar(false, undefined, undefined, {
    setSidebarPref: pref => toggles.push(pref), setLeftDrawer: open => toggles.push(open),
  })
  groupButton(view.row()).props.onClick()
  assert.deepEqual(toggles, ['open', true])
})

test('the session list sorts valid activity before untimed sessions', () => {
  const view = mountSidebar(true, {
    older: { updatedAt: 10 }, invalid: { updatedAt: Number.NaN }, negative: { updatedAt: -1 }, newer: { updatedAt: 30 },
  })
  groupButton(view.row()).props.onClick()
  const list = sessionList(view.render())
  const rows = walk(list.type(list.props), node => node.type?.name === 'AgentSessionRow')
  assert.deepEqual(rows.map(row => row.props.session.id), ['newer', 'older', 'invalid', 'negative'])
})

test('the root group shows one spinner while any child session is running', () => {
  const busy = new Map([['background', { running: true }]])
  const marks = row => walk(row, node => classes(node).includes('bt-agent-group-mark'))
  const rows = { idle: {}, background: {} }
  assert.equal(marks(agentRow(true, rows, busy)).length, 1)
  assert.equal(marks(agentRow(false, rows, busy)).length, 1)
  assert.equal(marks(agentRow(true, rows)).length, 0)
  assert.equal(marks(agentRow(true, { ...rows, idle: { retainedBy: { mainView: 1 } } }, busy)).length, 1)
  assert.equal(marks(agentRow(true, { background: { running: true } })).length, 1)
})
