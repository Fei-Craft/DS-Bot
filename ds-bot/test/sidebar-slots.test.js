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
import { cleanSlotOrder, expandSectionSlot, mixSidebar, parseSlotKey, sectionOrderFromSlots, slotKey } from '../src/shared/sidebar-slots.js'
import { dropIndicatorBoundary, dropPointAt, dropSlotKeys } from '../src/client/sidebar-drop.js'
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
    const buttons = []
    const labels = []
    const walk = (node) => {
      if (Array.isArray(node)) { node.forEach(walk); return }
      if (!node || typeof node !== 'object') return
      if (typeof node.type === 'function' && node.type !== react.Fragment) { walk(node.type(node.props ?? {})); return }
      if (node.props?.['aria-label'] === 'Restore automatic order') buttons.push({ name: node.props['aria-label'], title: node.props.title })
      if (node.props?.className === 'bt-restore-label') labels.push([].concat(node.props.children).join(''))
      walk(node.props?.children)
    }
    walk(tree)
    return { buttons, labels }
  }
  // Nothing saved means nothing to restore, so the button is not there.
  assert.deepEqual(resetButtons([]), { buttons: [], labels: [] })
  const shown = resetButtons(['bot:editor'])
  // The icon alone said nothing about what it undoes, so the button carries its name
  // in the column as well as in its accessible name and its tooltip.
  assert.deepEqual(shown.buttons, [{ name: 'Restore automatic order', title: 'Restore automatic order' }])
  assert.deepEqual(shown.labels, ['Restore automatic order'])
})

test('the drop line sits on the boundary the row lands on, not on the half of the row', () => {
  const keys = ['section:A', 'section:B', 'section:C']
  // Dragged down, the row goes under its target on either half of it, and the line
  // says so instead of sitting where the pointer happened to be.
  assert.deepEqual(dropIndicatorBoundary(keys, 'section:A', 'section:B', 'before'), { key: 'section:B', side: 'after' })
  assert.deepEqual(dropIndicatorBoundary(keys, 'section:A', 'section:B', 'after'), { key: 'section:B', side: 'after' })
  // Dragged up, the pointer decides: above or below the target.
  assert.deepEqual(dropIndicatorBoundary(keys, 'section:C', 'section:A', 'before'), { key: 'section:A', side: 'before' })
  assert.deepEqual(dropIndicatorBoundary(keys, 'section:C', 'section:A', 'after'), { key: 'section:A', side: 'after' })
  assert.deepEqual(dropIndicatorBoundary(keys, 'section:C', 'section:B', 'before'), { key: 'section:A', side: 'after' })
  // Past the last row is the end of the column: the line goes under it.
  assert.deepEqual(dropIndicatorBoundary(keys, 'section:A', null, 'after'), { key: 'section:C', side: 'after' })
  // A gap between two groups: the row lands after the group below the gap, and the
  // line is drawn there. The drop itself is unchanged — it still lands after the
  // group the pointer was on, which is what the line now shows.
  assert.deepEqual(dropSlotKeys(['bot:1', 'section:B', 'section:C'], 'bot:1', 'section:C', 'before'), ['section:B', 'section:C', 'bot:1'])
  assert.deepEqual(dropIndicatorBoundary(['bot:1', 'section:B', 'section:C'], 'bot:1', 'section:C', 'before'), { key: 'section:C', side: 'after' })
})

test('a row let go on itself moves nowhere, so no line is drawn', () => {
  assert.equal(dropIndicatorBoundary(['bot:1', 'bot:2'], 'bot:1', 'bot:1', 'before'), null)
  // Above the first row there is a line only while the Main Bot tile stays above it.
  assert.deepEqual(dropIndicatorBoundary(['bot:1', 'bot:2'], 'bot:2', 'bot:1', 'before'), { key: 'bot:1', side: 'before' })
  // The Main Bot tile is the top of the column: a row dropped there lands first, and
  // the line goes under the tile, never above it.
  assert.deepEqual(dropIndicatorBoundary(['bot:1', 'bot:2'], 'bot:2', 'bot:chief', 'before', 'bot:chief'), { key: 'bot:chief', side: 'after' })
  assert.deepEqual(dropIndicatorBoundary(['bot:1', 'bot:2'], 'bot:1', 'bot:chief', 'after', 'bot:chief'), { key: 'bot:chief', side: 'after' })
})

test('every quadrant draws the line the drop will honour', () => {
  const keys = ['bot:1', 'bot:2', 'bot:3', 'bot:4']
  for (const key of keys) {
    for (const target of [...keys, null]) {
      for (const side of ['before', 'after']) {
        if (key === target) {
          assert.equal(dropIndicatorBoundary(keys, key, target, side), null)
          continue
        }
        const next = dropSlotKeys(keys, key, target, side)
        const at = next.indexOf(key)
        const line = dropIndicatorBoundary(keys, key, target, side)
        // The line names the row the dragged row ends up under: the one above it in
        // the column the drop leaves.
        assert.deepEqual(line, at > 0 ? { key: next[at - 1], side: 'after' } : { key: next[1], side: 'before' })
      }
    }
  }
})

test('a group opens up where it stood, and a member whose key was left behind moves with it', () => {
  // The row was dragged through the column before it joined the group, so its key is
  // still in the table away from the group. Dissolving the group must not leave that
  // second copy behind.
  assert.deepEqual(
    expandSectionSlot(['bot:editor', 'section:A', 'room:r1'], 'section:A', ['bot:writer', 'bot:editor']),
    ['bot:writer', 'bot:editor', 'room:r1'],
  )
  // A group the table does not name has no place to open: what is placed stays, the
  // rest is added at the end.
  assert.deepEqual(expandSectionSlot(['bot:editor'], 'section:A', ['bot:writer', 'bot:editor']), ['bot:editor', 'bot:writer'])
  // The members stand in the order they were handed over.
  assert.deepEqual(expandSectionSlot(['section:A', 'bot:x'], 'section:A', ['bot:b', 'bot:a']), ['bot:b', 'bot:a', 'bot:x'])
})

test('a group of Agents opens up in its creation order when their use time is not here', async (t) => {
  // An Agent's Sessions belong to the window, so the host has no last-used time for
  // one and falls back to its creation time. This test pins that disclosed fallback:
  // the window may draw the same two Agents the other way round.
  const { call, stop } = start({
    ...baseTeam(),
    agents: {
      busy: { id: 'busy', name: 'Busy', sessions: [], createdAt: 10, sectionId: 'sec-agents' },
      idle: { id: 'idle', name: 'Idle', sessions: [], createdAt: 20, sectionId: 'sec-agents' },
    },
    sections: [{ id: 'sec-agents', name: 'Agents', items: ['busy', 'idle'] }],
    sidebarSlots: ['bot:editor', 'section:sec-agents', 'room:r1'],
  })
  t.after(stop)
  await call('section-delete', { id: 'sec-agents' })
  const after = (await call('state', {})).value
  // Both Agents come out where the group stood, newest creation first, and both left
  // the group. No throw and no member dropped is the point of the test.
  assert.deepEqual(after.sidebarSlots, ['bot:editor', 'agent:idle', 'agent:busy', 'room:r1'])
  const agent = id => after.agents.find(entry => entry.id === id)
  assert.equal(agent('idle')?.sectionId ?? null, null)
  assert.equal(agent('busy')?.sectionId ?? null, null)
  assert.deepEqual(after.sections, [])
})

test('a group lets its rows go in the order the column drew them', async (t) => {
  const { call, stop } = start(baseTeam())
  t.after(stop)
  const { id } = (await call('section-save', { name: 'A', items: ['writer', 'editor'] })).value
  await call('set-flags', { id: 'writer', pinned: true })
  // Editor's key is still in the table, away from the group: it was dragged through
  // the column before it joined.
  await call('sidebar-order', { keys: [`section:${id}`, 'room:r1', 'bot:editor'] })
  const before = (await call('state', {})).value
  const drawnInside = orderedTeamEntries({ ...before, ready: true }, () => 0)
    .filter(entry => entry.item.sectionId === id)
    .map(entry => slotKey(entry.kind, entry.item.id))
  assert.deepEqual(drawnInside, ['bot:writer', 'bot:editor'])
  await call('section-delete', { id })
  const after = (await call('state', {})).value
  // The rows stand where the group stood, in the order it drew them: pinned Writer
  // first, Editor second — not the order the objects were created in, and not the
  // place Editor's old key still names further down the column.
  assert.deepEqual(after.sidebarSlots, ['bot:writer', 'bot:editor', 'room:r1'])
  assert.deepEqual(after.sections, [])
})

test('the rail draws the same rows and takes no drop', () => {
  const chief = { id: 'chief', name: 'Chief', createdAt: 1 }
  const writer = { id: 'writer', name: 'Writer', createdAt: 2, sectionId: 'sec-1' }
  const room = { id: 'r1', name: 'Room', createdAt: 4, members: ['chief'] }
  const roster = {
    mainBotId: 'chief', mainBotIds: ['chief'],
    bots: [chief, writer], rooms: [room], agents: [], sections: [{ id: 'sec-1', name: 'A' }],
    byId: { chief, writer, r1: room }, roomsById: { r1: room }, agentsById: {},
    exchangeTurns: {}, ready: true,
  }
  const actions = {
    openSession: id => id, openAgent: id => id, openAgentSession: id => id, newAgentSession: id => id,
    setFlags() {}, saveSection() {}, reorderSlots() {}, reportError() {},
    openSectionMenu() {}, toggleSection() {}, beginSectionRename() {}, endSectionRename() {}, deleteSection() {},
  }
  const render = (open, slots) => TeamSidebar({
    wide: open,
    // The column is open while the chat still fits beside it, and folds to the rail
    // when it does not; the frame decides which, not the caller.
    useFrame: pick => pick({ viewport: open ? 1200 : 600, sidebarWidth: 280, collapsedWidth: 0 }),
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
  const hostNodes = (tree) => {
    const out = []
    const walk = (node) => {
      if (Array.isArray(node)) { node.forEach(walk); return }
      if (!node || typeof node !== 'object') return
      if (typeof node.type === 'function' && node.type !== react.Fragment) { walk(node.type(node.props ?? {})); return }
      out.push(node)
      walk(node.props?.children)
    }
    walk(tree)
    return out
  }
  const dragHandlers = tree => ['onDragStart', 'onDragOver', 'onDrop', 'onDragEnd']
    .filter(name => hostNodes(tree).some(node => typeof node.props?.[name] === 'function'))
  const draggables = tree => hostNodes(tree).filter(node => node.props?.draggable === true).length
  const rows = tree => [...new Set(hostNodes(tree).map(node => node.props?.['data-bot-id'] ?? node.props?.['data-room-id']).filter(id => id !== undefined))].sort()
  const groups = tree => hostNodes(tree).filter(node => node.props?.['data-sec-id'] !== undefined).length
  const slots = ['section:sec-1', 'bot:writer', 'room:r1']

  const wide = hostNodes(render(true, slots)).find(node => node.props?.className === 'bt-list')
  assert.equal(typeof wide.props.onDragOver, 'function')
  assert.equal(typeof wide.props.onDrop, 'function')
  assert.deepEqual(dragHandlers(render(true, slots)), ['onDragStart', 'onDragOver', 'onDrop', 'onDragEnd'])

  // The rail draws one tile per row and has no column order to change. Nothing there
  // starts a drag or takes a drop, so a drag on the rail writes no order at all.
  const rail = hostNodes(render(false, slots)).find(node => node.props?.className === 'bt-list')
  assert.equal(rail.props.onDragOver, undefined)
  assert.equal(rail.props.onDrop, undefined)
  assert.equal(draggables(render(false, slots)), 0)
  assert.deepEqual(dragHandlers(render(false, slots)), [])
  // The rail is the same column folded, not a different one: same rows, same group.
  assert.deepEqual(rows(render(false, slots)), ['chief', 'r1', 'writer'])
  assert.deepEqual(rows(render(true, slots)), ['chief', 'r1', 'writer'])
  assert.equal(groups(render(false, slots)), 1)
})

test('a top-level drag leaves every bucket order alone', async (t) => {
  const { call, stop } = start(baseTeam())
  t.after(stop)
  const sec = (await call('section-save', { name: 'A', items: ['writer', 'editor'] })).value
  await call('set-flags', { id: 'writer', pinned: true })
  await call('set-flags', { id: 'editor', pinned: true })
  // 桶内顺序排一次：editor 在前，writer 在后。
  assert.equal((await call('pin-order', { ids: ['editor', 'writer'], sectionId: sec.id })).ok, true)
  const read = async () => {
    const state = (await call('state', {})).value
    return {
      bucket: state.bots.filter(bot => bot.sectionId === sec.id && bot.pinned === true)
        .sort((a, b) => a.pinOrder - b.pinOrder).map(bot => bot.id),
      pins: state.bots.filter(bot => bot.pinned === true).map(bot => [bot.id, bot.pinOrder]),
    }
  }
  const before = await read()
  assert.deepEqual(before.bucket, ['editor', 'writer'])
  // 顶层把分组拖到最前：只写 sidebarSlots，桶内顺序一个都不许动。
  const moved = await call('sidebar-order', { keys: [`section:${sec.id}`, 'room:r1'] })
  assert.equal(moved.ok, true)
  assert.deepEqual(await read(), before)
  const state = (await call('state', {})).value
  assert.deepEqual(state.sidebarSlots, [`section:${sec.id}`, 'room:r1'])
})

test('a drag inside a bucket leaves the top-level column alone, and re-writing that column is a no-op', async (t) => {
  const { call, stop } = start(baseTeam())
  t.after(stop)
  const sec = (await call('section-save', { name: 'A', items: ['writer', 'editor'] })).value
  await call('set-flags', { id: 'writer', pinned: true })
  await call('set-flags', { id: 'editor', pinned: true })
  await call('pin-order', { ids: ['editor', 'writer'], sectionId: sec.id })
  const keys = ['room:r1', `section:${sec.id}`]
  assert.equal((await call('sidebar-order', { keys })).ok, true)
  const readSlots = async () => (await call('state', {})).value.sidebarSlots
  const before = await readSlots()
  assert.deepEqual(before, keys)
  // 桶内把 writer 拖到 editor 前面：只写 pinOrder，顶层位置一个都不许动。
  const moved = await call('pin-order', { moveId: 'writer', targetId: 'editor', position: 'before', sectionId: sec.id })
  assert.equal(moved.ok, true)
  assert.deepEqual(await readSlots(), before)
  const state = (await call('state', {})).value
  assert.equal(state.bots.find(bot => bot.id === 'writer').pinOrder, 0)
  assert.equal(state.bots.find(bot => bot.id === 'editor').pinOrder, 1)
  // 幂等：桶内被 pinOrder 重排过之后，再写一次同一条顶层序列不改任何东西。
  assert.equal((await call('sidebar-order', { keys: before })).ok, true)
  assert.deepEqual(await readSlots(), before)
  const again = (await call('state', {})).value
  assert.equal(again.bots.find(bot => bot.id === 'writer').pinOrder, 0)
  assert.equal(again.bots.find(bot => bot.id === 'editor').pinOrder, 1)
})
