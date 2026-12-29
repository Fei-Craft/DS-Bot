import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))

// The sidebar's row components run as plain functions over a minimal React stand-in,
// as in sidebar-agent-rail.test.js.
const { outputFiles } = await build({
  stdin: { contents: "export { TeamSidebar, SIDEBAR_CSS } from './src/client/sidebar.js'\nexport { SHELL_CSS } from './src/client/styles.js'", resolveDir: PLUGIN },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const react = {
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
  require: name => (name === 'react' ? react : {}),
})
const { TeamSidebar, SHELL_CSS } = module.exports

const walk = (node, match, out = []) => {
  if (Array.isArray(node)) { node.forEach(child => walk(child, match, out)); return out }
  if (!node || typeof node !== 'object') return out
  if (match(node)) out.push(node)
  walk(node.props?.children, match, out)
  return out
}
const classes = node => String(node.props?.className ?? '').split(' ')
const childrenOf = node => [node.props?.children ?? []].flat().filter(Boolean)
const textOf = (node) => {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.props?.children)
}

// One Bot row as the sidebar draws it, run one level down into its own elements.
function botRow(bot, { pref = 'open', mainBotId = null } = {}) {
  const roster = {
    bots: [bot], rooms: [], agents: [], byId: { [bot.id]: bot }, roomsById: {},
    ready: true, exchangeTurns: {}, mainBotId, mainBotIds: mainBotId === null ? [] : [mainBotId],
  }
  const actions = Object.fromEntries(['openSession', 'openAgent', 'openAgentSession', 'newAgentSession', 'openMenu', 'openPalette', 'openNewChat', 'toggleSidebar', 'clearUnread'].map(name => [name, () => {}]))
  const tree = TeamSidebar({
    actions, useSidebarPref: () => pref,
    useRoster: pick => pick(roster), useUi: pick => pick({ unread: {} }), useRegistry: pick => pick({}),
    useSessions: pick => pick({ ids: [], byId: {} }), useUpdate: () => ({}),
    useSessionStatus: pick => pick(new Map()), useSessionRetainInfo: () => null,
    useActivity: pick => pick({}), useWork: pick => pick({ waiting: {}, rooms: {}, approvals: [] }),
  })
  const [row] = walk(tree, node => node.type?.name === 'BotRow')
  assert.ok(row !== undefined, 'the sidebar draws the Bot row')
  return row.type(row.props)
}

const badgesOf = root => walk(root, node => node.type?.name === 'AgentBadge')
const roleTagsOf = root => walk(root, node => classes(node).includes('bt-row-role'))

test('a CLI Bot row shows its agent mark right after the name, then its role', () => {
  const root = botRow({ id: 'coder', name: 'Coder', createdAt: 1, engine: 'local-claude-code', engineName: 'Claude Code', role: 'Reviewer' })
  const [name] = walk(root, node => classes(node).includes('bt-row-name'))
  const parts = childrenOf(name)
  assert.ok(classes(parts[0]).includes('bt-row-title'), 'the name comes first')
  assert.equal(textOf(parts[0]), 'Coder')
  assert.equal(parts[1].type?.name, 'AgentBadge')
  assert.equal(parts[1].props.engine, 'local-claude-code')
  assert.equal(parts[1].type(parts[1].props).props.style.marginLeft, 0)
  assert.ok(classes(parts[2]).includes('bt-row-role'))
  assert.equal(textOf(parts[2]), 'Reviewer')
  // Regular wide CLI rows announce both CLI identity and role to screen readers.
  assert.equal(root.props['aria-label'], 'Coder, Claude Code, Reviewer')
})

test('a regular CLI Bot row omits raw route IDs when host provides no engine name and omits engine in rail mode', () => {
  const noName = botRow({ id: 'coder', name: 'Coder', createdAt: 1, engine: 'local-acp-agent-abc123', role: 'Reviewer' })
  assert.equal(noName.props['aria-label'], 'Coder, Reviewer')
  const rail = botRow({ id: 'coder', name: 'Coder', createdAt: 1, engine: 'local-claude-code', engineName: 'Claude Code', role: 'Reviewer' }, { pref: 'rail' })
  assert.equal(rail.props['aria-label'], 'Coder, Reviewer')
})

test('a Bot that runs on no CLI gets no agent mark and still shows its role tag', () => {
  const root = botRow({ id: 'writer', name: 'Writer', createdAt: 1, role: 'Research' })
  assert.deepEqual(badgesOf(root), [])
  const tags = walk(root, node => classes(node).includes('bt-tag'))
  assert.deepEqual(tags.map(textOf), ['Research'])
  assert.equal(tags[0].props.className, 'bt-tag')
  assert.equal(tags[0].props.title, 'Research')
  assert.equal(root.props['aria-label'], 'Writer, Research')
})

test('a Bot without a role shows no empty role tag', () => {
  const root = botRow({ id: 'writer', name: 'Writer', createdAt: 1, engine: 'local-codex-cli' })
  assert.equal(badgesOf(root).length, 1)
  assert.deepEqual(roleTagsOf(root), [])
})

test('the rail keeps to avatars: no agent mark and no role beside a name that is not there', () => {
  const root = botRow({ id: 'coder', name: 'Coder', createdAt: 1, engine: 'local-claude-code', role: 'Reviewer' }, { pref: 'rail' })
  assert.deepEqual(badgesOf(root), [])
  assert.deepEqual(roleTagsOf(root), [])
})

test('the Main Bot tile shows the agent mark beside its name', () => {
  const root = botRow({ id: 'coder', name: 'Coder', createdAt: 1, engine: 'local-claude-code', engineName: 'Claude Code', role: 'Reviewer' }, { mainBotId: 'coder' })
  const [tileName] = walk(root, node => classes(node).includes('bt-tile-name'))
  assert.ok(tileName !== undefined, 'the Main Bot is drawn as a tile')
  assert.ok(classes(tileName).includes('bt-tile-name-cli'), 'the CLI modifier carries the new layout')
  assert.equal(childrenOf(tileName).map(part => part.type?.name ?? part.props.className).includes('AgentBadge'), true)
  const [badge] = badgesOf(tileName)
  assert.equal(badge.type(badge.props).props.style.marginLeft, 0)
  // The tile's own role chip is untouched.
  assert.deepEqual(walk(root, node => classes(node).includes('bt-chip')).map(textOf), ['Reviewer'])
  const [tile] = walk(root, node => classes(node).includes('bt-tile'))
  assert.equal(tile.props['aria-label'], 'Coder, Claude Code, Reviewer, Main Bot')
})

test('a CLI Main Bot without a role announces its engine in the tile but not in the rail', () => {
  const bot = { id: 'coder', name: 'Coder', createdAt: 1, engine: 'local-codex-cli@work', engineName: 'Codex CLI' }
  const root = botRow(bot, { mainBotId: 'coder' })
  const [tile] = walk(root, node => classes(node).includes('bt-tile'))
  assert.equal(tile.props['aria-label'], 'Coder, Codex CLI, Main Bot')
  assert.equal(botRow(bot, { mainBotId: 'coder', pref: 'rail' }).props['aria-label'], 'Coder, Main Bot')
})

test('a CLI Main Bot tile does not announce the route when the host provides no engine name', () => {
  const bot = { id: 'coder', name: 'Coder', createdAt: 1, engine: 'local-acp-agent-abc123', role: 'Reviewer' }
  const root = botRow(bot, { mainBotId: 'coder' })
  const [tile] = walk(root, node => classes(node).includes('bt-tile'))
  assert.equal(badgesOf(tile).length, 1)
  assert.equal(tile.props['aria-label'], 'Coder, Reviewer, Main Bot')
})

test('a custom CLI Main Bot tile announces the configured engine name instead of the route ID', () => {
  const bot = {
    id: 'coder', name: 'Coder', createdAt: 1, role: 'Reviewer',
    engine: 'local-acp-agent-abc123', engineName: 'Build Reviewer',
  }
  const root = botRow(bot, { mainBotId: 'coder' })
  const [tile] = walk(root, node => classes(node).includes('bt-tile'))
  assert.equal(tile.props['aria-label'], 'Coder, Build Reviewer, Reviewer, Main Bot')
})

test('a Main Bot that runs on no CLI keeps its tile as it was', () => {
  const root = botRow({ id: 'writer', name: 'Writer', createdAt: 1, role: 'Research' }, { mainBotId: 'writer' })
  assert.deepEqual(badgesOf(root), [])
  assert.deepEqual(roleTagsOf(root), [])
  assert.deepEqual(walk(root, node => classes(node).includes('bt-chip')).map(textOf), ['Research'])
  // Exactly the template it had before: one span, the name as its only text child, no extra
  // wrapper and no modifier; the accessible name carries the role every Bot row now shows.
  const [tileName] = walk(root, node => classes(node).includes('bt-tile-name'))
  assert.equal(tileName.props.className, 'bt-tile-name')
  assert.deepEqual(tileName.props.children, ['Writer'])
  assert.deepEqual(walk(root, node => classes(node).includes('bt-row-title')), [])
  const [tile] = walk(root, node => classes(node).includes('bt-tile'))
  assert.equal(tile.props['aria-label'], 'Writer, Research, Main Bot')
  assert.doesNotMatch(SHELL_CSS, /\.bt-tile-name\{[^}]*display:flex/)
  assert.match(SHELL_CSS, /\.bt-tile-name-cli\{[^}]*display:flex/)
})

test('a short role tag can use its intrinsic width in browsers that support calc-size', () => {
  const root = botRow({ id: 'coder', name: 'Coder', createdAt: 1, engine: 'local-claude-code', role: 'QA' })
  const [tag] = roleTagsOf(root)
  assert.equal(textOf(tag), 'QA')
  assert.match(SHELL_CSS, /\.bt-row-name \.bt-row-role\{min-width:calc-size\(max-content,min\(size,40px\)\)\}/)
})

test('the CLI role shrinks to a readable width even without calc-size', () => {
  assert.match(SHELL_CSS, /\n\.bt-row-name \.bt-row-role\{flex:0 1000 auto;min-width:40px\}\s*@supports\s*\(min-width:calc-size\(max-content,min\(size,40px\)\)\)\s*\{\s*\.bt-row-name \.bt-row-role\{min-width:calc-size\(max-content,min\(size,40px\)\)\}\s*\}/)
  assert.match(SHELL_CSS, /\.bt-tag\{[^}]*flex:none;box-sizing:border-box;max-width:96px/)
})

// Checks the rendered root text and the stylesheet rules, not a computed layout.
test('a long role keeps its full text on hover and the stylesheet caps it before the name', () => {
  // 24 chars, the longest role the host stores (ROLE_MAX).
  const role = 'Quarterly audit reviewer'
  const root = botRow({ id: 'coder', name: 'Coder', createdAt: 1, engine: 'local-claude-code', role })
  const [tag] = roleTagsOf(root)
  assert.equal(tag.props.title, role)
  assert.match(SHELL_CSS, /\.bt-tag\{[^}]*max-width:96px[^}]*text-overflow:ellipsis/)
  // The role's shrink factor dwarfs the name's, so the name only truncates once the role
  // is down to its readable stub.
  assert.match(SHELL_CSS, /\.bt-row-name \.bt-row-role\{[^}]*flex:0 1000 auto[^}]*min-width:40px/)
  // A long name still has its own ellipsis to fall back on.
  assert.match(SHELL_CSS, /\.bt-row-title\{[^}]*min-width:0[^}]*text-overflow:ellipsis/)
})

test('custom ACP and named-profile AgentBadges expose engineName as hover title without duplicating aria-label', () => {
  const customRow = botRow({
    id: 'acp', name: 'Builder', createdAt: 1, role: 'CI',
    engine: 'local-acp-agent-abc123', engineName: 'Build Reviewer',
  })
  const [customBadge] = badgesOf(customRow)
  const customSvg = customBadge.type(customBadge.props)
  assert.equal(customSvg.props['aria-hidden'], true)
  const customTitles = walk(customSvg, node => node.type === 'title')
  assert.deepEqual(customTitles.map(textOf), ['Build Reviewer'])

  const namelessRow = botRow({
    id: 'acp2', name: 'Builder', createdAt: 1,
    engine: 'local-acp-agent-abc123',
  })
  const [namelessBadge] = badgesOf(namelessRow)
  const namelessSvg = namelessBadge.type(namelessBadge.props)
  assert.deepEqual(walk(namelessSvg, node => node.type === 'title'), [])

  const profileTile = botRow({
    id: 'pro', name: 'Coder', createdAt: 1,
    engine: 'local-claude-code@work', engineName: 'Work Claude',
  }, { mainBotId: 'pro' })
  const [profileBadge] = badgesOf(profileTile)
  const profileEl = profileBadge.type(profileBadge.props)
  const profileTitle = profileEl.type === 'img'
    ? profileEl.props.title
    : walk(profileEl, node => node.type === 'title').map(textOf)[0]
  assert.equal(profileTitle, 'Work Claude')
})
