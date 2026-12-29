// Desktop-only lazy wrappers for rarely-rendered transcript rows split out of session-chat.js.
import { createElement as h, useEffect, useState, useSyncExternalStore } from 'react'
import { createChunkLoader, createLazyPass } from '../retryable-lazy.js'

const rawLoadRareRows = createChunkLoader(
  () => import('../session-rare-rows.js'),
  'session-rare-rows',
)
let cachedRareRows = null
const subscribers = new Set()
const subscribe = fn => {
  subscribers.add(fn)
  return () => subscribers.delete(fn)
}
const snapshot = () => cachedRareRows
let rareRowsPromise = null
let nextAttempt = 0

function loadRareRows() {
  // All rows share one import. Only a failure needs a fresh URL in Chromium's module map.
  return rareRowsPromise ??= rawLoadRareRows(nextAttempt++).then(mod => {
    cachedRareRows = mod
    for (const notify of subscribers) notify()
    return mod
  }, error => {
    rareRowsPromise = null
    throw error
  })
}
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
export function ClassicGroupedRows({ fallback, onGroupingReady, prepared, ...props }) {
  // A sibling row can recover the shared chunk after this transcript exhausted its retries.
  const mod = useSyncExternalStore(subscribe, snapshot, snapshot)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (mod || attempt >= 3) {
      onGroupingReady?.(Boolean(mod))
      return
    }
    let live = true
    loadRareRows().catch(() => {
      if (live) setAttempt(attempt + 1)
    })
    return () => { live = false }
  }, [mod, attempt, onGroupingReady])
  return mod === null || !prepared ? fallback?.() : h(mod.ClassicGroupedRows, props)
}
ClassicGroupedRows.isReady = () => cachedRareRows !== null
export function prepareClassicTranscript(...args) {
  return cachedRareRows?.prepareClassicTranscript(...args)
}
