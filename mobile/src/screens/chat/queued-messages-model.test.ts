import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { QueuedMessage } from '../../connection.ts'
import type { Outgoing } from './rows.ts'
import {
  canSteerOrSendQueueRow,
  canWithdrawRow,
  dedupeClaimedQueueRows,
  editableQueueText,
  filterQueuedPendingInboxItems,
  filterUserQueueRows,
  formatQueuePreview,
  hasDroppedRoomPendingInbox,
  hasMovingQueueRows,
  isQueueListVisible,
  isQueueSessionRunning,
  isQueueSessionSteerable,
  isSilentQueueError,
  markObservedQueuedOutbox,
  mergeWithdrawnDraft,
  pruneDroppedRoomPendingInbox,
  prunePendingInboxItem,
  queueAttachments,
  queueRowText,
  reconcileQueuedOutbox,
  resolveQueueErrorMessage,
  resolveQueueSessionId,
  retireDroppedQueuedOutbox,
} from './queued-messages-model.ts'

test('filterUserQueueRows keeps only OWN_QUEUE_KINDS and excludes internal bot relay and moving handover rows', () => {
  const rows: QueuedMessage[] = [
    { id: '1', content: [{ type: 'text', text: 'user msg' }], source: { kind: 'user', rpcId: 'r1' } },
    { id: '2', content: [{ type: 'text', text: 'relay' }], source: { kind: 'bot' } },
    { id: '3', content: [{ type: 'text', text: 'scheduled' }], source: { kind: 'schedule' } },
    { id: '4', content: [{ type: 'text', text: 'answer' }], source: { kind: 'user-question-reply' } },
    { id: '5', content: [{ type: 'text', text: 'unknown' }], source: { kind: 'unknown' } },
    { id: '6', content: [{ type: 'text', text: 'handing over to new part' }], source: { kind: 'user', rpcId: 'r6' }, moving: true },
  ]
  assert.deepEqual(filterUserQueueRows(rows).map(r => r.id), ['1', '3', '4'])
  assert.equal(hasMovingQueueRows(rows), true)
  assert.equal(hasMovingQueueRows(rows.slice(0, 5)), false)
  assert.equal(hasMovingQueueRows([{ id: 'm-bot', content: [{ type: 'text', text: 'relay' }], source: { kind: 'bot' }, moving: true }]), false)
  assert.equal(hasMovingQueueRows(undefined), false)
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

  const malformed = [
    { type: 'image', attachment: null },
    { type: 'file', attachment: 'bad' },
    { type: 'file', attachment: { attachmentId: 'a2', name: 'ok.txt' } },
  ] as unknown as QueuedMessage['content']
  assert.deepEqual(queueAttachments(malformed), [
    { type: 'file', attachment: { attachmentId: 'a2', name: 'ok.txt' } },
  ])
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
    { id: 'q4', content: [{ type: 'text', text: 'room live pending' }], source: { kind: 'user', rpcId: 'req-4' } },
    { id: 'q5', content: [{ type: 'text', text: 'room inbox id pending' }], source: { kind: 'user', rpcId: 'req-5' } },
  ]
  const items = [
    { id: 'u1', kind: 'user', requestId: 'req-1' },
    { id: 'b1', kind: 'bot', requestId: 'req-2' },
    { id: 'inbox:q4', kind: 'user', requestId: 'req-4', live: true },
    { id: 'inbox:q5', kind: 'user', requestId: 'req-5' },
  ]
  assert.deepEqual(dedupeClaimedQueueRows(queue, items).map(row => row.id), ['q2', 'q3', 'q4', 'q5'])
})

test('filterQueuedPendingInboxItems removes live room inbox rows represented in queueRows without hiding committed or nextStep rows', () => {
  const queue: QueuedMessage[] = [
    { id: 'q-with-rpc', content: [{ type: 'text', text: 'with rpc' }], source: { kind: 'user', rpcId: 'rpc-1' } },
    { id: 'q-no-rpc', content: [{ type: 'text', text: 'no rpc' }], source: { kind: 'user' } },
  ]
  const items = [
    { id: '1', kind: 'user', requestId: 'rpc-1' },
    { id: 'inbox:q-with-rpc', kind: 'user', requestId: 'rpc-1', live: true },
    { id: 'inbox:other-id', kind: 'user', requestId: 'rpc-1', live: true },
    { id: 'inbox:q-no-rpc', kind: 'user', live: true },
    { id: 'inbox:next-step-1', kind: 'user', requestId: 'rpc-steered', live: true },
    { id: 'call-1:0', kind: 'bot', live: true },
  ]
  const filtered = filterQueuedPendingInboxItems(items, queue)
  assert.deepEqual(filtered.map(item => item.id), ['1', 'inbox:next-step-1', 'call-1:0'])
  // No-op returns the same array reference.
  assert.equal(filterQueuedPendingInboxItems(filtered, queue), filtered)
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

test('isQueueSessionSteerable requires an active turn and excludes hidden peer turns', () => {
  const work = {
    turns: { 'bot-m1': 1700000001000, 'bot-m2': 1700000002000 },
    hiddenTurns: { 'bot-m1': true },
  }
  assert.equal(isQueueSessionSteerable('bot-m1', work), false)
  assert.equal(isQueueSessionSteerable('bot-m2', work), true)
  assert.equal(isQueueSessionSteerable('bot-idle', work), false)
  assert.equal(isQueueSessionSteerable('bot-m2', { turns: { 'bot-m2': 1700000002000 } }), true)
  assert.equal(isQueueSessionSteerable(undefined, work), false)
})

test('canSteerOrSendQueueRow disables steer during hidden peer turns instead of falling back to idle send', () => {
  // Normal running turn (Bot DM or group room): steer enabled.
  assert.equal(canSteerOrSendQueueRow(true, true, true), true)
  assert.equal(canSteerOrSendQueueRow(true, true, false), true)
  // Running hidden peer-Bot delegation turn: steer disabled even when idle send is allowed.
  assert.equal(canSteerOrSendQueueRow(true, false, true), false)
  assert.equal(canSteerOrSendQueueRow(true, false, false), false)
  // Idle Bot DM / Agent: idle send enabled.
  assert.equal(canSteerOrSendQueueRow(false, false, true), true)
  // Idle group room: idle send disabled.
  assert.equal(canSteerOrSendQueueRow(false, false, false), false)
})

test('markObservedQueuedOutbox and retireDroppedQueuedOutbox retire cross-device deletions when idle while preserving active-turn steers', () => {
  const pending: Outgoing[] = [
    { item: { kind: 'user', text: 'queued-1', local: 'sending', localId: 'req-1' }, attachments: [], sessionId: 's1' },
    { item: { kind: 'user', text: 'unobserved', local: 'sending', localId: 'req-2' }, attachments: [], sessionId: 's1' },
  ]
  const queueRows: QueuedMessage[] = [
    { id: 'q1', content: [{ type: 'text', text: 'queued-1' }], source: { kind: 'user', rpcId: 'req-1' } },
  ]

  // Observing req-1 in sessionQueues marks observedInQueue: true without touching unobserved req-2.
  const marked = markObservedQueuedOutbox(pending, queueRows)
  assert.equal(marked[0]?.observedInQueue, true)
  assert.equal(marked[1]?.observedInQueue, undefined)
  // Idempotent when already marked.
  assert.equal(markObservedQueuedOutbox(marked, queueRows), marked)

  // While the session has an active turn (activeTurn = true), dropping req-1 from sessionQueues
  // (e.g. steered into next-step) does NOT retire it so the local bubble stays visible until commit.
  assert.equal(retireDroppedQueuedOutbox(marked, [], true), marked)

  // While req-1 is still in sessionQueues, idle does NOT retire it.
  assert.equal(retireDroppedQueuedOutbox(marked, queueRows, false), marked)

  // Once idle (activeTurn = false) and req-1 is no longer in sessionQueues (e.g. deleted from desktop),
  // req-1 is retired cleanly while never-observed req-2 remains in the outbox.
  const retired = retireDroppedQueuedOutbox(marked, [], false)
  assert.deepEqual(retired.map(o => o.item.localId), ['req-2'])

  // Part rollover guard: when pageAligned is false, never stamp or retire even when idle and queue is empty.
  assert.equal(
    retireDroppedQueuedOutbox(marked, [], false, { pageRead: 4, currentRead: 4, pageAligned: false }),
    marked,
  )

  // Post-drop readChat guard: first idle miss stamps droppedFromQueueAtRead = max(pageRead, currentRead)
  // without retiring, so a claimed message whose live update arrived before page echo is not hidden.
  const stamped = retireDroppedQueuedOutbox(marked, [], false, { pageRead: 4, currentRead: 5, pageAligned: true })
  assert.deepEqual(stamped.map(o => o.item.localId), ['req-1', 'req-2'])
  assert.equal(stamped[0]?.droppedFromQueueAtRead, 5)
  assert.equal(stamped[1]?.droppedFromQueueAtRead, undefined)

  // An in-flight readChat that started before the drop (pageRead === 5 <= 5) still does NOT retire it.
  assert.equal(
    retireDroppedQueuedOutbox(stamped, [], false, { pageRead: 5, currentRead: 5, pageAligned: true }),
    stamped,
  )

  // If a turn becomes active again, droppedFromQueueAtRead is cleared so a fresh read after that turn is required.
  const clearedByTurn = retireDroppedQueuedOutbox(stamped, [], true, { pageRead: 5, currentRead: 5, pageAligned: true })
  assert.equal(clearedByTurn[0]?.droppedFromQueueAtRead, undefined)

  // If the item reappears in sessionQueues, markObservedQueuedOutbox clears droppedFromQueueAtRead.
  const reobserved = markObservedQueuedOutbox(stamped, queueRows)
  assert.equal(reobserved[0]?.droppedFromQueueAtRead, undefined)

  // Once a fresh readChat started after the drop completes (pageRead === 6 > 5) without echoing req-1,
  // req-1 is retired cleanly while never-observed req-2 remains in the outbox.
  const retiredAfterRead = retireDroppedQueuedOutbox(stamped, [], false, { pageRead: 6, currentRead: 6, pageAligned: true })
  assert.deepEqual(retiredAfterRead.map(o => o.item.localId), ['req-2'])
})

test('prunePendingInboxItem removes deleted live room inbox row without touching committed rows', () => {
  const items = [
    { id: 'u1', kind: 'user', requestId: 'req-1' },
    { id: 'inbox:q1', kind: 'user', requestId: 'req-1', live: true },
    { id: 'inbox:q2', kind: 'user', requestId: 'req-2', live: true },
    { id: 'inbox:q3', kind: 'user', live: true },
    { id: 'b1', kind: 'bot', live: true },
  ]
  // Removes matching live inbox row by itemId/rpcId, preserving committed user row with same requestId.
  const afterQ1 = prunePendingInboxItem(items, 'q1', 'req-1')
  assert.deepEqual(afterQ1.map(i => i.id), ['u1', 'inbox:q2', 'inbox:q3', 'b1'])

  // Removes live inbox row matched by rpcId even if itemId differs.
  const afterReq2 = prunePendingInboxItem(items, 'other-id', 'req-2')
  assert.deepEqual(afterReq2.map(i => i.id), ['u1', 'inbox:q1', 'inbox:q3', 'b1'])

  // Removes live inbox row without requestId when matched by itemId.
  const afterQ3 = prunePendingInboxItem(items, 'q3')
  assert.deepEqual(afterQ3.map(i => i.id), ['u1', 'inbox:q1', 'inbox:q2', 'b1'])

  // Returns original array reference when nothing matches.
  assert.equal(prunePendingInboxItem(items, 'missing'), items)
})

test('hasDroppedRoomPendingInbox detects room queue drops while stale live inbox row remains', () => {
  const q1: QueuedMessage = { id: 'q1', content: [{ type: 'text', text: 'first' }], source: { kind: 'user', rpcId: 'req-1' } }
  const q2: QueuedMessage = { id: 'q2', content: [{ type: 'text', text: 'second' }], source: { kind: 'user' } }
  const itemsWithLive = [
    { id: 'u0', kind: 'user', requestId: 'req-0' },
    { id: 'inbox:q1', kind: 'user', requestId: 'req-1', live: true },
    { id: 'inbox:q2', kind: 'user', live: true },
  ]

  // No drop when rows remain unchanged.
  assert.equal(hasDroppedRoomPendingInbox(itemsWithLive, [q1, q2], [q1, q2]), false)

  // Drop of q1 (with rpcId) while inbox:q1 is still live triggers refresh.
  assert.equal(hasDroppedRoomPendingInbox(itemsWithLive, [q1, q2], [q2]), true)

  // Drop of q2 (without rpcId) while inbox:q2 is still live triggers refresh.
  assert.equal(hasDroppedRoomPendingInbox(itemsWithLive, [q1, q2], [q1]), true)

  // Once room-chat refreshes and removes inbox:q1 (or commits it as non-live), returns false.
  const itemsAfterRefresh = [
    { id: 'u0', kind: 'user', requestId: 'req-0' },
    { id: 'u1', kind: 'user', requestId: 'req-1' },
    { id: 'inbox:q2', kind: 'user', live: true },
  ]
  assert.equal(hasDroppedRoomPendingInbox(itemsAfterRefresh, [q1, q2], [q2]), false)
})

test('pruneDroppedRoomPendingInbox optimistically removes dropped live room inbox rows without touching remaining or committed rows', () => {
  const q1: QueuedMessage = { id: 'q1', content: [{ type: 'text', text: 'first' }], source: { kind: 'user', rpcId: 'req-1' } }
  const q2: QueuedMessage = { id: 'q2', content: [{ type: 'text', text: 'second' }], source: { kind: 'user' } }
  const items = [
    { id: 'u1', kind: 'user', requestId: 'req-1' },
    { id: 'inbox:q1', kind: 'user', requestId: 'req-1', live: true },
    { id: 'inbox:q2', kind: 'user', live: true },
    { id: 'b1', kind: 'bot', live: true },
  ]

  // Unchanged queue returns the exact original array reference.
  assert.equal(pruneDroppedRoomPendingInbox(items, [q1, q2], [q1, q2]), items)

  // Cross-device deletion of q1 prunes inbox:q1 while keeping committed u1, inbox:q2, and bot row.
  const afterQ1Drop = pruneDroppedRoomPendingInbox(items, [q1, q2], [q2])
  assert.deepEqual(afterQ1Drop.map(i => i.id), ['u1', 'inbox:q2', 'b1'])

  // Cross-device deletion of q2 (without rpcId) prunes inbox:q2 by inbox:${id}.
  const afterQ2Drop = pruneDroppedRoomPendingInbox(items, [q1, q2], [q1])
  assert.deepEqual(afterQ2Drop.map(i => i.id), ['u1', 'inbox:q1', 'b1'])
})
