// Desktop-only lazy wrapper for activity-row.js (aliased from EAGER_IMPORTERS via SCOPED_LAZY_ALIASES).
// The header ActivityIndicator loads in its own chunk after first paint; reducedMotion stays eager.
import { lazy, createElement as h, Suspense } from 'react'

let modPromise = null
const loadActivityRow = () => (modPromise ??= import('./activity-row.js').catch((err) => {
  modPromise = null
  LazyActivityIndicator = makeLazy()
  throw err
}))

export { reducedMotion } from './motion.js'

function makeLazy() {
  return lazy(() => loadActivityRow().then(mod => ({ default: mod.ActivityIndicator })))
}
let LazyActivityIndicator = makeLazy()
export function ActivityIndicator(props) {
  return h(Suspense, { fallback: null }, h(LazyActivityIndicator, props))
}
