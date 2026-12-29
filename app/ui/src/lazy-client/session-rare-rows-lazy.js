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
let inflightRareRows = null
let inflightAttempt = -1
let failedAttempt = -1

function loadRareRows(attempt = 0) {
  if (cachedRareRows !== null) return Promise.resolve(cachedRareRows)
  // A remounted transcript must not reuse a failed URL in Chromium's module map.
  attempt = Math.max(attempt, failedAttempt + 1)
  if (inflightRareRows !== null && inflightAttempt === attempt) return inflightRareRows
  inflightAttempt = attempt
  const promise = Promise.resolve()
    .then(() => rawLoadRareRows(attempt))
    .then((mod) => {
      cachedRareRows = mod
      for (const notify of subscribers) notify()
      return mod
    })
    .catch(error => {
      failedAttempt = Math.max(failedAttempt, attempt)
      throw error
    })
    .finally(() => {
      if (inflightRareRows === promise) {
        inflightRareRows = null
        inflightAttempt = -1
      }
    })
  inflightRareRows = promise
  return promise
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
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (mod || failed) {
      onGroupingReady?.(Boolean(mod))
      return
    }
    let live = true
    loadRareRows(attempt).catch(() => {
      if (!live) return
      if (attempt < 2) setAttempt(attempt + 1)
      else setFailed(true)
    })
    return () => { live = false }
  }, [mod, attempt, failed, onGroupingReady])
  return mod === null || !prepared ? fallback?.() : h(mod.ClassicGroupedRows, props)
}
ClassicGroupedRows.isReady = () => cachedRareRows !== null
export function prepareClassicTranscript(...args) {
  return cachedRareRows?.prepareClassicTranscript(...args)
}
