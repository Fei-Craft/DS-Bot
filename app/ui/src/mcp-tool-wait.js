// Notice for an MCP tool call that is slow or was cut off without a confirmed outcome.
// Kept apart from tool-card.js because Bot chats filter rows with these helpers
// synchronously, while tool-card.js loads lazily on the desktop.
import { createElement as h, useEffect, useState } from 'react'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { elapsedLabel, toolName as nameOfTool } from '../../../ds-bot/src/client/text.js'

const MCP_WAIT_MS = 120_000

export function phaseOf(block, fallback) {
  if (block?.kind === 'tool-result') return 'result'
  if (block?.phase === 'preparing' || block?.phase === 'start' || block?.phase === 'result') return block.phase
  return fallback ?? 'start'
}

export const isMcpToolCall = block => nameOfTool(block)?.startsWith('mcp__') === true

export const isInterruptedMcpCall = block => isMcpToolCall(block) && phaseOf(block) === 'result'
  && ['interrupted', 'ABORTED'].includes(block.error?.code)

const NO_WORK = select => select({ approvals: [] })

export function McpToolWait({ block, sessionId, useWork = NO_WORK }) {
  const name = nameOfTool(block)
  const interrupted = isInterruptedMcpCall(block)
  // The engine records tool/call before the approval gate, so the call is not with the
  // service while the user decides. The clock starts when the approval clears.
  const held = useWork(work => (work.approvals ?? []).some(entry => entry.sessionId === sessionId && entry.tool === name))
  const [resumedAt, setResumedAt] = useState(0)
  const [wasHeld, setWasHeld] = useState(held)
  if (held !== wasHeld) {
    setWasHeld(held)
    if (!held) setResumedAt(Date.now())
  }
  const pending = phaseOf(block) === 'start' && Number.isFinite(block.time)
  const start = pending ? Math.max(block.time, resumedAt) : null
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
