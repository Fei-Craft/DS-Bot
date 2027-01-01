import assert from 'node:assert/strict'
import test from 'node:test'
import type { Room, TeamState } from '../connection.ts'
import { optimistic, withWrites } from './optimistic.ts'
import { groupSections, sectionCandidates, sectionIsCollapsed, sectionRequest, type SectionAction, type SectionEntry } from './sections.ts'

const team: TeamState = {
  revision: 1,
  mainBotIds: ['chief', 'deputy'],
  bots: [
    { id: 'deputy', name: 'Deputy', sectionId: 'design' },
    { id: 'chief', name: 'Chief', sectionId: 'design' },
    { id: 'draft', name: 'Design draft', sectionId: 'design', lastAt: 100 },
    { id: 'pinned-low', name: 'Review', sectionId: 'design', pinned: true, pinOrder: 2, lastAt: 200 },
    { id: 'pinned-high', name: 'Notes', sectionId: 'design', pinned: true, pinOrder: 1, lastAt: 5 },
    { id: 'hidden', name: 'Design hidden', sectionId: 'design', hidden: true },
    { id: 'orphan', name: 'Design notes', sectionId: 'missing', lastAt: 3 },
    { id: 'loose', name: 'Loose', lastAt: 4 },
  ],
  rooms: [
    { id: 'design-room', name: 'You, Writer', sectionId: 'design', lastAt: 200 },
    { id: 'group', name: 'Group', sectionId: 'launch' },
  ],
  agents: [{ id: 'agent', sectionId: 'launch', sessions: [], createdAt: 1 }],
  sections: [{ id: 'launch', name: 'Launch' }, { id: 'design', name: 'Design', collapsed: true }, { id: 'blank', name: 'Empty' }],
}
const ids = (entries: SectionEntry[]) => entries.map(({ item }) => item.id)
const roomTitle = (room: Room) => room.name.replace('You, ', '你, ')

test('sections keep host order, the primary Main Bot stays above the roster, and each bucket keeps pin/activity order', () => {
  const result = groupSections(team, '', roomTitle)
  assert.deepEqual(ids(result.mains), ['chief'])
  assert.deepEqual(ids(result.ungrouped), ['loose', 'orphan'])
  assert.deepEqual(result.sections.map(bucket => [bucket.section.id, ids(bucket.entries)]), [
    ['launch', ['agent', 'group']],
    ['design', ['pinned-high', 'pinned-low', 'design-room', 'draft', 'deputy']],
    ['blank', []],
  ])
  assert.equal(result.count, 10)
})

test('search filters across buckets, preserves matching main Bots, and opens collapsed matches without writing', () => {
  const result = groupSections(team, ' DESIGN ', roomTitle)
  assert.deepEqual(ids(result.ungrouped), ['orphan'])
  assert.deepEqual(result.sections.map(bucket => [bucket.section.id, ids(bucket.entries)]), [['design', ['draft']]])
  assert.equal(result.count, 2)
  assert.equal(sectionIsCollapsed(result.sections[0].section, 'design'), false)
  assert.equal(sectionIsCollapsed(result.sections[0].section, ' '), true)
  assert.equal(result.sections[0].section.collapsed, true)
  assert.deepEqual(ids(groupSections(team, 'chief', roomTitle).mains), ['chief'])
  assert.deepEqual(ids(groupSections(team, '你', roomTitle).sections[0].entries), ['design-room'])
  assert.deepEqual(ids(groupSections(team, 'dsh agent', roomTitle).sections[0].entries), ['agent'])
  assert.deepEqual(groupSections(team, 'no matches', roomTitle), { mains: [], ungrouped: [], sections: [], count: 0 })
})

test('empty teams, legacy primary id, and ungrouped agents work without sections', () => {
  assert.deepEqual(groupSections(null, '', roomTitle), { mains: [], ungrouped: [], sections: [], count: 0 })
  const result = groupSections({ ...team, mainBotIds: undefined, mainBotId: 'chief', sections: undefined }, '', roomTitle)
  assert.deepEqual(ids(result.mains), ['chief'])
  assert.equal(result.ungrouped[0].item.id, 'agent')
  assert.deepEqual(result.sections, [])
})

test('section edits build the existing host payloads and reject invalid targets or names', () => {
  const request = (action: SectionAction) => sectionRequest(team, action)
  assert.deepEqual(request({ type: 'save', name: '  Mobile  ', color: 'rose' }), { endpoint: 'section-save', payload: { name: 'Mobile', color: 'rose' } })
  assert.deepEqual(request({ type: 'save', id: 'design', name: 'Renamed', color: null }), { endpoint: 'section-save', payload: { id: 'design', name: 'Renamed', color: null } })
  assert.deepEqual(request({ type: 'fold', id: 'design', collapsed: false }), { endpoint: 'section-save', payload: { id: 'design', collapsed: false } })
  assert.deepEqual(request({ type: 'order', id: 'design', step: -1 }), { endpoint: 'section-order', payload: { ids: ['design', 'launch', 'blank'] } })
  assert.deepEqual(request({ type: 'order', id: 'design', step: 1 }), { endpoint: 'section-order', payload: { ids: ['launch', 'blank', 'design'] } })
  assert.deepEqual(request({ type: 'delete', id: 'design' }), { endpoint: 'section-delete', payload: { id: 'design' } })
  assert.equal(request({ type: 'order', id: 'launch', step: -1 }), null)
  assert.equal(request({ type: 'order', id: 'blank', step: 1 }), null)
  assert.equal(request({ type: 'delete', id: 'missing' }), null)
  assert.equal(request({ type: 'save', name: '   ', color: null }), null)
  assert.equal(request({ type: 'save', name: 'x'.repeat(33), color: null }), null)
})

test('moves and membership patches exclude the primary Main Bot, hidden entries and invalid destinations', () => {
  const candidates = ids(sectionCandidates(team))
  for (const id of ['chief', 'hidden', 'gone']) {
    assert.ok(!candidates.includes(id))
    assert.equal(sectionRequest(team, { type: 'move', id, sectionId: 'launch' }), null)
  }
  assert.deepEqual(sectionRequest(team, { type: 'move', id: 'agent', sectionId: 'design' }), { endpoint: 'set-flags', payload: { id: 'agent', sectionId: 'design' } })
  assert.deepEqual(sectionRequest(team, { type: 'move', id: 'group', sectionId: null }), { endpoint: 'set-flags', payload: { id: 'group', sectionId: null } })
  assert.equal(sectionRequest(team, { type: 'move', id: 'group', sectionId: 'missing' }), null)
  assert.equal(sectionRequest(team, { type: 'move', id: 'group', sectionId: 'launch' }), null)
  const changes = new Map([['chief', true], ['deputy', true], ['hidden', true], ['draft', false], ['group', true], ['loose', false]])
  assert.deepEqual(sectionRequest(team, { type: 'members', id: 'design', changes }), {
    endpoint: 'section-save', payload: { id: 'design', add: ['group'], remove: ['draft'] },
  })
  assert.equal(sectionRequest(team, { type: 'members', id: 'design', changes: new Map() }), null)
})

test('a deputy Main Bot appears in its saved section and can change membership', () => {
  const result = groupSections(team, 'deputy', roomTitle)
  assert.deepEqual(result.mains, [])
  assert.deepEqual(result.sections.map(bucket => [bucket.section.id, ids(bucket.entries)]), [['design', ['deputy']]])
  assert.ok(ids(sectionCandidates(team)).includes('deputy'))
  assert.deepEqual(sectionRequest(team, { type: 'move', id: 'deputy', sectionId: 'launch' }), {
    endpoint: 'set-flags', payload: { id: 'deputy', sectionId: 'launch' },
  })
  assert.deepEqual(sectionRequest(team, { type: 'members', id: 'design', changes: new Map([['deputy', false]]) }), {
    endpoint: 'section-save', payload: { id: 'design', add: [], remove: ['deputy'] },
  })
})

test('section controls have no eligible target for a hidden Bot or room', () => {
  const withHiddenRoom = { ...team, rooms: [...team.rooms!, { id: 'hidden-room', name: 'Hidden room', hidden: true }] }
  const candidates = ids(sectionCandidates(withHiddenRoom))
  assert.ok(candidates.includes('group'))
  assert.ok(!candidates.includes('hidden'))
  assert.ok(!candidates.includes('hidden-room'))
  assert.deepEqual(sectionCandidates(null), [])
})

test('read-only rejects all section writes, but local folding can reveal a section', () => {
  const locked = { ...team, readOnly: 'Opened in another window' }
  const actions: SectionAction[] = [
    { type: 'save', name: 'New', color: null }, { type: 'save', id: 'launch', name: 'New', color: null },
    { type: 'fold', id: 'design', collapsed: false }, { type: 'delete', id: 'launch' }, { type: 'order', id: 'launch', step: 1 },
    { type: 'move', id: 'loose', sectionId: 'launch' }, { type: 'members', id: 'launch', changes: new Map([['loose', true]]) },
  ]
  for (const action of actions) {
    assert.equal(sectionRequest(locked, action), null)
    assert.equal(sectionRequest(null, action), null)
  }
  const section = locked.sections![1]
  assert.equal(sectionIsCollapsed(section, '', false), false)
  assert.equal(section.collapsed, true)
})

test('pending folds overlay roster updates and omitting or refusing a fold leaves host truth unchanged', () => {
  const write = { endpoint: 'section-save', payload: { id: 'design', collapsed: false } }
  assert.equal(withWrites(team, [write]).sections?.[1].collapsed, false)
  assert.equal(withWrites(team, []).sections?.[1].collapsed, true)
  assert.equal(optimistic(team, write.endpoint, { id: 'unknown', collapsed: false }), team)
  assert.equal(optimistic(team, write.endpoint, { id: 'design', name: 'Renamed' }), team)
  const locked = { ...team, readOnly: 'Read-only' }
  assert.equal(optimistic(locked, write.endpoint, write.payload), locked)
})
