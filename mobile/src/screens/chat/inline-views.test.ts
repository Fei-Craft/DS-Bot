import assert from 'node:assert/strict'
import { test } from 'node:test'
import { matchesPendingView, splitChatViews, viewFocusKey, viewHasControls, viewReminderLabel } from './inline-views.ts'
import { setLang, t } from '../../ui/i18n.ts'

test('splitChatViews places transcript-backed views inline and falls back missing ones to the tail', () => {
  const rows = [
    { key: 'bot-3', item: { kind: 'bot' } },
    { key: 'view-v-1', item: { kind: 'view', id: 'v-1', callId: 'c-1', pending: true } },
    { key: 'view-display', item: { kind: 'view', callId: 'c-0' } },
  ]
  const inlineEntry = { sessionId: 's1', view: { id: 'v-1', callId: 'c-1', title: 'Release readiness', view: {} } }
  const hiddenEntry = { sessionId: 's1', view: { id: 'v-2', callId: 'c-hidden', title: 'Hidden card', view: {} } }
  const rolledOverEntry = { sessionId: 's2', view: { id: 'v-3', title: 'From earlier part', view: {} } }

  const split = splitChatViews(rows, [inlineEntry, hiddenEntry, rolledOverEntry])
  assert.equal(split.inline.length, 1)
  assert.equal(split.inline[0].rowIndex, 1)
  assert.equal(split.inline[0].rowKey, 'view-v-1')
  assert.equal(split.inlineByKey.get('view-v-1'), inlineEntry)
  assert.deepEqual(split.tail, [hiddenEntry, rolledOverEntry])
  assert.deepEqual(split.suppressed, [])
})

test('a view already settled in the transcript is suppressed, never a tail ghost', () => {
  const rows = [
    { key: 'view-v-1', item: { kind: 'view', id: 'v-1', callId: 'c-1', pending: false } },
    { key: 'answer-9', item: { kind: 'answer', views: [{ id: 'v-2' }] } },
  ]
  const settledRow = { sessionId: 's1', view: { id: 'v-1', callId: 'c-1', title: 'Saved card', view: {} } }
  const answeredInPlace = { sessionId: 's1', view: { id: 'v-2', callId: 'c-2', title: 'Answered card', view: {} } }
  const split = splitChatViews(rows, [settledRow, answeredInPlace])
  assert.equal(split.tail.length, 0)
  assert.equal(split.inline.length, 0)
  assert.deepEqual(split.suppressed, [settledRow, answeredInPlace])
})

test('two sessions sharing a view id produce one tail card, keyed by the first', () => {
  const a = { sessionId: 's1', view: { id: 'v-1', title: 'A', view: {} } }
  const b = { sessionId: 's2', view: { id: 'v-1', title: 'B', view: {} } }
  const split = splitChatViews([], [a, b])
  // Different sessions keep their own card: the dedupe key carries the session.
  assert.equal(split.tail.length, 2)
  const same = splitChatViews([], [a, a])
  assert.equal(same.tail.length, 1)
})

test('matchesPendingView requires pending=true and never falls back to callId when ids disagree', () => {
  assert.equal(matchesPendingView({ kind: 'bot', id: 'v-1', pending: true }, { id: 'v-1' }), false)
  // Historical display-only view with matching callId must never be hijacked by a pending card.
  assert.equal(matchesPendingView({ kind: 'view', callId: 'c-9' }, { id: 'v-1', callId: 'c-9' }), false)
  assert.equal(matchesPendingView({ kind: 'view', id: 'v-1' }, { id: 'v-1' }), false)
  // Pending view matches by id when both carry id; mismatched ids do NOT fall back to callId.
  assert.equal(matchesPendingView({ kind: 'view', id: 'v-1', pending: true }, { id: 'v-1' }), true)
  assert.equal(matchesPendingView({ kind: 'view', id: 'v-1', callId: 'c-9', pending: true }, { id: 'v-2', callId: 'c-9' }), false)
  // Fallback to callId only when id is absent on either side.
  assert.equal(matchesPendingView({ kind: 'view', callId: 'c-9', pending: true }, { id: 'v-other', callId: 'c-9' }), true)
  assert.equal(matchesPendingView({ kind: 'view', callId: 'c-1', pending: true }, { id: 'v-1', callId: 'c-2' }), false)
})

test('viewHasControls distinguishes frameless display views from framed interactive views', () => {
  assert.equal(viewHasControls({ type: 'stack', children: [{ type: 'metric', label: 'A', value: 1 }, { type: 'table', columns: [], rows: [] }] }), false)
  assert.equal(viewHasControls({ type: 'stack', children: [{ type: 'chart' }, { type: 'slider', id: 's', value: 1 }] }), true)
  assert.equal(viewHasControls({ type: 'options', id: 'o', options: [] }), true)
  assert.equal(viewHasControls(null), false)
})

test('viewReminderLabel formats single-line jump copy in English and Chinese', () => {
  setLang('en')
  assert.equal(viewReminderLabel('Chief', 'Release readiness', t), 'Chief is waiting for your reply: Release readiness')
  assert.equal(viewReminderLabel('Chief', '', t), 'Chief is waiting for your reply')
  setLang('zh')
  assert.equal(viewReminderLabel('Chief', 'Release readiness', t), 'Chief 等你回复：Release readiness')
  assert.equal(viewReminderLabel(undefined, '部署确认', t), 'Bot 等你回复：部署确认')
  setLang('system')
  // The focus key is namespaced by the session so two group members' cards never collide.
  assert.equal(viewFocusKey({ sessionId: 's1', view: { id: 'v-1' } }), 'view:s1:v-1')
  assert.equal(viewFocusKey({ sessionId: 's1', view: {} }), 'view:s1:')
})
