import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { QueuedMessage } from '../../connection.ts'
import type { Outgoing } from './rows.ts'
import {
  canWithdrawRow,
  editableQueueText,
  filterUserQueueRows,
  formatQueuePreview,
  isQueueListVisible,
  isSilentQueueError,
  mergeWithdrawnDraft,
  queueAttachments,
  queueRowText,
  reconcileQueuedOutbox,
} from './queued-messages-model.ts'

test('filterUserQueueRows keeps only OWN_QUEUE_KINDS and excludes internal bot relay rows', () => {
  const rows: QueuedMessage[] = [
    { id: '1', content: [{ type: 'text', text: 'user msg' }], source: { kind: 'user', rpcId: 'r1' } },
    { id: '2', content: [{ type: 'text', text: 'relay' }], source: { kind: 'bot' } },
    { id: '3', content: [{ type: 'text', text: 'scheduled' }], source: { kind: 'schedule' } },
    { id: '4', content: [{ type: 'text', text: 'answer' }], source: { kind: 'user-question-reply' } },
    { id: '5', content: [{ type: 'text', text: 'unknown' }], source: { kind: 'unknown' } },
  ]
  assert.deepEqual(filterUserQueueRows(rows).map(r => r.id), ['1', '3', '4'])
  assert.deepEqual(filterUserQueueRows(undefined), [])
})

test('formatQueuePreview masks secrets and collapses whitespace', () => {
  const syntheticKey = ['sk', '1234567890abcdefghij1234567890'].join('-')
  const raw = `Use key ${syntheticKey}\n   right now`
  const preview = formatQueuePreview(raw)
  assert.equal(preview.includes('1234567890abcdefghij1234567890'), false)
  assert.equal(preview.includes('sk-12345***'), true)
  assert.equal(preview.includes('\n'), false)
})

test('editableQueueText and canWithdrawRow allow text-only rows and block attachment rows', () => {
  const textOnly: QueuedMessage = {
    id: 't1',
    content: [{ type: 'text', text: 'hello world' }],
    source: { kind: 'user' },
  }
  assert.equal(queueRowText(textOnly.content), 'hello world')
  assert.equal(editableQueueText(textOnly.content), 'hello world')
  assert.equal(canWithdrawRow(textOnly), true)
  assert.deepEqual(queueAttachments(textOnly.content), [])

  const withFile: QueuedMessage = {
    id: 'f1',
    content: [
      { type: 'text', text: 'see attached' },
      { type: 'file', attachment: { attachmentId: 'a1', name: 'spec.md', bytes: 512 } },
    ],
    source: { kind: 'user' },
  }
  assert.equal(queueRowText(withFile.content), 'see attached')
  assert.equal(editableQueueText(withFile.content), null)
  assert.equal(canWithdrawRow(withFile), false)
  assert.equal(queueAttachments(withFile.content).length, 1)
})

test('isSilentQueueError converges silently on stale item and non-idle steer-unavailable', () => {
  assert.equal(isSilentQueueError('session/queue-item-not-found', 'edit'), true)
  assert.equal(isSilentQueueError('session/queue-item-not-found', 'remove'), true)
  assert.equal(isSilentQueueError('session/queue-item-not-found', 'steer'), true)
  assert.equal(isSilentQueueError('session/queue-item-not-found', 'send'), true)

  assert.equal(isSilentQueueError('session/steer-unavailable', 'steer'), true)
  assert.equal(isSilentQueueError('session/steer-unavailable', 'remove'), true)
  assert.equal(isSilentQueueError('session/steer-unavailable', 'send'), false)
  assert.equal(isSilentQueueError('bot/refused', 'edit'), false)
})

test('isQueueListVisible renders 1 row directly and collapses 2+ rows unless expanded or active', () => {
  assert.equal(isQueueListVisible(0, true, false), false)
  assert.equal(isQueueListVisible(1, true, false), true)
  assert.equal(isQueueListVisible(2, true, false), false)
  assert.equal(isQueueListVisible(2, false, false), true)
  assert.equal(isQueueListVisible(2, true, true), true)
})

test('mergeWithdrawnDraft preserves existing draft text when withdrawing a queued row', () => {
  assert.equal(mergeWithdrawnDraft('', 'hello'), 'hello')
  assert.equal(mergeWithdrawnDraft('   ', 'hello'), 'hello')
  assert.equal(mergeWithdrawnDraft('draft line', 'queued line'), 'draft line\nqueued line')
  assert.equal(mergeWithdrawnDraft('draft line', '   '), 'draft line')
})

test('reconcileQueuedOutbox retires local outbox items once admitted to sessionQueues', () => {
  const pending: Outgoing[] = [
    { item: { kind: 'user', text: 'first', local: 'sending', localId: 'req-1' }, attachments: [], sessionId: 'm1', mode: 'queue' },
    { item: { kind: 'user', text: 'second', local: 'sending', localId: 'req-2' }, attachments: [], sessionId: 'm1', mode: 'steer' },
  ]
  const queue: QueuedMessage[] = [
    { id: 'q1', content: [{ type: 'text', text: 'first' }], source: { kind: 'user', rpcId: 'req-1' } },
  ]
  const remaining = reconcileQueuedOutbox(pending, queue)
  assert.deepEqual(remaining.map(entry => entry.item.localId), ['req-2'])
  assert.equal(reconcileQueuedOutbox(remaining, queue), remaining)
})
