// Desktop-only lazy wrapper for Modal so closed dialogs stay out of the eager JS bundle.
import { createElement as h, Suspense } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const LazyModal = createRetryableLazy(
  createChunkLoader(() => import('../modal.js'), /\/modal(?:-[^/?#]+)?\.js(?:$|[?#])/i),
  mod => mod.Modal,
)

export function Modal(props) {
  if (!props?.open) return null
  return h(Suspense, { fallback: null }, h(LazyModal, props))
}
