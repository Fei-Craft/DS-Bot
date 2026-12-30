// Desktop-only lazy wrapper for activity-row.js (aliased from EAGER_IMPORTERS via SCOPED_LAZY_ALIASES).
// The header ActivityIndicator loads in its own chunk after first paint; reducedMotion stays eager.
import { lazy, createElement as h, Suspense } from 'react'

let modPromise = null
const loadActivityRow = () => (modPromise ??= import('./activity-row.js'))

export { reducedMotion } from './motion.js'

const LazyActivityIndicator = lazy(() => loadActivityRow().then(mod => ({ default: mod.ActivityIndicator })))
export function ActivityIndicator(props) {
  return h(Suspense, { fallback: null }, h(LazyActivityIndicator, props))
}
