import { createContext } from 'react'

export const MarkdownImageSession = /* @__PURE__ */ createContext(null)

export function normalizeMarkdownImageContext(value) {
  if (typeof value === 'string') {
    const sessionId = value.trim()
    return sessionId ? { sessionId, botId: undefined, baseDir: undefined } : null
  }
  if (!value || typeof value !== 'object') return null
  const sessionId = typeof value.sessionId === 'string' ? value.sessionId.trim() : ''
  if (!sessionId) return null
  const botId = typeof value.botId === 'string' && value.botId.trim() !== '' ? value.botId.trim() : undefined
  const baseDir = typeof value.baseDir === 'string' && value.baseDir.trim() !== '' ? value.baseDir.trim() : undefined
  return { sessionId, botId, baseDir }
}

export function isLocalMarkdownImage(src) {
  let path = src?.trim().split(/[?#]/, 1)[0]
  if (!path || /^[/\\]{2}/.test(path)) return false
  try { path = decodeURIComponent(path) } catch { /* keep raw if malformed % */ }
  return /^(?:file:\/\/|[a-z]:[/\\])/i.test(path) || !/^[a-z][a-z\d+.-]*:/i.test(path)
}

function isAbsoluteOrHomePath(path) {
  return /^(?:file:\/\/|\/|\\|~(?:[/\\]|$)|[a-z]:[/\\])/i.test(path)
}

// Joins a relative URI-encoded Markdown image target onto a filesystem `baseDir` by
// percent-encoding `baseDir` segments first so the host (`cleanLocalTarget`) remains
// the single authoritative decoder and special characters (`#`, `?`, `%`) in folder names survive.
export function resolveMarkdownImagePath(src, baseDir) {
  if (typeof src !== 'string') return src
  const trimmed = src.trim()
  if (!baseDir || trimmed === '') return trimmed
  const cut = trimmed.search(/[?#]/)
  const rawPath = cut === -1 ? trimmed : trimmed.slice(0, cut)
  let decoded = rawPath
  try { decoded = decodeURIComponent(rawPath) } catch { /* keep raw if malformed % */ }
  if (isAbsoluteOrHomePath(decoded)) return trimmed
  const slashBase = baseDir.replace(/\\/g, '/')
  const leadingSlash = slashBase.startsWith('/')
  const normalizedBase = slashBase.replace(/\/+$/, '')
  if (!leadingSlash && (normalizedBase === '' || normalizedBase === '.')) return trimmed
  const rawBaseSegments = normalizedBase.split('/').filter(Boolean)
  const driveRoot = !leadingSlash && /^[a-z]:$/i.test(rawBaseSegments[0] ?? '')
  const encodedBaseSegments = rawBaseSegments.map((seg, idx) => (driveRoot && idx === 0 ? seg : encodeURIComponent(seg)))
  const rawRelSegments = rawPath.replace(/\\/g, '/').split('/')
  const parts = []
  for (const segment of [...encodedBaseSegments, ...rawRelSegments]) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      const floor = driveRoot ? 1 : 0
      if (parts.length > floor && parts.at(-1) !== '..') {
        parts.pop()
      } else if (!leadingSlash && !driveRoot) {
        parts.push('..')
      }
    } else {
      parts.push(segment)
    }
  }
  const result = `${leadingSlash ? '/' : ''}${parts.join('/')}`
  return result || trimmed
}
