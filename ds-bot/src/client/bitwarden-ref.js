// Pure client-side mirror of the host Bitwarden reference parser. The secret cards use
// it to enable Save before a round trip; the host re-validates every reference.
const MAX_BITWARDEN_REFERENCE_LENGTH = 512
const PASSWORD_FIELD = 'password'
const BUILTIN_FIELDS = new Set([PASSWORD_FIELD, 'username', 'notes', 'uri', 'totp'])
const SHELL_META = '!&()*;<>?[]^`{|}~$\'"#'

function hasControlChars(value) {
  for (const ch of value) {
    const code = ch.codePointAt(0)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function hasShellMeta(value) {
  for (const ch of value) {
    if (SHELL_META.includes(ch)) return true
  }
  return false
}

function decodeSegment(raw) {
  if (typeof raw !== 'string' || raw === '') return null
  let decoded
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    return null
  }
  if (decoded === '' || decoded === '.' || decoded === '..' || decoded.includes('..')) return null
  if (decoded.includes('/') || decoded.includes('\\')) return null
  if (hasControlChars(decoded)) return null
  if (decoded.startsWith('-')) return null
  if (hasShellMeta(decoded)) return null
  if (decoded.includes('%')) return null
  try {
    if (encodeURIComponent(decoded) !== raw) return null
  } catch {
    return null
  }
  return decoded
}

export function parseBitwardenReference(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_BITWARDEN_REFERENCE_LENGTH) return null
  if (!value.startsWith('bw://')) return null
  const parts = value.slice(5).split('/')
  if (parts.length === 2) {
    const item = decodeSegment(parts[0])
    const field = decodeSegment(parts[1])
    if (item === null || field === null || !BUILTIN_FIELDS.has(field)) return null
    return { item, field, custom: false }
  }
  if (parts.length === 3 && parts[1] === 'field') {
    const item = decodeSegment(parts[0])
    const field = decodeSegment(parts[2])
    if (item === null || field === null) return null
    return { item, field, custom: true }
  }
  return null
}

export function isBitwardenReference(value) {
  return parseBitwardenReference(value) !== null
}

export function isValidBitwardenServerUrl(value) {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > 2048 || hasControlChars(trimmed) || /\s/.test(trimmed)) return false
  let url
  try {
    url = new URL(trimmed)
  } catch {
    return false
  }
  if (url.protocol !== 'https:') return false
  if (url.username !== '' || url['password'] !== '') return false
  if (url.search !== '' || url.hash !== '') return false
  if (url.hostname === '') return false
  return true
}
