// Desktop-only lazy wrappers for rarely-rendered transcript rows split out of session-chat.js.
import { createElement as h, useEffect, useState, useSyncExternalStore } from 'react'
import { createChunkLoader } from '../retryable-lazy.js'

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
const rareRow = name => function RareRow(props) {
  const mod = useSyncExternalStore(subscribe, snapshot, snapshot)
  useEffect(() => {
    // Stay mounted so a later successful import can reveal this row.
    if (!mod) loadRareRows().catch(() => {})
  }, [mod])
  return mod ? h(mod[name], props) : null
}

export const CompactionRow = rareRow('CompactionRow')
export const SessionEventRow = rareRow('SessionEventRow')
export const SessionEventGroupRow = rareRow('SessionEventGroupRow')
export const TurnTriggerRow = rareRow('TurnTriggerRow')
export const ContextInjectionRow = rareRow('ContextInjectionRow')
export const TurnStatusRow = rareRow('TurnStatusRow')
export const ModelRetryRow = rareRow('ModelRetryRow')
export const TurnErrorRow = rareRow('TurnErrorRow')
export const DeliverablesRow = rareRow('DeliverablesRow')
export const SessionChangesRow = rareRow('SessionChangesRow')
export const TurnProcessBar = rareRow('TurnProcessBar')

// Classic's main transcript must never be blank while this chunk loads or fails: keep
// rendering the eager fallback until grouping is ready, and retry a failed chunk.
export function ClassicGroupedRows({ fallback, onGroupingReady, prepared, ...props }) {
  // A sibling row can recover the shared chunk after this transcript exhausted its retries.
  const mod = useSyncExternalStore(subscribe, snapshot, snapshot)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (mod || attempt >= 3) {
      if (!prepared) onGroupingReady?.(Boolean(mod))
      return
    }
    let live = true
    loadRareRows().catch(() => {
      if (live) setAttempt(attempt + 1)
    })
    return () => { live = false }
  }, [mod, attempt, onGroupingReady, prepared])
  return mod === null || !prepared ? fallback?.() : h(mod.ClassicGroupedRows, props)
}
ClassicGroupedRows.isReady = () => cachedRareRows !== null
export function prepareClassicTranscript(...args) {
  return cachedRareRows?.prepareClassicTranscript(...args)
}
