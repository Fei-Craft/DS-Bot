// Desktop-only lazy wrapper for ui/island.js: keeps DynamicIsland and IslandPod out of the
// cold-start eager bundle while IslandLiveProvider / IslandLiveScope / IslandLiveNodes stay
// pre-mounted synchronously via ui/island-live.js (sharing the same IslandLiveContext).
import { createElement as h, Suspense } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/ui/island.js'),
  'island',
)

const LazyDynamicIsland = createRetryableLazy(loadMod, m => m.DynamicIsland)
const LazyIslandPod = createRetryableLazy(loadMod, m => m.IslandPod)

export function DynamicIsland(props) {
  return h(Suspense, { fallback: props.pill ?? null }, h(LazyDynamicIsland, props))
}

export function IslandPod(props) {
  return h(Suspense, { fallback: null }, h(LazyIslandPod, props))
}
