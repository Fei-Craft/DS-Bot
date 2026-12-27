// Configuration and webhook URL validation.
//
// Secrets are read ONLY from the two DSH secret injection variables. They are
// never written to disk and never logged. Everything in this module is pure
// string validation: no DNS resolution and no network access happens here.
import os from 'node:os'
import { join, resolve } from 'node:path'

export const SECRET_URL_ENV = 'DSH_SECRET_GROKBOT_WEBHOOK_URL'
export const SECRET_KEY_ENV = 'DSH_SECRET_GROKBOT_WEBHOOK_KEY'
export const TEST_MODE_ENV = 'GROKBOT_BRIDGE_TEST_MODE'
export const TEST_HARNESS_URL_ENV = 'GROKBOT_BRIDGE_TEST_HARNESS_URL'
export const TEST_KEY_ENV = 'GROKBOT_BRIDGE_TEST_KEY'
export const STATE_DIR_ENV = 'GROKBOT_BRIDGE_STATE_DIR'
export const OWNER_ID_ENV = 'GROKBOT_BRIDGE_OWNER_ID'
export const ADOPT_URL_SCOPE_ENV = 'GROKBOT_BRIDGE_ADOPT_URL_SCOPE'

export const DEFAULT_STATE_DIR = join(os.homedir(), '.grokbot-bridge-mcp')
// Bound webhook URL and key lengths well below http.js's 16 KiB response read
// cap so complete secrets can never straddle the preview buffer boundary.
export const MAX_WEBHOOK_URL_LEN = 4096
export const MAX_WEBHOOK_KEY_LEN = 4096
const OWNER_ID_PATTERN = /^[\w .:/@-]{1,128}$/

// ---------------------------------------------------------------------------
// IP literal parsing (string form only, no resolution)
// ---------------------------------------------------------------------------

// Canonical dotted-decimal IPv4. Non-canonical numeric forms (leading zeros,
// hex/octal labels, single integers) return 'invalid' instead of null so the
// caller can reject them instead of treating them as hostnames.
export function parseIpv4(host) {
  if (!/^[\d.]+$/.test(host)) return null
  const parts = host.split('.')
  if (parts.length !== 4) return 'invalid'
  const octets = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return 'invalid'
    if (part.length > 1 && part.startsWith('0')) return 'invalid'
    const n = Number(part)
    if (n > 255) return 'invalid'
    octets.push(n)
  }
  return octets
}

// Expand a bracketless IPv6 literal to its 8 16-bit groups, or null when the
// string is not a valid IPv6 literal. Handles '::' compression and an embedded
// dotted IPv4 tail.
export function parseIpv6(host) {
  let input = host.toLowerCase()
  let ipv4Tail = null
  const lastColon = input.lastIndexOf(':')
  if (lastColon !== -1) {
    const tail = input.slice(lastColon + 1)
    if (tail.includes('.')) {
      const octets = parseIpv4(tail)
      if (!Array.isArray(octets)) return null
      ipv4Tail = octets
      input = input[lastColon - 1] === ':' ? input.slice(0, lastColon + 1) : input.slice(0, lastColon)
    }
  }
  if ((input.match(/::/g) ?? []).length > 1) return null
  const hasCompression = input.includes('::')
  const halves = input.split('::')
  const parseGroups = (text) => {
    if (text === '') return []
    const groups = text.split(':')
    if (groups.some(g => !/^[0-9a-f]{1,4}$/.test(g))) return null
    return groups.map(g => parseInt(g, 16))
  }
  let head
  let tailGroups
  if (hasCompression) {
    if (halves.length !== 2) return null
    head = parseGroups(halves[0])
    tailGroups = parseGroups(halves[1])
    if (head === null || tailGroups === null) return null
  } else {
    head = parseGroups(input)
    if (head === null) return null
    tailGroups = []
  }
  const tailLen = tailGroups.length + (ipv4Tail ? 2 : 0)
  const total = head.length + tailLen
  if (hasCompression ? total >= 8 : total !== 8) return null
  const missing = 8 - head.length - tailLen
  const groups = [...head, ...Array(missing).fill(0), ...tailGroups]
  if (ipv4Tail) {
    groups.push((ipv4Tail[0] << 8) | ipv4Tail[1], (ipv4Tail[2] << 8) | ipv4Tail[3])
  }
  return groups.length === 8 ? groups : null
}

function ipv4IsPublic(octets) {
  const [a, b] = octets
  if (a === 0) return false // "this network"
  if (a === 10) return false // RFC 1918
  if (a === 100 && b >= 64 && b <= 127) return false // CGNAT
  if (a === 127) return false // loopback
  if (a === 169 && b === 254) return false // link local
  if (a === 172 && b >= 16 && b <= 31) return false // RFC 1918
  if (a === 192 && b === 168) return false // RFC 1918
  if (a === 192 && b === 0) return false // IETF protocol assignments
  if (a === 198 && (b === 18 || b === 19)) return false // benchmark
  if (a >= 224) return false // multicast + reserved
  return true
}

function ipv6IsPublic(groups) {
  const first = groups[0]
  if (groups.every(g => g === 0)) return false // :: unspecified
  if (groups.slice(0, 7).every(g => g === 0) && groups[7] === 1) return false // ::1 loopback
  if ((first & 0xfe00) === 0xfc00) return false // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80) return false // fe80::/10 link local
  if ((first & 0xff00) === 0xff00) return false // ff00::/8 multicast
  // IPv4-mapped ::ffff:a.b.c.d — apply the IPv4 rules to the embedded tail.
  if (groups.slice(0, 5).every(g => g === 0) && groups[5] === 0xffff) {
    return ipv4IsPublic([(groups[6] >> 8) & 0xff, groups[6] & 0xff, (groups[7] >> 8) & 0xff, groups[7] & 0xff])
  }
  // Deprecated IPv4-compatible ::/96 and SIIT ::ffff:0:0:0/96.
  if (groups.slice(0, 6).every(g => g === 0)) return false
  if (groups.slice(0, 4).every(g => g === 0) && groups[4] === 0xffff && groups[5] === 0) return false
  // Transition mechanisms embed IPv4 reachability in ways the IPv4 rules
  // cannot see — a webhook endpoint never legitimately uses them.
  if (first === 0x64 && groups[1] === 0xff9b) return false // NAT64 64:ff9b::/96
  if (first === 0x2002) return false // 6to4 2002::/16
  if (first === 0x2001 && groups[1] === 0x0000) return false // Teredo 2001::/32
  if (first === 0x2001 && groups[1] === 0x0db8) return false // documentation 2001:db8::/32
  return true
}

// Well-known DNS-rebinding service suffixes — they exist precisely to resolve
// any hostname to arbitrary (often loopback/private) addresses. Static string
// blocking is what this bridge can honestly do: the webhook endpoint is a
// fixed, user-trusted configuration value, redirects are never followed and
// no tool can change the URL. A precise host allowlist gets added once the
// real official webhook hostname is known.
const REBINDING_SUFFIXES = ['nip.io', 'sslip.io', 'xip.io', 'ip6.name', 'rebind.network', 'localtest.me', 'lvh.me', 'vcap.me']

export function hostnameLooksPublic(hostname) {
  const lower = hostname.toLowerCase().replace(/\.$/, '')
  if (lower === 'localhost' || lower.endsWith('.localhost')) return false
  if (lower === 'local' || lower.endsWith('.local')) return false // mDNS
  for (const suffix of REBINDING_SUFFIXES) {
    if (lower === suffix || lower.endsWith(`.${suffix}`)) return false
  }
  return true
}

export function ipv4TextIsPublic(text) {
  const octets = parseIpv4(text)
  return Array.isArray(octets) && ipv4IsPublic(octets)
}

export function ipv6TextIsPublic(text) {
  const groups = parseIpv6(text)
  return Array.isArray(groups) && ipv6IsPublic(groups)
}

// Validate a production webhook URL. Returns { ok: true, url } or
// { ok: false, reason }. Production rules: https only, no userinfo, hostname
// is a multi-label public name or a public IP literal — never loopback,
// private, link-local or otherwise non-routable.
export function validateProductionWebhookUrl(raw) {
  if (typeof raw !== 'string' || raw.length > MAX_WEBHOOK_URL_LEN) {
    return { ok: false, reason: `webhook URL exceeds maximum length of ${MAX_WEBHOOK_URL_LEN} characters` }
  }
  let url
  try {
    url = new URL(raw)
  } catch {
    return { ok: false, reason: 'not a valid URL' }
  }
  if (url.username !== '' || url.password !== '') {
    return { ok: false, reason: 'userinfo is not allowed in the webhook URL' }
  }
  if (url.protocol !== 'https:') {
    return { ok: false, reason: 'the webhook URL must use https' }
  }
  const host = url.hostname
  if (host === '') return { ok: false, reason: 'empty hostname' }
  if (host.startsWith('[') || host.includes(':')) {
    // URL#hostname keeps brackets on IPv6 literals.
    const inner = host.replace(/^\[|\]$/g, '')
    const groups = parseIpv6(inner)
    if (groups === null) return { ok: false, reason: 'invalid IPv6 literal' }
    if (!ipv6IsPublic(groups)) return { ok: false, reason: 'non-public IPv6 addresses are not allowed' }
    return { ok: true, url }
  }
  const ipv4 = parseIpv4(host)
  if (ipv4 === 'invalid') {
    return { ok: false, reason: 'ambiguous numeric hostname (non-canonical IP form)' }
  }
  if (Array.isArray(ipv4)) {
    if (!ipv4IsPublic(ipv4)) return { ok: false, reason: 'non-public IPv4 addresses are not allowed' }
    return { ok: true, url }
  }
  const lower = host.toLowerCase().replace(/\.$/, '') // strip the FQDN trailing dot before every check
  if (lower === 'localhost' || lower.endsWith('.localhost')) {
    return { ok: false, reason: 'localhost is not allowed' }
  }
  if (!hostnameLooksPublic(lower)) {
    return { ok: false, reason: 'local or DNS-rebinding hostnames are not allowed' }
  }
  if (!lower.includes('.')) {
    return { ok: false, reason: 'single-label hostnames are not allowed' }
  }
  if (/\s/.test(lower)) return { ok: false, reason: 'invalid hostname' }
  return { ok: true, url }
}


// Validate a test-harness webhook URL. Only loopback targets are allowed —
// this is the one place plain http is accepted, so an operator flipping the
// variable on a production machine can only ever redirect submissions at the
// machine itself.
export function validateTestHarnessUrl(raw) {
  if (typeof raw !== 'string' || raw.length > MAX_WEBHOOK_URL_LEN) {
    return { ok: false, reason: `webhook URL exceeds maximum length of ${MAX_WEBHOOK_URL_LEN} characters` }
  }
  let url
  try {
    url = new URL(raw)
  } catch {
    return { ok: false, reason: 'not a valid URL' }
  }
  if (url.username !== '' || url.password !== '') {
    return { ok: false, reason: 'userinfo is not allowed in the webhook URL' }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reason: 'test harness URLs must be http or https' }
  }
  const host = url.hostname.toLowerCase()
  const inner = host.replace(/^\[|\]$/g, '')
  const loopback = host === 'localhost'
    || host === '127.0.0.1'
    || inner === '::1'
  if (!loopback) {
    return { ok: false, reason: 'test harness URLs must point at loopback (localhost, 127.0.0.1 or [::1])' }
  }
  return { ok: true, url }
}

// Resolve runtime configuration from the environment. Secret values come back
// in `webhookUrl`/`webhookKey` but are NEVER included in `problems` text and
// must never be logged — use `redact` on any string before writing it out.
//
// Two mutually exclusive worlds:
//   production — the default. URL+key come only from the DSH secret injection
//     variables; the test harness URL is ignored entirely (with a warning);
//   test mode  — only when GROKBOT_BRIDGE_TEST_MODE=1. Refuses to run while
//     ANY production secret variable is present (testModeConflict), uses the
//     loopback-only harness URL and a separate, explicitly fake key.
export function loadConfig(env = process.env) {
  const problems = []
  const warnings = []
  const testMode = env[TEST_MODE_ENV] === '1'

  const rawSecretUrl = typeof env[SECRET_URL_ENV] === 'string' ? env[SECRET_URL_ENV].trim() : ''
  const rawSecretKey = typeof env[SECRET_KEY_ENV] === 'string' ? env[SECRET_KEY_ENV].trim() : ''
  const rawTestUrl = typeof env[TEST_HARNESS_URL_ENV] === 'string' ? env[TEST_HARNESS_URL_ENV].trim() : ''
  const rawTestKey = typeof env[TEST_KEY_ENV] === 'string' ? env[TEST_KEY_ENV].trim() : ''

  let webhookUrl = null
  let webhookKey = null
  let urlSource = null
  let testModeConflict = false

  if (testMode) {
    // Fail closed on any mixing: a test-harness POST carrying the real key is
    // exactly the leak this mode exists to prevent.
    if (rawSecretUrl !== '' || rawSecretKey !== '') {
      testModeConflict = true
      problems.push(`${TEST_MODE_ENV}=1 must not coexist with ${SECRET_URL_ENV} or ${SECRET_KEY_ENV}`)
    }
    if (rawTestUrl !== '') {
      const check = validateTestHarnessUrl(rawTestUrl)
      if (check.ok) {
        webhookUrl = check.url
        urlSource = 'test-harness'
      } else {
        problems.push(`${TEST_HARNESS_URL_ENV} rejected: ${check.reason}`)
      }
    }
    if (rawTestKey !== '') {
      if (rawTestKey.length > MAX_WEBHOOK_KEY_LEN) {
        problems.push(`${TEST_KEY_ENV} exceeds maximum length of ${MAX_WEBHOOK_KEY_LEN} characters`)
      } else if (/^(test|fake)[-_]/i.test(rawTestKey) && rawTestKey.length >= 12) {
        webhookKey = rawTestKey
      } else {
        problems.push(`${TEST_KEY_ENV} must be an explicitly fake value (start with test- or fake-, at least 12 chars)`)
      }
    }
  } else {
    if (rawSecretUrl !== '') {
      const check = validateProductionWebhookUrl(rawSecretUrl)
      if (check.ok) {
        webhookUrl = check.url
        urlSource = 'secret'
      } else {
        problems.push(`${SECRET_URL_ENV} rejected: ${check.reason}`)
      }
    }
    if (rawSecretKey !== '') {
      if (rawSecretKey.length > MAX_WEBHOOK_KEY_LEN) {
        problems.push(`${SECRET_KEY_ENV} exceeds maximum length of ${MAX_WEBHOOK_KEY_LEN} characters`)
      } else {
        webhookKey = rawSecretKey
      }
    }
    if (rawTestUrl !== '') {
      warnings.push(`${TEST_HARNESS_URL_ENV} is set but ignored: enable ${TEST_MODE_ENV}=1 for harness testing (never in production)`)
    }
  }

  const configuredStateDir = typeof env[STATE_DIR_ENV] === 'string' ? env[STATE_DIR_ENV].trim() : ''
  const stateDir = resolve(configuredStateDir || DEFAULT_STATE_DIR)

  const rawOwnerId = typeof env[OWNER_ID_ENV] === 'string' ? env[OWNER_ID_ENV].trim() : ''
  let ownerId = null
  let ownerIdInvalid = false
  if (rawOwnerId !== '') {
    if (OWNER_ID_PATTERN.test(rawOwnerId)) {
      ownerId = rawOwnerId
    } else {
      ownerIdInvalid = true
      problems.push(`${OWNER_ID_ENV} must be 1–128 chars of letters, digits, space and _ . : / @ -`)
    }
  }

  const adoptUrlScope = env[ADOPT_URL_SCOPE_ENV] === '1'
  let ownerMigrationInvalid = false
  if (adoptUrlScope && !testModeConflict && !ownerIdInvalid && (!ownerId || !webhookUrl)) {
    ownerMigrationInvalid = true
    problems.push(`${ADOPT_URL_SCOPE_ENV}=1 requires both ${OWNER_ID_ENV} and the current webhook URL`)
  }

  const redactValues = [rawSecretKey, rawSecretUrl, rawTestKey, rawTestUrl].filter(v => v.length > 0)

  return {
    webhookUrl,
    webhookKey,
    urlSource,
    testHarness: urlSource === 'test-harness',
    testMode,
    testModeConflict,
    stateDir,
    stateDirConfigured: configuredStateDir !== '',
    ownerId,
    ownerIdInvalid,
    adoptUrlScope,
    ownerMigrationInvalid,
    problems,
    warnings,
    redactValues,
  }
}

const MIN_URL_FRAGMENT_LEN = 4

function addUrlFragmentVariants(secrets, value, minLength = MIN_URL_FRAGMENT_LEN) {
  if (typeof value !== 'string' || value.length < minLength) return
  secrets.add(value)
  for (const transform of [encodeURI, encodeURIComponent, decodeURI, decodeURIComponent]) {
    try {
      const variant = transform(value)
      if (variant.length >= minLength) {
        secrets.add(variant)
      }
    } catch { /* ignore malformed percent-encoding */ }
  }
}

function addStructuredUrlSecrets(secrets, rawOrUrl, includeBareUrlFragments) {
  let url
  try {
    url = rawOrUrl instanceof URL ? rawOrUrl : new URL(String(rawOrUrl))
  } catch {
    return
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return
  secrets.add(url.href)
  addUrlFragmentVariants(secrets, url.href)
  if (url.password) secrets.add(url.password)

  const pathname = url.pathname
  const search = url.search
  const hash = url.hash

  if (pathname !== '/' || search !== '') {
    addUrlFragmentVariants(secrets, `${pathname}${search}`)
  }
  if (pathname !== '/' || search !== '' || hash !== '') {
    addUrlFragmentVariants(secrets, `${pathname}${search}${hash}`)
  }
  if (pathname && pathname !== '/') {
    addUrlFragmentVariants(secrets, pathname)
    if (includeBareUrlFragments) {
      for (const segment of pathname.split('/')) {
        addUrlFragmentVariants(secrets, segment)
      }
    }
    const trimmedPath = pathname.replace(/\/+$/, '')
    if (trimmedPath && trimmedPath !== '/') {
      addUrlFragmentVariants(secrets, trimmedPath)
    }
  }
  if (search && search !== '?') {
    addUrlFragmentVariants(secrets, search)
    const bareQuery = search.slice(1)
    if (bareQuery.includes('=')) {
      addUrlFragmentVariants(secrets, bareQuery)
    }
    if (includeBareUrlFragments) {
      for (const param of bareQuery.split('&')) {
        const equals = param.indexOf('=')
        if (equals !== -1) addUrlFragmentVariants(secrets, param.slice(equals + 1), 1)
      }
    }
    for (const [k, v] of url.searchParams.entries()) {
      if (v === '') continue
      if (includeBareUrlFragments) addUrlFragmentVariants(secrets, v, 1)
      addUrlFragmentVariants(secrets, `${k}=${v}`)
      addUrlFragmentVariants(secrets, `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    }
  }
  if (hash && hash !== '#') {
    addUrlFragmentVariants(secrets, hash)
  }
}

// Remove every occurrence of the configured secret values from a string
// before it reaches a log line, the ledger or an error message. Covers exact
// secrets regardless of length plus structured webhook URL fragments (non-
// trivial pathname, query, and their encoded/decoded variants) so partial URL
// reflections from remote endpoints cannot leak path or query credentials.
export function redact(text, config, { includeBareUrlFragments = false } = {}) {
  let out = String(text ?? '')
  const secrets = new Set()
  if (typeof config?.webhookKey === 'string' && config.webhookKey.length > 0) {
    secrets.add(config.webhookKey)
    if (config.webhookKey.length >= MIN_URL_FRAGMENT_LEN) {
      try { secrets.add(encodeURIComponent(config.webhookKey)) } catch { /* ignore */ }
    }
  }
  if (config?.webhookUrl) {
    secrets.add(String(config.webhookUrl))
    addStructuredUrlSecrets(secrets, config.webhookUrl, includeBareUrlFragments)
  }
  for (const value of config?.redactValues ?? []) {
    if (typeof value === 'string' && value.length > 0) {
      secrets.add(value)
      addStructuredUrlSecrets(secrets, value, includeBareUrlFragments)
    }
  }
  // Replace longest secrets first so a shorter key or URL fragment cannot
  // split redaction of a longer full URL or credential.
  const sorted = [...secrets].sort((a, b) => b.length - a.length)
  for (const secret of sorted) {
    out = out.split(secret).join('***')
  }
  return out
}
