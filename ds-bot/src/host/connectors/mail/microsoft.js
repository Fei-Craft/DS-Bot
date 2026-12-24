// Microsoft Graph mail transport for accounts signed in with Microsoft. Same
// session interface as Gmail; tests inject `fetch`, `token`, `refresh` and `signal`.
import { buildMailMime, htmlToText } from './transport.js'

const GRAPH = 'https://graph.microsoft.com/v1.0/me'
export const MAX_MIME_BYTES = 3 * 1024 * 1024

const FOLDER_IDS = new Map([
  ['inbox', 'inbox'],
  ['sentitems', 'sentitems'],
  ['sent items', 'sentitems'],
  ['drafts', 'drafts'],
  ['deleteditems', 'deleteditems'],
  ['deleted items', 'deleteditems'],
  ['trash', 'deleteditems'],
  ['archive', 'archive'],
  ['junkemail', 'junkemail'],
  ['junk email', 'junkemail'],
])

const folderId = (name) => {
  const raw = String(name ?? '').trim()
  const id = FOLDER_IDS.get(raw.toLowerCase())
  if (id === undefined) throw new Error(`Unknown mail folder: ${raw}`)
  return id
}

const escapeKql = (value) => `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
// Graph requires the whole `$search` value to be one double-quoted string, with
// double quotes and backslashes inside it escaped again for the outer layer.
const quoteSearch = (query) => `"${String(query).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
const escapeOData = (value) => String(value).replace(/'/g, "''")
const searchDateMs = (value) => {
  if (value === undefined || value === null || value === '') return undefined
  const ms = new Date(value).getTime()
  if (!Number.isFinite(ms)) throw new Error(`Invalid mail search date: ${value}`)
  return ms
}
const shiftDay = (day, days) => {
  const date = new Date(`${day}T00:00:00.000Z`)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}
const MAX_429_RETRIES = 3
const MAX_RETRY_WAIT_MS = 10_000
const MAX_SEARCH_PAGES = 10
const GRAPH_ORIGIN = new URL(GRAPH).origin

const retryAfterMs = (header, fallbackMs = 1000) => {
  if (header === null || header === undefined || String(header).trim() === '') return fallbackMs
  const text = String(header).trim()
  const seconds = Number(text)
  if (Number.isFinite(seconds)) return Math.min(MAX_RETRY_WAIT_MS, Math.max(0, seconds * 1000))
  const at = Date.parse(text)
  if (Number.isFinite(at)) return Math.min(MAX_RETRY_WAIT_MS, Math.max(0, at - Date.now()))
  return Math.min(MAX_RETRY_WAIT_MS, fallbackMs)
}
const waitMs = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) { reject(signal.reason); return }
  const timer = setTimeout(() => { cleanup(); resolve() }, ms)
  const onAbort = () => { clearTimeout(timer); cleanup(); reject(signal.reason) }
  const cleanup = () => signal?.removeEventListener('abort', onAbort)
  signal?.addEventListener('abort', onAbort, { once: true })
})

const formatAddress = (recipient) => {
  const email = recipient?.emailAddress?.address ?? ''
  const name = recipient?.emailAddress?.name ?? ''
  if (name !== '' && email !== '') return `${name} <${email}>`
  return email || name || ''
}
const formatRecipients = (list) => (Array.isArray(list) ? list : []).map(formatAddress).filter(Boolean).join(', ')

const MESSAGE_FIELDS = 'id,internetMessageId,conversationId,subject,from,toRecipients,ccRecipients,receivedDateTime,isRead,flag,hasAttachments'
const BODY_FIELDS = `${MESSAGE_FIELDS},body,internetMessageHeaders`

const headerOf = (headers, name) => (Array.isArray(headers) ? headers : []).find(h => String(h?.name ?? '').toLowerCase() === name.toLowerCase())?.value ?? ''

const referencesOf = (headers) => {
  const out = []
  for (const id of String(headerOf(headers, 'References')).split(/\s+/).filter(Boolean)) if (!out.includes(id)) out.push(id)
  for (const id of String(headerOf(headers, 'In-Reply-To')).split(/\s+/).filter(Boolean)) if (!out.includes(id)) out.push(id)
  return out
}

const messageOf = (full, attachments) => {
  const contentType = String(full.body?.contentType ?? '').toLowerCase()
  const content = typeof full.body?.content === 'string' ? full.body.content : ''
  const html = contentType === 'html' ? content : ''
  return {
    uid: full.id,
    folder: 'microsoft',
    messageId: full.internetMessageId ?? '',
    threadId: full.conversationId ?? '',
    subject: full.subject ?? '',
    from: formatAddress(full.from),
    to: formatRecipients(full.toRecipients),
    cc: formatRecipients(full.ccRecipients),
    date: full.receivedDateTime ?? '',
    seen: full.isRead === true,
    flagged: full.flag?.flagStatus === 'flagged',
    text: contentType === 'html' ? htmlToText(content) : content,
    html,
    references: referencesOf(full.internetMessageHeaders),
    attachments,
  }
}

const rowOf = (m) => ({
  uid: m.id,
  folder: 'microsoft',
  from: formatAddress(m.from),
  to: formatRecipients(m.toRecipients),
  subject: m.subject ?? '',
  date: m.receivedDateTime ?? '',
  seen: m.isRead === true,
  flagged: m.flag?.flagStatus === 'flagged',
})

export function connectMicrosoft(account, deps = {}) {
  let closed = false
  const closeController = new AbortController()
  const closeError = () => Object.assign(new Error('The Microsoft Graph connection is closed'), { code: 'bot/mail-closed' })
  const onDepsAbort = () => {
    if (closed) return
    closed = true
    closeController.abort(deps.signal?.reason ?? closeError())
  }
  if (deps.signal) {
    if (deps.signal.aborted) onDepsAbort()
    else deps.signal.addEventListener('abort', onDepsAbort, { once: true })
  }
  const ensureOpen = (signal) => {
    if (closed || closeController.signal.aborted) throw closeError()
    signal?.throwIfAborted?.()
  }
  const awaitOpen = async (promise, signal) => {
    promise.catch(() => {})
    ensureOpen(signal)
    const combined = signal ? AbortSignal.any([closeController.signal, signal]) : closeController.signal
    let onAbort
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(closed || closeController.signal.aborted ? closeError() : combined.reason)
      combined.addEventListener('abort', onAbort, { once: true })
    })
    try {
      const value = await Promise.race([promise, aborted])
      ensureOpen(signal)
      return value
    } finally {
      combined.removeEventListener('abort', onAbort)
    }
  }
  const request = async (path, init = {}, state = {}) => {
    const { assertBeforeDispatch, ...fetchInit } = init
    const method = String(fetchInit.method ?? 'GET').toUpperCase()
    const retried = state.retried === true
    const rateRetries = state.rateRetries ?? 0
    ensureOpen(fetchInit.signal)
    assertBeforeDispatch?.()
    ensureOpen(fetchInit.signal)
    const timeoutSignal = fetchInit.signal ?? AbortSignal.timeout(30_000)
    const signal = AbortSignal.any([timeoutSignal, closeController.signal])
    const response = await awaitOpen((deps.fetch ?? fetch)(`${GRAPH}${path}`, {
      ...fetchInit,
      signal,
      headers: { Authorization: `Bearer ${deps.token()}`, ...fetchInit.headers },
    }), fetchInit.signal)
    if (response.status === 401 && !retried && deps.refresh) {
      await response.body?.cancel?.().catch(() => {})
      ensureOpen(fetchInit.signal)
      const refreshed = await awaitOpen(Promise.resolve(deps.refresh()), fetchInit.signal)
      ensureOpen(fetchInit.signal)
      if (refreshed === true || refreshed?.accessToken) return request(path, init, { ...state, retried: true })
    }
    if (response.status === 429 && method === 'GET' && rateRetries < MAX_429_RETRIES) {
      const delay = retryAfterMs(response.headers?.get?.('retry-after'))
      await response.body?.cancel?.().catch(() => {})
      ensureOpen(fetchInit.signal)
      const waitSignal = AbortSignal.any([...(fetchInit.signal ? [fetchInit.signal] : []), closeController.signal])
      await awaitOpen(waitMs(delay, waitSignal), fetchInit.signal)
      return request(path, init, { ...state, rateRetries: rateRetries + 1 })
    }
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {})
      throw new Error(`Microsoft Graph answered ${response.status}`)
    }
    return response
  }
  const json = async (response) => response.json().catch(() => ({}))
  const enc = (id) => encodeURIComponent(String(id))
  const attachmentsOf = async (uid) => {
    const response = await request(`/messages/${enc(uid)}/attachments?$select=id,name,size,contentType`)
    const body = await json(response)
    return (Array.isArray(body.value) ? body.value : []).map(a => ({
      filename: a.name ?? '',
      size: a.size ?? 0,
      attachmentId: a.id,
    }))
  }
  const fetchFull = async (uid) => {
    const full = await json(await request(`/messages/${enc(uid)}?$select=${BODY_FIELDS}`))
    const attachments = full.hasAttachments === true ? await attachmentsOf(uid) : []
    return messageOf(full, attachments)
  }

  return {
    kind: 'microsoft',
    get usable() { return !closed },
    async close() {
      if (closed) return
      closed = true
      deps.signal?.removeEventListener?.('abort', onDepsAbort)
      closeController.abort(closeError())
    },
    async search({ folder, from, to, subject, text, since, before, unread, limit = 20 }) {
      const sinceMs = searchDateMs(since)
      const beforeMs = searchDateMs(before)
      // KQL dates are mailbox-local calendar days, so widen the server
      // prefilter and let `precise` below enforce the exact UTC bounds.
      const sinceDay = sinceMs === undefined ? undefined : shiftDay(new Date(sinceMs).toISOString().slice(0, 10), -1)
      const beforeDay = beforeMs === undefined ? undefined : shiftDay(new Date(beforeMs).toISOString().slice(0, 10), 2)
      const params = new URLSearchParams()
      const pageSize = Math.min(100, Math.max(limit * 4, 50))
      params.set('$top', String(pageSize))
      params.set('$select', MESSAGE_FIELDS)
      const kql = [
        from ? `from:${escapeKql(from)}` : '',
        to ? `to:${escapeKql(to)}` : '',
        subject ? `subject:${escapeKql(subject)}` : '',
        text ? escapeKql(text) : '',
      ].filter(Boolean)
      if (kql.length > 0) {
        // Exchange rejects $search together with $filter, so the unread/date
        // conditions go into the KQL query and are applied precisely below.
        if (unread) kql.push('isread:false')
        if (sinceDay) kql.push(`received>=${sinceDay}`)
        if (beforeDay) kql.push(`received<=${beforeDay}`)
        params.set('$search', quoteSearch(kql.join(' ')))
      } else {
        const filter = []
        if (unread) filter.push('isRead eq false')
        if (sinceMs !== undefined) filter.push(`receivedDateTime ge ${new Date(sinceMs).toISOString()}`)
        if (beforeMs !== undefined) filter.push(`receivedDateTime le ${new Date(beforeMs).toISOString()}`)
        if (filter.length > 0) params.set('$filter', filter.join(' and '))
      }
      const folderName = folder === undefined || String(folder).trim() === '' ? 'inbox' : folder
      let path = `/mailFolders/${enc(folderId(folderName))}/messages?${params}`
      const precise = (row) => {
        if (unread && row.seen) return false
        if (sinceMs !== undefined && !(Date.parse(row.date) >= sinceMs)) return false
        if (beforeMs !== undefined && !(Date.parse(row.date) <= beforeMs)) return false
        return true
      }
      const rows = []
      for (let page = 0; page < MAX_SEARCH_PAGES && rows.length < limit; page++) {
        const body = await json(await request(path))
        const values = Array.isArray(body.value) ? body.value : []
        for (const value of values) {
          const row = rowOf(value)
          if (precise(row)) rows.push(row)
          if (rows.length >= limit) break
        }
        const next = body['@odata.nextLink']
        if (typeof next !== 'string' || next === '') break
        let nextUrl
        try { nextUrl = new URL(next) } catch { break }
        if (nextUrl.origin !== GRAPH_ORIGIN || !next.startsWith(GRAPH)) break
        path = next.slice(GRAPH.length)
      }
      return rows
    },
    async read({ uid, thread = false }) {
      const main = await fetchFull(uid)
      if (!thread || main.threadId === '') return { messages: [main] }
      const params = new URLSearchParams({
        $filter: `receivedDateTime ge 1970-01-01T00:00:00Z and conversationId eq '${escapeOData(main.threadId)}'`,
        $orderby: 'receivedDateTime asc',
        $select: MESSAGE_FIELDS,
        $top: '50',
      })
      const response = await request(`/messages?${params}`)
      const body = await json(response)
      const ids = []
      for (const m of Array.isArray(body.value) ? body.value : []) {
        if (typeof m.id === 'string' && !ids.includes(m.id)) ids.push(m.id)
      }
      // Reserve a slot for the requested message so a conversation longer than
      // the 50-message cap still returns the message the caller asked for.
      const list = (ids.includes(main.uid) ? ids : [main.uid, ...ids]).slice(0, 50)
      const messages = []
      for (const id of list) messages.push(id === main.uid ? main : await fetchFull(id))
      messages.sort((a, b) => String(a.date).localeCompare(String(b.date)))
      return { messages }
    },
    async saveAttachment({ uid, filename, to }) {
      const attachments = await attachmentsOf(uid)
      const part = attachments.find(a => a.filename === filename)
      if (part === undefined) throw new Error('No such attachment')
      const response = await request(`/messages/${enc(uid)}/attachments/${enc(part.attachmentId)}/$value`)
      const bytes = Buffer.from(await response.arrayBuffer())
      const { writeFile } = await import('node:fs/promises')
      await writeFile(to, bytes)
      return { path: to, filename: part.filename, bytes: bytes.length }
    },
    async draft(args) {
      ensureOpen(args?.signal)
      const raw = await awaitOpen(buildMailMime(account.address, args, deps), args?.signal)
      ensureOpen(args?.signal)
      if (raw.length > MAX_MIME_BYTES) throw tooLarge(raw.length)
      const response = await request('/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: raw.toString('base64'),
        ...(args?.signal ? { signal: args.signal } : {}),
      })
      const created = await json(response)
      return { folder: 'DRAFT', id: created.id }
    },
    async send(args, options = {}) {
      const assertBeforeDispatch = options?.assertBeforeDispatch
      ensureOpen(args?.signal)
      assertBeforeDispatch?.()
      const raw = await awaitOpen(buildMailMime(account.address, args, deps), args?.signal)
      ensureOpen(args?.signal)
      if (raw.length > MAX_MIME_BYTES) throw tooLarge(raw.length)
      await request('/sendMail', {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: raw.toString('base64'),
        ...(args?.signal ? { signal: args.signal } : {}),
        ...(assertBeforeDispatch ? { assertBeforeDispatch } : {}),
      })
      return {}
    },
    async update({ uid, seen, flagged, move }) {
      const patch = {}
      if (seen !== undefined) patch.isRead = Boolean(seen)
      if (flagged !== undefined) patch.flag = { flagStatus: flagged ? 'flagged' : 'notFlagged' }
      if (Object.keys(patch).length > 0) {
        await request(`/messages/${enc(uid)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch),
        })
      }
      if (move !== undefined) {
        const destinationId = folderId(move)
        await request(`/messages/${enc(uid)}/move`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ destinationId }),
        })
      }
    },
  }
}

const tooLarge = (bytes) => new Error(`The message is too large to send: the raw message is ${bytes} bytes and Microsoft Graph accepts at most ${MAX_MIME_BYTES} bytes. Larger attachments need upload sessions, which are not supported yet.`)
