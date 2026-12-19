// Pure release-notes sponsor URL and provider ID validation helpers shared between
// runtime consumers (src/shared/release-notes.js) and the build-time generator
// (scripts/build-release-notes.mjs) without importing release-notes-generated.js.

export const SPONSOR_PROVIDER_ID = /^(?=.{1,64}$)[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u

function hasControlChar(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function isValidIpv4(host) {
  const parts = host.split('.')
  if (parts.length !== 4) return false
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/u.test(part)) return false
    if (Number(part) > 255) return false
  }
  return true
}

function isValidIpv6(inner) {
  if (!inner) return false
  const halves = inner.split('::')
  if (halves.length > 2) return false
  const parseSide = (side, allowIpv4Tail) => {
    if (side === '') return []
    const segs = side.split(':')
    const out = []
    for (let i = 0; i < segs.length; i += 1) {
      const seg = segs[i]
      if (allowIpv4Tail && i === segs.length - 1 && seg.includes('.')) {
        if (!isValidIpv4(seg)) return null
        out.push('0', '0')
      } else {
        if (!/^[0-9A-Fa-f]{1,4}$/.test(seg)) return null
        out.push(seg)
      }
    }
    return out
  }
  const left = parseSide(halves[0], halves.length === 1)
  if (left === null) return false
  const right = halves.length === 2 ? parseSide(halves[1], true) : []
  if (right === null) return false
  const total = left.length + right.length
  return halves.length === 2 ? total < 8 : total === 8
}

function isValidHostname(host) {
  if (!host || host.startsWith('.') || host.includes('..')) return false
  const raw = host.endsWith('.') ? host.slice(0, -1) : host
  if (raw === '' || raw.length > 253) return false
  const labels = raw.split('.')
  const last = labels[labels.length - 1]
  // Per WHATWG URL §3.5.3, a host ending in a numeric label is parsed strictly as IPv4.
  if (/^(?:0[Xx][0-9A-Fa-f]+|[0-9]+)$/.test(last)) return isValidIpv4(raw)
  // Restrict hostnames to explicit ASCII LDH labels (no `/iu` Unicode case folding, which
  // would admit U+212A `K` / U+017F `ſ`) so Node, browsers, and React Native 0.88 agree identically.
  for (const label of labels) {
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label)) return false
  }
  return true
}

function parseAuthority(authority) {
  if (!authority || authority.includes('@')) return null
  if (authority.startsWith('[')) {
    const match = /^\[([^\]]+)\](?::(\d{1,5}))?$/u.exec(authority)
    if (!match || !isValidIpv6(match[1])) return null
    if (match[2] !== undefined) {
      const port = Number(match[2])
      if (port < 1 || port > 65535) return null
    }
    return authority
  }
  if (authority.includes('[') || authority.includes(']')) return null
  const colonIdx = authority.indexOf(':')
  const host = colonIdx < 0 ? authority : authority.slice(0, colonIdx)
  if (!isValidHostname(host)) return null
  if (colonIdx >= 0) {
    const portStr = authority.slice(colonIdx + 1)
    if (!/^\d{1,5}$/u.test(portStr)) return null
    const port = Number(portStr)
    if (port < 1 || port > 65535) return null
  }
  return authority
}

/**
 * Validate an external https:// URL; rejects non-HTTPS schemes, authority-less forms
 * like `https:example.com`, embedded credentials, invalid hosts/ports, backslashes,
 * control chars, and malformed URLs, returning a canonical absolute URL consistently
 * across Node, browsers, and React Native's URL implementation.
 * @param {unknown} value
 * @returns {string | undefined}
 */
export function safeHttpsUrl(value) {
  if (typeof value !== 'string' || hasControlChar(value)) return undefined
  const trimmed = value.trim()
  if (trimmed.includes('\\') || /\s/u.test(trimmed)) return undefined
  const match = /^[Hh][Tt][Tt][Pp][Ss]:\/\/([^/?#]+)([/?#].*)?$/.exec(trimmed)
  if (!match) return undefined
  const authority = parseAuthority(match[1])
  if (authority === null) return undefined
  const rest = match[2] ?? ''
  const suffix = rest === '' ? '/' : rest.startsWith('/') ? rest : `/${rest}`
  const hashIdx = suffix.indexOf('#')
  const beforeHash = hashIdx >= 0 ? suffix.slice(0, hashIdx) : suffix
  const expectedHash = hashIdx >= 0 ? suffix.slice(hashIdx) : ''
  const queryIdx = beforeHash.indexOf('?')
  const expectedSearch = queryIdx >= 0 ? beforeHash.slice(queryIdx) : ''
  let originUrl
  try {
    // Validate the authority alone first so shims like React Native's URL cannot misparse
    // an `@` in the path/query (e.g. `https://modelgo.ai/a@b`) as embedded credentials.
    originUrl = new URL(`https://${authority}/`)
  } catch {
    return undefined
  }
  if (originUrl.protocol !== 'https:' || originUrl.hostname === '') return undefined
  if ((originUrl.username ?? '') !== '' || (originUrl.password ?? '') !== '') return undefined
  const base = originUrl.href.endsWith('/') ? originUrl.href.slice(0, -1) : originUrl.href
  const canonical = `${base}${suffix}`
  try {
    const parsed = new URL(canonical)
    if (
      parsed.protocol === 'https:'
      && parsed.hostname === originUrl.hostname
      && (parsed.username ?? '') === ''
      && (parsed.password ?? '') === ''
      && (parsed.search ?? '') === expectedSearch
      && (parsed.hash ?? '') === expectedHash
      && !(queryIdx >= 0 && !beforeHash.endsWith('/') && parsed.href.includes('/#'))
    ) {
      return parsed.href
    }
  } catch {
    // Fall through to authority-validated reconstruction for shims with path/query quirks.
  }
  return canonical
}
