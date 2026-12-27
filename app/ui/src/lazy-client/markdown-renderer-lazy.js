import { Suspense, createElement as h, useSyncExternalStore } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'
import { SlotErrorBoundary } from '../slots.js'

const LazyMarkdown = createRetryableLazy(
  createChunkLoader(() => import('../markdown-renderer.js'), 'markdown-renderer'),
  mod => mod.FastMarkdown,
)

// Every block owns a SlotErrorBoundary, but the Markdown chunk is shared. Broadcast
// LazyMarkdown resets so retrying one block clears the failed state on all siblings.
const listeners = new Set()
const subscribe = listener => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
const getAttempt = () => LazyMarkdown.attempt()
function retryMarkdown() {
  LazyMarkdown.reset()
  for (const listener of [...listeners]) listener()
}

export function FastMarkdown(props) {
  const attempt = useSyncExternalStore(subscribe, getAttempt, getAttempt)
  const fallback = h('p', { style: { whiteSpace: 'pre-wrap' } }, props.children)
  return h(SlotErrorBoundary, { slotName: 'markdown', resetKey: attempt, retryCount: attempt, onRetry: retryMarkdown },
    h(Suspense, { fallback }, h(LazyMarkdown, props)))
}
