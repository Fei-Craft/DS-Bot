// Desktop-only lazy wrapper for ui/island.js: defers DynamicIsland, IslandPod, and
// IslandNotice until an active pod, connection notice, or memory notice actually renders,
// isolating chunk load failures inside a local compact ChatErrorBoundary with Retry reset.
import { createCompactLazy } from './compact-lazy.js'

const loadIsland = () => import('../../../../ds-bot/src/client/ui/island.js')

export const DynamicIsland = createCompactLazy({
  name: 'dynamic-island',
  load: loadIsland,
  chunkPattern: 'island',
  pick: m => m.DynamicIsland,
  getFallback: props => props?.pill ?? null,
})

export const IslandPod = createCompactLazy({
  name: 'island-pod',
  load: loadIsland,
  chunkPattern: 'island',
  pick: m => m.IslandPod,
})

export const IslandNotice = createCompactLazy({
  name: 'island-notice',
  load: loadIsland,
  chunkPattern: 'island',
  pick: m => m.IslandNotice,
  silent: true,
  shouldRender: props => Boolean(props?.shown),
})
