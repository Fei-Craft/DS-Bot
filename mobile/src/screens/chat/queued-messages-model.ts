import { maskSecrets } from '../../../../ds-bot/src/shared/secret-mask.js'
import type { QueuedContentBlock, QueuedMessage, QueuedMessageAttachment } from '../../connection.ts'
import { sendPart } from './new-part.ts'
import type { Outgoing } from './rows.ts'

// Kinds carrying the user's own queued sends: composer submissions, scheduled
// sends, and an answer filed through a question card. Internal peer-Bot relay
// rows (`kind: 'bot'`) are never shown in the mobile queue dock.
export const OWN_QUEUE_KINDS = new Set(['user', 'schedule', 'user-question-reply'])

export type QueueActionKind = 'edit' | 'remove' | 'steer' | 'send'

export interface QueueAttachmentItem {
  type: 'image' | 'file'
  attachment: QueuedMessageAttachment
}

export function filterUserQueueRows(rows: readonly QueuedMessage[] | undefined): QueuedMessage[] {
  if (!Array.isArray(rows) || rows.length === 0) return []
  return rows.filter(row => (
    row != null
    && typeof row.id === 'string'
    && row.moving !== true
    && OWN_QUEUE_KINDS.has(row.source?.kind ?? '')
  ))
}

export function hasMovingQueueRows(rows: readonly QueuedMessage[] | undefined): boolean {
  if (!Array.isArray(rows) || rows.length === 0) return false
  return rows.some(row => row != null && row.moving === true && OWN_QUEUE_KINDS.has(row.source?.kind ?? ''))
}

export function queueRowText(content: readonly QueuedContentBlock[] | undefined): string {
  if (!Array.isArray(content)) return ''
  return content
    .filter((block): block is { type: 'text'; text: string } => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('')
}

/** Returns the full text when a queued row contains only text blocks, or null if it has non-text attachments. */
export function editableQueueText(content: readonly QueuedContentBlock[] | undefined): string | null {
  if (!Array.isArray(content) || content.length === 0) return null
  if (!content.every(block => block?.type === 'text' && typeof block.text === 'string')) return null
  return content.map(block => (block as { type: 'text'; text: string }).text).join('')
}

export function queueAttachments(content: readonly QueuedContentBlock[] | undefined): QueueAttachmentItem[] {
  const out: QueueAttachmentItem[] = []
  if (!Array.isArray(content)) return out
  for (const block of content) {
    if ((block?.type === 'image' || block?.type === 'file') && block.attachment !== null && typeof block.attachment === 'object') {
      out.push({ type: block.type, attachment: block.attachment })
    }
  }
  return out
}

export function canWithdrawRow(row: QueuedMessage): boolean {
  return queueRowText(row.content).trim() !== '' && queueAttachments(row.content).length === 0
}

export function formatQueuePreview(text: string): string {
  return maskSecrets(text).replace(/\s+/g, ' ').trim()
}

// A row the Bot already claimed converges by itself when the next state snapshot
// arrives. Only explicit idle sends (`kind: 'send'`) surface `steer-unavailable`
// so a blocked idle send never silently does nothing (mirrors ds-bot/src/client/queue-dock.js).
export function isSilentQueueError(code: string | undefined, actionKind: QueueActionKind): boolean {
  if (code === 'session/queue-item-not-found') return true
  if (actionKind !== 'send' && code === 'session/steer-unavailable') return true
  return false
}

export function isQueueListVisible(rowCount: number, collapsed: boolean, interactionActive: boolean): boolean {
  if (rowCount <= 0) return false
  if (rowCount === 1) return true
  return !collapsed || interactionActive
}

export function mergeWithdrawnDraft(existingDraft: string, withdrawnText: string): string {
  const clean = withdrawnText.trim()
  if (clean === '') return existingDraft
  if (existingDraft.trim() === '') return withdrawnText
  return `${existingDraft.trimEnd()}\n${withdrawnText}`
}

function nonEmptyId(value: string | undefined): string | undefined {
  return value !== undefined && value !== '' ? value : undefined
}

/**
 * Resolves the active session id used to read `team.sessionQueues` and target
 * `bot-queue-update`.
 * - Group chats (`kind === 'room'`) roll to a fresh session id on `/new-part`
 *   or overflow, so `room.sessionId` (or `page.tip.sessionId`) takes precedence
 *   over `room.id`.
 * - Direct Bot chats (`kind === 'bot'`) reuse `sendPart` so a newly started
 *   part (`startedPartSessionId`) or a rolled `bot.sessionId` whose previous
 *   page is archived in `bot.parts` takes precedence over a stale cached page
 *   `sessionId` (matching `sendSessionId()` and the host's `pastOwners` guard).
 */
export function resolveQueueSessionId(params: {
  kind: 'bot' | 'room' | 'agent'
  sessionId?: string
  pageSessionId?: string
  startedPartSessionId?: string
  botSessionId?: string
  botParts?: readonly string[]
  roomId?: string
  roomSessionId?: string
  pageTipSessionId?: string
}): string | undefined {
  if (params.kind === 'room') {
    return nonEmptyId(params.roomSessionId) ?? nonEmptyId(params.pageTipSessionId) ?? nonEmptyId(params.roomId)
  }
  if (params.kind === 'bot') {
    const fallback = nonEmptyId(params.sessionId) ?? nonEmptyId(params.botSessionId)
    return nonEmptyId(sendPart({
      started: nonEmptyId(params.startedPartSessionId),
      shown: nonEmptyId(params.pageSessionId ?? params.sessionId),
      current: nonEmptyId(params.botSessionId),
      parts: params.botParts,
      fallback: fallback ?? '',
    }))
  }
  return nonEmptyId(params.sessionId)
}

/**
 * Returns whether the specific queued session itself has an active turn in
 * `team.work.turns` (as opposed to activity-level Bot/room/Agent indicators
 * that also cover background subagents, preparing, or sibling sessions).
 */
export function isQueueSessionRunning(
  queueSessionId: string | undefined,
  turns: Record<string, number> | undefined,
): boolean {
  return queueSessionId !== undefined && typeof turns?.[queueSessionId] === 'number'
}

/**
 * Returns whether the target session can currently be steered live (from the
 * composer or queued-messages tail card): it must have an active turn in
 * `work.turns` and must not be running a hidden peer-Bot delegation turn
 * (`work.hiddenTurns`), which the host degrades/rejects.
 */
export function isQueueSessionSteerable(
  queueSessionId: string | undefined,
  work: { turns?: Record<string, number>; hiddenTurns?: Record<string, boolean> } | undefined,
): boolean {
  return isQueueSessionRunning(queueSessionId, work?.turns) && work?.hiddenTurns?.[queueSessionId!] !== true
}

/**
 * Returns whether a queued row's Steer/Send action button should be enabled.
 * While a turn is running, steerability (`canSteer`) gates the button so hidden
 * peer-Bot delegation turns disable Steer instead of falling back to idle `send`.
 */
export function canSteerOrSendQueueRow(running: boolean, canSteer: boolean, canSendIdle: boolean): boolean {
  return running ? canSteer : canSendIdle
}

function isPendingInboxItem(item: { id?: string; live?: boolean }): boolean {
  return item.live === true || (typeof item.id === 'string' && item.id.startsWith('inbox:'))
}

/**
 * Excludes queued rows whose `source.rpcId` has already appeared in the committed
 * chat transcript (`item.requestId`), preventing brief double rendering while the
 * host's debounced `live` snapshot catches up with an immediate `message` event.
 * Pending room inbox items (`live: true` / `id: 'inbox:*'`) are ignored so they
 * never hide queued messages from `QueuedMessagesBody`.
 */
export function dedupeClaimedQueueRows(
  queueRows: readonly QueuedMessage[],
  items: readonly { id?: string; kind?: string; requestId?: string; live?: boolean }[],
): QueuedMessage[] {
  if (queueRows.length === 0 || items.length === 0) return queueRows.slice()
  const claimedIds = new Set<string>()
  for (const item of items) {
    if (
      item.kind === 'user'
      && !isPendingInboxItem(item)
      && typeof item.requestId === 'string'
      && item.requestId !== ''
    ) {
      claimedIds.add(item.requestId)
    }
  }
  if (claimedIds.size === 0) return queueRows.slice()
  return queueRows.filter(row => {
    const rpcId = row.source?.rpcId
    return typeof rpcId !== 'string' || rpcId === '' || !claimedIds.has(rpcId)
  })
}

/**
 * Filters pending room inbox rows (`kind: 'user'`, `live: true`, `id: 'inbox:*'`)
 * out of transcript items when the same queued message is already represented in
 * `queueRows` (matched by `inbox:${row.id}` or `source.rpcId`), preventing
 * double-rendering (including for queued room rows without `rpcId`) while
 * preserving non-queued live items such as steered `nextStep` rows.
 */
export function filterQueuedPendingInboxItems<T extends { id?: string; kind?: string; requestId?: string; live?: boolean }>(
  items: readonly T[],
  queueRows: readonly QueuedMessage[],
): T[] {
  if (items.length === 0 || queueRows.length === 0) return items as T[]
  const queuedIds = new Set<string>()
  const queuedRpcIds = new Set<string>()
  for (const row of queueRows) {
    if (typeof row.id === 'string' && row.id !== '') queuedIds.add(`inbox:${row.id}`)
    const rpcId = row.source?.rpcId
    if (typeof rpcId === 'string' && rpcId !== '') queuedRpcIds.add(rpcId)
  }
  if (queuedIds.size === 0 && queuedRpcIds.size === 0) return items as T[]
  const filtered = items.filter(item => {
    if (item.kind !== 'user' || item.live !== true) return true
    if (typeof item.id !== 'string' || !item.id.startsWith('inbox:')) return true
    if (queuedIds.has(item.id)) return false
    if (typeof item.requestId === 'string' && item.requestId !== '' && queuedRpcIds.has(item.requestId)) return false
    return true
  })
  return filtered.length === items.length ? (items as T[]) : filtered
}

/**
 * Optimistically removes a deleted/withdrawn group-room pending inbox row
 * (`kind: 'user'`, `live: true`, `id: 'inbox:*'`) from cached `page.items`
 * matched by `inbox:${itemId}` or `requestId === rpcId`, preventing it from
 * resurfacing as a ghost transcript bubble if `team.sessionQueues` updates
 * before `room-chat` refreshes.
 */
export function prunePendingInboxItem<T extends { id?: string; kind?: string; requestId?: string; live?: boolean }>(
  items: readonly T[],
  itemId: string,
  rpcId?: string,
): T[] {
  if (items.length === 0) return items as T[]
  const inboxId = itemId !== '' ? `inbox:${itemId}` : ''
  const targetRpcId = typeof rpcId === 'string' && rpcId !== '' ? rpcId : ''
  if (inboxId === '' && targetRpcId === '') return items as T[]
  const filtered = items.filter(item => {
    if (item.kind !== 'user' || item.live !== true) return true
    if (typeof item.id !== 'string' || !item.id.startsWith('inbox:')) return true
    if (inboxId !== '' && item.id === inboxId) return false
    if (targetRpcId !== '' && item.requestId === targetRpcId) return false
    return true
  })
  return filtered.length === items.length ? (items as T[]) : filtered
}

/**
 * Optimistically removes group-room pending inbox rows (`kind: 'user'`, `live: true`,
 * `id: 'inbox:*'`) whose queued rows dropped between `prevQueueRows` and `nextQueueRows`
 * (e.g. deleted from another device), preventing them from briefly flashing as ghost
 * transcript bubbles while `room-chat` refreshes.
 */
export function pruneDroppedRoomPendingInbox<T extends { id?: string; kind?: string; requestId?: string; live?: boolean }>(
  items: readonly T[],
  prevQueueRows: readonly QueuedMessage[],
  nextQueueRows: readonly QueuedMessage[],
): T[] {
  if (items.length === 0 || prevQueueRows.length === 0) return items as T[]
  const nextIds = new Set<string>()
  const nextRpcIds = new Set<string>()
  for (const row of nextQueueRows) {
    if (typeof row.id === 'string' && row.id !== '') nextIds.add(row.id)
    const rpcId = row.source?.rpcId
    if (typeof rpcId === 'string' && rpcId !== '') nextRpcIds.add(rpcId)
  }
  const droppedInboxIds = new Set<string>()
  const droppedRpcIds = new Set<string>()
  for (const row of prevQueueRows) {
    const id = typeof row.id === 'string' ? row.id : ''
    const rpcId = typeof row.source?.rpcId === 'string' ? row.source.rpcId : ''
    const stillPresent = (id !== '' && nextIds.has(id)) || (rpcId !== '' && nextRpcIds.has(rpcId))
    if (stillPresent) continue
    if (id !== '') droppedInboxIds.add(`inbox:${id}`)
    if (rpcId !== '') droppedRpcIds.add(rpcId)
  }
  if (droppedInboxIds.size === 0 && droppedRpcIds.size === 0) return items as T[]
  const filtered = items.filter(item => !(
    item.kind === 'user'
    && item.live === true
    && typeof item.id === 'string'
    && item.id.startsWith('inbox:')
    && (droppedInboxIds.has(item.id) || (typeof item.requestId === 'string' && item.requestId !== '' && droppedRpcIds.has(item.requestId)))
  ))
  return filtered.length === items.length ? (items as T[]) : filtered
}

/**
 * Detects whether a group-room queue row dropped between `prevQueueRows` and
 * `nextQueueRows` (e.g. deleted from desktop) while a matching `live: true`
 * `inbox:*` row still remains in `page.items`, signaling that `room-chat`
 * should refresh so the stale inbox row does not resurface as a ghost bubble.
 */
export function hasDroppedRoomPendingInbox(
  items: readonly { id?: string; kind?: string; requestId?: string; live?: boolean }[],
  prevQueueRows: readonly QueuedMessage[],
  nextQueueRows: readonly QueuedMessage[],
): boolean {
  return pruneDroppedRoomPendingInbox(items, prevQueueRows, nextQueueRows) !== items
}

/**
 * Resolves the user-facing error message for a non-silent queue action failure.
 * Preserves specific host/transport error messages (e.g. permission refused,
 * read-only, offline) and falls back to the action-specific concurrency message
 * when no error reason is provided or on `session/steer-unavailable`.
 */
export function resolveQueueErrorMessage(
  error: { code?: string; message?: string } | unknown,
  fallbackMessage: string,
): string {
  const code = typeof error === 'object' && error !== null && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined
  if (code === 'session/steer-unavailable') return fallbackMessage
  const rawMessage = error instanceof Error
    ? error.message
    : typeof error === 'object' && error !== null && 'message' in error && typeof (error as { message?: unknown }).message === 'string'
      ? (error as { message: string }).message
      : undefined
  const trimmed = rawMessage?.trim()
  return trimmed !== undefined && trimmed !== '' ? trimmed : fallbackMessage
}

/**
 * Retires local outbox entries that have already been admitted into the host's
 * `sessionQueues` (matched by `source.rpcId === entry.item.localId`) so a queued
 * follow-up never duplicates in both the transcript and the queue dock.
 */
export function reconcileQueuedOutbox(pending: Outgoing[], queueRows: readonly QueuedMessage[]): Outgoing[] {
  if (pending.length === 0 || queueRows.length === 0) return pending
  const queuedRpcIds = new Set<string>()
  for (const row of queueRows) {
    const rpcId = row.source?.rpcId
    if (typeof rpcId === 'string' && rpcId !== '') queuedRpcIds.add(rpcId)
  }
  if (queuedRpcIds.size === 0) return pending
  const filtered = pending.filter(entry => entry.item.localId === undefined || !queuedRpcIds.has(entry.item.localId))
  return filtered.length === pending.length ? pending : filtered
}

/**
 * Marks outbox entries whose `localId` has been observed in `sessionQueues` so
 * cross-device deletion or cancellation can later retire them cleanly.
 */
export function markObservedQueuedOutbox(pending: Outgoing[], queueRows: readonly QueuedMessage[]): Outgoing[] {
  if (pending.length === 0 || queueRows.length === 0) return pending
  const queuedRpcIds = new Set<string>()
  for (const row of queueRows) {
    const rpcId = row.source?.rpcId
    if (typeof rpcId === 'string' && rpcId !== '') queuedRpcIds.add(rpcId)
  }
  if (queuedRpcIds.size === 0) return pending
  let changed = false
  const next = pending.map(entry => {
    if (entry.item.localId === undefined || !queuedRpcIds.has(entry.item.localId)) {
      return entry
    }
    if (entry.observedInQueue === true && entry.droppedFromQueueAtRead === undefined) {
      return entry
    }
    changed = true
    const { droppedFromQueueAtRead: _cleared, ...rest } = entry
    return { ...rest, observedInQueue: true }
  })
  return changed ? next : pending
}

/**
 * Retires outbox entries that were previously observed in `sessionQueues` and
 * have since disappeared from `sessionQueues` while the session is idle
 * (`activeTurn === false`), preventing ghost local bubbles on cross-device
 * deletion or cancellation while avoiding premature drops on:
 * - active turns / steered `next-step` items (`activeTurn === true`):
 *   `sessionQueues` only projects `next-turn` (not `next-step`), so while a turn
 *   is active we intentionally retain `observedInQueue` entries rather than risk
 *   hiding a steered `next-step` message mid-turn; if an item was instead deleted
 *   from another device during an active turn, its local bubble stays visible
 *   until the turn ends (`activeTurn === false`) and a subsequent `readChat`
 *   confirms no transcript echo,
 * - part rollovers where `page` still points to the previous session (`pageAligned === false`),
 * - claimed/sent items whose `live` queue removal arrived before a subsequent `readChat`
 *   could echo the committed `user/message` (`pageRead <= droppedFromQueueAtRead`).
 */
export function retireDroppedQueuedOutbox(
  pending: Outgoing[],
  queueRows: readonly QueuedMessage[],
  activeTurn: boolean,
  options?: {
    pageRead?: number
    currentRead?: number
    pageAligned?: boolean
  },
): Outgoing[] {
  if (pending.length === 0) return pending
  if (activeTurn) {
    let changed = false
    const cleared = pending.map(entry => {
      if (entry.droppedFromQueueAtRead === undefined) return entry
      changed = true
      const { droppedFromQueueAtRead: _dropped, ...rest } = entry
      return rest
    })
    return changed ? cleared : pending
  }
  if (options?.pageAligned === false) return pending
  const queuedRpcIds = new Set<string>()
  for (const row of queueRows) {
    const rpcId = row.source?.rpcId
    if (typeof rpcId === 'string' && rpcId !== '') queuedRpcIds.add(rpcId)
  }
  const pageRead = options?.pageRead
  const stampRead = options?.currentRead ?? pageRead
  let changed = false
  const next: Outgoing[] = []
  for (const entry of pending) {
    const stillQueued = entry.item.localId !== undefined && queuedRpcIds.has(entry.item.localId)
    if (entry.observedInQueue !== true || entry.item.localId === undefined || stillQueued) {
      if (entry.droppedFromQueueAtRead !== undefined) {
        changed = true
        const { droppedFromQueueAtRead: _dropped, ...rest } = entry
        next.push(rest)
      } else {
        next.push(entry)
      }
      continue
    }
    if (pageRead === undefined || stampRead === undefined) {
      changed = true
      continue
    }
    if (entry.droppedFromQueueAtRead === undefined) {
      changed = true
      next.push({ ...entry, droppedFromQueueAtRead: Math.max(pageRead, stampRead) })
      continue
    }
    if (pageRead > entry.droppedFromQueueAtRead) {
      changed = true
      continue
    }
    next.push(entry)
  }
  return changed ? next : pending
}
