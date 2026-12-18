import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Bot, Room } from '../connection.ts'
import { botsInSection, drawerSections } from './sections.ts'

type Entry =
  | { kind: 'bot'; item: Bot }
  | { kind: 'room'; item: Room }
  | { kind: 'agent'; item: { id: string; name?: string; sessions: string[]; sectionId?: string } }

const bot = (id: string, extra: Partial<Bot> = {}): Entry => ({ kind: 'bot', item: { id, name: id, ...extra } })
const room = (id: string, members: string[], extra: Partial<Room> = {}): Entry => ({ kind: 'room', item: { id, name: id, members, ...extra } })
const ids = (entries: { item: { id: string } }[]) => entries.map(entry => entry.item.id)

test('drawer sections follow state.sections order; unknown or missing ids are ungrouped on top', () => {
  const entries = [
    bot('u1', { lastAt: 90 }),
    bot('a1', { sectionId: 'a', lastAt: 10 }),
    bot('ghost', { sectionId: 'missing', lastAt: 80 }),
    room('b1', ['u1'], { sectionId: 'b', lastAt: 30 }),
    bot('a2', { sectionId: 'a', lastAt: 20 }),
    bot('u2', { lastAt: 70 }),
  ]
  const sections = drawerSections(entries, [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }])
  assert.deepEqual(sections.map(group => group.key), ['ungrouped', 'section-a', 'section-b'])
  assert.equal(sections[0].section, null)
  assert.deepEqual(ids(sections[0].entries), ['u1', 'ghost', 'u2'])
  assert.deepEqual(ids(sections[1].entries), ['a1', 'a2'])
  assert.deepEqual(ids(sections[2].entries), ['b1'])
  // Order inside a group is the order the caller passed (orderConversations already ran).
  assert.equal(sections[1].section?.name, 'Alpha')
  assert.equal(sections[1].collapsed, false)
  assert.deepEqual(sections[1].data, sections[1].entries)
})

test('a collapsed group keeps its count but hands the list no renderable rows', () => {
  const entries = [bot('a1', { sectionId: 'a', lastAt: 10 }), bot('u1', { lastAt: 5 })]
  const sections = drawerSections(entries, [{ id: 'a', name: 'Alpha', collapsed: true, color: 'blue' }])
  assert.deepEqual(ids(sections[0].entries), ['u1'])
  assert.equal(sections[1].collapsed, true)
  assert.equal(sections[1].entries.length, 1)
  assert.deepEqual(sections[1].data, [])
  assert.equal(sections[1].section?.color, 'blue')
})

test('empty sections stay visible normally but are dropped while searching', () => {
  const entries = [bot('u1'), bot('a1', { sectionId: 'a' })]
  const sections = [{ id: 'a', name: 'Alpha' }, { id: 'empty', name: 'Empty' }]
  assert.deepEqual(drawerSections(entries, sections).map(group => group.key), ['ungrouped', 'section-a', 'section-empty'])
  assert.deepEqual(drawerSections(entries, sections, true).map(group => group.key), ['ungrouped', 'section-a'])
  assert.deepEqual(drawerSections([], sections), [])
})

test('a search shows the matches inside a folded group', () => {
  const entries = [bot('a1', { sectionId: 'a' }), bot('u1')]
  const sections = [{ id: 'a', name: 'Alpha', collapsed: true }]
  assert.deepEqual(drawerSections(entries, sections)[1].data, [])
  const searched = drawerSections(entries, sections, true)
  assert.equal(searched[1].collapsed, false)
  assert.deepEqual(ids(searched[1].data), ['a1'])
})

test('no sections is the plain flat list, and sections with no entries add nothing', () => {
  const entries = [bot('u1'), bot('u2')]
  const flat = drawerSections(entries, undefined)
  assert.equal(flat.length, 1)
  assert.equal(flat[0].section, null)
  assert.deepEqual(ids(flat[0].entries), ['u1', 'u2'])
  assert.equal(drawerSections([], [{ id: 'unused' }]).length, 0)
})

test('botsInSection dedupes bot rows and group members in first-seen order', () => {
  const bots: Bot[] = [
    { id: 'b1', name: 'One' },
    { id: 'b2', name: 'Two' },
    { id: 'b3', name: 'Three' },
    { id: 'b4', name: 'Four' },
  ]
  const entries: Entry[] = [
    bot('b1'),
    room('r1', ['b2', 'b3', 'missing', 'b1']),
    bot('b2'),
    room('r2', ['b4']),
  ]
  assert.deepEqual(botsInSection(entries, bots).map(item => item.id), ['b1', 'b2', 'b3', 'b4'])
  assert.deepEqual(botsInSection([], bots), [])
})
