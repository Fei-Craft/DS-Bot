import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { TeamState } from '../connection.ts'
import { createPhotoCache, fillTeamPhotos } from './photos.ts'

const team: TeamState = { revision: 1, bots: [{ id: 'chief', name: 'Chief', avatar: { imageRef: 'bot-ref' } }], rooms: [{ id: 'room', name: 'Team', avatar: { imageRef: 'room-ref' } }] }

test('mobile hydrates Bot and group photos from their content refs', () => {
  const next = fillTeamPhotos(team, null, new Map([['bot-ref', 'bot-image'], ['room-ref', 'room-image']]), () => { assert.fail('cached photo was fetched') })
  assert.equal(next.bots[0].avatar?.image, 'bot-image')
  assert.equal(next.rooms![0].avatar?.image, 'room-image')
  assert.equal(team.rooms![0].avatar?.image, undefined)
})

test('new group refs fetch the room endpoint target and keep the old photo until ready', () => {
  const fetches: unknown[] = []
  const prev: TeamState = { ...team, rooms: [{ ...team.rooms![0], avatar: { image: 'old-image' } }] }
  const next = fillTeamPhotos(team, prev, new Map(), (...args) => { fetches.push(args) })
  assert.deepEqual(fetches, [['chief', 'bot-ref', false], ['room', 'room-ref', true]])
  assert.equal(next.rooms![0].avatar?.image, 'old-image')
  const cleared = { ...team, rooms: [{ id: 'room', name: 'Team' }] }
  assert.equal(fillTeamPhotos(cleared, prev, new Map(), () => {}).rooms![0].avatar, undefined)
})

test('teams without group photos or rooms keep the same state object', () => {
  const plain = { revision: 0, bots: [{ id: 'chief', name: 'Chief' }] }
  assert.equal(fillTeamPhotos(plain, null, new Map(), () => {}), plain)
})

test('createPhotoCache enforces LRU entry count and total character budgets', () => {
  const cache = createPhotoCache(3, 15)
  cache.set('a', '12345')
  cache.set('b', '67890')
  cache.set('c', 'abcde')
  assert.equal(cache.size, 3)
  assert.equal(cache.chars, 15)

  // Touching `a` promotes it to most-recently-used so `b` is evicted first on entry overflow.
  assert.equal(cache.get('a'), '12345')
  cache.set('d', 'fghij')
  assert.equal(cache.size, 3)
  assert.equal(cache.chars, 15)
  assert.equal(cache.has('b'), false)
  assert.equal(cache.has('a'), true)

  // Exceeding the character budget evicts oldest entries until within budget.
  cache.set('e', '1234567890')
  assert.equal(cache.size, 2)
  assert.equal(cache.chars, 15)
  assert.equal(cache.has('c'), false)
  assert.equal(cache.has('a'), false)
  assert.equal(cache.has('d'), true)
  assert.equal(cache.has('e'), true)

  // Updating an existing entry adjusts total character count accurately.
  cache.set('d', 'xx')
  assert.equal(cache.size, 2)
  assert.equal(cache.chars, 12)

  // A single entry larger than maxChars stays cached alone (preventing refetch loops),
  // and is evicted once a newer entry arrives.
  cache.set('huge', 'x'.repeat(25))
  assert.equal(cache.size, 1)
  assert.equal(cache.chars, 25)
  cache.set('small', 'ok')
  assert.equal(cache.size, 1)
  assert.equal(cache.chars, 2)
  assert.equal(cache.has('huge'), false)

  // delete() and clear() maintain accurate size and chars.
  assert.equal(cache.delete('small'), true)
  assert.equal(cache.delete('missing'), false)
  assert.equal(cache.size, 0)
  assert.equal(cache.chars, 0)

  cache.set('k', 'val')
  cache.clear()
  assert.equal(cache.size, 0)
  assert.equal(cache.chars, 0)
})
