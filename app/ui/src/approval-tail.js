// Foreground DM & Classic Agent tool-approval tail card.
// Replaces the legacy composer-adjacent `approval-dock.js`: approvals now live in
// the conversation transcript tail via `ChatTail` / `RequestTail`, with `callId`
// deduplication against any inline approval card.
import { createElement as h } from 'react'
import { alwaysAllowScopeLabel, cleanApprovalReason, resolveApprovalReason } from '../../../ds-bot/src/client/approval-helpers.js'
import { matchApprovalShortcut, ToolApprovalCard } from '../../../ds-bot/src/client/approval-card.js'
import { foregroundApprovalsOf, isApprovalDrawnInSession } from '../../../ds-bot/src/client/approval-match.js'

export { alwaysAllowScopeLabel, cleanApprovalReason, foregroundApprovalsOf, matchApprovalShortcut, resolveApprovalReason }

const EMPTY_APPROVALS = Object.freeze([])
const EMPTY_BUCKET = Object.freeze({})

/**
 * Renders pending foreground DM or Classic Agent tool approvals in the transcript tail,
 * skipping any approval already drawn inline in the active session (fail-open when
 * `callId` is missing).
 */
export function ApprovalTail({ ctx }) {
  const { botId, sessionId, subagentSessionId = null, actions, readOnly = false, use } = ctx
  const targetSessionId = subagentSessionId ?? sessionId
  const approvals = use.work(work => work?.approvals) ?? EMPTY_APPROVALS
  const sessionCards = use.cards(state => state?.[targetSessionId] ?? EMPTY_BUCKET)
  const cardsForSession = sessionCards === EMPTY_BUCKET ? null : { [targetSessionId]: sessionCards }
  const pending = foregroundApprovalsOf(approvals, botId, sessionId, subagentSessionId)
    .filter(entry => !isApprovalDrawnInSession(cardsForSession, targetSessionId, entry))
  if (pending.length === 0) return null
  return pending.map(entry => h('div', { key: entry.id, className: 'bt-q-inline' },
    h(ToolApprovalCard, {
      approval: entry,
      actions,
      readOnly,
      shortcuts: true,
    })))
}
