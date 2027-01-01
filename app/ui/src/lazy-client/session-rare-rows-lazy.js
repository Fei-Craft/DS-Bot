// Desktop-only lazy wrappers for rarely-rendered transcript rows split out of session-chat.js.
import { createElement as h, useEffect, useState, useSyncExternalStore } from 'react'
import { createChunkLoader } from '../retryable-lazy.js'
import { SlotErrorBoundary } from '../slots.js'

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

function importRareRows(retries) {
  // A failed URL stays in Chromium's module map. Share the entire retry
  // sequence so a screenful of cards can't each start their own requests.
  return rawLoadRareRows(nextAttempt++).catch(error => {
    if (!retries) throw error
    return importRareRows(retries - 1)
  })
}

function loadRareRows() {
  return rareRowsPromise ??= importRareRows(2).then(mod => {
    cachedRareRows = mod
    for (const notify of subscribers) notify()
    return mod
  }, error => {
    rareRowsPromise = null
    throw error
  })
}

function PendingRareRow() {
  const [error, setError] = useState(null)
  useEffect(() => { loadRareRows().catch(setError) }, [])
  if (error) throw error
  return null
}

const rareRow = name => function RareRow(props) {
  // Keep the subscription outside the error boundary so a sibling's
  // successful retry restores even rows that already showed an error.
  const mod = useSyncExternalStore(subscribe, snapshot, snapshot)
  return mod ? h(mod[name], props) : h(SlotErrorBoundary, { slotName: name }, h(PendingRareRow))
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
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (mod || failed) {
      if (!prepared) onGroupingReady?.(Boolean(mod))
      return
    }
    let live = true
    loadRareRows().catch(() => {
      if (live) setFailed(true)
    })
    return () => { live = false }
  }, [mod, failed, onGroupingReady, prepared])
  return mod === null || !prepared ? fallback?.() : h(mod.ClassicGroupedRows, props)
}
ClassicGroupedRows.isReady = () => cachedRareRows !== null
export function prepareClassicTranscript(...args) {
  return cachedRareRows?.prepareClassicTranscript(...args)
}
