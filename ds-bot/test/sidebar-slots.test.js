import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { cleanSlotOrder, mixSidebar, parseSlotKey, slotKey } from '../src/shared/sidebar-slots.js'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { outputFiles } = await build({
  stdin: {
    contents: "export { TeamSidebar } from './src/client/sidebar.js'",
    resolveDir: PLUGIN,
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const react = {
  createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
  useContext: ctx => ctx.value,
  useCallback: fn => fn,
  useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
  Fragment: Symbol('Fragment'),
  useEffect() {},
  useLayoutEffect() {},
  useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
  useMemo: make => make(),
  useRef: current => ({ current }),
  useId: () => 'id',
}
const mod = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module: mod,
  exports: mod.exports,
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : {}),
  window: { innerWidth: 1280, innerHeight: 800, addEventListener() {}, removeEventListener() {} },
  document: { body: {}, documentElement: { hasAttribute: () => false }, addEventListener() {}, removeEventListener() {} },
})
const { TeamSidebar } = mod.exports

function start(saved) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-slots-'))
  if (saved !== undefined) writeFileSync(join(home, 'state.json'), JSON.stringify(saved))
  const ctx = fakeContext()
  let sessions = 0
  Object.assign(ctx, {
    workspaceRegistry: {
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++sessions}` }),
      resolveAgent: async sessionId => ({ agent: { id: sessionId, session: { id: sessionId }, followup() {} } }),
      selectModel: async () => {},
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  createRuntime(ctx, { home })
  const call = async (endpoint, payload) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
    return response.json()
  }
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { call, stop, home }
}

const baseTeam = () => ({
  version: 1,
  mainBotIds: ['chief'],
  bots: {
    chief: { id: 'chief', sessionId: 'chief', name: 'Chief', role: 'Lead', instructions: '', createdAt: 1 },
    writer: { id: 'writer', sessionId: 'writer', name: 'Writer', role: 'Copy', instructions: '', createdAt: 2 },
    editor: { id: 'editor', sessionId: 'editor', name: 'Editor', role: 'Video', instructions: '', createdAt: 3 },
  },
  rooms: {
    r1: { id: 'r1', sessionId: 'r1', name: 'Video Room', named: true, members: ['chief', 'writer', 'editor'], admin: 'chief', mode: 'admin', notice: '', createdAt: 4 },
  },
})

const entries = [
  { kind: 'bot', item: { id: 'editor' } },
  { kind: 'room', item: { id: 'r1' } },
  { kind: 'bot', item: { id: 'writer', sectionId: 'sec-1' } },
]
const sections = [{ id: 'sec-1' }, { id: 'sec-2' }]

test('slot keys name the four things the column holds, and nothing else', () => {
  assert.equal(slotKey('bot', 'writer'), 'bot:writer')
  assert.deepEqual(parseSlotKey('section:sec-1'), { kind: 'section', id: 'sec-1' })
  assert.deepEqual(parseSlotKey('agent:a b'), { kind: 'agent', id: 'a b' })
  assert.equal(parseSlotKey('bot:'), undefined)
  assert.equal(parseSlotKey(':writer'), undefined)
  assert.equal(parseSlotKey('node:writer'), undefined)
  assert.equal(parseSlotKey(7), undefined)
  // A stored table keeps only the keys we write, first occurrence wins.
  assert.deepEqual(cleanSlotOrder(['bot:a', 'bot:a', 'x', 'bot:', 'section:s', 5]), ['bot:a', 'section:s'])
  assert.deepEqual(cleanSlotOrder(undefined), [])
  assert.deepEqual(cleanSlotOrder({ 0: 'bot:a' }), [])
})

test('without a saved table the column is what the sidebar drew before it', () => {
  assert.deepEqual(
    mixSidebar(entries, sections, []).map(node => node.id),
    ['editor', 'r1', 'sec-1', 'sec-2'],
  )
})

test('a section can stand above an ungrouped row, and rows inside a section are not top-level', () => {
  const mixed = mixSidebar(entries, sections, ['section:sec-1', 'bot:editor', 'section:sec-2', 'room:r1', 'bot:writer'])
  assert.deepEqual(mixed.map(node => node.id), ['sec-1', 'editor', 'sec-2', 'r1'])
  assert.deepEqual(mixed.map(node => node.type), ['section', 'entry', 'section', 'entry'])
  // A key naming a row that is now inside a section draws nothing, and a key naming
  // a deleted Bot is dropped; what the table leaves out falls back after it.
  const stale = mixSidebar(entries, sections, ['bot:writer', 'bot:gone', 'section:sec-2'])
  assert.deepEqual(stale.map(node => node.id), ['sec-2', 'editor', 'r1', 'sec-1'])
})

test('the saved order is stored in state, validated on write, and read back after a reload', async (t) => {
  const first = start(baseTeam())
  const { id } = (await first.call('section-save', { name: '短视频', items: ['writer'] })).value
  // Ghost ids, duplicates and keys of an unknown kind are refused. A row that sits
  // inside a section keeps the place it will take when it leaves the group, which is
  // what lets a drop out of a section land where it was let go.
  const saved = await first.call('sidebar-order', { keys: [`section:${id}`, 'bot:writer', 'bot:gone', 'room:r1', 'bot:editor', 'bot:editor', 'nope:x'] })
  assert.equal(saved.ok, true)
  assert.deepEqual(saved.value.sidebarSlots, [`section:${id}`, 'bot:writer', 'room:r1', 'bot:editor'])
  assert.deepEqual((await first.call('state', {})).value.sidebarSlots, [`section:${id}`, 'bot:writer', 'room:r1', 'bot:editor'])

  const onDisk = JSON.parse(readFileSync(join(first.home, 'state.json'), 'utf8'))
  assert.deepEqual(onDisk.sidebarSlots, [`section:${id}`, 'bot:writer', 'room:r1', 'bot:editor'])
  await first.stop()

  const second = start(onDisk)
  t.after(second.stop)
  const reread = (await second.call('state', {})).value
  assert.deepEqual(reread.sidebarSlots, [`section:${id}`, 'bot:writer', 'room:r1', 'bot:editor'])
})

test('a damaged saved table loads as the old order instead of an error', async (t) => {
  const { call, stop } = start({ ...baseTeam(), sidebarSlots: ['bot:editor', 'bot:editor', 'junk'] })
  t.after(stop)
  assert.deepEqual((await call('state', {})).value.sidebarSlots, ['bot:editor'])
})

test('reordering sections carries their slots with them', async (t) => {
  const { call, stop } = start(baseTeam())
  t.after(stop)
  const a = (await call('section-save', { name: 'A' })).value
  const b = (await call('section-save', { name: 'B' })).value
  await call('sidebar-order', { keys: [`section:${a.id}`, 'bot:editor', `section:${b.id}`] })
  const reordered = await call('section-order', { ids: [b.id, a.id] })
  assert.equal(reordered.ok, true)
  // Each section keeps the place it had in the column: only the section slots are
  // re-filled, the rows around them stay where the user left them.
  assert.deepEqual(reordered.value.sidebarSlots, [`section:${b.id}`, 'bot:editor', `section:${a.id}`])
})

test('the wide sidebar draws the saved column, and the old one when nothing is saved', () => {
  const chief = { id: 'chief', name: 'Chief', createdAt: 1 }
  const writer = { id: 'writer', name: 'Writer', sectionId: 'sec-1', createdAt: 2 }
  const editor = { id: 'editor', name: 'Editor', createdAt: 3 }
  const room = { id: 'r1', name: 'Video Room', members: ['writer', 'editor'], createdAt: 4 }
  const roster = {
    mainBotId: 'chief',
    mainBotIds: ['chief'],
    bots: [chief, writer, editor],
    rooms: [room],
    sections: [{ id: 'sec-1', name: '短视频', collapsed: false }],
    byId: { chief, writer, editor },
    roomsById: { r1: room },
    agentsById: {},
    exchangeTurns: {},
    ready: true,
  }
  const actions = {
    openSession: id => id,
    openAgent: id => id,
    openAgentSession: id => id,
    newAgentSession: id => id,
    setFlags() {},
    saveSection() {},
    reorderSlots() {},
    reportError() {},
  }
  const draw = (slots) => {
    const tree = TeamSidebar({
      wide: true,
      actions,
      useRoster: pick => pick({ ...roster, sidebarSlots: slots }),
      useUi: pick => pick({ unread: {} }),
      useRegistry: pick => pick({}),
      useSessions: pick => pick({ ids: [], byId: {} }),
      useSessionStatus: pick => pick(new Map()),
      useSessionRetainInfo: (_id, pick) => pick({}),
      useActivity: pick => pick({}),
      useWork: pick => pick({}),
      useUpdate: () => ({}),
    })
    const seen = []
    const walk = (node, inSection = false) => {
      if (Array.isArray(node)) { node.forEach(child => walk(child, inSection)); return }
      if (!node || typeof node !== 'object') return
      if (typeof node.type === 'function' && node.type !== react.Fragment) {
        walk(node.type(node.props ?? {}), inSection)
        return
      }
      const section = node.props?.['data-sec-id']
      const bot = node.props?.['data-bot-id']
      // Only the top level of the column: a row inside a section is drawn by it.
      if (section !== undefined) seen.push(`section:${section}`)
      else if (bot !== undefined && !inSection) seen.push(`bot:${bot}`)
      walk(node.props?.children, inSection || section !== undefined)
    }
    walk(tree)
    return seen
  }
  // Nothing saved: the ungrouped rows first, the section last — the column as it was.
  assert.deepEqual(draw([]), ['bot:chief', 'bot:editor', 'section:sec-1'])
  // Saved: the section stands above the ungrouped Bot.
  assert.deepEqual(draw(['section:sec-1', 'bot:editor']), ['bot:chief', 'section:sec-1', 'bot:editor'])
  assert.deepEqual(draw(['bot:editor', 'section:sec-1']), ['bot:chief', 'bot:editor', 'section:sec-1'])
})