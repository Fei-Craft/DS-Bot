import { maskSecrets } from '../../../../ds-bot/src/shared/secret-mask.js'
import type { QueuedContentBlock, QueuedMessage, QueuedMessageAttachment } from '../../connection.ts'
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
  return rows.filter(row => row != null && typeof row.id === 'string' && OWN_QUEUE_KINDS.has(row.source?.kind ?? ''))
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
    if ((block?.type === 'image' || block?.type === 'file') && block.attachment !== undefined) {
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
