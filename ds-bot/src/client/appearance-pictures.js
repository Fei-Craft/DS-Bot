// Background picture blob decoding and bounded object-URL LRU cache. Extracted from
// appearance.js so desktop cold-start JS never loads image decoding/cache logic unless a
// team or chat actually uses a custom background image.
import { lruGet, lruSet } from '../shared/lru.js'

// Decode a data: URL directly into a Blob instead of calling fetch(data:), which is blocked
// by Content-Security-Policy connect-src 'self' in the desktop app window.
function dataUrlToBlob(url, fallbackMime = '') {
  if (typeof url !== 'string' || url.slice(0, 5).toLowerCase() !== 'data:') return null
  const comma = url.indexOf(',')
  if (comma === -1) return null
  const meta = url.slice(5, comma)
  const isBase64 = /;base64$/i.test(meta)
  const mime = (isBase64 ? meta.slice(0, -7) : meta).split(';')[0] || fallbackMime
  const payload = url.slice(comma + 1)
  try {
    let bytes
    if (isBase64) {
      if (typeof Uint8Array.fromBase64 === 'function') {
        bytes = Uint8Array.fromBase64(payload)
      } else {
        const binary = atob(payload)
        bytes = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
      }
    } else {
      bytes = new TextEncoder().encode(decodeURIComponent(payload))
    }
    return new Blob([bytes], { type: mime })
  } catch {
    return null
  }
}

// Pictures, loaded once per id and kept as object URLs: the id is the hash of the bytes.
// Ready object URLs are a bounded LRU. Views pin the picture they paint; eviction skips a
// pinned picture even when it is the oldest, because revoking its URL would blank the
// background underneath the current paint. A load still in flight holds no blob yet, so it
// does not evict one; failed loads live outside the blob cache and never displace one either.
const pictures = new Map()
const failedPictures = new Map()
const pinnedByOwner = new Map()
const pinCounts = new Map()
const MAX_PICTURES = 16
const MAX_LOADING_PICTURES = 16
const MAX_FAILED_PICTURES = 32
const RETRY_MS = 60_000

const revokePicture = (url) => {
  if (typeof URL?.revokeObjectURL !== 'function') return
  try { URL.revokeObjectURL(url) } catch { /* already revoked */ }
}

const retirePicture = (id) => {
  const entry = pictures.get(id)
  if (entry === undefined) return
  pictures.delete(id)
  if (entry.state === 'ready') revokePicture(entry.url)
}

const evictPictures = () => {
  let loading = 0
  let ready = 0
  for (const entry of pictures.values()) {
    if (entry.state === 'loading') loading += 1
    if (entry.state === 'ready') ready += 1
  }
  while (loading > MAX_LOADING_PICTURES) {
    let victim
    for (const [id, entry] of pictures) {
      if (entry.state === 'loading' && !pinCounts.has(id)) { victim = id; break }
    }
    if (victim === undefined) break
    retirePicture(victim)
    loading -= 1
  }
  while (ready > MAX_PICTURES) {
    let victim
    for (const [id, entry] of pictures) {
      if (entry.state === 'ready' && !pinCounts.has(id)) { victim = id; break }
    }
    if (victim === undefined) return
    retirePicture(victim)
    ready -= 1
  }
}

/**
 * Pin the picture a view paints. Changing an owner's picture holds the new pin before
 * releasing the old one, so eviction never sees the current background unpinned.
 * @param {unknown} owner - the view holding the pin
 * @param {string | undefined} id - the picture id, or undefined to release the owner's pin
 */
export function setPinnedPicture(owner, id) {
  const next = typeof id === 'string' && id !== '' ? id : undefined
  const previous = pinnedByOwner.get(owner)
  if (previous === next) return
  if (next !== undefined) {
    pinCounts.set(next, (pinCounts.get(next) ?? 0) + 1)
    pinnedByOwner.set(owner, next)
  } else {
    pinnedByOwner.delete(owner)
  }
  if (previous !== undefined) {
    const count = (pinCounts.get(previous) ?? 0) - 1
    if (count > 0) pinCounts.set(previous, count)
    else pinCounts.delete(previous)
  }
  evictPictures()
}

/** Drop every cached picture URL, and revoke a late load instead of caching it. */
export function disposePictureCache() {
  for (const id of pictures.keys()) retirePicture(id)
  pinnedByOwner.clear()
  pinCounts.clear()
  failedPictures.clear()
}

/**
 * @param {string} id
 * @param {(endpoint: string, payload: object) => Promise<any>} call - the plugin's `api/bot` call
 * @param {() => void} loaded - called once the picture is ready to paint
 * @returns {string | undefined} the picture's URL once loaded
 */
export function pictureUrl(id, call, loaded) {
  const known = lruGet(pictures, id)
  if (known?.state === 'ready') return known.url
  if (known?.state === 'loading') {
    if (typeof loaded === 'function') known.waiters.add(loaded)
    return undefined
  }
  const failedAt = lruGet(failedPictures, id)
  if (failedAt !== undefined && Date.now() - failedAt <= RETRY_MS) return undefined
  if (failedAt !== undefined) failedPictures.delete(id)
  const entry = { state: 'loading', waiters: new Set() }
  if (typeof loaded === 'function') entry.waiters.add(loaded)
  pictures.delete(id)
  pictures.set(id, entry)
  evictPictures()
  const failed = () => {
    if (pictures.get(id) !== entry) return
    pictures.delete(id)
    lruSet(failedPictures, id, Date.now(), MAX_FAILED_PICTURES)
  }
  void call('background-picture', { id }).then((picture) => {
    if (pictures.get(id) !== entry) return
    const blob = dataUrlToBlob(picture?.image, picture?.mime)
    if (blob === null) { failed(); return }
    let objectUrl
    try { objectUrl = URL.createObjectURL(blob) } catch { failed(); return }
    if (pictures.get(id) !== entry) { revokePicture(objectUrl); return }
    pictures.delete(id)
    pictures.set(id, { state: 'ready', url: objectUrl })
    evictPictures()
    for (const notify of entry.waiters) {
      try { notify() } catch { /* isolate one view's repaint error from other waiters */ }
    }
  }, failed)
  return undefined
}
