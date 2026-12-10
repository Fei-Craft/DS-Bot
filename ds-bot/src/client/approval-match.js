// Single-point adapter & deduplication helpers for tool approvals across DSH shell
// interactions, host approval entries, inline transcript cells, tail cards, and DynamicIsland.
//
// Field normalization contract:
//   - Host approval entries (`ds-bot/src/host/approvals.js`) use `tool` (NOT `toolName`).
//   - DSH shell `pendingInteraction` payloads may carry `tool` or `toolName`, and
//     `callId` or `toolCallId`.
//   - All renderers consume `approvalViewOf()` / `interactionApprovalOf()` so field
//     mismatches never silently drop tool labels or break matching.
//
// Fail-open deduplication safety rule:
//   - Inline approval cards report both `approvalCallKey(callId)` and `approvalCardKey(id)`
//     through `actions.noteCards`.
//   - When `callId` is missing on a pending interaction/approval, never assume an inline
//     card drew it — fail open and draw the tail card so an approval is never hidden.

const EMPTY_APPROVALS = Object.freeze([])

const nonEmptyString = value => (typeof value === 'string' && value.trim() !== '' ? value.trim() : '')

export const approvalCallKey = callId => {
  const id = nonEmptyString(callId)
  return id !== '' ? `approval:call:${id}` : ''
}

export const approvalCardKey = id => {
  const key = nonEmptyString(id)
  return key !== '' ? `approval:id:${key}` : ''
}

/**
 * Returns the deduplication keys an inline approval card reports to `actions.noteCards`.
 */
export function approvalNoteKeys(entry) {
  if (!entry || typeof entry !== 'object') return []
  const keys = []
  const byCall = approvalCallKey(entry.callId ?? entry.toolCallId)
  const byId = approvalCardKey(entry.id)
  if (byCall) keys.push(byCall)
  if (byId) keys.push(byId)
  return keys
}

/**
 * Normalizes a host approval entry or DSH interaction approval into the canonical view shape
 * consumed by `ToolApprovalCard`.
 */
export function approvalViewOf(entry) {
  if (!entry || typeof entry !== 'object') return null
  const tool = nonEmptyString(entry.tool) || nonEmptyString(entry.toolName)
  const callId = nonEmptyString(entry.callId ?? entry.toolCallId)
  const rawDetail = entry.detail && typeof entry.detail === 'object' ? entry.detail : {}
  const detail = rawDetail.code || rawDetail.text
    ? rawDetail
    : (nonEmptyString(entry.command) ? { ...rawDetail, code: String(entry.command) } : rawDetail)
  return {
    ...entry,
    id: entry.id ?? entry.key ?? (callId || 'approval'),
    callId: callId || undefined,
    tool,
    reason: typeof entry.reason === 'string' ? entry.reason : (typeof entry.message === 'string' ? entry.message : ''),
    displayReason: entry.displayReason,
    detail,
    alwaysAllow: entry.alwaysAllow,
    review: entry.review,
    answerable: entry.answerable !== false,
  }
}

/**
 * Adapts a DSH shell `pendingInteraction` (blocking approval/permission takeover) into a
 * normalized approval descriptor for `RequestTail` / `ToolApprovalCard`.
 * Returns `null` if `pendingInteraction` is not an approval interaction.
 */
export function interactionApprovalOf(pendingInteraction) {
  if (!pendingInteraction || typeof pendingInteraction !== 'object') return null
  if (pendingInteraction.kind !== 'approval') return null
  const tool = nonEmptyString(pendingInteraction.tool) || nonEmptyString(pendingInteraction.toolName)
  const callId = nonEmptyString(pendingInteraction.callId ?? pendingInteraction.toolCallId)
  const id = nonEmptyString(pendingInteraction.id) || nonEmptyString(pendingInteraction.requestId) || callId || 'interaction-approval'
  const key = nonEmptyString(pendingInteraction.key) || (callId ? `call:${callId}` : `id:${id}`)
  const answer = typeof pendingInteraction.answer === 'function'
    ? (choice) => pendingInteraction.answer(
      choice === 'allow' ? 'allowed-once' : choice === 'reject' ? 'rejected' : choice,
    )
    : (typeof pendingInteraction.resolve === 'function'
      ? (choice) => pendingInteraction.resolve(choice)
      : null)
  const approval = approvalViewOf({
    ...pendingInteraction,
    id,
    callId: callId || undefined,
    tool,
    answerable: answer !== null && pendingInteraction.answerable !== false,
  })
  return {
    key,
    id,
    callId,
    tool,
    reason: approval.reason,
    displayReason: approval.displayReason,
    detail: approval.detail,
    alwaysAllow: approval.alwaysAllow,
    answer,
    approval,
    raw: pendingInteraction,
  }
}

/**
 * Extracts a blocking question interaction from DSH shell `pendingInteraction`, or `null`.
 */
export function interactionQuestionOf(pendingInteraction) {
  if (!pendingInteraction || typeof pendingInteraction !== 'object') return null
  if (pendingInteraction.kind !== 'question') return null
  if (!Array.isArray(pendingInteraction.questions) || pendingInteraction.questions.length === 0) return null
  return pendingInteraction
}

/**
 * Checks whether an approval is already drawn inline in the transcript of `sessionId`.
 * Fail-open: when neither a non-empty `callId` nor `id` matches `shown`, returns `false`.
 */
export function isApprovalDrawnInSession(cardsState, sessionId, entry) {
  if (!cardsState || !sessionId || !entry) return false
  const bucket = cardsState[sessionId]
  if (!bucket) return false
  const byCall = approvalCallKey(entry.callId ?? entry.toolCallId)
  if (byCall && bucket[byCall] > 0) return true
  const byId = approvalCardKey(entry.id)
  if (byId && bucket[byId] > 0) return true
  return false
}

/**
 * Checks whether an approval is drawn inline in any of the given session IDs
 * (current session and Bot parts). Used by DynamicIsland to avoid double-rendering
 * an approval already shown in the active chat transcript.
 */
export function isApprovalDrawnInAny(cardsState, sessionIds, entry) {
  if (!cardsState || !entry || !Array.isArray(sessionIds)) return false
  for (const sid of sessionIds) {
    if (sid && isApprovalDrawnInSession(cardsState, sid, entry)) return true
  }
  return false
}

/**
 * Selects pending foreground DM or Classic Agent tool approvals (excludes group &
 * background-task approvals, which `HeaderPill` owns via `ApprovalIslandPod`).
 */
export function foregroundApprovalsOf(approvals, botId, sessionId = null, subagentSessionId = null) {
  if (!Array.isArray(approvals) || approvals.length === 0) return EMPTY_APPROVALS
  if (botId) {
    return approvals.filter(entry => entry
      && entry.botId === botId
      && !entry.taskId
      && !entry.roomId
      && entry.answerable !== false)
  }
  if (sessionId || subagentSessionId) {
    return approvals.filter(entry => entry
      && (
        (sessionId && (entry.sessionId === sessionId || entry.ownerSessionId === sessionId))
        || (subagentSessionId && (entry.sessionId === subagentSessionId || entry.ownerSessionId === subagentSessionId))
      )
      && !entry.botId
      && !entry.taskId
      && !entry.roomId
      && entry.answerable !== false)
  }
  return EMPTY_APPROVALS
}
