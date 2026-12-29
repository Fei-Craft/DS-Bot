// Desktop-only lazy wrapper for ui/island.js: defers DynamicIsland, IslandPod, and
// IslandNotice until an active pod, connection notice, or memory notice actually renders,
// isolating chunk load failures inside a local compact ChatErrorBoundary with Retry reset.
import { createChunkLoader } from '../retryable-lazy.js'
import { createCompactLazy } from './compact-lazy.js'

const loadIsland = () => import('../../../../ds-bot/src/client/ui/island.js')
const loadChunk = createChunkLoader(loadIsland, 'island')
let resolved = null
let minAttempt = 0
let inflight = null

function loadIslandMod(attempt = 0) {
  if (resolved) return Promise.resolve(resolved)
  const next = Math.max(attempt, minAttempt)
  if (inflight && inflight.attempt === next) return inflight.p
  const p = Promise.resolve()
    .then(() => loadChunk(next))
    .then(
      mod => (resolved = mod),
      (err) => { minAttempt = Math.max(minAttempt, next + 1); throw err },
    )
    .finally(() => { if (inflight?.p === p) inflight = null })
  inflight = { attempt: next, p }
  return p
}

export const DynamicIsland = createCompactLazy({
  name: 'dynamic-island',
  loadMod: loadIslandMod,
  pick: m => m.DynamicIsland,
  getFallback: props => props?.pill ?? null,
})

export const IslandPod = createCompactLazy({
  name: 'island-pod',
  loadMod: loadIslandMod,
  pick: m => m.IslandPod,
})

export const IslandNotice = createCompactLazy({
  name: 'island-notice',
  loadMod: loadIslandMod,
  pick: m => m.IslandNotice,
  silent: true,
  shouldRender: props => Boolean(props?.shown),
})
