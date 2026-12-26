// Pure Classic Agent helpers and zero-UI tab hook shared by Classic UI modules
// and the desktop lazy wrapper (single source of truth, zero UI/icon/CSS imports).
import { useId, useState } from 'react'

export const CONTEXT_METER_SUBTLE_MIN_PCT = 70

export const isComputerToolName = name => name === 'cua' || name === 'cua_run_code' || name === 'computer_handoff' || String(name ?? '').startsWith('cua_driver_native__')

/**
 * Extracts a deduplicated catalog of child subagent sessions from a SessionLog's
 * snapshot projection (`log.projections.values.subagentCatalog`) and live `subagent/catalog` events.
 */
export function resolveSubagentCatalog(log) {
  const byId = new Map()
  const add = (raw) => {
    if (!raw || typeof raw !== 'object') return
    const childSessionId = typeof raw.id === 'string' && raw.id !== '' ? raw.id
      : (typeof raw.childId === 'string' && raw.childId !== '' ? raw.childId
        : (typeof raw.childSessionId === 'string' && raw.childSessionId !== '' ? raw.childSessionId
          : (typeof raw.sessionId === 'string' && raw.sessionId !== '' ? raw.sessionId : '')))
    if (!childSessionId) return
    const prev = byId.get(childSessionId) ?? {}
    const createdAt = Number.isFinite(raw.createdAt) ? raw.createdAt
      : (Number.isFinite(raw.childCreatedAt) ? raw.childCreatedAt : prev.createdAt)
    byId.set(childSessionId, {
      childSessionId,
      name: typeof raw.name === 'string' && raw.name !== '' ? raw.name : (prev.name ?? ''),
      mode: typeof raw.mode === 'string' && raw.mode !== '' ? raw.mode : (prev.mode ?? 'unknown'),
      label: typeof raw.label === 'string' && raw.label !== '' ? raw.label : (prev.label ?? ''),
      createdAt,
    })
  }
  const proj = log?.projections?.values?.subagentCatalog
  if (Array.isArray(proj)) {
    for (const item of proj) add(item)
  } else if (proj && typeof proj === 'object') {
    for (const item of Object.values(proj)) add(item)
  }
  for (const event of Array.isArray(log?.events) ? log.events : []) {
    if (event?.type === 'subagent/catalog') add(event.data)
  }
  return [...byId.values()]
}

/**
 * Computes context usage metrics for `ContextMeter`, returning `null` when no valid
 * positive context window is available.
 */
export function computeContextMeterState(pressure, breakdown) {
  const contextWindow = Number.isFinite(pressure?.contextWindow) && pressure.contextWindow > 0 ? pressure.contextWindow : 0
  if (contextWindow <= 0) return null
  const rawUsed = Number.isFinite(pressure?.projectedTokens)
    ? pressure.projectedTokens
    : (Number.isFinite(pressure?.pressureTokens) ? pressure.pressureTokens : null)
  const breakdownSum = breakdown
    ? (breakdown.systemTokens ?? 0) + (breakdown.toolsTokens ?? 0) + (breakdown.messageTokens ?? 0)
    : 0
  const usedTokens = rawUsed ?? (breakdownSum > 0 ? breakdownSum : 0)
  const ratio = Math.max(0, Math.min(1, usedTokens / contextWindow))
  const pct = Math.min(100, Math.round(ratio * 100))
  return { contextWindow, usedTokens, ratio, pct }
}

/**
 * Returns whether `ContextMeter` should render for the given pressure/breakdown and mode.
 * In subtle Bot mode, only surfaces once context pressure reaches the threshold.
 */
export function shouldShowContextMeter(pressure, breakdown, subtle = false) {
  const state = computeContextMeterState(pressure, breakdown)
  if (!state) return false
  return !subtle || state.pct >= CONTEXT_METER_SUBTLE_MIN_PCT
}

export function useClassicTab() {
  const id = useId()
  const [tab, setTab] = useState('conversation')
  return {
    id,
    tab,
    setTab,
    panelProps: panel => ({
      id: `${id}-panel-${panel}`,
      role: 'tabpanel',
      'aria-labelledby': `${id}-tab-${panel}`,
    }),
  }
}
