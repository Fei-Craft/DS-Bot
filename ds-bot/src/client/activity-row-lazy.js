// Desktop-only lazy wrapper for activity-row.js (aliased from EAGER_IMPORTERS via SCOPED_LAZY_ALIASES).
// The header ActivityIndicator loads in its own chunk after first paint; reducedMotion stays eager.
import { lazy, createElement as h, Suspense } from 'react'

const CHUNK_RE = /\/activity-row(?:-(?!lazy(?:$|[.-]))[^/?#]+)?\.js(?:$|[?#])/i
let attempt = 0
let lastFailedUrl = null
let modPromise = null

const findChunkUrl = (err) => {
  for (const m of String(err?.message ?? err ?? '').matchAll(/(?:https?|dsh-app|file):\/\/[^\s'")]+/gi)) {
    if (CHUNK_RE.test(m[0])) return m[0]
  }
  try {
    const entries = globalThis.performance?.getEntriesByType?.('resource') ?? []
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const name = String(entries[i]?.name ?? '')
      if (CHUNK_RE.test(name)) return name
    }
  } catch {}
  return null
}

const bustUrl = (url, n) => {
  const hashIdx = url.indexOf('#')
  const hash = hashIdx >= 0 ? url.slice(hashIdx) : ''
  const base = hashIdx >= 0 ? url.slice(0, hashIdx) : url
  const qIdx = base.indexOf('?')
  if (qIdx < 0) return `${base}?retry=${n}${hash}`
  const params = new URLSearchParams(base.slice(qIdx + 1))
  params.set('retry', String(n))
  return `${base.slice(0, qIdx)}?${params}${hash}`
}

const importRow = () => {
  if (attempt > 0) {
    const url = lastFailedUrl || findChunkUrl(null)
    if (url) return import(/* @vite-ignore */ bustUrl(url, attempt))
  }
  return import('./activity-row.js')
}
const loadActivityRow = () => (modPromise ??= importRow().catch((err) => {
  lastFailedUrl = findChunkUrl(err) || lastFailedUrl
  attempt += 1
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
