import { test } from 'node:test'
import assert from 'node:assert/strict'
import { groupTeamEntriesByType, orderedTeamEntries, sidebarEntryVisible } from '../src/client/sidebar-order.js'
import { visibleSidebarTargets } from '../src/client/shortcuts-model.js'
import { readSidebarListPref, writeSidebarListPref } from '../../app/ui/src/sidebar-list-pref.js'

const bot = (id, extra = {}) => ({ id, name: id, createdAt: 1, ...extra })
const room = (id, extra = {}) => ({ id, name: id, createdAt: 1, ...extra })
const entry = (kind, item) => ({ kind, item })

function roster(extra = {}) {
  const bots = [bot('chief'), bot('writer')]
  const rooms = [room('studio')]
  return {
    bots, rooms, agents: [], ready: true, exchangeTurns: {},
    byId: { chief: bots[0], writer: bots[1], studio: rooms[0] },
    mainBotId: 'chief',
    ...extra,
  }
}

test('the type projection splits Bots and rooms and keeps the rest in order', () => {
  const ordered = [entry('bot', bot('writer')), entry('agent', { id: 'agent-1', sessions: [] }), entry('room', room('studio'))]
  const { groups, other } = groupTeamEntriesByType(ordered)
  assert.deepEqual(groups.map(group => group.type), ['direct', 'room'])
  assert.deepEqual(groups[0].entries.map(e => e.item.id), ['writer'])
  assert.deepEqual(groups[1].entries.map(e => e.item.id), ['studio'])
  assert.deepEqual(other.map(e => e.item.id), ['agent-1'])
  assert.deepEqual(groups.map(group => group.collapsed), [false, false])
})

test('folds are read per type and never move an entry to the other group', () => {
  const ordered = [entry('bot', bot('writer')), entry('room', room('studio'))]
  const { groups } = groupTeamEntriesByType(ordered, { direct: true })
  assert.equal(groups[0].collapsed, true)
  assert.equal(groups[1].collapsed, false)
  assert.equal(groups[0].entries.length, 1, 'a folded group keeps its entries; the renderer hides them')
})

test('visibility: a hidden Bot only stays for Main, a fold or the open chat', () => {
  const list = roster({ bots: [bot('chief'), bot('writer', { hidden: true })], byId: {} })
  list.byId = { chief: list.bots[0], writer: list.bots[1] }
  assert.equal(sidebarEntryVisible(entry('bot', list.byId.writer), list, null), false)
  assert.equal(sidebarEntryVisible(entry('bot', list.byId.writer), list, 'writer'), true)
  assert.equal(sidebarEntryVisible(entry('bot', list.byId.chief), list, null), true, 'Main is always visible')
  assert.equal(sidebarEntryVisible(entry('agent', { id: 'agent-1' }), list, null), true)
  const shown = bot('writer')
  assert.equal(sidebarEntryVisible(entry('room', room('studio', { hidden: true })), list, 'studio'), true)
  assert.equal(sidebarEntryVisible(entry('room', room('studio', { hidden: true })), list, null), false)
  assert.equal(sidebarEntryVisible(entry('bot', shown), list, null), true)
})

test('keyboard targets follow the type view: Main, then direct chats, then groups', () => {
  const list = roster()
  const original = visibleSidebarTargets(list, {}, null, {})
  const typed = visibleSidebarTargets(list, {}, null, {}, { mode: 'type', folds: {} })
  assert.deepEqual(original.map(t => t.id), ['chief', 'writer', 'studio'])
  assert.deepEqual(typed.map(t => t.id), ['chief', 'writer', 'studio'])
})

test('a folded type group is skipped by the keyboard cursor', () => {
  const list = roster()
  const typed = visibleSidebarTargets(list, {}, null, {}, { mode: 'type', folds: { direct: true } })
  assert.deepEqual(typed.map(t => t.id), ['chief', 'studio'])
  const both = visibleSidebarTargets(list, {}, null, {}, { mode: 'type', folds: { direct: true, room: true } })
  assert.deepEqual(both.map(t => t.id), ['chief'], 'Main stays reachable with both groups folded')
})

test('agents stay reachable in the type view', () => {
  const agent = { id: 'agent-1', name: 'DSH Agent', sessions: ['s1'] }
  const list = roster({ agents: [agent], byId: { chief: bot('chief'), writer: bot('writer'), studio: room('studio'), 'agent-1': agent } })
  const typed = visibleSidebarTargets(list, {}, null, {}, { mode: 'type', folds: {} })
  assert.ok(typed.some(t => t.id === 'agent-1'))
})

test('the sidebar list preference survives a round trip and ignores junk', () => {
  const store = new Map()
  const storage = { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) }
  assert.deepEqual(readSidebarListPref(storage), { mode: 'original', folds: { direct: false, room: false } })
  writeSidebarListPref({ mode: 'type', folds: { direct: true } }, storage)
  assert.deepEqual(readSidebarListPref(storage), { mode: 'type', folds: { direct: true, room: false } })
  store.set('ds-bot.sidebar-list.v1', '{not json')
  assert.deepEqual(readSidebarListPref(storage), { mode: 'original', folds: { direct: false, room: false } })
  assert.deepEqual(readSidebarListPref({ getItem: () => { throw new Error('denied') } }), { mode: 'original', folds: { direct: false, room: false } })
  writeSidebarListPref({ mode: 'original' }, { setItem: () => { throw new Error('denied') } })
})

test('orderedTeamEntries keeps working with the type projection', () => {
  const list = roster()
  const ordered = orderedTeamEntries(list, () => 0)
  const { groups } = groupTeamEntriesByType(ordered)
  assert.deepEqual(groups[0].entries.map(e => e.item.id), ['writer'])
  assert.deepEqual(groups[1].entries.map(e => e.item.id), ['studio'])
})