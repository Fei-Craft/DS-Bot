// Desktop-only lazy wrappers for attachment/image rows split out of session-chat.js.
import { createElement as h, Suspense } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadSessionAttachments = createChunkLoader(
  () => import('../session-attachments.js'),
  /\/session-attachments(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyUserAttachments = createRetryableLazy(loadSessionAttachments, m => m.UserAttachments)
const LazyAssistantImages = createRetryableLazy(loadSessionAttachments, m => m.AssistantImages)

export function UserAttachments(props) {
  if (!props?.attachments || props.attachments.length === 0) return null
  return h(Suspense, { fallback: null }, h(LazyUserAttachments, props))
}

export function AssistantImages(props) {
  if (!Array.isArray(props?.images) || props.images.length === 0) return null
  return h(Suspense, { fallback: null }, h(LazyAssistantImages, props))
}

export function loadAttachmentImage(...args) {
  return loadSessionAttachments(0)
    .catch(() => loadSessionAttachments(1))
    .then(mod => mod.loadAttachmentImage(...args))
    .catch(() => null)
}
