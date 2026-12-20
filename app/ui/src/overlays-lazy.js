// Desktop-only retryable lazy shell for Overlays: keeps overlay orchestration,
// lazy modal wrappers, and idle preloading out of the first-paint eager JS bundle
// while keeping `coversConversation` synchronous and recovering cleanly from chunk errors.
import { createElement as h, Suspense } from 'react'
import { ChatErrorBoundary } from './error-boundary.js'
import { createChunkLoader, createRetryableLazy } from './retryable-lazy.js'

export const coversConversation = ui => Boolean(ui.newChat) || ui.inbox === true

const LazyOverlays = createRetryableLazy(
  createChunkLoader(() => import('./overlays-impl.js'), /\/overlays-impl(?:-[^/?#]+)?\.js(?:$|[?#])/i),
  mod => mod.Overlays,
)

export function Overlays(props) {
  return h(ChatErrorBoundary, {
    name: 'overlays',
    variant: 'compact',
    onRetry: () => LazyOverlays.reset(),
    actions: props?.actions,
  }, h(Suspense, { fallback: null }, h(LazyOverlays, props)))
}
