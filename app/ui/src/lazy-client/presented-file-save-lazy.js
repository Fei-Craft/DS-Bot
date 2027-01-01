// Desktop-only retryable lazy wrapper for presented-file-save.js so shared/file-chunks.js
// stays completely out of the cold-start eager JS closure until a download fallback is triggered.
import { createChunkLoader } from '../retryable-lazy.js'

const loadPresentedFileSaveChunk = createChunkLoader(
  () => import('../../../../ds-bot/src/client/presented-file-save.js'),
  /\/presented-file-save(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

let cachedModule = null
let inflightModule = null
let loadAttempt = 0

function loadPresentedFileSave() {
  if (cachedModule !== null) return Promise.resolve(cachedModule)
  if (inflightModule === null) {
    const attempt = loadAttempt
    inflightModule = loadPresentedFileSaveChunk(attempt)
      .then((mod) => {
        cachedModule = mod
        return mod
      })
      .catch((err) => {
        loadAttempt = attempt + 1
        throw err
      })
      .finally(() => {
        inflightModule = null
      })
  }
  return inflightModule
}

export async function savePresentedFile(target) {
  const mod = await loadPresentedFileSave()
  return mod.savePresentedFile(target)
}
