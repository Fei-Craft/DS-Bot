import { Suspense, createElement as h } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'
import { SlotErrorBoundary } from '../slots.js'

const LazyMarkdown = createRetryableLazy(
  createChunkLoader(() => import('../markdown-renderer.js'), 'markdown-renderer'),
  mod => mod.FastMarkdown,
)

export function FastMarkdown(props) {
  const fallback = h('p', { style: { whiteSpace: 'pre-wrap' } }, props.children)
  return h(SlotErrorBoundary, { slotName: 'markdown', onRetry: LazyMarkdown.reset },
    h(Suspense, { fallback }, h(LazyMarkdown, props)))
}
