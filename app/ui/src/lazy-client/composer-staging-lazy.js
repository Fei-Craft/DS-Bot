// Desktop-only lazy wrapper for `composer-staging.js`: defers loading attachment
// staging, FileReader base64 fallback, and batch-limit validation until the user
// actually attaches or sends a file or image.
import { createChunkLoader } from '../retryable-lazy.js'

const baseLoadStaging = createChunkLoader(
  () => import('../composer-staging.js'),
  'composer-staging',
)

let loadedMod = null
let inFlight = null
let attempt = 0

const loadStaging = () => {
  if (loadedMod !== null) return Promise.resolve(loadedMod)
  if (inFlight !== null) return inFlight
  const currentAttempt = attempt
  inFlight = baseLoadStaging(currentAttempt).then(
    (mod) => {
      loadedMod = mod
      inFlight = null
      return mod
    },
    (err) => {
      inFlight = null
      attempt = currentAttempt + 1
      throw err
    },
  )
  return inFlight
}

export const stageSingleAttachment = async (...args) => (await loadStaging()).stageSingleAttachment(...args)
export const stageAttachmentItems = async (items, ...rest) => {
  if (!Array.isArray(items) || items.length === 0) {
    return { images: [], files: [], hadPreStaged: false, stagedById: new Map() }
  }
  return (await loadStaging()).stageAttachmentItems(items, ...rest)
}
