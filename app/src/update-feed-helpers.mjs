// Shared zero-dependency helpers for GitHub release discovery, Atom/SHA256SUMS parsing,
// and structured update failure classification across macOS, Windows, and Linux updaters.

export const GITHUB_RELEASES_ATOM_URL = 'https://github.com/Fei-Craft/DS-Bot/releases.atom'
export const GITHUB_LATEST_RELEASE_WEB_URL = 'https://github.com/Fei-Craft/DS-Bot/releases/latest'
export const GITHUB_RELEASE_DOWNLOAD_BASE = 'https://github.com/Fei-Craft/DS-Bot/releases/download'
export const GITHUB_RELEASE_TAG_BASE = 'https://github.com/Fei-Craft/DS-Bot/releases/tag'
export const SUMS_ASSET = 'SHA256SUMS.txt'

const SAFE_TAG_RE = /^[A-Za-z0-9._+-]+$/u
const ATOM_TAG_HREF_RE = /\/releases\/tag\/([^"'\s<>/?#]+)/u
const RELEASES_TAG_PATH_RE = /\/releases\/tag\/([^/?#]+)\/?$/u

const XML_ENTITIES = {
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  amp: '&',
}

export function decodeXmlEntities(text) {
  return String(text ?? '').replace(/&(?:#x([0-9a-f]+)|#(\d+)|(lt|gt|quot|apos|amp));/giu, (match, hex, dec, named) => {
    if (named) return XML_ENTITIES[named.toLowerCase()] ?? match
    const cp = hex ? Number.parseInt(hex, 16) : Number.parseInt(dec, 10)
    return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)
      ? String.fromCodePoint(cp)
      : match
  })
}

/** Decode XML text content while preserving literal `<![CDATA[...]]>` segments intact. */
export function decodeXmlText(raw) {
  const text = String(raw ?? '')
  if (!text.includes('<![CDATA[')) return decodeXmlEntities(text)
  let out = ''
  let lastIndex = 0
  const cdataRe = /<!\[CDATA\[([\s\S]*?)\]\]>/gu
  let match
  while ((match = cdataRe.exec(text)) !== null) {
    if (match.index > lastIndex) out += decodeXmlEntities(text.slice(lastIndex, match.index))
    out += match[1]
    lastIndex = match.index + match[0].length
  }
  if (lastIndex < text.length) out += decodeXmlEntities(text.slice(lastIndex))
  return out
}

export function isSafeTag(tag) {
  return typeof tag === 'string' && tag.length > 0 && !tag.includes('..') && SAFE_TAG_RE.test(tag)
}

export function isSafeSingleName(name) {
  return typeof name === 'string' && name !== '' && name !== '.' && name !== '..'
    && !name.includes('/') && !name.includes('\\') && !name.includes('\0')
}

export function isHttpsUrl(url) {
  if (typeof url !== 'string' || url.trim() === '') return false
  try {
    return new URL(url).protocol === 'https:'
  } catch {
    return false
  }
}

export function parseVersion(version) {
  if (typeof version !== 'string') return null
  const value = version.replace(/^v/u, '')
  const separator = value.indexOf('-')
  const core = separator < 0 ? value : value.slice(0, separator)
  const pre = separator < 0 ? null : value.slice(separator + 1).split('.')
  const parts = core.split('.')
  if (parts.length > 3 || parts.some(part => !/^\d+$/u.test(part)) || pre?.some(part => !/^[0-9A-Za-z-]+$/u.test(part))) return null
  return {
    core: [0, 1, 2].map(index => (index < parts.length ? BigInt(parts[index]) : 0n)),
    pre,
  }
}

export function normalizeUpdateChannel(value) {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  return normalized === 'stable' || normalized === 'alpha' ? normalized : null
}

export function defaultUpdateChannel(current) {
  const parsed = parseVersion(current)
  return parsed !== null && parsed.pre !== null ? 'alpha' : 'stable'
}

export function isNewer(candidate, current) {
  const newer = parseVersion(candidate)
  const older = parseVersion(current)
  if (newer === null || older === null) return false
  for (let index = 0; index < 3; index += 1) {
    if (newer.core[index] !== older.core[index]) return newer.core[index] > older.core[index]
  }
  if (newer.pre === null) return older.pre !== null
  if (older.pre === null) return false
  for (let index = 0; index < Math.max(newer.pre.length, older.pre.length); index += 1) {
    const left = newer.pre[index]
    const right = older.pre[index]
    if (left === undefined) return false
    if (right === undefined) return true
    if (left === right) continue
    const leftNumeric = /^\d+$/u.test(left)
    const rightNumeric = /^\d+$/u.test(right)
    if (leftNumeric && rightNumeric) return BigInt(left) > BigInt(right)
    if (leftNumeric !== rightNumeric) return !leftNumeric
    return left > right
  }
  return false
}

export function isSameVersion(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (a === null || b === null) return false
  return !isNewer(left, right) && !isNewer(right, left)
}

export function compareVersionDesc(left, right) {
  if (isNewer(left, right)) return -1
  if (isNewer(right, left)) return 1
  return 0
}

export function isEligibleUpdate(candidate, current, channel) {
  const cand = parseVersion(candidate)
  const cur = parseVersion(current)
  if (cand === null || cur === null) return false
  const resolved = normalizeUpdateChannel(channel) ?? defaultUpdateChannel(current)
  if (resolved === 'stable' && cand.pre !== null) return false
  return isNewer(candidate, current)
}

export function cleanReleaseVersion(value) {
  if (typeof value !== 'string') return null
  const clean = value.trim().replace(/^v/u, '')
  return parseVersion(clean) !== null ? clean : null
}

/** Parse a `SHA256SUMS.txt` file into a map of filename -> lowercase 64-char hex digest. */
export function parseSha256Sums(text) {
  const result = new Map()
  if (typeof text !== 'string') return result
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line === '') continue
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/u.exec(line)
    if (match === null) continue
    result.set(match[2].trim(), match[1].toLowerCase())
  }
  return result
}

function extractEntryTagHref(block) {
  const linkRe = /<link\b([^>]*)\/?>/giu
  let fallbackHref = null
  let match
  while ((match = linkRe.exec(block)) !== null) {
    const attrs = match[1]
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')/iu.exec(attrs)
    if (!hrefMatch) continue
    const href = decodeXmlEntities(hrefMatch[1] ?? hrefMatch[2] ?? '')
    const tagMatch = ATOM_TAG_HREF_RE.exec(href)
    if (!tagMatch) continue
    const relMatch = /\brel\s*=\s*(?:"([^"]+)"|'([^']+)')/iu.exec(attrs)
    const rel = (relMatch?.[1] ?? relMatch?.[2] ?? '').trim().toLowerCase()
    if (rel === 'alternate') return tagMatch[1]
    if (fallbackHref === null) fallbackHref = tagMatch[1]
  }
  return fallbackHref
}

/** Parse a GitHub `releases.atom` XML document into `{ tag, version, title, notes }[]`. */
export function parseGitHubAtomEntries(xml) {
  if (typeof xml !== 'string' || xml.trim() === '') return []
  const entries = []
  const entryRe = /<entry\b[^>]*>([\s\S]*?)<\/entry>/giu
  let match
  while ((match = entryRe.exec(xml)) !== null) {
    const block = match[1]
    const rawTag = extractEntryTagHref(block)
    if (!rawTag) continue
    let tag
    try { tag = decodeURIComponent(rawTag) } catch { continue }
    if (!isSafeTag(tag)) continue
    const version = tag.trim().replace(/^v/u, '')
    if (parseVersion(version) === null) continue
    const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/iu.exec(block)
    const contentMatch = /<content\b[^>]*>([\s\S]*?)<\/content>/iu.exec(block)
    const title = titleMatch ? decodeXmlText(titleMatch[1]).trim() : tag
    const rawNotes = contentMatch ? decodeXmlText(contentMatch[1]).trim() : ''
    const notes = rawNotes === 'No content.' ? '' : rawNotes
    entries.push({ tag, version, title, notes })
  }
  return entries
}

const HTTP_ERROR_SNIPPET_MAX_BYTES = 2048

async function readResponseTextPrefix(response, maxBytes = HTTP_ERROR_SNIPPET_MAX_BYTES) {
  const reader = response?.body?.getReader?.()
  if (reader) {
    const decoder = new TextDecoder()
    let out = ''
    let remaining = maxBytes
    try {
      while (remaining > 0) {
        const { done, value } = await reader.read()
        if (done) break
        if (!(value instanceof Uint8Array) || value.byteLength === 0) continue
        const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value
        out += decoder.decode(slice, { stream: true })
        remaining -= slice.byteLength
      }
      out += decoder.decode()
    } finally {
      try { await reader.cancel() } catch { /* ignore cancel error */ }
    }
    return out
  }
  if (typeof response?.text === 'function') {
    return (await response.text()).slice(0, maxBytes)
  }
  return ''
}

/**
 * Create an HTTP status error preserving status metadata and tagging GitHub API rate
 * limits (HTTP 429 or HTTP 403 with exhausted rate-limit headers/body) without altering
 * the concise `HTTP <status>` log message.
 */
export async function makeHttpStatusError(response, messagePrefix = '') {
  const status = Number(response?.status) || 0
  const statusText = `HTTP ${String(status)}`
  const error = new Error(messagePrefix ? `${messagePrefix}: ${statusText}` : statusText)
  error.status = status
  error.statusCode = status
  const remaining = response?.headers?.get?.('x-ratelimit-remaining')
  const retryAfter = response?.headers?.get?.('retry-after')
  if (status === 429 || (status === 403 && (remaining === '0' || (typeof retryAfter === 'string' && retryAfter.trim() !== '')))) {
    error.code = 'ERR_UPDATE_RATE_LIMIT'
    return error
  }
  if (status === 403) {
    try {
      const snippet = await readResponseTextPrefix(response, HTTP_ERROR_SNIPPET_MAX_BYTES)
      if (/rate\s*limit|secondary rate|abuse\s+detection/iu.test(snippet)) {
        error.code = 'ERR_UPDATE_RATE_LIMIT'
      }
    } catch {
      // Ignore body read failure; keep HTTP 403 status error.
    }
  }
  return error
}

/**
 * Format an error for main-process logs, including the first distinct `cause` message/code
 * so wrapped `TypeError: fetch failed` errors remain diagnosable in logs.
 */
export function formatUpdateError(error) {
  if (!(error instanceof Error)) return String(error)
  const base = error.message || error.name || 'unknown error'
  const cause = error.cause
  if (cause && typeof cause === 'object') {
    const detail = (typeof cause.message === 'string' && cause.message.trim() !== '' && cause.message.trim() !== base)
      ? cause.message.trim()
      : (typeof cause.code === 'string' && cause.code.trim() !== '' ? cause.code.trim() : '')
    if (detail) return `${base} (${detail})`
  }
  return base
}

const PROXY_ERROR_CODES = new Set([
  'ERR_PROXY_CONNECTION_FAILED',
  'ERR_PROXY_AUTH_UNSUPPORTED',
  'ERR_UNEXPECTED_PROXY_AUTH',
  'ERR_NO_SUPPORTED_PROXIES',
  'ERR_MANDATORY_PROXY_CONFIGURATION_FAILED',
  'ERR_SOCKS_CONNECTION_FAILED',
])

const TIMEOUT_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'ERR_TIMED_OUT',
  'ERR_CONNECTION_TIMED_OUT',
  'ERR_SOCKET_CONNECTION_TIMEOUT',
])

const NETWORK_ERROR_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ECONNABORTED',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
  'UND_ERR_ABORTED',
  'ERR_INTERNET_DISCONNECTED',
  'ERR_NAME_NOT_RESOLVED',
  'ERR_CONNECTION_RESET',
  'ERR_CONNECTION_REFUSED',
  'ERR_CONNECTION_CLOSED',
  'ERR_CONNECTION_FAILED',
  'ERR_CONNECTION_ABORTED',
  'ERR_ADDRESS_UNREACHABLE',
  'ERR_TUNNEL_CONNECTION_FAILED',
  'ERR_SSL_PROTOCOL_ERROR',
  'ERR_CERT_AUTHORITY_INVALID',
  'ERR_CERT_COMMON_NAME_INVALID',
  'ERR_CERT_DATE_INVALID',
  'CERT_HAS_EXPIRED',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
])

const VERIFY_ERROR_CODES = new Set([
  'ERR_UPDATER_INVALID_SIGNATURE',
  'ERR_UPDATER_CHECKSUM_MISMATCH',
  'ERR_UPDATER_NO_CHECKSUM',
])

/**
 * Classify an updater error into a concise user-facing category so the About page can tell
 * the user whether GitHub was unreachable, timed out, rate-limited, rejected by a proxy,
 * returned a server error, or failed package verification.
 * @returns {'verify' | 'rate-limit' | 'proxy' | 'timeout' | 'network' | 'http' | null}
 */
export function classifyUpdateError(error) {
  if (error === null || error === undefined) return null
  const chain = []
  const seen = new Set()
  let cursor = error
  while (cursor !== null && cursor !== undefined && chain.length < 5) {
    if (typeof cursor === 'object') {
      if (seen.has(cursor)) break
      seen.add(cursor)
      chain.push(cursor)
      cursor = cursor.cause
    } else {
      chain.push({ message: String(cursor) })
      break
    }
  }

  const codes = new Set()
  const names = new Set()
  const statuses = new Set()
  const messageParts = []
  for (const item of chain) {
    if (typeof item.code === 'string' && item.code.trim() !== '') codes.add(item.code.trim().toUpperCase())
    if (typeof item.name === 'string' && item.name.trim() !== '') names.add(item.name.trim())
    const status = Number.isInteger(item.status) ? item.status : (Number.isInteger(item.statusCode) ? item.statusCode : null)
    if (status !== null && status > 0) statuses.add(status)
    if (typeof item.message === 'string' && item.message.trim() !== '') messageParts.push(item.message.trim())
  }
  const messages = messageParts.join(' | ')

  for (const code of codes) {
    if (VERIFY_ERROR_CODES.has(code)) return 'verify'
  }
  if (/\bsha-?(?:256|512)\b|checksum|digest|(?:checksum|hash|digest|sha-?(?:256|512)|signature|version|bundle|size)\s+mismatch|\bmismatch\s+for\b|codesign|\bplutil\b|\.app bundle in archive|Extracted executable is missing|Info\.plist|bundle identifier|bundle version|CFBundleExecutable|\bditto failed\b|invalid signature|signature verification/iu.test(messages)) {
    return 'verify'
  }

  if (codes.has('ERR_UPDATE_RATE_LIMIT') || statuses.has(429)) return 'rate-limit'
  if (/\bHTTP\s*429\b|status\s*code\s*429|rate\s*limit|too many requests|secondary rate/iu.test(messages)) {
    return 'rate-limit'
  }
  if ((statuses.has(403) || /\bHTTP\s*403\b|status\s*code\s*403/iu.test(messages))
    && (/x-ratelimit-remaining["']?\s*[:=]\s*["']?0\b|retry-after["']?\s*[:=]/iu.test(messages))) {
    return 'rate-limit'
  }

  if (statuses.has(407)) return 'proxy'
  for (const code of codes) {
    if (PROXY_ERROR_CODES.has(code)) return 'proxy'
  }
  if (/\bHTTP\s*407\b|proxy authentication|ERR_PROXY_CONNECTION_FAILED|ERR_PROXY_AUTH|ERR_UNEXPECTED_PROXY_AUTH|ERR_NO_SUPPORTED_PROXIES|ERR_MANDATORY_PROXY_CONFIGURATION_FAILED|ERR_SOCKS_CONNECTION_FAILED|upstream proxy rejected connect|socks[45] connect failed|socks5 proxy/iu.test(messages)) {
    return 'proxy'
  }

  if (names.has('TimeoutError')) return 'timeout'
  for (const code of codes) {
    if (TIMEOUT_ERROR_CODES.has(code)) return 'timeout'
  }
  if (/timed?\s*out|ERR_TIMED_OUT|ERR_CONNECTION_TIMED_OUT|headers timed out/iu.test(messages)) {
    return 'timeout'
  }

  for (const code of codes) {
    if (NETWORK_ERROR_CODES.has(code)) return 'network'
  }
  if (/\bfetch failed\b|\bnetwork\b|\boffline\b|socket hang up|getaddrinfo|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ECONNABORTED|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ERR_CONNECTION_|ERR_ADDRESS_UNREACHABLE|ERR_TUNNEL_CONNECTION_FAILED|ERR_SSL_|ERR_CERT_|Bad response:\s*502|\bTLS\b|\bSSL\b|certificate/iu.test(messages)) {
    return 'network'
  }

  for (const status of statuses) {
    if (status >= 400) return 'http'
  }
  if (/\bHTTP\s*[45]\d\d\b|status\s*code\s*[45]\d\d/iu.test(messages)) {
    return 'http'
  }

  return null
}

function isTrustedGitHubWebUrl(url) {
  if (!isHttpsUrl(url)) return false
  try {
    return new URL(url).hostname.toLowerCase() === 'github.com'
  } catch {
    return false
  }
}

function isTrustedGitHubAssetUrl(url) {
  if (!isHttpsUrl(url)) return false
  try {
    const host = new URL(url).hostname.toLowerCase()
    return host === 'github.com' || host.endsWith('.githubusercontent.com')
  } catch {
    return false
  }
}

async function fetchAtomEntriesWeb(fetch, current, signal, isStale) {
  try {
    const res = await fetch(GITHUB_RELEASES_ATOM_URL, {
      headers: {
        accept: 'application/xml, application/atom+xml, text/xml, */*',
        'user-agent': `DS-Bot/${current}`,
      },
      ...(signal ? { signal } : {}),
    })
    if (isStale()) return null
    if (!res?.ok || (res.url && !isTrustedGitHubWebUrl(res.url)) || typeof res.text !== 'function') return null
    const xml = await res.text()
    if (isStale() || typeof xml !== 'string' || !/<feed\b/iu.test(xml)) return null
    return parseGitHubAtomEntries(xml)
  } catch {
    return null
  }
}

async function fetchLatestTagWeb(fetch, current, signal, isStale) {
  try {
    const res = await fetch(GITHUB_LATEST_RELEASE_WEB_URL, {
      headers: {
        accept: 'application/json',
        'user-agent': `DS-Bot/${current}`,
      },
      ...(signal ? { signal } : {}),
    })
    if (isStale()) return null
    if (!res?.ok || (res.url && !isTrustedGitHubWebUrl(res.url))) return null
    if (typeof res.json === 'function') {
      try {
        const data = await res.json()
        if (isStale()) return null
        if (typeof data?.tag_name === 'string' && isSafeTag(data.tag_name.trim())) {
          return data.tag_name.trim()
        }
      } catch {
        // Fall through to redirect URL inspection if HTML was returned.
      }
    }
    if (typeof res.url === 'string') {
      const match = RELEASES_TAG_PATH_RE.exec(res.url)
      if (match) {
        try {
          const decoded = decodeURIComponent(match[1])
          if (isSafeTag(decoded)) return decoded
        } catch {
          return null
        }
      }
    }
    return null
  } catch {
    return null
  }
}

/**
 * Resolve the highest eligible GitHub release containing `assetNameForVersion(version)`
 * using `github.com` web endpoints (`releases.atom`, `/releases/latest`, and `SHA256SUMS.txt`)
 * when `api.github.com` fails (for example due to unauthenticated IP rate limits on shared
 * VPN/proxy exits or transient API errors). Fails closed if neither web endpoint can prove
 * release visibility for the active channel, or if `SHA256SUMS.txt` fails with a non-404 error.
 */
export async function resolveGitHubAssetFromWebFallback({
  current,
  channel,
  assetNameForVersion,
  fetch,
  signal,
  apiError,
  isStale = () => false,
}) {
  const [atomEntries, latestTag] = await Promise.all([
    fetchAtomEntriesWeb(fetch, current, signal, isStale),
    fetchLatestTagWeb(fetch, current, signal, isStale),
  ])
  if (isStale()) return { stale: true, found: undefined }
  if (atomEntries === null && latestTag === null) throw apiError

  const atomByTag = new Map((atomEntries ?? []).map(entry => [entry.tag, entry]))
  const resolvedChannel = normalizeUpdateChannel(channel) ?? defaultUpdateChannel(current)
  let candidates = []
  let sawCurrentOrNewerStableInAtom = false
  let latestIsStable = false

  if (resolvedChannel === 'stable') {
    // Contract: DS Bot always suffixes prereleases (e.g. -alpha.N), whereas GitHub's /releases/latest
    // pointer can lag behind a newly published stable tag. Merge both sources and probe descending
    // SemVer (Atom omits GitHub's prerelease boolean, so SemVer `pre === null` is the discriminator).
    const latestVer = latestTag ? cleanReleaseVersion(latestTag) : null
    latestIsStable = latestVer !== null && parseVersion(latestVer)?.pre === null
    const seen = new Set()
    if (latestIsStable && isEligibleUpdate(latestVer, current, 'stable')) {
      seen.add(latestTag)
      candidates.push({
        tag: latestTag,
        version: latestVer,
        notes: atomByTag.get(latestTag)?.notes ?? '',
      })
    }
    for (const entry of atomEntries ?? []) {
      const parsed = parseVersion(entry.version)
      if (parsed === null || parsed.pre !== null) continue
      if (parseVersion(current) !== null && !isNewer(current, entry.version)) {
        sawCurrentOrNewerStableInAtom = true
      }
      if (!isEligibleUpdate(entry.version, current, 'stable') || seen.has(entry.tag)) continue
      seen.add(entry.tag)
      candidates.push({ tag: entry.tag, version: entry.version, notes: entry.notes })
    }
    candidates.sort((a, b) => compareVersionDesc(a.version, b.version))

    if (candidates.length === 0) {
      if (!latestIsStable && !sawCurrentOrNewerStableInAtom) throw apiError
      return { stale: false, found: undefined }
    }
  } else {
    const byTag = new Map()
    for (const entry of atomEntries ?? []) {
      if (!isEligibleUpdate(entry.version, current, 'alpha')) continue
      if (!byTag.has(entry.tag)) {
        byTag.set(entry.tag, { tag: entry.tag, version: entry.version, notes: entry.notes })
      }
    }
    if (latestTag && isSafeTag(latestTag) && !byTag.has(latestTag)) {
      const latestVer = cleanReleaseVersion(latestTag)
      if (latestVer && isEligibleUpdate(latestVer, current, 'alpha')) {
        byTag.set(latestTag, { tag: latestTag, version: latestVer, notes: '' })
      }
    }
    candidates = [...byTag.values()].sort((a, b) => compareVersionDesc(a.version, b.version))
    if (candidates.length === 0 && (atomEntries === null || (atomEntries.length === 0 && latestTag === null))) {
      throw apiError
    }
  }

  for (const candidate of candidates) {
    if (isStale()) return { stale: true, found: undefined }
    const assetName = assetNameForVersion(candidate.version)
    if (!isSafeSingleName(assetName)) continue
    const encodedTag = encodeURIComponent(candidate.tag)
    const encodedAsset = encodeURIComponent(assetName)
    const sumsUrl = `${GITHUB_RELEASE_DOWNLOAD_BASE}/${encodedTag}/${SUMS_ASSET}`
    const sumsResponse = await fetch(sumsUrl, {
      headers: { 'user-agent': `DS-Bot/${current}` },
      ...(signal ? { signal } : {}),
    })
    if (isStale()) return { stale: true, found: undefined }
    if (sumsResponse.status === 404) continue
    if (!sumsResponse.ok) throw await makeHttpStatusError(sumsResponse)
    if (sumsResponse.url && !isTrustedGitHubAssetUrl(sumsResponse.url)) {
      throw new Error(`${SUMS_ASSET} redirected to an untrusted URL`)
    }
    if (typeof sumsResponse.text !== 'function') {
      throw new Error(`${SUMS_ASSET} response is unreadable`)
    }
    const sums = parseSha256Sums(await sumsResponse.text())
    if (isStale()) return { stale: true, found: undefined }
    if (!sums.has(assetName)) continue
    return {
      stale: false,
      found: {
        version: candidate.version,
        tag: candidate.tag,
        assetName,
        zipUrl: `${GITHUB_RELEASE_DOWNLOAD_BASE}/${encodedTag}/${encodedAsset}`,
        sumsUrl,
        page: `${GITHUB_RELEASE_TAG_BASE}/${encodedTag}`,
        releaseNotes: candidate.notes,
      },
    }
  }

  if (resolvedChannel === 'alpha' && atomEntries === null) throw apiError
  if (resolvedChannel === 'stable' && ((!latestIsStable && !sawCurrentOrNewerStableInAtom) || (candidates.length > 0 && atomEntries === null))) {
    throw apiError
  }
  return { stale: false, found: undefined }
}
