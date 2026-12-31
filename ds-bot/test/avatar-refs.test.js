import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAvatarRefCache } from '../src/client/avatar-refs.js'

for (const image of ['replacement', null]) {
  test(`a shared avatar fetch stays owner-specific after photo ${image ? 'replacement' : 'removal'}`, async () => {
    const calls = []
    const cache = createAvatarRefCache(async (_, payload) => {
      calls.push(payload)
      if (payload.botId) return { botId: 'a', ref: image && 'new', image }
      return { roomId: 'a', ref: 'shared', image: 'original' }
    })
    const entry = { id: 'a', avatar: { imageRef: 'shared' } }
    const rooms = [{ id: 'a', avatar: { image: 'previous' } }]
    await cache.hydrate({ rooms })

    // The bot changes after the snapshot. A newer pull still needs the room photo.
    const first = cache.hydrate({ bots: [entry], rooms: [entry] })
    const second = cache.hydrate({ rooms: [entry] })
    const [older, newer] = await Promise.all([first, second])
    assert.equal(calls.length, 1)
    assert.equal(older.state.bots[0].avatar.image, image ?? undefined)
    for (const result of [older, newer]) {
      assert.deepEqual(result.state.rooms, rooms)
      assert.equal(result.incomplete, true)
    }

    const retry = await cache.hydrate({ rooms: [entry] })
    assert.equal(retry.state.rooms[0].avatar.image, 'original')
    assert.equal(retry.incomplete, false)
    assert.equal(calls.length, 2)
  })
}
