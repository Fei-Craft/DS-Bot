import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { QueuedMessage } from '../../connection.ts'
import type { Outgoing } from './rows.ts'
import {
  canWithdrawRow,
  dedupeClaimedQueueRows,
  editableQueueText,
  filterUserQueueRows,
  formatQueuePreview,
  isQueueListVisible,
  isQueueSessionRunning,
  isSilentQueueError,
  mergeWithdrawnDraft,
  queueAttachments,
  queueRowText,
  reconcileQueuedOutbox,
  resolveQueueErrorMessage,
  resolveQueueSessionId,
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

test('resolveQueueSessionId uses room.sessionId (or page.tip.sessionId) over room.id after part roll', () => {
  assert.equal(
    resolveQueueSessionId({ kind: 'room', sessionId: 'g1', roomId: 'g1', roomSessionId: 'r2', pageTipSessionId: 'r2' }),
    'r2',
  )
  assert.equal(
    resolveQueueSessionId({ kind: 'room', sessionId: 'g1', roomId: 'g1', pageTipSessionId: 'r2' }),
    'r2',
  )
  assert.equal(
    resolveQueueSessionId({ kind: 'room', sessionId: 'g1', roomId: 'g1', roomSessionId: '', pageTipSessionId: 'r2' }),
    'r2',
  )
  assert.equal(
    resolveQueueSessionId({ kind: 'room', sessionId: 'g1', roomId: 'g1', roomSessionId: '', pageTipSessionId: '' }),
    'g1',
  )
  assert.equal(
    resolveQueueSessionId({ kind: 'room', sessionId: 'g1', roomId: 'g1' }),
    'g1',
  )
  assert.equal(
    resolveQueueSessionId({ kind: 'bot', sessionId: 'm1-p2', botSessionId: 'm1-p2' }),
    'm1-p2',
  )
  assert.equal(
    resolveQueueSessionId({ kind: 'bot', sessionId: '', botSessionId: 'm1' }),
    'm1',
  )
  assert.equal(
    resolveQueueSessionId({ kind: 'bot', sessionId: '' }),
    undefined,
  )
  // Bot rolled to a new part while the local page cache still shows the archived part.
  assert.equal(
    resolveQueueSessionId({
      kind: 'bot',
      sessionId: 'm1-p1',
      pageSessionId: 'm1-p1',
      botSessionId: 'm1-p2',
      botParts: ['m1-p1'],
    }),
    'm1-p2',
  )
  // `/new-part` just set startedPart before either page or bot.sessionId caught up.
  assert.equal(
    resolveQueueSessionId({
      kind: 'bot',
      sessionId: 'm1-p1',
      pageSessionId: 'm1-p1',
      startedPartSessionId: 'm1-p2',
      botSessionId: 'm1-p1',
      botParts: [],
    }),
    'm1-p2',
  )
  // Bot moved even further ahead after startedPart was archived.
  assert.equal(
    resolveQueueSessionId({
      kind: 'bot',
      sessionId: 'm1-p1',
      pageSessionId: 'm1-p1',
      startedPartSessionId: 'm1-p2',
      botSessionId: 'm1-p3',
      botParts: ['m1-p1', 'm1-p2'],
    }),
    'm1-p3',
  )
  // Page already rolled ahead while team state lags behind (not archived yet).
  assert.equal(
    resolveQueueSessionId({
      kind: 'bot',
      sessionId: 'm1-p2',
      pageSessionId: 'm1-p2',
      botSessionId: 'm1-p1',
      botParts: [],
    }),
    'm1-p2',
  )
  assert.equal(
    resolveQueueSessionId({ kind: 'agent', sessionId: '' }),
    undefined,
  )
})

test('dedupeClaimedQueueRows hides queued rows already echoed in the transcript by requestId', () => {
  const queue: QueuedMessage[] = [
    { id: 'q1', content: [{ type: 'text', text: 'already claimed' }], source: { kind: 'user', rpcId: 'req-1' } },
    { id: 'q2', content: [{ type: 'text', text: 'still waiting' }], source: { kind: 'user', rpcId: 'req-2' } },
    { id: 'q3', content: [{ type: 'text', text: 'scheduled' }], source: { kind: 'schedule' } },
  ]
  const items = [
    { kind: 'user', requestId: 'req-1' },
    { kind: 'bot', requestId: 'req-2' },
  ]
  assert.deepEqual(dedupeClaimedQueueRows(queue, items).map(row => row.id), ['q2', 'q3'])
})

test('resolveQueueErrorMessage preserves real host/transport errors and falls back on steer-unavailable or missing message', () => {
  const fallback = 'Couldn’t edit the queued message — it may have started already.'
  assert.equal(
    resolveQueueErrorMessage({ code: 'bot/refused', message: 'Not available from a browser.' }, fallback),
    'Not available from a browser.',
  )
  assert.equal(
    resolveQueueErrorMessage(Object.assign(new Error('Device is offline'), { code: 'link/offline' }), fallback),
    'Device is offline',
  )
  assert.equal(
    resolveQueueErrorMessage({ code: 'session/steer-unavailable', message: 'internal detail' }, fallback),
    fallback,
  )
  assert.equal(resolveQueueErrorMessage({ code: 'bot/refused' }, fallback), fallback)
})

test('isQueueSessionRunning checks team.work.turns for the exact queueSessionId only', () => {
  const turns = { 'agent-s1': 1700000000000, 'bot-m1': 1700000001000 }
  assert.equal(isQueueSessionRunning('agent-s1', turns), true)
  assert.equal(isQueueSessionRunning('agent-s2', turns), false)
  assert.equal(isQueueSessionRunning('bot-m1', turns), true)
  assert.equal(isQueueSessionRunning('room-r1', turns), false)
  assert.equal(isQueueSessionRunning(undefined, turns), false)
  assert.equal(isQueueSessionRunning('agent-s1', undefined), false)
})
