// Short-lived, bounded-redemption tickets for downloading a presented file over same-origin
// HTTP (`GET /api/bot/presented-download?ticket=…`). The route lives inside DSH's
// `ctx.connection.fetch` owner fence, so the ticket only selects which already-authorized
// presented file to stream — it is never a login credential and never travels over the
// paired-phone/remote RPC allowlists.
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { ROUTE } from './constants.js'

export const PRESENTED_DOWNLOAD_TICKET_RPC = 'presented-download-ticket'
export const PRESENTED_DOWNLOAD_PATH = `${ROUTE}/presented-download`
export const PRESENTED_TICKET_TTL_MS = 60_000
export const PRESENTED_TICKETS_KEPT = 256
// Two redemptions within the short TTL cover Android WebView's DownloadListener handoff
// (GET #1 inspects attachment headers and aborts; GET #2 streams into the OS downloader).
export const PRESENTED_TICKET_MAX_REDEMPTIONS = 2

const STREAM_CHUNK_BYTES = 512 * 1024
const MAX_SESSION_ID_LENGTH = 512
const TICKET_RE = /^[A-Za-z0-9_-]{43}$/
const GENERATED_DSH_AUTH_COOKIE_RE = /^dsh-auth-[A-Za-z0-9_-]{43}$/
const TICKET_FIELDS = new Set(['sessionId', 'seq', 'index'])
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (process.platform === 'win32' ? 0 : (constants.O_NONBLOCK ?? 0))

const BASE_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
}

const refuseError = (message, code = 'bot/refused') => Object.assign(new Error(message), { code })
const versionOf = info => `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`
const sha256Hex = value => createHash('sha256').update(value).digest('hex')
const sha256Base64Url = value => createHash('sha256').update(value).digest('base64url')

// Normalize Host authority (case, IPv6 brackets, default port for scheme) through URL parsing.
export function normalizeAuthority(hostHeader, protocol = 'http:') {
  if (typeof hostHeader !== 'string') return undefined
  const raw = hostHeader.trim().toLowerCase()
  if (raw === '' || raw.includes('\0') || /[\s/\\@?#]/.test(raw)) return undefined
  const scheme = protocol === 'https:' ? 'https:' : 'http:'
  try {
    const host = new URL(`${scheme}//${raw}`).host.toLowerCase()
    return host === '' ? undefined : host
  } catch {
    return undefined
  }
}

// Deterministic `dsh-auth-<sha256>` cookie names DSH's BrowserAuth mints for this authority
// (`url.host` over HTTP, `url.origin` over HTTPS). Matching only the current authority lets
// other DSH instances on sibling ports rotate their cookies without breaking downloads here.
export function authorityAuthCookieNames(hostHeader) {
  const names = new Set()
  const httpHost = normalizeAuthority(hostHeader, 'http:')
  if (httpHost !== undefined) names.add(`dsh-auth-${sha256Base64Url(httpHost)}`)
  const httpsHost = normalizeAuthority(hostHeader, 'https:')
  if (httpsHost !== undefined) names.add(`dsh-auth-${sha256Base64Url(`https://${httpsHost}`)}`)
  return names
}

function cookieNameOf(part) {
  const eq = part.indexOf('=')
  return eq === -1 ? '' : part.slice(0, eq).trim()
}

function cookieBinding(cookieHeader, hostHeader, salt, forcedScope) {
  const parts = String(cookieHeader ?? '')
    .split(';')
    .map(part => part.trim())
    .filter(Boolean)
  const expectedNames = authorityAuthCookieNames(hostHeader)
  const authorityParts = parts.filter(part => expectedNames.has(cookieNameOf(part)))
  const customDshParts = parts.filter((part) => {
    const name = cookieNameOf(part)
    return name.startsWith('dsh-auth-') && !GENERATED_DSH_AUTH_COOKIE_RE.test(name)
  })
  const nonForeignParts = parts.filter(part => !GENERATED_DSH_AUTH_COOKIE_RE.test(cookieNameOf(part)))

  let scope = forcedScope
  if (scope === undefined) {
    if (authorityParts.length > 0) scope = 'authority'
    else if (customDshParts.length > 0) scope = 'dsh-auth'
    else if (nonForeignParts.length > 0) scope = 'other'
    else scope = 'none'
  }

  let selected
  if (scope === 'authority') {
    selected = authorityParts
  } else if (scope === 'dsh-auth') {
    selected = [...authorityParts, ...customDshParts]
  } else if (scope === 'other') {
    selected = parts.filter((part) => {
      const name = cookieNameOf(part)
      return !GENERATED_DSH_AUTH_COOKIE_RE.test(name) || expectedNames.has(name)
    })
  } else {
    // No cookie for this authority at ticket issuance: unrelated and sibling-port cookie
    // churn is ignored, while an auth cookie newly appearing for this authority still fails.
    selected = authorityParts
  }

  const normalized = `${scope}\0${[...selected].sort().join('; ')}`
  return { scope, hash: createHmac('sha256', salt).update(normalized, 'utf8').digest() }
}

export function buildPresentedContentDisposition(name) {
  const basename = String(name ?? '').split(/[\\/]/).pop() ?? ''
  const withoutControls = Array.from(basename, ch => {
    const code = ch.charCodeAt(0)
    return code < 32 || code === 127 ? '_' : ch
  }).join('')
  const cleaned = (withoutControls.replace(/[\\/]+/g, '_').trim() || 'file').slice(0, 180)
  const ascii = cleaned.replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_').trim() || 'file'
  // Preserve valid non-BMP UTF-16 surrogate pairs (emoji, CJK Ext B) while replacing only
  // unpaired lone surrogates (including any pair split by the 180-code-unit truncation).
  const safeUtf8 = cleaned.replace(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g, '_')
  const encoded = encodeURIComponent(safeUtf8).replace(/['()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

function responseText(text, status, extraHeaders = {}) {
  return new Response(text, { status, headers: { ...BASE_HEADERS, 'content-type': 'text/plain; charset=utf-8', ...extraHeaders } })
}

// Bounded reader over an already-open verified handle: closes the descriptor on EOF,
// read error, cancellation, or request abort (including client disconnect).
function createHandleBodyStream(handle, size, signal) {
  let pos = 0
  let aborted = Boolean(signal?.aborted)
  let closed = false
  let closePromise

  const closeHandle = () => {
    if (closePromise !== undefined) return closePromise
    closed = true
    signal?.removeEventListener?.('abort', onAbort)
    closePromise = handle.close().catch(() => {})
    return closePromise
  }
  function onAbort() {
    aborted = true
    void closeHandle()
  }
  if (aborted) onAbort()
  else signal?.addEventListener?.('abort', onAbort, { once: true })

  const closeStream = (controller) => {
    try { controller.close() } catch { /* already closed or errored */ }
  }

  return new ReadableStream({
    async pull(controller) {
      if (aborted || closed || pos >= size) {
        await closeHandle()
        closeStream(controller)
        return
      }
      const toRead = Math.min(STREAM_CHUNK_BYTES, size - pos)
      const buffer = Buffer.allocUnsafe(toRead)
      let bytesRead = 0
      try {
        ({ bytesRead } = await handle.read(buffer, 0, toRead, pos))
      } catch (error) {
        await closeHandle()
        if (aborted || signal?.aborted) closeStream(controller)
        else try { controller.error(error) } catch { /* stream already closed */ }
        return
      }
      if (aborted || signal?.aborted) {
        await closeHandle()
        closeStream(controller)
        return
      }
      if (bytesRead <= 0) {
        await closeHandle()
        try { controller.error(new Error('Presented file changed while downloading')) } catch { /* ignore */ }
        return
      }
      pos += bytesRead
      controller.enqueue(bytesRead === toRead ? buffer : buffer.subarray(0, bytesRead))
      if (pos >= size) {
        await closeHandle()
        closeStream(controller)
      }
    },
    async cancel() {
      aborted = true
      await closeHandle()
    },
  }, { highWaterMark: 0 })
}

export function createPresentedDownloads(rt, {
  ttlMs = PRESENTED_TICKET_TTL_MS,
  maxTickets = PRESENTED_TICKETS_KEPT,
  maxRedemptions = PRESENTED_TICKET_MAX_REDEMPTIONS,
  now = () => Date.now(),
} = {}) {
  const redemptionLimit = Math.max(1, Number.isInteger(maxRedemptions) ? maxRedemptions : PRESENTED_TICKET_MAX_REDEMPTIONS)
  const salt = randomBytes(32)
  // Keyed by SHA-256(ticket): raw ticket and raw cookies are never kept in memory.
  const tickets = new Map()
  let disposed = false

  const sweep = (at = now()) => {
    for (const [key, entry] of tickets) if (entry.expiresAt <= at) tickets.delete(key)
  }

  const issueTicket = async (body, meta = {}) => {
    if (disposed) throw refuseError('Host is shutting down')
    if (body === null || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).length !== 3 || !Object.keys(body).every(key => TICKET_FIELDS.has(key))) {
      throw refuseError('No file named', 'bot/invalid')
    }
    const { sessionId, seq, index } = body
    if (typeof sessionId !== 'string' || sessionId === '' || sessionId.length > MAX_SESSION_ID_LENGTH
      || !Number.isSafeInteger(seq) || seq < 0 || !Number.isSafeInteger(index) || index < 0) {
      throw refuseError('No file named', 'bot/invalid')
    }
    const authority = normalizeAuthority(meta?.requestHost)
    if (authority === undefined) throw refuseError('This action is available in the window on the computer')
    const { scope: cookieScope, hash: cookieHash } = cookieBinding(meta?.requestCookie, authority, salt)
    const resolved = await rt.resolvePresentedFile({ sessionId, seq, index })
    if (disposed) throw refuseError('Host is shutting down')

    const at = now()
    sweep(at)
    while (tickets.size >= maxTickets) tickets.delete(tickets.keys().next().value)

    let ticket
    let key
    do {
      ticket = randomBytes(32).toString('base64url')
      key = sha256Hex(ticket)
    } while (tickets.has(key))
    const expiresAt = at + ttlMs
    tickets.set(key, {
      sessionId,
      seq,
      index,
      path: resolved.path,
      name: resolved.name,
      size: resolved.size,
      version: resolved.version,
      cookieScope,
      cookieHash,
      authority,
      expiresAt,
      remaining: redemptionLimit,
    })
    return { ticket, expiresAt }
  }

  const handleDownload = async (request) => {
    let fh = null
    let streamHandedOff = false
    let ticketKey = null
    try {
      if (disposed) return responseText('Service unavailable', 503)
      if (request?.method && request.method !== 'GET') {
        return responseText('Method not allowed', 405, { allow: 'GET' })
      }
      if (request?.headers?.get?.('sec-fetch-site') === 'cross-site') return responseText('Forbidden', 403)

      let url
      try { url = new URL(request?.url ?? '', 'http://dsh.internal') } catch { return responseText('Not found', 404) }
      const ticketsInQuery = url.searchParams.getAll('ticket')
      const ticket = ticketsInQuery.length === 1 ? ticketsInQuery[0] : ''
      if (typeof ticket !== 'string' || !TICKET_RE.test(ticket)) return responseText('Not found', 404)

      const key = sha256Hex(ticket)
      ticketKey = key
      const entry = tickets.get(key)
      if (entry === undefined || entry.expiresAt <= now()) {
        tickets.delete(key)
        return responseText('Not found', 404)
      }

      const hostHeader = request?.headers?.get?.('host')
      const authority = normalizeAuthority(hostHeader)
      if (authority === undefined || authority !== entry.authority) {
        tickets.delete(key)
        return responseText('Forbidden', 403)
      }

      const originHeader = request?.headers?.get?.('origin')
      if (originHeader !== undefined && originHeader !== null && originHeader !== '') {
        try {
          const originUrl = new URL(originHeader)
          if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') {
            tickets.delete(key)
            return responseText('Forbidden', 403)
          }
          const expectedOriginHost = normalizeAuthority(hostHeader, originUrl.protocol)
          if (expectedOriginHost === undefined || originUrl.host.toLowerCase() !== expectedOriginHost) {
            tickets.delete(key)
            return responseText('Forbidden', 403)
          }
        } catch {
          tickets.delete(key)
          return responseText('Forbidden', 403)
        }
      }

      const presentedCookie = cookieBinding(request?.headers?.get?.('cookie'), authority, salt, entry.cookieScope).hash
      if (presentedCookie.length !== entry.cookieHash.length || !timingSafeEqual(presentedCookie, entry.cookieHash)) {
        tickets.delete(key)
        return responseText('Forbidden', 403)
      }

      // Reserve one redemption synchronously before any await so concurrent bursts cannot
      // exceed `redemptionLimit`, while a valid Android WebView DownloadListener handoff
      // (GET #1 inspects headers and aborts, GET #2 fetches the body) still succeeds.
      entry.remaining -= 1
      if (entry.remaining <= 0) tickets.delete(key)

      if (request?.signal?.aborted) return new Response(null, { status: 499, headers: { ...BASE_HEADERS } })

      // Re-run session ownership, visible-history, data-root and private-folder checks.
      // Any file-state failure burns remaining handoff redemptions immediately.
      let fresh
      try {
        fresh = await rt.resolvePresentedFile({ sessionId: entry.sessionId, seq: entry.seq, index: entry.index })
      } catch {
        tickets.delete(key)
        return responseText('Not found', 404)
      }
      if (fresh.path !== entry.path || fresh.version !== entry.version || fresh.size !== entry.size) {
        tickets.delete(key)
        return responseText('File changed', 409)
      }

      const pathInfo = await lstat(entry.path).catch(() => undefined)
      if (pathInfo?.isFile() !== true || pathInfo.isSymbolicLink()) {
        tickets.delete(key)
        return responseText('Not found', 404)
      }
      fh = await open(entry.path, OPEN_FLAGS).catch(() => null)
      if (fh === null) {
        tickets.delete(key)
        return responseText('Not found', 404)
      }

      const openInfo = await fh.stat()
      const diskPath = await realpath(entry.path).catch(() => undefined)
      if (!openInfo.isFile()
        || diskPath !== entry.path
        || openInfo.dev !== pathInfo.dev || openInfo.ino !== pathInfo.ino
        || versionOf(openInfo) !== entry.version || openInfo.size !== entry.size) {
        tickets.delete(key)
        await fh.close().catch(() => {})
        fh = null
        return responseText('File changed', 409)
      }
      if (request?.signal?.aborted) {
        await fh.close().catch(() => {})
        fh = null
        return new Response(null, { status: 499, headers: { ...BASE_HEADERS } })
      }

      const handle = fh
      fh = null
      const body = createHandleBodyStream(handle, entry.size, request?.signal)
      streamHandedOff = true
      return new Response(body, {
        status: 200,
        headers: {
          ...BASE_HEADERS,
          'content-type': 'application/octet-stream',
          'content-disposition': buildPresentedContentDisposition(entry.name),
          'content-length': String(entry.size),
        },
      })
    } catch {
      if (ticketKey !== null) tickets.delete(ticketKey)
      return responseText('Not found', 404)
    } finally {
      if (!streamHandedOff && fh !== null) await fh.close().catch(() => {})
    }
  }

  const dispose = () => {
    disposed = true
    tickets.clear()
  }

  return { issueTicket, handleDownload, sweep, dispose, size: () => tickets.size }
}

export function createPresentedDownloadRoute(downloads) {
  return {
    path: PRESENTED_DOWNLOAD_PATH,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: request => downloads.handleDownload(request),
  }
}
