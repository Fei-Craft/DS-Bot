// Shared download for presented deliverables (the DM card's Save action and group
// presented-file rows). Prefer a short-lived ticket + a document-relative same-origin
// HTTP GET so Android WebView's system DownloadListener receives a real attachment
// response instead of a `blob:` URL. Only a legacy host without the ticket RPC or a
// client with no direct same-origin HTTP (encrypted pairing channel) falls back to
// `file-download` chunks + Blob; authentication/authorization refusals never fall back.
import { fileChunks } from '../shared/file-chunks.js'
// Namespace import so partial `api.js` stubs in tests without `hasDirectHttpTransport` still bundle.
import * as api from './api.js'

export const PRESENTED_TICKET_ENDPOINT = 'presented-download-ticket'
export const PRESENTED_DOWNLOAD_ROUTE = 'api/bot/presented-download'

const TICKET_RE = /^[A-Za-z0-9_-]{43}$/

export function hasDirectHttpOrigin(scope = typeof globalThis !== 'undefined' ? globalThis : undefined) {
  const protocol = scope?.location?.protocol
  if (typeof protocol !== 'string' || protocol === '') return true
  return protocol === 'http:' || protocol === 'https:'
}

export function presentedDownloadHref(ticket) {
  // Document-relative, matching api.js's `api/bot` base so mounted prefixes keep working.
  return `${PRESENTED_DOWNLOAD_ROUTE}?ticket=${encodeURIComponent(ticket)}`
}

export function shouldFallbackToChunks(error) {
  // An older host answers `Unknown endpoint presented-download-ticket` with bot/not-found;
  // file/session unavailability uses bot/not-found with a different message and never falls back.
  if (error?.code === 'bot/not-found' && typeof error?.message === 'string'
    && error.message.includes(`Unknown endpoint ${PRESENTED_TICKET_ENDPOINT}`)) return true
  // An older host in a read-only window refuses unregistered non-READS endpoints with
  // bot/read-only before reaching Unknown endpoint. This host registers the ticket RPC
  // with readOnly: true, so it never returns bot/read-only here; `file-download` stays allowed.
  if (error?.code === 'bot/read-only') return true
  // Non-DSH reverse proxy / non-standard channel without the RPC route.
  if (error?.code === 'HTTP_404' || error?.code === 'HTTP_405' || error?.code === 'HTTP_501') return true
  return false
}

function clickDownloadLink({ href, download }, doc) {
  const link = Object.assign(doc.createElement('a'), { href, download })
  doc.body.append(link)
  link.click()
  link.remove()
}

export async function savePresentedChunks(target, options = {}) {
  const callImpl = options.callImpl ?? api.call
  const doc = options.doc ?? document
  const urlApi = options.urlApi ?? URL
  const BlobClass = options.BlobCtor ?? Blob
  const schedule = options.setTimeoutFn ?? setTimeout
  const parts = []
  let saved
  for await (const part of fileChunks(callImpl, target)) { parts.push(part.data); saved = part }
  if (saved === undefined) throw new Error('This file is no longer available')
  const url = urlApi.createObjectURL(new BlobClass(parts, { type: saved.mime }))
  clickDownloadLink({ href: url, download: saved.name }, doc)
  schedule(() => urlApi.revokeObjectURL(url), 10_000)
  return { mode: 'blob' }
}

/**
 * @param {{ sessionId: string, seq: number, index: number }} target
 * @param {{
 *   callImpl?: (endpoint: string, payload: object) => Promise<any>,
 *   doc?: object,
 *   scope?: object,
 *   directHttp?: boolean,
 *   urlApi?: object,
 *   BlobCtor?: any,
 *   setTimeoutFn?: Function,
 * }} [options]
 */
export async function downloadPresentedFile(target, options = {}) {
  if (target === null || typeof target !== 'object' || typeof target.sessionId !== 'string' || target.sessionId === ''
    || !Number.isInteger(target.seq) || !Number.isInteger(target.index)) {
    throw Object.assign(new Error('This file is no longer available'), { code: 'bot/invalid' })
  }
  const coordinates = { sessionId: target.sessionId, seq: target.seq, index: target.index }
  const callImpl = options.callImpl ?? api.call
  const doc = options.doc ?? document
  const scope = options.scope ?? (typeof globalThis !== 'undefined' ? globalThis : undefined)
  const fallbackOptions = { callImpl, doc, urlApi: options.urlApi, BlobCtor: options.BlobCtor, setTimeoutFn: options.setTimeoutFn }

  // Prefer the transport's own capability signal over guessing from page protocol alone.
  const transportDirect = typeof api.hasDirectHttpTransport === 'function'
    ? api.hasDirectHttpTransport() && hasDirectHttpOrigin(scope)
    : hasDirectHttpOrigin(scope)
  if (options.directHttp !== false && (options.directHttp === true || transportDirect)) {
    let ticketReply
    try {
      ticketReply = await callImpl(PRESENTED_TICKET_ENDPOINT, coordinates)
    } catch (error) {
      if (!shouldFallbackToChunks(error)) throw error
      return savePresentedChunks(coordinates, fallbackOptions)
    }
    const ticket = ticketReply?.ticket
    if (typeof ticket === 'string' && TICKET_RE.test(ticket)) {
      // Hand off directly via `<a download>` so browsers and Android WebView's DownloadListener
      // stream the attachment natively without buffering into a Blob. Pre-flight authorization
      // and file resolution already ran in `presented-download-ticket`; once handed off, DOM
      // does not expose the browser-managed GET status (403/404/409/503) back to JS, so the
      // browser/OS downloader owns progress and failure UX from this point.
      clickDownloadLink({ href: presentedDownloadHref(ticket), download: '' }, doc)
      return { mode: 'http' }
    }
    // An ok reply without a well-formed ticket cannot be an authorization refusal:
    // the host explicitly accepted the RPC, so a legacy non-ticket reply may use chunks.
  }
  return savePresentedChunks(coordinates, fallbackOptions)
}
