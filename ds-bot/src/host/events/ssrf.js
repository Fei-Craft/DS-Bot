// SSRF-hardened HTTP URL validation, connection-level DNS IP pinning, redirect-safe
// fetching, and bounded response reading for native Pull Event Probes.
import { lookup as dnsLookup } from 'node:dns/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { Readable, Transform } from 'node:stream'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'

export const DEFAULT_FETCH_TIMEOUT_MS = 15_000
export const DEFAULT_MAX_REDIRECTS = 5
export const DEFAULT_MAX_BODY_BYTES = 512 * 1024
export const MAX_ALLOWED_BODY_BYTES = 2 * 1024 * 1024

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const NULL_BODY_STATUSES = new Set([204, 205, 304])

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })

function normalizeHost(hostname) {
  let host = String(hostname ?? '').trim().toLowerCase()
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  while (host.endsWith('.')) host = host.slice(0, -1)
  return host
}

function isPrivateIpv4Parts(a, b, c, d) {
  if (![a, b, c, d].every(n => Number.isInteger(n) && n >= 0 && n <= 255)) return true
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 100 && b >= 64 && b <= 127) return true // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true // link-local / cloud metadata 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true // RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true // IETF protocol / TEST-NET-1
  if (a === 192 && b === 168) return true // RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true // benchmarking
  if (a === 198 && b === 51 && c === 100) return true // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true // TEST-NET-3
  if (a >= 224) return true // multicast / reserved
  return false
}

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4) return true
  return isPrivateIpv4Parts(parts[0], parts[1], parts[2], parts[3])
}

function groupsToIpv4Private(hi, lo) {
  return isPrivateIpv4Parts((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff)
}

function expandIpv6Hextets(ip) {
  let text = ip
  const lastColon = text.lastIndexOf(':')
  if (lastColon !== -1 && text.slice(lastColon + 1).includes('.')) {
    const v4 = text.slice(lastColon + 1)
    if (isIP(v4) !== 4) return null
    const octets = v4.split('.').map(Number)
    const hi = ((octets[0] << 8) | octets[1]).toString(16)
    const lo = ((octets[2] << 8) | octets[3]).toString(16)
    text = `${text.slice(0, lastColon + 1)}${hi}:${lo}`
  }
  const halves = text.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  for (const part of left) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null
  }
  for (const part of right) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null
  }
  const missing = 8 - (left.length + right.length)
  if (halves.length === 1 && missing !== 0) return null
  if (missing < 0) return null
  const groups = [...left, ...Array.from({ length: missing }, () => '0'), ...right]
  if (groups.length !== 8) return null
  const nums = groups.map(g => Number.parseInt(g, 16))
  if (nums.some(n => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null
  return nums
}

function stripIpBrackets(rawIp) {
  let text = String(rawIp ?? '').trim().toLowerCase()
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1)
  return text
}

function canonicalizeIp(rawIp) {
  const clean = stripIpBrackets(rawIp).split('%')[0]
  const kind = isIP(clean)
  if (kind === 4) return clean
  if (kind === 6) {
    const h = expandIpv6Hextets(clean)
    return h ? h.map(n => n.toString(16)).join(':') : ''
  }
  return ''
}

export function isLoopbackIp(rawIp) {
  const raw = stripIpBrackets(rawIp)
  if (raw.includes('%')) return false
  const kind = isIP(raw)
  if (kind === 4) return raw.startsWith('127.')
  if (kind === 6) {
    const h = expandIpv6Hextets(raw)
    if (!h) return false
    const allZero5 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0
    if (allZero5 && h[5] === 0 && h[6] === 0 && h[7] === 1) return true
    if (allZero5 && (h[5] === 0xffff || h[5] === 0)) {
      const a = h[6] >> 8
      return a === 127
    }
  }
  return false
}

export function isPrivateIp(rawIp) {
  const raw = stripIpBrackets(rawIp)
  if (raw === '' || raw.includes('%')) return true
  const kind = isIP(raw)
  if (kind === 4) return isPrivateIpv4(raw)
  if (kind === 6) {
    const h = expandIpv6Hextets(raw)
    if (!h) return true
    const allZero5 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0
    // Unspecified (::) and loopback (::1)
    if (allZero5 && h[5] === 0 && h[6] === 0 && (h[7] === 0 || h[7] === 1)) return true
    // IPv4-mapped (::ffff:0:0/96) or deprecated IPv4-compatible (::a.b.c.d)
    if (allZero5 && (h[5] === 0xffff || h[5] === 0)) {
      return groupsToIpv4Private(h[6], h[7])
    }
    // IPv4-translated (::ffff:0:0:0/96)
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) {
      return groupsToIpv4Private(h[6], h[7])
    }
    // NAT64 well-known (64:ff9b::/96) and local-use (64:ff9b:1::/48)
    if (h[0] === 0x0064 && h[1] === 0xff9b) {
      if (h[2] === 0x0001) return true
      if (h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
        return groupsToIpv4Private(h[6], h[7])
      }
    }
    // Discard-only (100::/64)
    if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true
    // Teredo (2001::/32), benchmarking (2001:2::/48), documentation (2001:db8::/32)
    if (h[0] === 0x2001 && (h[1] === 0 || h[1] === 0x0db8 || (h[1] === 0x0002 && h[2] === 0))) return true
    // 6to4 (2002::/16) with embedded IPv4
    if (h[0] === 0x2002) return groupsToIpv4Private(h[1], h[2])
    if ((h[0] & 0xfe00) === 0xfc00) return true // ULA fc00::/7
    if ((h[0] & 0xffc0) === 0xfe80) return true // link-local fe80::/10
    if ((h[0] & 0xffc0) === 0xfec0) return true // deprecated site-local fec0::/10
    if ((h[0] & 0xff00) === 0xff00) return true // multicast ff00::/8
    return false
  }
  return true
}

export function isLoopbackHost(hostname) {
  const host = normalizeHost(hostname)
  return host === 'localhost' || isLoopbackIp(host)
}

function isAllowedResolvedIp(rawIp, { loopbackAllowed = false } = {}) {
  const raw = stripIpBrackets(rawIp)
  if (raw === '' || raw.includes('%') || isIP(raw) === 0) return false
  if (loopbackAllowed) return isLoopbackIp(raw)
  return !isPrivateIp(raw)
}

function raceWithSignal(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) {
    void Promise.resolve(promise).catch(() => {})
    return Promise.reject(signal.reason ?? new Error('Event probe timed out'))
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('Event probe timed out'))
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve(promise).then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value) },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

export function checkProbeUrlSyntax(raw, { allowLoopbackHttp = false } = {}) {
  let parsed
  try {
    parsed = new URL(String(raw ?? ''))
  } catch {
    return 'Enter a valid https:// URL'
  }
  if (parsed.username || parsed.password) {
    return 'Probe URL must not embed credentials'
  }
  const host = normalizeHost(parsed.hostname)
  if (host === '') return 'Enter a valid https:// URL'

  const loopbackAllowed = allowLoopbackHttp === true && isLoopbackHost(host)
  if (parsed.protocol !== 'https:' && !(loopbackAllowed && parsed.protocol === 'http:')) {
    return 'Event probes only allow https:// URLs'
  }
  if (!loopbackAllowed) {
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
      return 'Event probes cannot target loopback or private network addresses'
    }
    if (isIP(host) !== 0 && isPrivateIp(host)) {
      return 'Event probes cannot target loopback or private network addresses'
    }
  }
  return null
}

function normalizeResolvedRecords(rawRecords, { loopbackAllowed = false } = {}) {
  const list = Array.isArray(rawRecords)
    ? rawRecords
    : (rawRecords && typeof rawRecords === 'object' && typeof rawRecords.address === 'string' ? [rawRecords] : [])
  if (list.length === 0) return []
  const seen = new Set()
  const out = []
  for (const rec of list) {
    const rawAddr = stripIpBrackets(rec?.address)
    if (rawAddr === '' || rawAddr.includes('%')) {
      throw invalid('Event probes cannot target loopback or private network addresses')
    }
    const family = isIP(rawAddr)
    if (family !== 4 && family !== 6) {
      throw invalid('Event probes cannot target loopback or private network addresses')
    }
    if (!isAllowedResolvedIp(rawAddr, { loopbackAllowed })) {
      throw invalid('Event probes cannot target loopback or private network addresses')
    }
    const key = canonicalizeIp(rawAddr)
    if (!seen.has(key)) {
      seen.add(key)
      out.push({ address: rawAddr, family })
    }
  }
  return out
}

export async function resolveAndAssertSafeProbeUrl(raw, { lookup = dnsLookup, allowLoopbackHttp = false, signal } = {}) {
  const syntaxErr = checkProbeUrlSyntax(raw, { allowLoopbackHttp })
  if (syntaxErr) throw invalid(syntaxErr)
  const parsed = new URL(raw)
  const host = normalizeHost(parsed.hostname)
  const loopbackAllowed = allowLoopbackHttp === true && isLoopbackHost(host)

  const ipKind = isIP(host)
  if (ipKind !== 0) {
    if (!isAllowedResolvedIp(host, { loopbackAllowed })) {
      throw invalid('Event probes cannot target loopback or private network addresses')
    }
    return {
      url: parsed,
      host,
      records: [{ address: host, family: ipKind }],
      loopbackAllowed,
    }
  }

  let rawRecords
  try {
    rawRecords = await raceWithSignal(lookup(host, { all: true, verbatim: true }), signal)
  } catch (error) {
    if (signal?.aborted) throw error
    throw new Error(`Could not resolve host ${host}`)
  }
  const records = normalizeResolvedRecords(rawRecords, { loopbackAllowed })
  if (records.length === 0) throw new Error(`Could not resolve host ${host}`)
  return { url: parsed, host, records, loopbackAllowed }
}

export async function assertSafeProbeUrl(raw, { lookup = dnsLookup, allowLoopbackHttp = false, signal } = {}) {
  const resolved = await resolveAndAssertSafeProbeUrl(raw, { lookup, allowLoopbackHttp, signal })
  return resolved.url
}

export function createPinnedLookup(expectedHost, pinnedRecords, { loopbackAllowed = false, onInvoke } = {}) {
  const normalizedExpected = normalizeHost(expectedHost)
  const validated = normalizeResolvedRecords(pinnedRecords, { loopbackAllowed })
  if (normalizedExpected === '' || validated.length === 0) {
    throw invalid('Event probe connection requires validated IP pinning')
  }

  return function pinnedLookup(hostname, options, callback) {
    let opts = options
    let cb = callback
    if (typeof opts === 'function') {
      cb = opts
      opts = {}
    }
    onInvoke?.(hostname, opts)
    const reqHost = normalizeHost(hostname)
    if (reqHost !== normalizedExpected) {
      process.nextTick(() => cb(invalid(`Event probe DNS pinning mismatch for host ${reqHost || '(empty)'}`)))
      return
    }
    for (const rec of validated) {
      if (!isAllowedResolvedIp(rec.address, { loopbackAllowed })) {
        process.nextTick(() => cb(invalid('Event probes cannot target loopback or private network addresses')))
        return
      }
    }
    const wantFamily = opts?.family === 4 || opts?.family === 6 ? opts.family : 0
    const candidates = wantFamily === 0 ? validated : validated.filter(rec => rec.family === wantFamily)
    if (candidates.length === 0) {
      const err = Object.assign(new Error(`No pinned IPv${wantFamily} address for ${normalizedExpected}`), { code: 'ENOTFOUND' })
      process.nextTick(() => cb(err))
      return
    }
    if (opts?.all) {
      const copy = candidates.map(rec => ({ address: rec.address, family: rec.family }))
      process.nextTick(() => cb(null, copy))
      return
    }
    const first = candidates[0]
    process.nextTick(() => cb(null, first.address, first.family))
  }
}

function buildResponseHeaders(rawHeaders) {
  const headers = new Headers()
  for (const [key, val] of Object.entries(rawHeaders ?? {})) {
    if (val === undefined) continue
    if (Array.isArray(val)) {
      for (const item of val) headers.append(key, String(item))
    } else {
      headers.set(key, String(val))
    }
  }
  return headers
}

function decodeResponseStream(incoming, contentEncoding, maxRawBytes = MAX_ALLOWED_BODY_BYTES) {
  const enc = String(contentEncoding ?? '').trim().toLowerCase()
  if (enc === '' || enc === 'identity') return incoming
  let decoder = null
  if (enc === 'gzip' || enc === 'x-gzip') decoder = createGunzip()
  else if (enc === 'deflate') decoder = createInflate()
  else if (enc === 'br') decoder = createBrotliDecompress()
  else return incoming

  let rawBytes = 0
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      rawBytes += chunk.length
      if (rawBytes > maxRawBytes) {
        incoming.destroy()
        callback(new Error(`HTTP response exceeds ${maxRawBytes} bytes limit`))
        return
      }
      callback(null, chunk)
    },
  })
  incoming.on('error', err => limiter.destroy(err))
  limiter.on('error', err => decoder.destroy(err))
  incoming.pipe(limiter).pipe(decoder)
  decoder.on('close', () => {
    if (!incoming.destroyed) incoming.destroy()
  })
  return decoder
}

function requestWithPinnedIp(resolved, {
  method = 'GET',
  headers = {},
  signal,
  requestImpl,
  maxRawBodyBytes = MAX_ALLOWED_BODY_BYTES,
} = {}) {
  const { url: parsed, host, records, loopbackAllowed } = resolved
  const isHttps = parsed.protocol === 'https:'
  if (!isHttps && !(loopbackAllowed && parsed.protocol === 'http:')) {
    throw invalid('Event probes only allow https:// URLs')
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw invalid('Event probe connection requires validated IP pinning')
  }

  const transport = requestImpl ?? (isHttps ? httpsRequest : httpRequest)
  if (typeof transport !== 'function') {
    throw invalid('Event probe runtime cannot enforce connection-level DNS IP pinning')
  }

  const pinnedIpSet = new Set(records.map(rec => canonicalizeIp(rec.address)))
  const isLiteralIp = isIP(host) !== 0
  let lookupInvoked = false
  const pinnedLookup = createPinnedLookup(host, records, {
    loopbackAllowed,
    onInvoke: () => { lookupInvoked = true },
  })

  const cleanHeaders = {}
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'host') continue
    if (v !== undefined) cleanHeaders[k] = v
  }

  const reqOpts = {
    protocol: parsed.protocol,
    hostname: host,
    port: parsed.port ? Number(parsed.port) : (isHttps ? 443 : 80),
    path: `${parsed.pathname}${parsed.search}`,
    method,
    headers: cleanHeaders,
    agent: false,
    lookup: pinnedLookup,
    signal,
    ...(isHttps && !isLiteralIp ? { servername: host } : {}),
  }

  return new Promise((resolve, reject) => {
    let settled = false
    const finishError = (err) => {
      if (settled) return
      settled = true
      reject(err)
    }

    let req
    try {
      req = transport(reqOpts)
    } catch (error) {
      finishError(error)
      return
    }

    let remoteVerified = false
    const verifySocket = (socket, { requireRemote = false } = {}) => {
      if (!isLiteralIp && !lookupInvoked) {
        const err = invalid('Event probe refused connection because DNS IP pinning was not enforced')
        req.destroy(err)
        finishError(err)
        return false
      }
      const remote = socket?.remoteAddress
      if (typeof remote === 'string' && remote !== '') {
        const canonical = canonicalizeIp(remote)
        if (!pinnedIpSet.has(canonical) || !isAllowedResolvedIp(remote, { loopbackAllowed })) {
          const err = invalid('Event probes cannot target loopback or private network addresses')
          req.destroy(err)
          finishError(err)
          return false
        }
        remoteVerified = true
      } else if (requireRemote && !remoteVerified) {
        const err = invalid('Event probe refused connection because connected peer IP could not be verified')
        req.destroy(err)
        finishError(err)
        return false
      }
      return true
    }

    req.on('socket', (socket) => {
      if (!socket) return
      if (socket.remoteAddress) {
        verifySocket(socket)
      } else {
        socket.once?.('connect', () => { verifySocket(socket) })
        socket.once?.('secureConnect', () => { verifySocket(socket) })
      }
    })

    req.on('error', (err) => {
      finishError(err)
    })

    req.on('response', (incoming) => {
      if (settled) {
        incoming.destroy?.()
        return
      }
      if (!verifySocket(incoming.socket ?? req.socket, { requireRemote: true })) {
        incoming.destroy?.()
        return
      }

      const status = Number(incoming.statusCode ?? 0)
      const statusText = String(incoming.statusMessage ?? '')
      const resHeaders = buildResponseHeaders(incoming.headers)

      if (REDIRECT_STATUSES.has(status)) {
        settled = true
        incoming.on?.('error', () => {})
        incoming.destroy?.()
        resolve({
          redirect: true,
          status,
          location: resHeaders.get('location'),
        })
        return
      }

      if (status < 200 || status > 599) {
        incoming.on?.('error', () => {})
        incoming.destroy?.()
        finishError(new Error(`Invalid HTTP response status (${status})`))
        return
      }

      if (method === 'HEAD' || NULL_BODY_STATUSES.has(status)) {
        settled = true
        incoming.on?.('error', () => {})
        incoming.destroy?.()
        resolve({
          redirect: false,
          response: new Response(null, { status, statusText, headers: resHeaders }),
        })
        return
      }

      const bodyStream = decodeResponseStream(incoming, resHeaders.get('content-encoding'), maxRawBodyBytes)
      const onAbort = () => {
        const reason = signal?.reason ?? new Error('Event probe timed out')
        bodyStream.destroy?.(reason)
        if (bodyStream !== incoming) incoming.destroy?.(reason)
      }
      if (signal) {
        if (signal.aborted) {
          onAbort()
          finishError(signal.reason ?? new Error('Event probe timed out'))
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
        bodyStream.once?.('close', () => signal.removeEventListener('abort', onAbort))
      }

      const webStream = Readable.toWeb(bodyStream)
      settled = true
      resolve({
        redirect: false,
        response: new Response(webStream, { status, statusText, headers: resHeaders }),
      })
    })

    req.end()
  })
}

export const CROSS_ORIGIN_SAFE_HEADERS = Object.freeze(new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'user-agent',
]))

export async function fetchSafeProbe(initialUrl, {
  method = 'GET',
  headers = {},
  fetchImpl,
  requestImpl,
  lookup = dnsLookup,
  allowLoopbackHttp = false,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  maxRedirects = DEFAULT_MAX_REDIRECTS,
  maxRawBodyBytes = MAX_ALLOWED_BODY_BYTES,
} = {}) {
  // Fail closed if a caller attempts to inject a custom Fetch function that cannot
  // guarantee connection-level DNS IP pinning. Default `globalThis.fetch` or omitted
  // `fetchImpl` always routes through the built-in IP-pinned Node HTTP(S) transport.
  if (fetchImpl !== undefined && fetchImpl !== globalThis.fetch) {
    throw invalid('Event probes require connection-level DNS IP pinning; custom fetchImpl is not allowed')
  }

  const initialSyntaxErr = checkProbeUrlSyntax(initialUrl, { allowLoopbackHttp })
  if (initialSyntaxErr) throw invalid(initialSyntaxErr)

  let current = initialUrl
  let currentMethod = String(method || 'GET').toUpperCase()
  const initialOrigin = new URL(initialUrl).origin
  let prevOrigin = initialOrigin
  let crossedOrigin = false
  const deadline = AbortSignal.timeout(timeoutMs)

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const resolved = await resolveAndAssertSafeProbeUrl(current, {
      lookup,
      allowLoopbackHttp,
      signal: deadline,
    })
    if (resolved.url.origin !== prevOrigin || resolved.url.origin !== initialOrigin) {
      crossedOrigin = true
    }
    prevOrigin = resolved.url.origin
    const hopHeaders = {}
    for (const [key, value] of Object.entries(headers)) {
      const lower = key.toLowerCase()
      if (lower === 'host') continue
      // On any cross-origin redirect (including multi-hop A -> B -> A), strip
      // credentials and all non-allowlisted custom headers (e.g. X-API-Key, Cookie,
      // Authorization, conditional validators) so nothing sensitive leaks cross-origin.
      if (crossedOrigin && !CROSS_ORIGIN_SAFE_HEADERS.has(lower)) {
        continue
      }
      hopHeaders[key] = value
    }

    const result = await requestWithPinnedIp(resolved, {
      method: currentMethod,
      headers: hopHeaders,
      signal: deadline,
      requestImpl,
      maxRawBodyBytes,
    })

    if (result.redirect) {
      if (!result.location) throw new Error(`HTTP redirect (${result.status}) missing Location header`)
      if (hop === maxRedirects) throw new Error('Event probe exceeded redirect limit')
      try {
        current = new URL(result.location, current).toString()
      } catch {
        throw invalid('HTTP redirect contained an invalid Location URL')
      }
      if (result.status === 303 && currentMethod !== 'GET') currentMethod = 'GET'
      continue
    }

    return { response: result.response, finalUrl: current }
  }
  throw new Error('Event probe exceeded redirect limit')
}

export async function readBoundedText(res, maxBytes = DEFAULT_MAX_BODY_BYTES) {
  const cap = Math.max(1024, Math.min(MAX_ALLOWED_BODY_BYTES, Number(maxBytes) || DEFAULT_MAX_BODY_BYTES))
  const lenHeader = Number(res.headers?.get?.('content-length'))
  const encoding = String(res.headers?.get?.('content-encoding') ?? '').trim().toLowerCase()
  if ((encoding === '' || encoding === 'identity') && Number.isFinite(lenHeader) && lenHeader > cap) {
    await res.body?.cancel?.().catch(() => {})
    throw new Error(`HTTP response exceeds ${cap} bytes limit`)
  }
  if (!res.body?.getReader) {
    const text = await res.text()
    if (Buffer.byteLength(text, 'utf8') > cap) throw new Error(`HTTP response exceeds ${cap} bytes limit`)
    return text
  }
  const reader = res.body.getReader()
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > cap) {
        await reader.cancel().catch(() => {})
        throw new Error(`HTTP response exceeds ${cap} bytes limit`)
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
    }
  } finally {
    try { reader.releaseLock() } catch { /* already released */ }
  }
  return (chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total)).toString('utf8')
}
