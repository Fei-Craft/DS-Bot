// Strict Kotlin-parity host classification matching
// `mobile/plugins/android-native/DsBotRelaySockets.kt` (`normalizeHost`, `isLoopbackHost`,
// `isLocalRelayHost`). Pure ES module with zero Node built-ins.

const SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i
const STRICT_IPV4_OCTET_RE = /^(?:0|[1-9]\d{0,2})$/
const IPV6_CHARS_RE = /^[0-9a-f:.]+$/
const ULA_IPV6_RE = /^f[cd][0-9a-f]{2}:/
const MAPPED_LOOPBACK_IPV6_RE = /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/
const COMPAT_LOOPBACK_IPV6_RE = /^::7f[0-9a-f]{2}:[0-9a-f]{1,4}$/
const INVALID_RAW_HOST_RE = /[\s/@?#\u0000-\u001f\u007f]/

function extractRawHost(hostOrUrl: string): string | undefined {
  if (typeof hostOrUrl !== 'string' || hostOrUrl.length === 0) return undefined
  if (SCHEME_RE.test(hostOrUrl)) {
    try {
      const parsed = new URL(hostOrUrl)
      return parsed.hostname.length > 0 ? parsed.hostname : undefined
    } catch {
      return undefined
    }
  }
  if (INVALID_RAW_HOST_RE.test(hostOrUrl)) return undefined
  return hostOrUrl
}

/**
 * Normalizes a hostname or URL to a lowercase, bracket-stripped host string.
 * Returns `''` for malformed URLs, unmatched brackets, or strings with whitespace/delimiters.
 */
export function normalizeHost(hostOrUrl: string): string {
  const raw = extractRawHost(hostOrUrl)
  if (raw === undefined) return ''
  const lower = raw.toLowerCase()
  const hasOpen = lower.startsWith('[')
  const hasClose = lower.endsWith(']')
  if (hasOpen !== hasClose) return ''
  const stripped = hasOpen ? lower.slice(1, -1) : lower
  if (stripped.length === 0 || stripped.includes('[') || stripped.includes(']')) return ''
  return stripped
}

function parseStrictIpv4(host: string): readonly [number, number, number, number] | undefined {
  const parts = host.split('.')
  if (parts.length !== 4) return undefined
  const octets: number[] = []
  for (const part of parts) {
    if (!STRICT_IPV4_OCTET_RE.test(part)) return undefined
    const value = Number(part)
    if (value < 0 || value > 255) return undefined
    octets.push(value)
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!]
}

function canonicalizeIpv6(host: string): string | undefined {
  if (!host.includes(':') || !IPV6_CHARS_RE.test(host)) return undefined
  try {
    const parsed = new URL(`http://[${host}]`)
    const hostname = parsed.hostname.toLowerCase()
    if (!hostname.startsWith('[') || !hostname.endsWith(']')) return undefined
    return hostname.slice(1, -1)
  } catch {
    return undefined
  }
}

/**
 * Returns true for loopback hosts (`localhost`, `::1`, and strict IPv4 `127.0.0.0/8`).
 */
export function isLoopbackHost(hostOrUrl: string): boolean {
  const host = normalizeHost(hostOrUrl)
  if (host.length === 0) return false
  if (host === 'localhost') return true
  const ipv6 = canonicalizeIpv6(host)
  if (ipv6 !== undefined) return ipv6 === '::1'
  const ipv4 = parseStrictIpv4(host)
  return ipv4 !== undefined && ipv4[0] === 127
}

/**
 * Stricter loopback/unspecified check used to prevent untrusted host plugins from
 * steering mobile clients toward local phone ports (`localhost`, `*.localhost`,
 * `127/8`, `::1`, `0.0.0.0`, `::`, and IPv4-mapped loopback/unspecified forms).
 */
export function isLoopbackOrUnspecifiedHost(hostOrUrl: string): boolean {
  const host = normalizeHost(hostOrUrl)
  if (host.length === 0) return false
  if (host === 'localhost' || host === 'localhost.' || host.endsWith('.localhost') || host.endsWith('.localhost.')) {
    return true
  }
  const ipv6 = canonicalizeIpv6(host)
  if (ipv6 !== undefined) {
    return ipv6 === '::1'
      || ipv6 === '::'
      || ipv6 === '::ffff:0:0'
      || MAPPED_LOOPBACK_IPV6_RE.test(ipv6)
      || COMPAT_LOOPBACK_IPV6_RE.test(ipv6)
  }
  const ipv4 = parseStrictIpv4(host)
  if (ipv4 === undefined) return false
  return ipv4[0] === 127 || (ipv4[0] === 0 && ipv4[1] === 0 && ipv4[2] === 0 && ipv4[3] === 0)
}

/**
 * Returns true if `hostOrUrl` resolves to a strict CGNAT / Tailscale IPv4 (`100.64.0.0/10`).
 */
export function isTailscaleCgnatHost(hostOrUrl: string): boolean {
  const host = normalizeHost(hostOrUrl)
  if (host.length === 0) return false
  const ipv4 = parseStrictIpv4(host)
  return ipv4 !== undefined && ipv4[0] === 100 && ipv4[1] >= 64 && ipv4[1] <= 127
}

/**
 * Exact Kotlin parity with `DsBotRelaySockets.isLocalRelayHost`:
 * allows cleartext `ws://` only to `localhost`, `::1`, IPv6 ULA (`fc00::/7`),
 * loopback (`127/8`), RFC1918 (`10/8`, `172.16/12`, `192.168/16`),
 * link-local (`169.254/16`), and CGNAT/Tailscale (`100.64/10`).
 */
export function isLocalRelayHost(hostOrUrl: string): boolean {
  const host = normalizeHost(hostOrUrl)
  if (host.length === 0) return false
  if (host === 'localhost') return true
  const ipv6 = canonicalizeIpv6(host)
  if (ipv6 !== undefined) {
    return ipv6 === '::1' || ULA_IPV6_RE.test(ipv6)
  }
  const ipv4 = parseStrictIpv4(host)
  if (ipv4 === undefined) return false
  const [a, b] = ipv4
  return a === 10
    || a === 127
    || (a === 192 && b === 168)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 169 && b === 254)
    || (a === 100 && b >= 64 && b <= 127)
}

/** Infers the fallback network scope of a host or URL for legacy single-server entries. */
export function classifyHostScope(hostOrUrl: string): 'loopback' | 'lan' | 'vpn' | 'wan' {
  if (isLoopbackOrUnspecifiedHost(hostOrUrl)) return 'loopback'
  if (isTailscaleCgnatHost(hostOrUrl)) return 'vpn'
  if (isLocalRelayHost(hostOrUrl)) return 'lan'
  return 'wan'
}
