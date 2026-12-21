// Notice for an MCP tool call that is slow or was cut off without a confirmed outcome.
// Kept apart from tool-card.js because Bot chats filter rows with these helpers
// synchronously, while tool-card.js loads lazily on the desktop.
import { createElement as h, useEffect, useState } from 'react'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { elapsedLabel, toolName as nameOfTool } from '../../../ds-bot/src/client/text.js'

const MCP_WAIT_MS = 120_000

// Persist approval release times across transcript remounts/virtualization,
// but expire old entries so long-lived transcripts cannot grow this cache forever.
const APPROVAL_RESUMED_TTL_MS = 10 * 60_000
const APPROVAL_RESUMED_MAX = 1_000
const approvalResumedAt = new Map()
const pruneApprovalResumedAt = (at = Date.now()) => {
  for (const [key, resumedAt] of approvalResumedAt) {
    if (at - resumedAt > APPROVAL_RESUMED_TTL_MS) approvalResumedAt.delete(key)
  }
  while (approvalResumedAt.size > APPROVAL_RESUMED_MAX) {
    approvalResumedAt.delete(approvalResumedAt.keys().next().value)
  }
}
const resumedAtFor = key => {
  pruneApprovalResumedAt()
  return approvalResumedAt.get(key) ?? 0
}
const rememberResumedAt = (key, at) => {
  pruneApprovalResumedAt(at)
  approvalResumedAt.set(key, at)
  pruneApprovalResumedAt(at)
}

export function phaseOf(block, fallback) {
  if (block?.kind === 'tool-result') return 'result'
  if (block?.phase === 'preparing' || block?.phase === 'start' || block?.phase === 'result') return block.phase
  return fallback ?? 'start'
}

export const isMcpToolCall = block => nameOfTool(block)?.startsWith('mcp__') === true

export const isInterruptedMcpCall = block => isMcpToolCall(block) && phaseOf(block) === 'result'
  && ['interrupted', 'ABORTED', 'TOOL_OUTCOME_UNKNOWN'].includes(block.error?.code)

const NO_WORK = select => select({ approvals: [] })

export function McpToolWait({ block, sessionId, botId = null, turn = undefined, useWork = NO_WORK }) {
  const name = nameOfTool(block)
  const interrupted = isInterruptedMcpCall(block)
  // The engine records tool/call before the approval gate, so the call is not with the
  // service while the user decides. The clock starts when the approval clears.
  const callId = block?.callId ?? block?.toolCallId ?? null
  const parentCallId = block?.parentCallId ?? null
  const callTurn = typeof block?.turn === 'number' ? block.turn : turn
  const approvalCallIds = new Set([callId, parentCallId].filter(value => typeof value === 'string' && value !== ''))
  const approvalKey = [sessionId ?? '', botId ?? '', callId ?? name ?? '', typeof callTurn === 'number' ? callTurn : ''].join('|')
  const held = useWork(work => (work.approvals ?? []).some(entry => {
    if (!entry || entry.answerable === false || entry.roomId || entry.taskId) return false
    if (entry.sessionId && entry.sessionId !== sessionId) return false
    if (entry.callId) {
      // PTC child calls carry their child callId in the transcript, while the
      // approval record can be keyed by the enclosing run_code callId.
      if (!approvalCallIds.has(entry.callId)) return false
      if (botId && entry.botId && entry.botId !== botId) return false
      if (typeof entry.callTurn === 'number' && typeof callTurn === 'number' && entry.callTurn !== callTurn) return false
      return entry.tool === name
    }
    // Older approval records had no callId; retain the session+tool fallback.
    if (botId && entry.botId && entry.botId !== botId) return false
    return entry.tool === name
  }))
  const [resumedAt, setResumedAt] = useState(() => resumedAtFor(approvalKey))
  const [wasHeld, setWasHeld] = useState(held)
  useEffect(() => {
    if (held === wasHeld) return
    setWasHeld(held)
    if (!held) {
      const at = Date.now()
      rememberResumedAt(approvalKey, at)
      setResumedAt(at)
    }
  }, [approvalKey, held, wasHeld])
  const pending = phaseOf(block) === 'start' && Number.isFinite(block.time)
  const start = pending ? Math.max(block.time, resumedAt, resumedAtFor(approvalKey)) : null
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (start === null || held) return undefined
    // Nothing shows before the threshold, so the per-second refresh starts there.
    let tick
    const timer = setTimeout(() => {
      setNow(Date.now())
      tick = setInterval(() => setNow(Date.now()), 1000)
    }, Math.max(0, start + MCP_WAIT_MS - Date.now()))
    return () => {
      clearTimeout(timer)
      clearInterval(tick)
    }
  }, [start, held])
  const elapsed = start === null || held ? 0 : now - start
  if (!interrupted && elapsed < MCP_WAIT_MS) return null
  return h('div', { className: 'bt-event' },
    h('span', null, interrupted ? name : `${name} · ${elapsedLabel(elapsed)}`),
    h('span', { role: 'status' }, interrupted
      ? t('The outcome is unknown. Check the external service before retrying any write.')
      : t('Still waiting for a result. Check the external service before retrying any write.')))
}
