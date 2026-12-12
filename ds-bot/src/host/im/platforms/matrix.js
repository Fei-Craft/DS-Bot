// Matrix adapter: Client-Server API /sync long polling in, room messages out.
// The since cursor and the event ids already delivered are kept in the connection
// runtime, so a reconnect resumes where it stopped and a redelivery is dropped.
import { chunkMarkdown } from '../format.js'
import { FILE_LIMIT, IMAGE_LIMIT, detectImageMediaType, discardBody, readCappedBytes, readJson } from './media.js'
import { retryDelay, retryWait } from './retry.js'

const CLIENT_API = '/_matrix/client/v3'
const MEDIA_CLIENT_API = '/_matrix/client/v1/media'
const MEDIA_API = '/_matrix/media/v3'
// A Matrix event must stay under the server's 64 KiB PDU limit, which counts the
// UTF-8 bytes of the whole event (body, envelope, signature and hashes), so the
// body budget leaves room and is measured in bytes, not characters.
const TEXT_BYTE_LIMIT = 40 * 1024
// An edit carries the same body twice (body and m.new_content.body).
const EDIT_BYTE_LIMIT = TEXT_BYTE_LIMIT / 2
const SYNC_TIMEOUT_MS = 30000
const SYNC_DEADLINE_MS = SYNC_TIMEOUT_MS + 20000
const CALL_TIMEOUT_MS = 60000
// Event ids kept in the runtime file to drop a redelivered event after a restart.
const MAX_SEEN_EVENTS = 400
const MATRIX_USER_ID = /^@[^\s:]+:[^\s/]+$/
const MATRIX_ROOM_ID = /^![^\s:]+:[^\s/]+$/
const MATRIX_SERVER_NAME = /^[A-Za-z0-9._\-:[\]]+$/
const MATRIX_MEDIA_ID = /^[A-Za-z0-9_-]+$/
const MEDIA_FILE_NAME = /^(?!\.+$)[A-Za-z0-9._-]{1,200}$/
const TEXT_TYPES = new Set(['m.text', 'm.notice', 'm.emote'])
const MEDIA_TYPES = new Set(['m.image', 'm.file', 'm.audio', 'm.video'])
// A sender whose localpart says it is another bot or agent. Matrix has no
// directory that marks agent accounts, so an @room from such a sender is refused.
const AUTOMATED_LOCALPART = /(^|[-_.])(bot|agents?|bridge)([-_.]|$)|bot$/i

const reason = (error) => {
  const text = [error, error?.cause].map(part => String(part?.message ?? part ?? '')).filter(Boolean).join(': ')
  return text.slice(0, 300) || 'error'
}

const trimmed = value => String(value ?? '').trim()

const localpartOf = userId => String(userId).slice(1).split(':')[0]

const isAutomatedSender = (sender, selfUserId, extra) =>
  sender === selfUserId || AUTOMATED_LOCALPART.test(localpartOf(sender)) || extra.has(sender)

const permanent = (message) => Object.assign(new Error(message), { permanent: true })

// The client name a Matrix homeserver prints for us; also the txn id prefix.
const txnId = () => `dsbot-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`

const homeserverOf = (fields, env) => {
  const base = trimmed(fields.homeserver) || trimmed(env?.config?.homeserver)
  if (base === '') throw new Error('Enter the homeserver URL first')
  let url
  try {
    url = new URL(base)
  } catch {
    throw new Error('The homeserver URL is not a valid URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('The homeserver URL must start with http:// or https://')
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
}

const errorOf = (response, body) => {
  const error = new Error(String(body?.error ?? body?.errcode ?? `Matrix answered ${response.status}`))
  error.status = response.status
  error.errCode = trimmed(body?.errcode) || undefined
  const retryAfterMs = Number(body?.retry_after_ms)
  if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) error.retryAfterMs = retryAfterMs
  else {
    const retryAfter = Number(response.headers?.get?.('retry-after'))
    if (Number.isFinite(retryAfter) && retryAfter > 0) error.retryAfterMs = retryAfter * 1000
  }
  // The host's IM queue reads `retryAfter` in seconds; a whole second is the
  // smallest wait that still honors the server's request.
  if (Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0) {
    error.retryAfter = Math.max(1, Math.ceil(error.retryAfterMs / 1000))
  }
  error.permanent = body?.errcode === 'M_UNKNOWN_TOKEN'
    || (response.status >= 400 && response.status < 500 && response.status !== 429)
  return error
}

// Expand an IPv6 literal to eight zero-padded groups so a mapped or unspecified
// address compares the same however it was written (::1, 0:0:0:0:0:0:0:1,
// ::ffff:7f00:1). A dotted tail (::ffff:127.0.0.1) is handled by the caller.
const expandIpv6 = (host) => {
  const [head, tail] = host.split('::')
  const left = head === '' ? [] : head.split(':')
  const right = tail === undefined ? [] : tail.split(':')
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right]
  return groups.map(group => group.padStart(4, '0')).join(':')
}

const ipv4IsPrivate = (host) => {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (v4 === null) return false
  const [a, b] = [Number(v4[1]), Number(v4[2])]
  return a === 0 || a === 10 || a === 127
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127)
}

// IPv4 / IPv6 ranges a media redirect must never point at: a homeserver that
// bounces a download to an internal address is the SSRF shape this refuses.
// A host name that resolves to an internal address is not caught here: that
// needs the resolver, and the redirect target is otherwise a public http(s) URL.
const isPrivateHost = (hostname) => {
  let host = String(hostname ?? '').trim().toLowerCase()
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  // The WHATWG URL keeps a trailing dot (localhost. is still localhost), so it
  // goes before every name comparison.
  host = host.replace(/\.+$/, '')
  if (host === '') return true
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true
  if (host.includes('.')) {
    // An IPv4-mapped literal (::ffff:127.0.0.1) is checked as the address it maps.
    const mapped = host.slice(host.lastIndexOf(':') + 1)
    if (host.includes(':') && ipv4IsPrivate(mapped)) return true
    return ipv4IsPrivate(host)
  }
  if (!host.includes(':')) return false
  const groups = expandIpv6(host).split(':')
  if (groups.length !== 8 || groups.some(group => !/^[0-9a-f]{4}$/.test(group))) return true
  if (groups.every(group => group === '0000')) return true
  if (groups.slice(0, 7).every(group => group === '0000') && groups[7] === '0001') return true
  if (/^f[cd]/.test(groups[0])) return true
  if (/^fe[89ab]/.test(groups[0])) return true
  // ::ffff:7f00:1 is 127.0.0.1 written as groups; check the mapped IPv4 too.
  if (groups.slice(0, 5).every(group => group === '0000') && groups[5] === 'ffff') {
    const [hi, lo] = [Number.parseInt(groups[6], 16), Number.parseInt(groups[7], 16)]
    return ipv4IsPrivate(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`)
  }
  return false
}

// An mxc:// URL names one media id on one server. Both parts go into a request
// path, so each is checked against its own charset and the two dot names are
// refused: encodeURIComponent leaves `..` intact.
const parseMxc = (url) => {
  const match = /^mxc:\/\/([^/]+)\/([^/]+)$/.exec(trimmed(url))
  if (match === null) throw permanent('the media address is not an mxc:// URL')
  const serverName = match[1]
  const mediaId = match[2]
  if (!MATRIX_SERVER_NAME.test(serverName) || serverName === '.' || serverName === '..') {
    throw permanent('the media server name is invalid')
  }
  if (!MATRIX_MEDIA_ID.test(mediaId) || mediaId === '.' || mediaId === '..') {
    throw permanent('the media id is invalid')
  }
  return { serverName, mediaId }
}

/* -------------------------------------------------------------------------- */
/* UTF-8 byte budgets                                                         */
/* -------------------------------------------------------------------------- */

const byteLength = text => Buffer.byteLength(String(text ?? ''), 'utf8')

// The longest prefix of `text` that fits `maxBytes`, never inside a code point,
// and cut back to the last line break when that keeps most of the room.
function prefixByBytes(text, maxBytes) {
  let bytes = 0
  let cut = 0
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8')
    if (bytes + size > maxBytes) break
    bytes += size
    cut += char.length
  }
  if (cut === 0 && text !== '') cut = String.fromCodePoint(text.codePointAt(0)).length
  const line = text.lastIndexOf('\n', cut - 1)
  return line > 0 && line + 1 >= Math.floor(cut / 2) ? line + 1 : cut
}

function suffixByBytes(text, maxBytes) {
  let bytes = 0
  let start = text.length
  const chars = Array.from(text)
  for (let at = chars.length - 1; at >= 0; at -= 1) {
    const size = Buffer.byteLength(chars[at], 'utf8')
    if (bytes + size > maxBytes) break
    bytes += size
    start -= chars[at].length
  }
  return text.slice(start)
}

// One body split into events that each fit `maxBytes`. Markdown structure is kept
// where `chunkMarkdown` can keep it, then a chunk that is still too many bytes
// (CJK text: three bytes a character) is cut on a byte budget.
function chunkByBytes(text, maxBytes) {
  const out = []
  for (const piece of chunkMarkdown(String(text ?? ''), 30000)) {
    let rest = piece
    while (byteLength(rest) > maxBytes) {
      const cut = prefixByBytes(rest, maxBytes)
      out.push(rest.slice(0, cut))
      rest = rest.slice(cut)
    }
    if (rest !== '') out.push(rest)
  }
  return out
}

/* -------------------------------------------------------------------------- */
/* HTTP                                                                       */
/* -------------------------------------------------------------------------- */

// One Client-Server API request. `raw` sends media bytes instead of JSON.
// Redirects are an error for API calls; media downloads ask for them explicitly
// and follow at most one hop without the authorization header (#3706).
async function request(env, base, token, path, { method = 'GET', body, raw, contentType, timeoutMs = CALL_TIMEOUT_MS, signal, redirect = 'error', auth = true } = {}) {
  const headers = {}
  if (auth) headers.authorization = `Bearer ${token}`
  const init = { method, headers, redirect, signal: signal ?? AbortSignal.timeout(timeoutMs) }
  if (raw !== undefined) {
    headers['content-type'] = contentType || 'application/octet-stream'
    init.body = raw
  } else if (body !== undefined) {
    headers['content-type'] = 'application/json'
    init.body = JSON.stringify(body)
  }
  try {
    return await env.fetch(`${base}${path}`, init)
  } catch (error) {
    if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
      throw Object.assign(new Error('Matrix did not answer in time'), { unknown: true })
    }
    throw error
  }
}

async function callJson(env, base, token, path, options) {
  const response = await request(env, base, token, path, options)
  if (!response.ok) {
    // An error page whose body stalls or resets must still map to its status and
    // Retry-After: a failed read here is not the failure the caller needs.
    let value
    try {
      ({ value } = await readJson(response, { allowInvalid: true, signal: options?.signal }))
    } catch {
      value = undefined
    }
    throw errorOf(response, value)
  }
  const { ok, value } = await readJson(response, { allowInvalid: true, signal: options?.signal })
  // A 200 with an empty or truncated body is not an empty answer: returning the
  // fallback {} would look like success to the caller and hide the failure.
  if (!ok) throw Object.assign(new Error('Matrix answered an unreadable response'), { retryable: true })
  return value
}

export default {
  id: 'matrix',

  // Platform hands back a quoted reply (m.relates_to), so the host keeps what it
  // sent by event id for the Bot to see the message the user answers.
  quote: true,

  imageMaxBytes: IMAGE_LIMIT,
  fileMaxBytes: FILE_LIMIT,

  async check(fields, env) {
    const base = homeserverOf(fields, env)
    const userId = trimmed(fields.userId)
    const token = trimmed(fields.accessToken)
    const roomId = trimmed(fields.roomId)
    if (userId === '') throw new Error('Paste the bot user id first')
    if (!MATRIX_USER_ID.test(userId)) throw new Error('The user id looks wrong: it has the form @name:homeserver')
    if (token === '') throw new Error('Paste the access token first')
    if (roomId !== '' && !MATRIX_ROOM_ID.test(roomId)) throw new Error('The room id looks wrong: it has the form !name:homeserver')
    const who = await callJson(env, base, token, `${CLIENT_API}/account/whoami`)
    const accountId = trimmed(who?.user_id)
    if (accountId === '') throw new Error('Matrix did not say who this token belongs to')
    if (accountId !== userId) throw new Error(`This token belongs to ${accountId}, not ${userId}`)
    return { account: { id: accountId, name: accountId } }
  },

  connect(fields, env, handlers) {
    const base = homeserverOf(fields, env)
    const token = trimmed(fields.accessToken)
    const allowedRoom = trimmed(fields.roomId)
    const fetchImpl = env.fetch
    const runtime = env.runtime ?? { get: () => ({}), set: () => {} }
    const agentUserIds = new Set(
      (Array.isArray(env.config?.agentUserIds) ? env.config.agentUserIds : [])
        .map(trimmed)
        .filter(value => MATRIX_USER_ID.test(value)),
    )
    let stopped = false
    let selfUserId = trimmed(fields.userId)
    const inFlight = new Set()
    const recent = Array.isArray(runtime.get()?.seenEventIds) ? runtime.get().seenEventIds.filter(id => typeof id === 'string') : []
    const seen = new Set(recent)
    const savedRooms = runtime.get()?.rooms
    const rooms = new Map(
      savedRooms !== null && typeof savedRooms === 'object'
        ? Object.entries(savedRooms).map(([roomId, meta]) => [roomId, { title: meta?.title, kind: meta?.kind, members: new Set(), stateLoaded: false }])
        : [],
    )
    const directRooms = new Set(Array.isArray(runtime.get()?.directRooms) ? runtime.get().directRooms.filter(id => MATRIX_ROOM_ID.test(trimmed(id))) : [])
    let directLoaded = false
    const skippedRooms = new Set()
    const encryptedRooms = new Set()
    // A room the adapter cannot read is a state of the connection, not a one-off
    // notice: the ready status that follows the same sync must not hide it.
    let stickyError

    const stoppedError = () => Object.assign(new Error('stopped'), { stopped: true })

    // The runtime file keeps the name and the direct/group decision only: the
    // member set is re-read from the room state on every connection and would
    // make the file grow with a large room.
    const saveRooms = () => runtime.set({ rooms: Object.fromEntries([...rooms].slice(-50).map(([roomId, meta]) => [roomId, { title: meta.title, kind: meta.kind }])) })
    const saveDirect = () => runtime.set({ directRooms: [...directRooms] })

    // One request whose abort bookkeeping covers the body read as well: a stop()
    // while the response body is still streaming must end it, so the caller gets
    // `done()` back and calls it only after consuming the body.
    const call = async (path, options = {}) => {
      const abort = new AbortController()
      inFlight.add(abort)
      if (stopped) abort.abort(stoppedError())
      const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : CALL_TIMEOUT_MS
      const signals = [abort.signal, AbortSignal.timeout(timeoutMs)]
      if (options.signal !== undefined) signals.push(options.signal)
      const signal = AbortSignal.any(signals)
      try {
        const response = await request({ fetch: fetchImpl }, base, token, path, { ...options, signal })
        return { response, signal, done: () => inFlight.delete(abort) }
      } catch (error) {
        inFlight.delete(abort)
        if (stopped) throw stoppedError()
        throw error
      }
    }

    const json = async (path, options) => {
      const { response, signal, done } = await call(path, options)
      try {
        if (!response.ok) {
          // Keep the status and Retry-After even when the error body stalls or
          // resets: losing them turned a 429 into an endless retry and a 401 into
          // a transient-looking failure.
          let value
          try {
            ({ value } = await readJson(response, { allowInvalid: true, signal }))
          } catch {
            value = undefined
          }
          throw errorOf(response, value)
        }
        const { ok, value } = await readJson(response, { allowInvalid: true, signal })
        if (!ok) throw Object.assign(new Error('Matrix answered an unreadable response'), { retryable: true })
        return value
      } finally {
        done()
      }
    }

    // A write is not idempotent and carries a fresh txn id every time: once the
    // 2xx head arrived, a body-stage failure means the write may already have
    // landed, so it is `unknown` (the host must not replay it with a new txn id)
    // and a multi-part send carries the parts that did land.
    const lostWrite = (message, parts) => Object.assign(
      new Error(message),
      { unknown: true, ...(parts !== undefined ? { parts } : {}) },
    )

    const writeJson = async (path, body, parts) => {
      const { response, signal, done } = await call(path, { method: 'PUT', body })
      try {
        if (!response.ok) {
          let value
          try {
            ({ value } = await readJson(response, { allowInvalid: true, signal }))
          } catch {
            value = undefined
          }
          throw errorOf(response, value)
        }
        let parsed
        try {
          parsed = await readJson(response, { allowInvalid: true, signal })
        } catch {
          throw lostWrite('Matrix accepted the write but the answer was lost', parts)
        }
        if (!parsed.ok) throw lostWrite('Matrix accepted the write but the answer was unreadable', parts)
        return parsed.value
      } finally {
        done()
      }
    }

    const markSeen = (eventId) => {
      if (eventId === '' || seen.has(eventId)) return
      seen.add(eventId)
      recent.push(eventId)
      if (recent.length > MAX_SEEN_EVENTS) recent.splice(0, recent.length - MAX_SEEN_EVENTS)
      runtime.set({ seenEventIds: recent })
    }

    const rememberCursor = (nextBatch) => runtime.set({ since: nextBatch })

    const kindOfRoom = roomId => (directRooms.has(roomId) ? 'direct' : 'group')

    // `m.direct` is the account data that says which rooms are direct chats. The
    // spec keys it by the other user (`{ '@peer:server': ['!room:server', …] }`),
    // not by our own id, so every array in it names a direct room; the member
    // count is no substitute.
    const applyDirect = (roomsById) => {
      if (roomsById === null || typeof roomsById !== 'object') return
      directRooms.clear()
      for (const rooms of Object.values(roomsById)) {
        if (!Array.isArray(rooms)) continue
        for (const id of rooms) if (MATRIX_ROOM_ID.test(trimmed(id))) directRooms.add(trimmed(id))
      }
      directLoaded = true
      saveDirect()
      for (const [roomId, meta] of rooms) rooms.set(roomId, { ...meta, kind: kindOfRoom(roomId) })
      saveRooms()
    }

    const loadDirect = async () => {
      try {
        const data = await json(`${CLIENT_API}/user/${encodeURIComponent(selfUserId)}/account_data/m.direct`)
        applyDirect(data)
      } catch (error) {
        if (error?.stopped || stopped) throw error
        // A homeserver without the account data answers 404 M_NOT_FOUND. A
        // network failure stays retryable: guessing here would misread a group.
        if (error?.permanent !== true) throw error
        applyDirect({})
      }
    }

    const rememberRoom = (roomId, meta) => {
      const current = rooms.get(roomId) ?? {}
      const next = { ...current, ...meta }
      rooms.set(roomId, next)
      saveRooms()
      return next
    }

    // Apply the membership and name a state delta carries. `join` adds a member,
    // every other membership removes it, so a leave/ban seen in a later sync
    // keeps the set equal to the room's real membership.
    const applyState = (roomId, events) => {
      const meta = rooms.get(roomId) ?? {}
      const members = new Set(meta.members ?? [])
      let title = meta.title
      for (const event of events) {
        if (event?.type === 'm.room.member' && typeof event.state_key === 'string') {
          if (event.content?.membership === 'join') members.add(event.state_key)
          else members.delete(event.state_key)
        } else if (event?.type === 'm.room.name') {
          const name = trimmed(event.content?.name)
          title = name === '' ? title : name
        } else if (event?.type === 'm.room.canonical_alias' && (title === undefined || title === '')) {
          title = trimmed(event.content?.alias) || title
        } else if (event?.type === 'm.room.encryption') {
          encryptedRooms.add(roomId)
        }
      }
      return rememberRoom(roomId, {
        title: title || roomId,
        members,
        kind: kindOfRoom(roomId),
      })
    }

    // The first time a room is seen its full state is read once: a join answer
    // only carries a delta on later syncs, so the member set and the direct/group
    // decision cannot come from it alone (#3706).
    const ensureRoom = async (roomId) => {
      const meta = rooms.get(roomId)
      if (meta?.stateLoaded === true) return meta
      try {
        const state = await json(`${CLIENT_API}/rooms/${encodeURIComponent(roomId)}/state`)
        applyState(roomId, Array.isArray(state) ? state : [])
        return rememberRoom(roomId, { stateLoaded: true, kind: kindOfRoom(roomId) })
      } catch (error) {
        if (error?.stopped || stopped) throw error
        if (error?.permanent !== true) throw error
        env.log?.warn?.('ds-bot im: matrix room state for %s unreadable: %s', roomId, reason(error))
        return rememberRoom(roomId, { title: rooms.get(roomId)?.title || roomId, stateLoaded: true, kind: kindOfRoom(roomId) })
      }
    }

    // A configured room narrows the adapter to that room: nothing else is read
    // or cached, not even its state.
    const roomAllowed = roomId => allowedRoom === '' || roomId === allowedRoom

    const skipRoom = (roomId) => {
      if (skippedRooms.has(roomId)) return
      skippedRooms.add(roomId)
      env.log?.warn?.('ds-bot im: matrix skipped room %s (roomId is set, so only that room is read)', roomId)
    }

    // The authenticated client-server media endpoint is the current one; the old
    // unauthenticated v3 path stays as the fallback for homeservers that list the
    // new route under M_UNRECOGNIZED.
    const mediaPaths = (serverName, mediaId, fileName) => {
      const base = `${MEDIA_CLIENT_API}/download/${encodeURIComponent(serverName)}/${encodeURIComponent(mediaId)}`
      const named = fileName !== undefined && MEDIA_FILE_NAME.test(fileName) ? `${base}/${encodeURIComponent(fileName)}` : base
      return [named, `${MEDIA_API}/download/${encodeURIComponent(serverName)}/${encodeURIComponent(mediaId)}`]
    }

    const downloadMedia = async (mxc, limit, fileName) => {
      const { serverName, mediaId } = parseMxc(mxc)
      const [primary, legacy] = mediaPaths(serverName, mediaId, fileName)
      const first = await call(primary, { redirect: 'manual' })
      try {
        let response = first.response
        let parsed
        if (response.status === 404) {
          // The body of a 404 is read once: a response cannot be read twice, and
          // a deleted media id (M_NOT_FOUND) must degrade to a note, not wedge
          // the cursor in a permanent "Body is unusable" retry (#3706).
          const read = await readJson(response, { allowInvalid: true })
          parsed = read.value
          if (trimmed(parsed?.errcode) === 'M_UNRECOGNIZED') {
            const second = await call(legacy, { redirect: 'manual' })
            try {
              response = second.response
              return await consumeMedia(response, second.signal, limit)
            } finally {
              second.done()
            }
          }
        }
        return await consumeMedia(response, first.signal, limit, parsed)
      } finally {
        first.done()
      }
    }

    // A media download may be answered with a redirect to object storage. The
    // target must be a public http(s) address, and the hop is made without the
    // access token: the homeserver's credential must not travel to a third party.
    // `parsed` is a body already read by the caller, so nothing is consumed twice.
    const consumeMedia = async (response, signal, limit, parsed) => {
      let answer = response
      if (answer.status >= 300 && answer.status < 400) {
        const location = answer.headers?.get?.('location')
        await discardBody(answer)
        if (typeof location !== 'string' || trimmed(location) === '') throw permanent('the media redirect has no target')
        let target
        try {
          target = new URL(location, `${base}/`)
        } catch {
          throw permanent('the media redirect target is not a URL')
        }
        if (target.protocol !== 'http:' && target.protocol !== 'https:') throw permanent('the media redirect target is not http(s)')
        if (isPrivateHost(target.hostname)) throw permanent('the media redirect points at a private address')
        answer = await request({ fetch: fetchImpl }, '', '', target.href, { redirect: 'manual', auth: false, signal })
        if (answer.status >= 300 && answer.status < 400) {
          await discardBody(answer)
          throw permanent('the media redirect redirected again')
        }
      }
      if (!answer.ok) {
        const value = parsed !== undefined ? parsed : (await readJson(answer, { allowInvalid: true })).value
        throw errorOf(answer, value)
      }
      const got = await readCappedBytes(answer, limit)
      if (got.overLimit || got.bytes === undefined) {
        throw permanent(`exceeds the ${Math.round(limit / (1024 * 1024))} MB download limit`)
      }
      return got.bytes
    }

    const mediaOf = async (content, msgtype) => {
      const images = []
      const files = []
      const notes = []
      if (!MEDIA_TYPES.has(msgtype)) return { images, files, notes }
      const url = trimmed(content.url)
      if (!url.startsWith('mxc://')) return { images, files, notes }
      const name = String(content.filename ?? content.body ?? msgtype)
      const label = msgtype === 'm.image' ? 'image' : 'file'
      try {
        const bytes = await downloadMedia(url, msgtype === 'm.image' ? IMAGE_LIMIT : FILE_LIMIT, name)
        const mediaType = msgtype === 'm.image' ? detectImageMediaType(bytes) : undefined
        if (mediaType !== undefined) images.push({ mediaType, data: bytes.toString('base64') })
        else files.push({ name, data: bytes })
      } catch (error) {
        if (error?.stopped || stopped) throw error
        // A download that can succeed on a second try must fail the whole event so
        // the cursor stays put; only a permanent refusal degrades to a note.
        if (error?.permanent !== true) throw error
        const why = reason(error)
        env.log?.warn?.('ds-bot im: matrix %s not fetched: %s', label, why)
        notes.push(`[Matrix ${label} "${name}" could not be downloaded: ${why}. Tell the user.]`)
      }
      return { images, files, notes }
    }

    const mentionOf = (content, body, sender) => {
      const mentions = content['m.mentions']
      const userIds = Array.isArray(mentions?.user_ids) ? mentions.user_ids.map(trimmed) : []
      const mentionAll = mentions?.room === true || /(^|\s)@(room|all)\b/i.test(body)
      // @room counts only when a person writes it: a bot or agent that pings the
      // whole room must not start a turn here.
      const all = mentionAll && !isAutomatedSender(sender, selfUserId, agentUserIds)
      return all
        || userIds.includes(selfUserId)
        || body.includes(selfUserId)
    }

    const stripMention = (text) => {
      if (selfUserId === '') return text
      const stripped = text.split(selfUserId).join('')
      return /^[\s,，、:：]+/.test(stripped) ? stripped.replace(/^[\s,，、:：]+/, '') : stripped
    }

    // A reply names the message it answers under m.relates_to.m.in_reply_to; the
    // plain reply has no rel_type, and a thread reply keeps the relation under
    // rel_type m.thread with the same m.in_reply_to object.
    const quoteOf = (event) => {
      const relation = event?.content?.['m.relates_to']
      if (relation === null || typeof relation !== 'object') return undefined
      const replyTo = relation['m.in_reply_to']
      if (replyTo === null || typeof replyTo !== 'object') return undefined
      const id = trimmed(replyTo.event_id)
      return id === '' ? undefined : { ids: [id] }
    }

    // Older clients repeat the quoted message at the top of the body as a "> "
    // block whose first line is "> <@user:server> …". The host already shows the
    // quote, so the fallback is removed before anything reads the text.
    const stripReplyFallback = (text) => {
      if (!text.startsWith('>')) return text
      const lines = text.split('\n')
      let at = 0
      while (at < lines.length && lines[at].startsWith('>')) at += 1
      if (at === 0) return text
      if (lines[at] === '') at += 1
      return lines.slice(at).join('\n')
    }

    const noticeEncrypted = (roomId) => {
      encryptedRooms.add(roomId)
      stickyError = 'This Matrix room is encrypted (E2EE); DS Bot cannot read it'
      handlers.onStatus({ state: 'error', error: stickyError })
      env.log?.warn?.('ds-bot im: matrix room %s is encrypted and cannot be read', roomId)
    }

    const handleEvent = async (roomId, event) => {
      if (event === null || typeof event !== 'object') {
        env.log?.warn?.('ds-bot im: matrix skipped a malformed event')
        return
      }
      const eventId = trimmed(event.event_id)
      if (eventId === '' || seen.has(eventId)) return
      if (!roomAllowed(roomId)) {
        skipRoom(roomId)
        markSeen(eventId)
        return
      }
      if (encryptedRooms.has(roomId) || event.type === 'm.room.encrypted') {
        if (stickyError === undefined) noticeEncrypted(roomId)
        markSeen(eventId)
        return
      }
      if (event.type !== 'm.room.message') {
        markSeen(eventId)
        return
      }
      const sender = trimmed(event.sender)
      if (sender === '' || sender === selfUserId) {
        markSeen(eventId)
        return
      }
      const content = event.content !== null && typeof event.content === 'object' ? event.content : {}
      const msgtype = trimmed(content.msgtype)
      if (!TEXT_TYPES.has(msgtype) && !MEDIA_TYPES.has(msgtype)) {
        markSeen(eventId)
        return
      }
      const meta = await ensureRoom(roomId)
      const kind = meta.kind ?? kindOfRoom(roomId)
      // An edit arrives as another m.room.message that replaces an earlier one:
      // reading it as a new message would start a second turn for the same text.
      if (content['m.relates_to']?.rel_type === 'm.replace') {
        markSeen(eventId)
        return
      }
      const quote = quoteOf(event)
      const raw = String(content.body ?? '')
      const body = quote === undefined ? raw : stripReplyFallback(raw)
      const mentioned = kind === 'group' ? mentionOf(content, body, sender) : false
      // An unmentioned group message is dropped by the host, so its media is never
      // fetched: a download that keeps failing must not hold the cursor.
      const media = kind === 'group' && !mentioned ? { images: [], files: [], notes: [] } : await mediaOf(content, msgtype)
      const text = kind === 'group' && mentioned ? stripMention(body) : body
      const message = {
        chat: { key: roomId, kind, title: meta.title || roomId },
        sender: { id: sender, name: sender },
        text: [text, ...media.notes].filter(Boolean).join('\n'),
        images: media.images,
        files: media.files,
        mentioned,
        messageId: eventId,
      }
      if (quote !== undefined) message.quote = quote
      await handlers.onMessage(message)
      markSeen(eventId)
    }

    const syncRooms = async (answer) => {
      for (const [roomId, join] of Object.entries(answer?.rooms?.join ?? {})) {
        // A configured room is the only room this connection reads: never pull
        // another room's state or let it into the bounded runtime.rooms cache.
        if (!roomAllowed(roomId)) continue
        await ensureRoom(roomId)
        applyState(roomId, Array.isArray(join?.state?.events) ? join.state.events : [])
        const events = Array.isArray(join?.timeline?.events) ? join.timeline.events : []
        for (const event of events) {
          if (stopped) return false
          try {
            await handleEvent(roomId, event)
          } catch (error) {
            if (error?.stopped || stopped) return false
            if (error?.permanent === true) {
              env.log?.warn?.('ds-bot im: matrix event %s can never be delivered, skipping: %s', trimmed(event?.event_id), reason(error))
              markSeen(trimmed(event?.event_id))
              continue
            }
            throw error
          }
        }
      }
      for (const roomId of Object.keys(answer?.rooms?.leave ?? {})) {
        if (!roomAllowed(roomId)) continue
        if (rooms.delete(roomId)) saveRooms()
      }
      return true
    }

    const syncOnce = async () => {
      const since = trimmed(runtime.get()?.since)
      const params = new URLSearchParams({ timeout: String(SYNC_TIMEOUT_MS) })
      if (since !== '') params.set('since', since)
      params.set('filter', JSON.stringify({ room: { timeline: { limit: 50, types: ['m.room.message', 'm.room.encrypted'] } } }))
      const answer = await json(`${CLIENT_API}/sync?${params}`, { timeoutMs: SYNC_DEADLINE_MS })
      const next = trimmed(answer?.next_batch)
      if (next === '') {
        throw Object.assign(new Error('Matrix answered a sync without next_batch'), { retryable: true })
      }
      for (const event of answer?.account_data?.events ?? []) {
        if (event?.type === 'm.direct') applyDirect(event.content)
      }
      // A connection that has never read a room gets the server's recent backlog:
      // answering it would replay an old conversation as if it just arrived, so
      // the first sync only records the rooms and where they stand now, then the
      // cursor. The room state is read here, not by the first message.
      if (since === '') {
        for (const roomId of Object.keys(answer?.rooms?.join ?? {})) {
          if (roomAllowed(roomId)) await ensureRoom(roomId)
        }
        for (const roomId of Object.keys(answer?.rooms?.leave ?? {})) {
          if (roomAllowed(roomId)) rooms.delete(roomId)
        }
        saveRooms()
        rememberCursor(next)
        return { primed: true }
      }
      const complete = await syncRooms(answer)
      if (!complete) return { primed: false }
      // The cursor moves only after every event of the batch was handled: a crash
      // before this line re-reads the batch, and the seen ids drop what landed.
      rememberCursor(next)
      return { primed: false }
    }

    let attempt = 0
    let ready = false
    const poll = async () => {
      while (!stopped) {
        try {
          if (selfUserId === '') {
            const who = await json(`${CLIENT_API}/account/whoami`)
            selfUserId = trimmed(who?.user_id)
            if (selfUserId === '') throw new Error('Matrix did not say who this token belongs to')
          }
          if (!directLoaded) await loadDirect()
          await syncOnce()
          attempt = 0
          if (stickyError !== undefined) {
            // The error must survive the ready status of the same sync: the host
            // keeps only the latest state, so ready would hide it forever.
            handlers.onStatus({ state: 'error', error: stickyError })
          } else if (!ready) {
            ready = true
            handlers.onStatus({ state: 'ready', account: { id: selfUserId, name: selfUserId } })
          } else {
            handlers.onStatus({ state: 'ready' })
          }
        } catch (error) {
          if (stopped || error?.stopped) return
          if (error?.permanent === true) {
            handlers.onStatus({ state: 'error', error: reason(error) })
            return
          }
          handlers.onStatus({ state: 'retrying', error: reason(error) })
          const wait = Number.isFinite(error?.retryAfterMs) && error.retryAfterMs > 0 ? Math.min(error.retryAfterMs, 60000) : retryDelay(attempt)
          attempt += 1
          await retryWait(wait)
        }
      }
    }
    void poll()

    const send = async (chat, { text }) => {
      const chunks = chunkByBytes(text, TEXT_BYTE_LIMIT)
      const parts = []
      let messageId
      for (const chunk of chunks) {
        const sent = await writeJson(`${CLIENT_API}/rooms/${encodeURIComponent(chat.key)}/send/m.room.message/${txnId()}`, {
          msgtype: 'm.text',
          body: chunk,
        }, parts)
        const id = trimmed(sent?.event_id)
        // A 2xx without an event id may still have been written: replaying it
        // under a new txn id would duplicate the message.
        if (id === '') throw lostWrite('Matrix accepted a send but its event id was lost', parts)
        messageId = id
        parts.push({ ids: [id], text: chunk })
      }
      return { messageId, parts }
    }

    const upload = async (chat, file) => {
      const bytes = Buffer.isBuffer(file?.data) ? file.data : Buffer.from(file?.data ?? [])
      if (bytes.byteLength === 0) throw permanent('Empty file')
      const name = String(file?.name ?? 'upload')
      const mediaType = String(file?.mediaType ?? 'application/octet-stream')
      let uploaded
      try {
        uploaded = await json(`${MEDIA_API}/upload?filename=${encodeURIComponent(name)}`, {
          method: 'POST',
          raw: bytes,
          contentType: mediaType,
        })
      } catch (error) {
        // Uploading again only leaves an orphan blob, so a timeout here is
        // retryable: marking it unknown made the host drop the whole reply.
        if (error?.unknown === true) throw Object.assign(new Error(error.message), { retryable: true })
        throw error
      }
      const contentUri = trimmed(uploaded?.content_uri)
      if (!contentUri.startsWith('mxc://')) throw new Error('Matrix did not return a content URI')
      return { contentUri, name, mediaType, size: bytes.byteLength, chat }
    }

    const sendMedia = async (chat, file) => {
      const uploaded = await upload(chat, file)
      const isImage = uploaded.mediaType.startsWith('image/')
      const sent = await writeJson(`${CLIENT_API}/rooms/${encodeURIComponent(chat.key)}/send/m.room.message/${txnId()}`, {
        msgtype: isImage ? 'm.image' : 'm.file',
        body: uploaded.name,
        ...(isImage ? {} : { filename: uploaded.name }),
        url: uploaded.contentUri,
        info: { mimetype: uploaded.mediaType, size: uploaded.size },
      })
      const id = trimmed(sent?.event_id)
      // A media send without an event id may still have been written; retrying
      // under a new txn id could post the image twice.
      if (id === '') throw lostWrite('Matrix accepted a media send but its event id was lost')
      return { messageId: id }
    }

    return {
      send,
      sendImage: (chat, image) => sendMedia(chat, { ...image, mediaType: image?.mediaType ?? 'image/png', name: image?.name ?? 'image.png' }),
      sendFile: (chat, file) => sendMedia(chat, file),
      edit: async (chat, messageId, { text, sentLength }) => {
        const body = editedText(text, sentLength)
        const sent = await writeJson(`${CLIENT_API}/rooms/${encodeURIComponent(chat.key)}/send/m.room.message/${txnId()}`, {
          msgtype: 'm.text',
          body: `* ${body}`,
          'm.new_content': { msgtype: 'm.text', body },
          'm.relates_to': { rel_type: 'm.replace', event_id: messageId },
        })
        // A 200 without the replacement event id may still have been written;
        // replaying it under a new txn id could apply the edit twice.
        if (trimmed(sent?.event_id) === '') throw lostWrite('Matrix accepted an edit but its event id was lost')
      },
      typing: chat => json(`${CLIENT_API}/rooms/${encodeURIComponent(chat.key)}/typing/${encodeURIComponent(selfUserId)}`, {
        method: 'PUT',
        body: { typing: true, timeout: 30000 },
      }).then(() => {}, () => {}),
      stop: () => {
        stopped = true
        for (const abort of inFlight) abort.abort(stoppedError())
      },
    }
  },
}

// The body an edit has to write. `send` spreads a long reply over several events
// and answers with the last one, so the edit belongs to that event's own chunk;
// a settled card arrives as the card plus the answer that came after it. The
// edit's budget is halved because the text is sent twice.
function editedText(text, sentLength) {
  const whole = String(text ?? '')
  if (sentLength === undefined || sentLength >= whole.length) return chunkByBytes(whole, EDIT_BYTE_LIMIT).at(-1) ?? ''
  const cut = Math.max(0, sentLength)
  const sent = whole.slice(0, cut)
  const tail = whole.slice(cut)
  const room = EDIT_BYTE_LIMIT - byteLength(tail)
  if (room <= 0) return suffixByBytes(tail, EDIT_BYTE_LIMIT)
  const head = chunkByBytes(sent, EDIT_BYTE_LIMIT).at(-1) ?? ''
  return head.slice(0, prefixByBytes(head, room)) + tail
}
