// Channel routes for external secret provider sessions (status, unlock, lock).
// These are computer-only: only the local window can read a provider's state or
// unlock/lock its in-memory session. A remote paired device never reaches them
// (shared/remote-endpoints.js classifies them computer-only), and HTTP requests
// must come from a loopback socket peer. The implementation layer additionally
// requires `trusted === true`, so `rt.secretEndpoint` cannot reach them.

import { AsyncLocalStorage } from 'node:async_hooks'
import { isIP } from 'node:net'

const ROUTE_PATH = '/api/bot'
const FORWARDED_HEADERS = ['forwarded', 'x-forwarded-for', 'x-forwarded-host']
const httpPeerStorage = new AsyncLocalStorage()

function isLoopbackAddress(raw) {
  if (typeof raw !== 'string') return false
  let address = raw.trim()
  const bracketed = address.startsWith('[') && address.endsWith(']')
  if (bracketed) address = address.slice(1, -1)
  address = address.toLowerCase()
  const zoneAt = address.indexOf('%')
  if (zoneAt !== -1) address = address.slice(0, zoneAt)
  if (address.startsWith('::ffff:')) address = address.slice('::ffff:'.length)
  if (isIP(address) === 4) return !bracketed && address.split('.')[0] === '127'
  if (isIP(address) === 6) return address === '::1' || address === '0:0:0:0:0:0:0:1'
  return false
}

// Absent or empty Origin is a non-browser / same-origin client and passes. Any
// present Origin must be a canonical loopback http(s) origin; opaque 'null'
// (e.g. sandboxed iframes), non-web schemes, userinfo, paths, or port 0 fail closed.
function isForeignWebOrigin(raw) {
  if (raw === undefined || raw === null) return false
  if (typeof raw !== 'string') return true
  const trimmed = raw.trim()
  if (trimmed === '') return false
  let url
  try {
    url = new URL(trimmed)
  } catch {
    return true
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return true
  if (trimmed !== url.origin) return true
  if (url.port !== '' && Number(url.port) === 0) return true
  const host = url.hostname.toLowerCase()
  return host !== 'localhost' && !isLoopbackAddress(host)
}

// DSH's shared API bridge only passes the Fetch Request to route handlers and
// builds its URL from a synthetic internal origin, dropping the socket peer.
// `connection/request` is the public transport waterfall that still sees the
// authenticated Node request; capture its socket peer in request-scoped storage.
export function secretProviderConnectionListener(req, _res, next) {
  let pathname = ''
  try { pathname = new URL(req?.url ?? '/', 'http://dsh.internal').pathname } catch { /* keep '' */ }
  if (pathname !== ROUTE_PATH) return next()
  const remoteAddress = typeof req?.socket?.remoteAddress === 'string' ? req.socket.remoteAddress : undefined
  return httpPeerStorage.run({ remoteAddress }, () => next())
}

export function httpSecretProviderMeta(request) {
  const peer = httpPeerStorage.getStore()
  const requestHost = request.headers?.get?.('host') ?? undefined
  let requestOrigin
  try { requestOrigin = new URL(request.url).origin } catch { requestOrigin = undefined }
  const httpOrigin = request.headers?.get?.('origin') ?? undefined
  const forwarded = FORWARDED_HEADERS.some(name => (request.headers?.get?.(name) ?? '') !== '')
  return { http: true, remoteAddress: peer?.remoteAddress, requestHost, requestOrigin, httpOrigin, forwarded }
}

// Host-internal calls (`rt.channelCall` without HTTP metadata) are trusted.
// Every HTTP call must prove loopback through the socket peer captured above;
// Host or Origin headers alone never prove locality.
export function isTrustedSecretProviderWindow(meta) {
  if (meta === undefined || meta === null) return true
  if (meta.remote === true) return false
  if (!isLoopbackAddress(meta.remoteAddress)) return false
  if (meta.forwarded === true) return false
  return !isForeignWebOrigin(meta.httpOrigin)
}

function refused(message) {
  return Object.assign(new Error(message), { code: 'bot/refused' })
}

export function secretProviderRoutes(rt) {
  const assertWindow = (remote, meta) => {
    if (remote === true) throw refused('Secret provider settings are managed in the window on the computer')
    if (!isTrustedSecretProviderWindow(meta)) throw refused('Secret provider settings are managed in the window on the computer')
  }
  return {
    'secret-provider-status': {
      readOnly: true,
      handler: async ({ body, signal, remote, meta }) => {
        assertWindow(remote, meta)
        await rt.load?.()
        return rt.secrets.secretProviderStatus(body, { signal, trusted: true })
      },
    },
    'secret-provider-unlock': {
      readOnly: true,
      handler: async ({ body, signal, remote, meta }) => {
        assertWindow(remote, meta)
        await rt.load?.()
        return rt.secrets.secretProviderUnlock(body, { signal, trusted: true })
      },
    },
    'secret-provider-lock': {
      readOnly: true,
      handler: async ({ body, signal, remote, meta }) => {
        assertWindow(remote, meta)
        await rt.load?.()
        return rt.secrets.secretProviderLock(body, { signal, trusted: true })
      },
    },
  }
}
