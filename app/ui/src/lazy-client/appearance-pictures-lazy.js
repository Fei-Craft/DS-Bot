// Desktop-only retryable lazy wrapper for appearance-pictures.js: preserves the exact
// synchronous `pictureUrl` contract (returns `undefined` while loading and calls `loaded`
// once ready) while keeping background-image blob decoding & LRU caching out of cold start.
import { createChunkLoader } from '../retryable-lazy.js'

const loadPicturesChunk = createChunkLoader(
  () => import('../../../../ds-bot/src/client/appearance-pictures.js'),
  /\/appearance-pictures(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

let cachedMod = null
let inflightMod = null
let loadAttempt = 0
const pendingPins = new Map()
const pendingRequests = []

function loadPictures() {
  if (cachedMod !== null) return Promise.resolve(cachedMod)
  if (inflightMod === null) {
    const attempt = loadAttempt
    inflightMod = loadPicturesChunk(attempt)
      .then((mod) => {
        cachedMod = mod
        for (const [owner, id] of pendingPins) mod.setPinnedPicture(owner, id)
        pendingPins.clear()
        const requests = pendingRequests.splice(0)
        for (const req of requests) {
          const ready = mod.pictureUrl(req.id, req.call, req.loaded)
          if (ready !== undefined && typeof req.loaded === 'function') {
            try { req.loaded() } catch { /* isolate repaint callback error */ }
          }
        }
        return mod
      })
      .catch(() => {
        loadAttempt = attempt + 1
        pendingRequests.length = 0
        return null
      })
      .finally(() => {
        inflightMod = null
      })
  }
  return inflightMod
}

export function setPinnedPicture(owner, id) {
  if (cachedMod !== null) {
    cachedMod.setPinnedPicture(owner, id)
    return
  }
  const next = typeof id === 'string' && id !== '' ? id : undefined
  if (next === undefined) pendingPins.delete(owner)
  else pendingPins.set(owner, next)
}

export function disposePictureCache() {
  pendingPins.clear()
  pendingRequests.length = 0
  cachedMod?.disposePictureCache()
}

export function pictureUrl(id, call, loaded) {
  if (cachedMod !== null) return cachedMod.pictureUrl(id, call, loaded)
  pendingRequests.push({ id, call, loaded })
  void loadPictures()
  return undefined
}
