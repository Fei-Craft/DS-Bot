import assert from 'node:assert/strict'
import { test } from 'node:test'
import { badgeOf, notificationRows, notifyKind } from '../src/client/notify.js'
import {
  createFeedController,
  createSessionStore,
  createTeamStore,
  indexRoster,
} from '../src/client/team-core/index.js'

function makeStorage() {
  const map = new Map()
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: k => map.delete(k),
  }
}

function withDocument(doc, fn) {
  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', { value: doc, configurable: true, writable: true })
  try {
    return fn()
  } finally {
    if (prevDesc) Object.defineProperty(globalThis, 'document', prevDesc)
    else delete globalThis.document
  }
}

function setup({ shownId = 'b1', rooms = [] } = {}) {
  const store = createTeamStore({ storage: makeStorage() })
  store.roster.set(indexRoster({
    revision: 1,
    bots: [{ id: 'b1', name: 'Alpha', sessionId: 'b1', parts: ['b1'] }],
    rooms,
  }))
  const sessionStore = createSessionStore({ store })
  let emit
  const feed = createFeedController({
    store,
    sessionStore,
    openFeed: (cb) => { emit = cb; return () => {} },
  })
  const stop = feed.start()
  if (shownId) sessionStore.show(shownId)
  return { store, sessionStore, emit, stop }
}

test('Issue #4569: active 1:1 Bot reply marks completionUnread and notifies when window is hidden or unfocused', () => {
  const cases = [
    ['document.hidden=true', { hidden: true, visibilityState: 'hidden', hasFocus: () => false }],
    ['document.hidden=true only', { hidden: true, visibilityState: 'visible', hasFocus: () => true }],
    ['visibilityState=hidden only', { hidden: false, visibilityState: 'hidden', hasFocus: () => true }],
    ['unfocused visible window', { hidden: false, visibilityState: 'visible', hasFocus: () => false }],
  ]
  for (const [label, doc] of cases) {
    const { store, sessionStore, emit, stop } = setup({ shownId: 'b1' })
    try {
      const before = sessionStore.status.getSnapshot().get('b1') ?? {}
      withDocument(doc, () => {
        emit('message', {
          sessionId: 'b1',
          item: { kind: 'bot', text: `reply ${label}`, seq: 1, turn: 0, time: 100 },
        })
      })
      const after = sessionStore.status.getSnapshot().get('b1')
      assert.equal(after?.completionUnread, true, `${label}: active chat reply must set completionUnread`)
      const rows = notificationRows({ roster: store.roster.getSnapshot(), statuses: sessionStore.status.getSnapshot() })
      assert.equal(badgeOf(rows), 1, `${label}: badge count must reflect unread reply`)
      assert.equal(
        notifyKind({
          before,
          after,
          viewing: true,
          focused: false,
          enabled: true,
          muted: false,
          group: false,
        }),
        'reply',
        `${label}: notifyKind must return reply for unwatched active chat`,
      )
      // Replayed seq must never re-mark after clearing unread.
      sessionStore.setStatus('b1', { completionUnread: false })
      withDocument(doc, () => {
        emit('message', {
          sessionId: 'b1',
          item: { kind: 'bot', text: `reply ${label}`, seq: 1, turn: 0, time: 100 },
        })
      })
      assert.equal(sessionStore.status.getSnapshot().get('b1')?.completionUnread, false, `${label}: replay must stay silent`)
    } finally {
      stop()
    }
  }
})

test('Issue #4569: active group notice marks completionUnread when hidden or unfocused while ignoring replays', () => {
  const { sessionStore, emit, stop } = setup({
    shownId: 'r1',
    rooms: [{ id: 'r1', name: 'Ops', sessionId: 'r1', members: ['b1'] }],
  })
  try {
    withDocument({ hidden: true, visibilityState: 'hidden', hasFocus: () => false }, () => {
      emit('notice', { kind: 'group', roomId: 'r1', botId: 'b1', text: 'ops update', seq: 5, turn: 1, time: 200 })
    })
    assert.equal(sessionStore.status.getSnapshot().get('r1')?.completionUnread, true)

    sessionStore.setStatus('r1', { completionUnread: false })
    withDocument({ hidden: false, visibilityState: 'visible', hasFocus: () => false }, () => {
      // Same seq is a replay -> stays silent.
      emit('notice', { kind: 'group', roomId: 'r1', botId: 'b1', text: 'ops update', seq: 5, turn: 1, time: 200 })
    })
    assert.equal(sessionStore.status.getSnapshot().get('r1')?.completionUnread, false)

    withDocument({ hidden: false, visibilityState: 'visible', hasFocus: () => false }, () => {
      // New seq while visible but unfocused -> marks unread.
      emit('notice', { kind: 'group', roomId: 'r1', botId: 'b1', text: 'ops update 2', seq: 6, turn: 2, time: 201 })
    })
    assert.equal(sessionStore.status.getSnapshot().get('r1')?.completionUnread, true)
  } finally {
    stop()
  }
})

test('Issue #4569: visible focused uncovered active chat stays read', () => {
  const { sessionStore, emit, stop } = setup({
    shownId: 'b1',
    rooms: [{ id: 'r1', name: 'Ops', sessionId: 'r1', members: ['b1'] }],
  })
  try {
    withDocument({ hidden: false, visibilityState: 'visible', hasFocus: () => true }, () => {
      emit('message', {
        sessionId: 'b1',
        item: { kind: 'bot', text: 'seen live', seq: 1, turn: 0, time: 100 },
      })
    })
    assert.notEqual(sessionStore.status.getSnapshot().get('b1')?.completionUnread, true)

    sessionStore.show('r1')
    withDocument({ hidden: false, visibilityState: 'visible', hasFocus: () => true }, () => {
      emit('notice', { kind: 'group', roomId: 'r1', botId: 'b1', text: 'seen live', seq: 1, turn: 0, time: 101 })
    })
    assert.notEqual(sessionStore.status.getSnapshot().get('r1')?.completionUnread, true)
  } finally {
    stop()
  }
})
