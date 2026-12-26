// Desktop-only lazy wrapper for ui/island.js: defers DynamicIsland, IslandPod, and
// IslandNotice until an active pod, connection notice, or memory notice actually renders.
import { createElement as h, Suspense } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/ui/island.js'),
  'island',
)

const LazyDynamicIsland = createRetryableLazy(loadMod, m => m.DynamicIsland)
const LazyIslandPod = createRetryableLazy(loadMod, m => m.IslandPod)
const LazyIslandNotice = createRetryableLazy(loadMod, m => m.IslandNotice)

export function DynamicIsland(props) {
  return h(Suspense, { fallback: props?.pill ?? null }, h(LazyDynamicIsland, props))
}

export function IslandPod(props) {
  return h(Suspense, { fallback: null }, h(LazyIslandPod, props))
}

export function IslandNotice(props) {
  if (!props?.shown) return null
  return h(Suspense, { fallback: null }, h(LazyIslandNotice, props))
}
