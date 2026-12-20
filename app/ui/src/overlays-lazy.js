// Desktop-only retryable lazy shell for Overlays: keeps overlay orchestration,
// lazy modal wrappers, and idle preloading out of the first-paint eager JS bundle
// while keeping `coversConversation` synchronous for layout consumers.
import { createElement as h, Suspense } from 'react'
import { createChunkLoader, createRetryableLazy } from './retryable-lazy.js'

export const coversConversation = ui => Boolean(ui.newChat) || ui.inbox === true

const LazyOverlays = createRetryableLazy(
  createChunkLoader(() => import('./overlays-impl.js'), /\/overlays-impl(?:-[^/?#]+)?\.js(?:$|[?#])/i),
  mod => mod.Overlays,
)

export function Overlays(props) {
  return h(Suspense, { fallback: null }, h(LazyOverlays, props))
}
