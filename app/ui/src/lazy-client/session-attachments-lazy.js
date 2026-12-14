// Desktop-only lazy wrappers for attachment/image rows split out of session-chat.js.
import { createChunkLoader } from '../retryable-lazy.js'
import { createCompactLazy } from './compact-lazy.js'

const loadChunk = () => import('../session-attachments.js')
const CHUNK_PATTERN = /\/session-attachments(?:-[^/?#]+)?\.js(?:$|[?#])/i

export const UserAttachments = createCompactLazy({
  name: 'UserAttachments',
  load: loadChunk,
  chunkPattern: CHUNK_PATTERN,
  pick: m => m.UserAttachments,
  shouldRender: props => Array.isArray(props?.attachments) && props.attachments.length > 0,
})

export const AssistantImages = createCompactLazy({
  name: 'AssistantImages',
  load: loadChunk,
  chunkPattern: CHUNK_PATTERN,
  pick: m => m.AssistantImages,
  shouldRender: props => Array.isArray(props?.images) && props.images.length > 0,
})

const loadAttachmentModule = createChunkLoader(loadChunk, CHUNK_PATTERN)

export function loadAttachmentImage(...args) {
  return loadAttachmentModule(0)
    .catch(() => loadAttachmentModule(1))
    .then(mod => mod.loadAttachmentImage(...args))
    .catch(() => null)
}
