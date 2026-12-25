// Desktop-only lazy proxy for `ds-bot/src/client/activity-row.js` (~8 KB ActivityIndicator)
// so the session header can mount its running activity row on demand without pulling the
// whole indicator module into cold-start eager JS.
import { createElement as h, Suspense } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadActivityRow = createChunkLoader(
  () => import('../../../../ds-bot/src/client/activity-row.js'),
  'activity-row',
)

const LazyActivityIndicator = createRetryableLazy(loadActivityRow, m => m.ActivityIndicator)

export function ActivityIndicator(props) {
  return h(Suspense, { fallback: null }, h(LazyActivityIndicator, props))
}
