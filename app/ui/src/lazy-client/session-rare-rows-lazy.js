// Desktop-only lazy wrappers for rarely-rendered transcript rows split out of session-chat.js.
import { createElement as h, useEffect, useState } from 'react'
import { createChunkLoader, createLazyPass } from '../retryable-lazy.js'

const loadRareRows = createChunkLoader(
  () => import('../session-rare-rows.js'),
  'session-rare-rows',
)
const lazy = name => createLazyPass(loadRareRows, name)

export const CompactionRow = lazy('CompactionRow')
export const SessionEventRow = lazy('SessionEventRow')
export const SessionEventGroupRow = lazy('SessionEventGroupRow')
export const TurnTriggerRow = lazy('TurnTriggerRow')
export const ContextInjectionRow = lazy('ContextInjectionRow')
export const TurnStatusRow = lazy('TurnStatusRow')
export const ModelRetryRow = lazy('ModelRetryRow')
export const TurnErrorRow = lazy('TurnErrorRow')
export const DeliverablesRow = lazy('DeliverablesRow')
export const SessionChangesRow = lazy('SessionChangesRow')
export const TurnProcessBar = lazy('TurnProcessBar')

// Classic's main transcript must never be blank while this chunk loads or fails: keep
// rendering the eager fallback until grouping is ready, and retry a failed chunk.
export function ClassicGroupedRows({ fallback, ...props }) {
  const [mod, setMod] = useState(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (mod !== null) return undefined
    let live = true
    loadRareRows(attempt).then((m) => { if (live) setMod(m) }, () => {
      if (live && attempt < 2) setAttempt(attempt + 1)
    })
    return () => { live = false }
  }, [mod, attempt])
  return mod === null ? fallback?.() : h(mod.ClassicGroupedRows, props)
}
