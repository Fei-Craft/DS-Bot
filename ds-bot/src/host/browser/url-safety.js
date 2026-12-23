// Pure URL safety and diagnostic redaction helpers for Bot browsers.
// Kept free of @deepseek-ai/* imports so isolated browser worker child processes
// can load session.js and proxy.js directly under plain Node / ELECTRON_RUN_AS_NODE.
import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'

/** Whether a hostname targets a cloud instance metadata service (including IPv4-mapped IPv6). */
export function isMetadataBrowserHost(hostname) {
  const host = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '').replace(/\.$/, '')
  // WHATWG URL normalizes an IPv4-mapped IPv6 host to hex form (`::ffff:a9fe:a9fe`
  // for 169.254.169.254), so restore the dotted IPv4 before the metadata check or
  // the whole 169.254.0.0/16 range slips past in mapped spelling.
  const mapped = host.match(/^(?:(?:0+:){5}|::)ffff:(?:(\d+)\.(\d+)\.(\d+)\.(\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/)
  const ipv4Host = mapped && mapped[1] !== undefined ? `${mapped[1]}.${mapped[2]}.${mapped[3]}.${mapped[4]}`
    : mapped ? [parseInt(mapped[5], 16) >> 8, parseInt(mapped[5], 16) & 0xff, parseInt(mapped[6], 16) >> 8, parseInt(mapped[6], 16) & 0xff].join('.')
    : host
  return /^169\.254\.\d+\.\d+$/.test(ipv4Host)
    || ipv4Host === '168.63.129.16'
    || ipv4Host === '100.100.100.200'
    || /^fe[89ab][0-9a-f]:/.test(host)
    || host === 'fd00:ec2::254'
    || host === 'metadata.google.internal'
    || host === 'metadata.goog'
}

/**
 * Resolve a DNS hostname and check whether any returned address targets a cloud
 * metadata service. Preserves IP literals and local preview names (`localhost`,
 * `*.localhost`, `127.0.0.1`, `::1`) without unnecessary DNS lookups.
 */
export async function hostResolvesToMetadata(hostname, lookupFn = dnsLookup, timeoutMs = 1500) {
  const bare = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (!bare) return false
  if (isMetadataBrowserHost(bare)) return true
  if (isIP(bare) !== 0 || bare === 'localhost' || bare.endsWith('.localhost')) return false
  let timer
  try {
    const records = await Promise.race([
      lookupFn(bare, { all: true, verbatim: true }),
      new Promise(resolve => {
        timer = setTimeout(() => resolve(null), Math.max(1, timeoutMs))
        timer.unref?.()
      }),
    ])
    return Array.isArray(records) && records.some(r => typeof r?.address === 'string' && isMetadataBrowserHost(r.address))
  } catch {
    // Only pre-block when local DNS confirms a metadata address so proxy-only intranet hosts
    // remain reachable; direct-route transport guards (`proxy.js` / `proxy-bridge.mjs`) still
    // fail closed on unresolved DNS before dialing any TCP socket.
    return false
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** The only addresses `open_browser` and `browser_open` may open: credential-free http(s), never a metadata service. */
export function safeOpenBrowserUrl(value, { maxLength = 2000 } = {}) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '' || (maxLength > 0 && trimmed.length > maxLength)) return null
  let parsed
  try { parsed = new URL(trimmed) } catch { return null }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (parsed.username !== '' || parsed.password !== '') return null
  if (isMetadataBrowserHost(parsed.hostname)) return null
  return parsed.href
}

/** Request-layer URL check for the interactive browser (covers redirects, popups, iframes, and subresources). */
export function safeBrowserRequestUrl(value, { navigation = false } = {}) {
  if (typeof value !== 'string') return false
  let parsed
  try { parsed = new URL(value) } catch { return false }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    return parsed.username === '' && parsed.password === '' && !isMetadataBrowserHost(parsed.hostname)
  }
  if (!navigation && (parsed.protocol === 'ws:' || parsed.protocol === 'wss:')) {
    return parsed.username === '' && parsed.password === '' && !isMetadataBrowserHost(parsed.hostname)
  }
  if (parsed.protocol === 'blob:') {
    // Reject blob URLs carrying a cloud metadata origin; allow ordinary blob documents and subresources.
    try {
      const inner = new URL(parsed.pathname)
      if (isMetadataBrowserHost(inner.hostname)) return false
    } catch { /* opaque/null blob origin */ }
    return true
  }
  if (parsed.protocol === 'data:'
    || parsed.href === 'about:blank'
    || parsed.href === 'about:srcdoc'
    || parsed.protocol === 'chrome-error:'
    || parsed.protocol === 'chrome-extension:') {
    return true
  }
  return !navigation && parsed.protocol === 'about:'
}

const MAX_DIAGNOSTIC_URL_CHARS = 256

/** Redact credentials, query values, fragments, and non-http payloads before writing URLs to crash diagnostics. */
export function redactBrowserDiagnosticUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return ''
  const trimmed = rawUrl.trim()
  if (trimmed === '') return ''
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const suffix = parsed.search ? '?<redacted>' : ''
      let out = `${parsed.origin}${parsed.pathname}${suffix}`
      if (out.length > MAX_DIAGNOSTIC_URL_CHARS) {
        const budget = Math.max(16, MAX_DIAGNOSTIC_URL_CHARS - suffix.length - 1)
        out = `${out.slice(0, budget)}…${suffix}`
      }
      return out
    }
    if (parsed.protocol === 'about:' || parsed.protocol === 'chrome-error:') {
      const out = parsed.href.split(/[?#]/u)[0]
      return out.length > MAX_DIAGNOSTIC_URL_CHARS ? `${out.slice(0, MAX_DIAGNOSTIC_URL_CHARS - 1)}…` : out
    }
    return `${parsed.protocol}<redacted>`
  } catch {
    return '<invalid-url>'
  }
}

export const OPEN_BROWSER_BAD_URL = 'That address cannot open in your browser panel. Give a credential-free http(s) URL (a local preview such as http://localhost:5173/ works).'
