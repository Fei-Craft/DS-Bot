// Desktop-only lazy wrapper for activity-row.js so the in-flight activity
// indicator stays out of the eager cold-start bundle.
import { createElement as h, Suspense } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const LazyActivityIndicator = createRetryableLazy(
  createChunkLoader(() => import('../../../../ds-bot/src/client/activity-row.js'), 'activity-row'),
  m => m.ActivityIndicator,
)

export function ActivityIndicator(props) {
  return h(Suspense, { fallback: null }, h(LazyActivityIndicator, props))
}
