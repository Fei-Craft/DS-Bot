import assert from 'node:assert/strict'
import { test } from 'node:test'
import { claimCard, moveCards, pendingCards, putCard } from '../src/host/pending-cards.js'

for (const mode of ['legacy', 'cancelled', 'unbound']) {
  test(`old ${mode} card never acquires the next foreground task (#2186)`, () => {
    const original = { id: 'old', callId: 'call_0', question: 'Continue?', options: [{ label: 'Yes' }] }
    const state = { questions: { s: original } }
    const db = {
      addWait() {},
      findUserQuestionWaitsByCard(filter) {
        if (mode === 'legacy' && !filter.exactCardOnly && filter.callId === 'call_0') return [{ workId: 'delegated', status: 'open' }]
        if (mode === 'cancelled' && filter.includeClosed) return [{ workId: 'delegated', status: 'cancelled' }]
        return []
      },
    }
    const rt = { state, existingCoordDb: () => db, coordDb: db }
    const next = { ...original, id: 'new', callSeq: 36 }
    putCard(rt, 'question', 's', next, { workId: 'fg:s', kind: 'foreground' })
    const cards = pendingCards(state, 'question', 's')
    assert.deepEqual(cards.map(c => c.id), ['old', 'new'])
    assert.equal(cards[0].workId, mode === 'unbound' ? undefined : 'delegated')
  })
}

test('a numbered invocation cannot be collapsed into an unnumbered legacy card (#2186)', () => {
  const old = { id: 'old', callId: 'call_0', question: 'Continue?', options: [{ label: 'Yes' }] }
  const state = { questions: { s: old } }
  const card = { ...old, id: 'new', callSeq: 7 }
  putCard({ state }, 'question', 's', card)
  putCard({ state }, 'question', 's', { ...card, id: 'retry' })
  assert.deepEqual(pendingCards(state, 'question', 's').map(c => c.id), ['old', 'new'])
})

for (const kind of ['question', 'view']) {
  test(`concurrent ${kind} failures keep the original order in the latest part (#2186)`, () => {
    for (const order of [[0, 1, 2], [1, 2, 0], [2, 0, 1]]) {
      const state = { questions: {}, views: {} }
      const cards = ['A', 'B', 'C'].map(id => ({ id }))
      for (const card of cards) putCard({ state }, kind, 'old', card)
      const release = order.map(i => claimCard({ state }, kind, 'old', cards[i]))
      moveCards(state, kind, 'old', 'next')
      moveCards(state, kind, 'next', 'last')
      putCard({ state }, kind, 'last', { id: 'D' })
      for (const restore of release) restore(true)
      assert.deepEqual(pendingCards(state, kind, 'old'), [])
      assert.deepEqual(pendingCards(state, kind, 'last').map(c => c.id), ['A', 'B', 'C', 'D'])
    }
  })
}
