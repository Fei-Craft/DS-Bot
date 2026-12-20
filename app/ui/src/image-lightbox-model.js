// Pure image filename derivation helpers shared by image-lightbox.js
// and the desktop lazy wrapper (single source of truth, zero UI imports).

export const MIME_TO_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/avif': 'avif',
  'image/svg+xml': 'svg',
}

export const IMAGE_NAME_RE = /^[^/\\:*?"<>|]+\.(?:png|jpe?g|webp|gif|bmp|avif|svg)$/i

export function defaultImageFilename(src, alt, explicitName) {
  const direct = typeof explicitName === 'string' ? explicitName.trim() : ''
  if (direct !== '') return direct.split(/[\\/]/).filter(Boolean).at(-1) || 'image.png'
  const cleanAlt = typeof alt === 'string' ? alt.trim() : ''
  if (IMAGE_NAME_RE.test(cleanAlt)) return cleanAlt
  if (typeof src === 'string' && src !== '' && !src.startsWith('data:') && !src.startsWith('blob:')) {
    const bare = src.split(/[?#]/, 1)[0]
    let decoded = bare
    try { decoded = decodeURIComponent(bare) } catch { /* keep raw */ }
    const seg = decoded.split(/[\\/]/).filter(Boolean).at(-1)
    if (seg && IMAGE_NAME_RE.test(seg)) return seg
  }
  const dataMatch = typeof src === 'string' ? /^data:(image\/[a-z\d.+-]+);/i.exec(src) : null
  const ext = dataMatch ? (MIME_TO_EXT[dataMatch[1].toLowerCase()] ?? 'png') : 'png'
  return `image.${ext}`
}
