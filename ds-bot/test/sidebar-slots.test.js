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
import { cleanSlotOrder, dropPointAt, dropSlotKeys, mixSidebar, parseSlotKey, sectionOrderFromSlots, slotKey } from '../src/shared/sidebar-slots.js'
import { orderedTeamEntries } from '../src/client/sidebar-order.js'
import { EMPTY_ROSTER, indexRoster } from '../src/client/sources.js'
import { visibleSidebarTargets } from '../src/client/shortcuts-model.js'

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
// ---------------------------------------------------------------------------
// The drop itself: where a pointer lands, and what the column looks like after.

test('a row let go over the lower half of the row above it lands there', () => {
  // The old rule read the target's index after the dragged key had been taken out, so
  // these two adjacent drops came back unchanged and wrote the same table again.
  assert.deepEqual(dropSlotKeys(['section:A', 'section:B'], 'section:A', 'section:B', 'after'), ['section:B', 'section:A'])
  assert.deepEqual(dropSlotKeys(['bot:1', 'bot:2'], 'bot:1', 'bot:2', 'after'), ['bot:2', 'bot:1'])
  // Dropped above the row it started on, and below the last one.
  assert.deepEqual(dropSlotKeys(['bot:1', 'bot:2'], 'bot:2', 'bot:1', 'before'), ['bot:2', 'bot:1'])
  assert.deepEqual(dropSlotKeys(['bot:1', 'bot:2'], 'bot:1', null, 'after'), ['bot:2', 'bot:1'])
  // A drop that names the place the row already has leaves the table alone.
  assert.deepEqual(dropSlotKeys(['bot:1', 'bot:2'], 'bot:2', 'bot:1', 'after'), ['bot:1', 'bot:2'])
  assert.deepEqual(dropSlotKeys(['bot:1', 'bot:2'], 'bot:2', null, 'after'), ['bot:1', 'bot:2'])
})

test('a row dragged down lands after its target whichever half of it the pointer is on', () => {
  // A section frame is tall, so a pointer let go on its upper half reads as "before".
  // For a row that is already above that frame, "before" is where it stood: the drop
  // came back unchanged and no order was written.
  assert.deepEqual(dropSlotKeys(['section:A', 'section:B', 'section:C'], 'section:A', 'section:B', 'before'), ['section:B', 'section:A', 'section:C'])
  assert.deepEqual(dropSlotKeys(['bot:1', 'bot:2', 'bot:3'], 'bot:1', 'bot:3', 'before'), ['bot:2', 'bot:3', 'bot:1'])
  // Upward drops still follow the pointer, lower half included.
  assert.deepEqual(dropSlotKeys(['section:A', 'section:B', 'section:C'], 'section:C', 'section:A', 'after'), ['section:A', 'section:C', 'section:B'])
  assert.deepEqual(dropSlotKeys(['section:A', 'section:B', 'section:C'], 'section:C', 'section:B', 'before'), ['section:A', 'section:C', 'section:B'])
})

test('a row let go on itself keeps its place', () => {
  // Nothing about the column changed, so nothing is written. Reading the target's index
  // after the row was taken out is what used to send a row let go on itself to the end.
  assert.deepEqual(dropSlotKeys(['bot:1', 'bot:2', 'bot:3'], 'bot:1', 'bot:1', 'before'), ['bot:1', 'bot:2', 'bot:3'])
  assert.deepEqual(dropSlotKeys(['bot:1', 'bot:2', 'bot:3'], 'bot:2', 'bot:2', 'before'), ['bot:1', 'bot:2', 'bot:3'])
  assert.deepEqual(dropSlotKeys(['section:A', 'section:B', 'section:C'], 'section:B', 'section:B', 'after'), ['section:A', 'section:B', 'section:C'])
  // The Main Bot tile is a row like any other here.
  assert.deepEqual(dropSlotKeys(['bot:chief', 'bot:1'], 'bot:chief', 'bot:chief', 'before', 'bot:chief'), ['bot:chief', 'bot:1'])
})

test('the Main Bot tile keeps the top of the column', () => {
  // The tile is drawn above the list, so the pointer on it names the first row and
  // nothing ever stands above it.
  assert.deepEqual(dropSlotKeys(['bot:a', 'bot:b'], 'bot:b', 'bot:chief', 'before', 'bot:chief'), ['bot:b', 'bot:a'])
  assert.deepEqual(dropSlotKeys(['bot:a', 'bot:b'], 'bot:a', 'bot:chief', 'after', 'bot:chief'), ['bot:a', 'bot:b'])
  assert.deepEqual(dropSlotKeys(['bot:a', 'bot:b'], 'bot:b', 'bot:chief', 'after', 'bot:chief'), ['bot:b', 'bot:a'])
})

test('a pointer splits each row at its middle, and past the last row is the end', () => {
  const rows = [{ top: 100, bottom: 130 }, { top: 130, bottom: 160 }, { top: 160, bottom: 190 }]
  // Above every row, and in the gap between two of them.
  assert.deepEqual(dropPointAt(rows, 90), { index: 0, side: 'before' })
  // The halves of one row: this is the pair the old rule collapsed into a no-op.
  assert.deepEqual(dropPointAt(rows, 140), { index: 1, side: 'before' })
  assert.deepEqual(dropPointAt(rows, 150), { index: 1, side: 'after' })
  // Past the last row's middle but still on it, then past the whole column.
  assert.deepEqual(dropPointAt(rows, 180), { index: 2, side: 'after' })
  assert.deepEqual(dropPointAt(rows, 200), { index: 3, side: 'after' })
  assert.deepEqual(dropPointAt([], 200), { index: 0, side: 'after' })
  // Reading a pointer on the lower half of row 2, then dropping there.
  const point = dropPointAt(rows, 150)
  assert.deepEqual(dropSlotKeys(['bot:1', 'bot:2', 'bot:3'], 'bot:1', ['bot:1', 'bot:2', 'bot:3'][point.index], point.side), ['bot:2', 'bot:1', 'bot:3'])
})

test('dragging a section to the front reorders the section list with it', async (t) => {
  const { call, stop } = start(baseTeam())
  t.after(stop)
  const a = (await call('section-save', { name: 'A' })).value
  const b = (await call('section-save', { name: 'B' })).value
  const c = (await call('section-save', { name: 'C' })).value
  const keys = [`section:${c.id}`, `section:${a.id}`, `section:${b.id}`]
  const moved = await call('sidebar-order', { keys })
  assert.equal(moved.ok, true)
  const state = (await call('state', {})).value
  // One order, two readers: the column and the section list agree.
  assert.deepEqual(state.sections.map(sec => sec.id), [c.id, a.id, b.id])
  assert.deepEqual(state.sidebarSlots, keys)
  // The section's own menu now moves A below B, which it could not do while the
  // section list still read the old order.
  const after = await call('section-order', { ids: [c.id, b.id, a.id] })
  assert.equal(after.ok, true)
  assert.deepEqual(after.value.sections.map(sec => sec.id), [c.id, b.id, a.id])
  assert.deepEqual(after.value.sidebarSlots, [`section:${c.id}`, `section:${b.id}`, `section:${a.id}`])
})

test('a section the column does not name keeps its place', () => {
  const sections = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
  assert.deepEqual(sectionOrderFromSlots(sections, ['section:c', 'section:a']).map(sec => sec.id), ['c', 'a', 'b'])
  // A table naming nothing at all leaves the section list alone.
  assert.deepEqual(sectionOrderFromSlots(sections, []).map(sec => sec.id), ['a', 'b', 'c'])
})

test('a saved column stops pinned rows floating up, and clearing it brings them back', async (t) => {
  const { call, stop } = start(baseTeam())
  t.after(stop)
  assert.equal((await call('set-flags', { id: 'writer', pinned: true })).ok, true)
  const saved = await call('sidebar-order', { keys: ['bot:editor', 'bot:writer', 'room:r1'] })
  assert.equal(saved.ok, true)
  const column = async () => {
    const roster = { ...(await call('state', {})).value, ready: true }
    const order = orderedTeamEntries(roster, () => 0)
    return mixSidebar(order, roster.sections ?? [], roster.sidebarSlots ?? []).map(node => node.id)
  }
  // Pinned used to float Writer to the top no matter where the user put it.
  assert.deepEqual(await column(), ['editor', 'writer', 'r1'])
  // The way back clears the table, and pinning decides the order again.
  assert.equal((await call('sidebar-order', { keys: [] })).ok, true)
  const cleared = (await call('state', {})).value
  assert.deepEqual(cleared.sidebarSlots, [])
  const back = await column()
  assert.equal(back[0], 'writer')
})

test('deleting a group leaves its rows where the group stood', async (t) => {
  const { call, stop } = start(baseTeam())
  t.after(stop)
  const { id } = (await call('section-save', { name: 'A', items: ['writer'] })).value
  await call('sidebar-order', { keys: ['bot:editor', `section:${id}`, 'room:r1'] })
  await call('section-delete', { id })
  const state = (await call('state', {})).value
  // Not at the end of the column: the member takes the place the group had.
  assert.deepEqual(state.sidebarSlots, ['bot:editor', 'bot:writer', 'room:r1'])
  assert.equal(state.bots.find(bot => bot.id === 'writer').sectionId, undefined)
})

test('a row let go outside its group leaves it in one write', async (t) => {
  const { call, stop } = start(baseTeam())
  t.after(stop)
  const { id } = (await call('section-save', { name: 'A', items: ['writer'] })).value
  await call('sidebar-order', { keys: [`section:${id}`, 'room:r1'] })
  const moved = await call('sidebar-order', { keys: [`section:${id}`, 'bot:writer', 'room:r1'], id: 'writer', sectionId: null })
  assert.equal(moved.ok, true)
  // One call carries both halves: the row is out of the group and in its new place,
  // so it is never drawn inside the group first.
  assert.deepEqual(moved.value.sidebarSlots, [`section:${id}`, 'bot:writer', 'room:r1'])
  assert.equal(moved.value.bots.find(bot => bot.id === 'writer').sectionId, undefined)
})

test('the number shortcuts follow the mixed column', () => {
  const chief = { id: 'chief', name: 'Chief' }
  const writer = { id: 'writer', name: 'Writer', sectionId: 'sec-1' }
  const editor = { id: 'editor', name: 'Editor' }
  const room = { id: 'r1', name: 'Video Room', members: ['writer'] }
  const roster = {
    mainBotId: 'chief', mainBotIds: ['chief'],
    bots: [chief, writer, editor], rooms: [room], agents: [],
    sections: [{ id: 'sec-1', name: '短片', collapsed: false }],
    byId: { chief, writer, editor }, roomsById: { r1: room }, agentsById: {},
    sidebarSlots: ['section:sec-1', 'bot:editor'],
  }
  // The group takes its turn in the column, so its row is the second shortcut rather
  // than the last one.
  assert.deepEqual(visibleSidebarTargets(roster, {}, null).map(target => target.id), ['chief', 'writer', 'editor', 'r1'])
  // A collapsed group keeps its rows out of the shortcuts, as it did before.
  assert.deepEqual(
    visibleSidebarTargets({ ...roster, sections: [{ id: 'sec-1', name: '短片', collapsed: true }] }, {}, null).map(target => target.id),
    ['chief', 'editor', 'r1'],
  )
})

test('the saved column survives an unrelated refresh', () => {
  assert.deepEqual(EMPTY_ROSTER.sidebarSlots, [])
  const base = { ...EMPTY_ROSTER, bots: [] }
  const first = indexRoster({ ...base, sidebarSlots: ['bot:editor'] })
  const next = indexRoster({ ...base, sidebarSlots: ['bot:editor'] }, first)
  // Same table, same array: the sidebar is not asked to draw again.
  assert.equal(next.sidebarSlots, first.sidebarSlots)
  // A table that really changed is a new array.
  const changed = indexRoster({ ...base, sidebarSlots: ['bot:writer'] }, first)
  assert.notEqual(changed.sidebarSlots, first.sidebarSlots)
})

test('the way back to automatic order shows only while a column order is saved', () => {
  const chief = { id: 'chief', name: 'Chief', createdAt: 1 }
  const editor = { id: 'editor', name: 'Editor', createdAt: 3 }
  const roster = {
    mainBotId: 'chief', mainBotIds: ['chief'],
    bots: [chief, editor], rooms: [], agents: [], sections: [],
    byId: { chief, editor }, roomsById: {}, agentsById: {},
    exchangeTurns: {}, ready: true,
  }
  const actions = {
    openSession: id => id, openAgent: id => id, openAgentSession: id => id, newAgentSession: id => id,
    setFlags() {}, saveSection() {}, reorderSlots() {}, reportError() {},
  }
  const resetButtons = (slots) => {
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
    const labels = []
    const walk = (node) => {
      if (Array.isArray(node)) { node.forEach(walk); return }
      if (!node || typeof node !== 'object') return
      if (typeof node.type === 'function' && node.type !== react.Fragment) { walk(node.type(node.props ?? {})); return }
      if (node.props?.['aria-label'] === 'Restore automatic order') labels.push(node.props['aria-label'])
      walk(node.props?.children)
    }
    walk(tree)
    return labels
  }
  // Nothing saved means nothing to restore, so the button is not there.
  assert.deepEqual(resetButtons([]), [])
  assert.deepEqual(resetButtons(['bot:editor']), ['Restore automatic order'])
})
