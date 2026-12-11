// Matrix adapter: Client-Server API /sync long polling in, room messages out.
// The since cursor and the event ids already delivered are kept in the connection
// runtime, so a reconnect resumes where it stopped and a redelivery is dropped.
import { chunkMarkdown } from '../format.js'
import { FILE_LIMIT, IMAGE_LIMIT, detectImageMediaType, readCappedBytes, readJson } from './media.js'
import { retryDelay, retryWait } from './retry.js'

const CLIENT_API = '/_matrix/client/v3'
const MEDIA_API = '/_matrix/media/v3'
// One Matrix event has to stay under the server's 64 KiB event size; the body is
// only part of it, so the text budget leaves room for the envelope.
const TEXT_LIMIT = 30000
const SYNC_TIMEOUT_MS = 30000
const SYNC_DEADLINE_MS = SYNC_TIMEOUT_MS + 20000
const CALL_TIMEOUT_MS = 60000
// Event ids kept in the runtime file to drop a redelivered event after a restart.
const MAX_SEEN_EVENTS = 400
const MATRIX_USER_ID = /^@[^\s:]+:[^\s/]+$/
const MATRIX_ROOM_ID = /^![^\s:]+:[^\s/]+$/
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
  error.permanent = body?.errcode === 'M_UNKNOWN_TOKEN'
    || (response.status >= 400 && response.status < 500 && response.status !== 429)
  return error
}

// One Client-Server API request. `raw` sends media bytes instead of JSON.
async function request(env, base, token, path, { method = 'GET', body, raw, contentType, timeoutMs = CALL_TIMEOUT_MS, signal } = {}) {
  const headers = { authorization: `Bearer ${token}` }
  const init = { method, headers, signal: signal ?? AbortSignal.timeout(timeoutMs) }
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
  const { value } = await readJson(response, { allowInvalid: true })
  if (!response.ok) throw errorOf(response, value)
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
    const rooms = new Map(savedRooms !== null && typeof savedRooms === 'object' ? Object.entries(savedRooms) : [])
    const skippedRooms = new Set()
    const encryptedRooms = new Set()
    const reportedEncrypted = new Set()

    const stoppedError = () => Object.assign(new Error('stopped'), { stopped: true })

    const call = async (path, options = {}) => {
      const abort = new AbortController()
      inFlight.add(abort)
      if (stopped) abort.abort(stoppedError())
      const outer = options.signal
      const signal = outer === undefined ? abort.signal : AbortSignal.any([outer, abort.signal])
      try {
        return await request({ fetch: fetchImpl }, base, token, path, { ...options, signal })
      } catch (error) {
        if (stopped) throw stoppedError()
        throw error
      } finally {
        inFlight.delete(abort)
      }
    }

    const json = async (path, options) => {
      const response = await call(path, options)
      const { value } = await readJson(response, { allowInvalid: true })
      if (!response.ok) throw errorOf(response, value)
      return value
    }

    const markSeen = (eventId) => {
      if (eventId === '' || seen.has(eventId)) return
      seen.add(eventId)
      recent.push(eventId)
      if (recent.length > MAX_SEEN_EVENTS) recent.splice(0, recent.length - MAX_SEEN_EVENTS)
      runtime.set({ seenEventIds: recent })
    }

    const rememberCursor = (nextBatch) => runtime.set({ since: nextBatch })

    const rememberRoom = (roomId, meta) => {
      const current = rooms.get(roomId) ?? {}
      const next = { ...current, ...meta }
      rooms.set(roomId, next)
      runtime.set({ rooms: Object.fromEntries([...rooms].slice(-50).map(([id, value]) => [id, value])) })
      return next
    }

    // The room name and the joined members come from the room state; the sync
    // answer only carries it on the first connection, so a resumed one asks once
    // and keeps the answer in the runtime file.
    const roomMeta = async (roomId) => {
      let meta = rooms.get(roomId)
      if (meta !== undefined) return meta
      try {
        const state = await json(`${CLIENT_API}/rooms/${encodeURIComponent(roomId)}/state`)
        const events = Array.isArray(state) ? state : []
        const title = stateTitleOf(events) || roomId
        const members = new Set()
        for (const event of events) {
          if (event?.type === 'm.room.member' && event?.content?.membership === 'join') members.add(trimmed(event.state_key))
          if (event?.type === 'm.room.encryption') encryptedRooms.add(roomId)
        }
        meta = rememberRoom(roomId, { title, members: members.size, kind: kindOf(title, members.size, roomId) })
      } catch (error) {
        if (error?.stopped || stopped) throw error
        // A room the bot cannot read state for is not a reason to stop the sync.
        // A refusal is remembered; a network failure keeps the batch retryable.
        if (error?.permanent !== true) throw error
        env.log?.warn?.('ds-bot im: matrix room state for %s unreadable: %s', roomId, reason(error))
        meta = rememberRoom(roomId, { title: roomId, members: 0, kind: 'group' })
      }
      return meta
    }

    const skipRoom = (roomId) => {
      if (skippedRooms.has(roomId)) return
      skippedRooms.add(roomId)
      env.log?.warn?.('ds-bot im: matrix skipped room %s (roomId is set, so only that room is read)', roomId)
    }

    const downloadMedia = async (mxc, limit) => {
      const match = /^mxc:\/\/([^/]+)\/(.+)$/.exec(mxc)
      if (match === null) throw Object.assign(new Error('the media address is not an mxc:// URL'), { permanent: true })
      const path = `${MEDIA_API}/download/${encodeURIComponent(match[1])}/${encodeURIComponent(match[2])}`
      const response = await call(path, { timeoutMs: CALL_TIMEOUT_MS })
      if (!response.ok) {
        const { value } = await readJson(response, { allowInvalid: true })
        throw errorOf(response, value)
      }
      const got = await readCappedBytes(response, limit)
      if (got.overLimit || got.bytes === undefined) {
        throw Object.assign(new Error(`exceeds the ${Math.round(limit / (1024 * 1024))} MB download limit`), { permanent: true })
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
        const bytes = await downloadMedia(url, msgtype === 'm.image' ? IMAGE_LIMIT : FILE_LIMIT)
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

    const quoteOf = (event) => {
      const relation = event?.content?.['m.relates_to']
      if (relation?.rel_type !== 'm.in_reply_to') return undefined
      const id = trimmed(relation.event_id)
      return id === '' ? undefined : { ids: [id] }
    }

    const handleEvent = async (roomId, event) => {
      if (event === null || typeof event !== 'object') {
        env.log?.warn?.('ds-bot im: matrix skipped a malformed event')
        return
      }
      const eventId = trimmed(event.event_id)
      if (eventId === '' || seen.has(eventId)) return
      if (allowedRoom !== '' && roomId !== allowedRoom) {
        skipRoom(roomId)
        markSeen(eventId)
        return
      }
      if (encryptedRooms.has(roomId) || event.type === 'm.room.encrypted') {
        encryptedRooms.add(roomId)
        if (!reportedEncrypted.has(roomId)) {
          reportedEncrypted.add(roomId)
          handlers.onStatus({ state: 'error', error: 'This Matrix room is encrypted (E2EE); DS Bot cannot read it' })
          env.log?.warn?.('ds-bot im: matrix room %s is encrypted and cannot be read', roomId)
        }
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
      const meta = await roomMeta(roomId)
      const kind = meta.kind ?? 'group'
      // An edit arrives as another m.room.message that replaces an earlier one:
      // reading it as a new message would start a second turn for the same text.
      if (content['m.relates_to']?.rel_type === 'm.replace') {
        markSeen(eventId)
        return
      }
      const raw = String(content.body ?? '')
      const mentioned = kind === 'group' ? mentionOf(content, raw, sender) : false
      // An unmentioned group message is dropped by the host, so its media is never
      // fetched: a download that keeps failing must not hold the cursor.
      const media = kind === 'group' && !mentioned ? { images: [], files: [], notes: [] } : await mediaOf(content, msgtype)
      const body = kind === 'group' && mentioned ? stripMention(raw) : raw
      const message = {
        chat: { key: roomId, kind, title: meta.title || roomId },
        sender: { id: sender, name: sender },
        text: [body, ...media.notes].filter(Boolean).join('\n'),
        images: media.images,
        files: media.files,
        mentioned,
        messageId: eventId,
      }
      const quote = quoteOf(event)
      if (quote !== undefined) message.quote = quote
      await handlers.onMessage(message)
      markSeen(eventId)
    }

    const applyRoomState = (roomId, join) => {
      const events = Array.isArray(join?.state?.events) ? join.state.events : []
      if (events.length === 0) return
      const title = stateTitleOf(events) || rooms.get(roomId)?.title || roomId
      const members = new Set()
      for (const event of events) {
        if (event?.type === 'm.room.member' && event?.content?.membership === 'join') members.add(trimmed(event.state_key))
        if (event?.type === 'm.room.encryption') encryptedRooms.add(roomId)
      }
      const previous = rooms.get(roomId)
      const memberCount = Math.max(members.size, previous?.members ?? 0)
      rememberRoom(roomId, { title, members: memberCount, kind: kindOf(title, memberCount, roomId) })
    }

    const syncOnce = async () => {
      const since = trimmed(runtime.get()?.since)
      const params = new URLSearchParams({ timeout: String(SYNC_TIMEOUT_MS) })
      if (since !== '') params.set('since', since)
      params.set('filter', JSON.stringify({ room: { timeline: { limit: 50, types: ['m.room.message', 'm.room.encrypted'] } } }))
      const answer = await json(`${CLIENT_API}/sync?${params}`, { timeoutMs: SYNC_DEADLINE_MS })
      const next = trimmed(answer?.next_batch)
      if (next === '') throw Object.assign(new Error('Matrix answered a sync without next_batch'), { retryable: true })
      // A connection that has never read a room gets the server's recent backlog:
      // answering it would replay an old conversation as if it just arrived, so
      // the first sync only records where the room stands now.
      if (since === '') {
        rememberCursor(next)
        return { primed: true }
      }
      for (const [roomId, join] of Object.entries(answer?.rooms?.join ?? {})) {
        applyRoomState(roomId, join)
        const events = Array.isArray(join?.timeline?.events) ? join.timeline.events : []
        for (const event of events) {
          if (stopped) return { primed: false }
          try {
            await handleEvent(roomId, event)
          } catch (error) {
            if (error?.stopped || stopped) return { primed: false }
            if (error?.permanent === true) {
              env.log?.warn?.('ds-bot im: matrix event %s can never be delivered, skipping: %s', trimmed(event?.event_id), reason(error))
              markSeen(trimmed(event?.event_id))
              continue
            }
            throw error
          }
        }
      }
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
          await syncOnce()
          attempt = 0
          if (!ready) {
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
      const chunks = chunkMarkdown(String(text ?? ''), TEXT_LIMIT)
      const parts = []
      let messageId
      for (const chunk of chunks) {
        const sent = await json(`${CLIENT_API}/rooms/${encodeURIComponent(chat.key)}/send/m.room.message/${txnId()}`, {
          method: 'PUT',
          body: { msgtype: 'm.text', body: chunk },
        })
        const id = trimmed(sent?.event_id)
        messageId = id || messageId
        parts.push({ ids: id === '' ? [] : [id], text: chunk })
      }
      return { messageId, parts }
    }

    const upload = async (chat, file) => {
      const bytes = Buffer.isBuffer(file?.data) ? file.data : Buffer.from(file?.data ?? [])
      if (bytes.byteLength === 0) throw Object.assign(new Error('Empty file'), { permanent: true })
      const name = String(file?.name ?? 'upload')
      const mediaType = String(file?.mediaType ?? 'application/octet-stream')
      const uploaded = await json(`${MEDIA_API}/upload?filename=${encodeURIComponent(name)}`, {
        method: 'POST',
        raw: bytes,
        contentType: mediaType,
      })
      const contentUri = trimmed(uploaded?.content_uri)
      if (!contentUri.startsWith('mxc://')) throw new Error('Matrix did not return a content URI')
      return { contentUri, name, mediaType, size: bytes.byteLength, chat }
    }

    const sendMedia = async (chat, file) => {
      const uploaded = await upload(chat, file)
      const isImage = uploaded.mediaType.startsWith('image/')
      const sent = await json(`${CLIENT_API}/rooms/${encodeURIComponent(chat.key)}/send/m.room.message/${txnId()}`, {
        method: 'PUT',
        body: {
          msgtype: isImage ? 'm.image' : 'm.file',
          body: uploaded.name,
          ...(isImage ? {} : { filename: uploaded.name }),
          url: uploaded.contentUri,
          info: { mimetype: uploaded.mediaType, size: uploaded.size },
        },
      })
      return { messageId: trimmed(sent?.event_id) }
    }

    return {
      send,
      sendImage: (chat, image) => sendMedia(chat, { ...image, mediaType: image?.mediaType ?? 'image/png', name: image?.name ?? 'image.png' }),
      sendFile: (chat, file) => sendMedia(chat, file),
      edit: async (chat, messageId, { text, sentLength }) => {
        const body = editedText(text, sentLength)
        await json(`${CLIENT_API}/rooms/${encodeURIComponent(chat.key)}/send/m.room.message/${txnId()}`, {
          method: 'PUT',
          body: {
            msgtype: 'm.text',
            body: `* ${body}`,
            'm.new_content': { msgtype: 'm.text', body },
            'm.relates_to': { rel_type: 'm.replace', event_id: messageId },
          },
        })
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

// The name a room carries: its own name first, then its main alias.
function stateTitleOf(events) {
  for (const type of ['m.room.name', 'm.room.canonical_alias']) {
    const event = events.find(item => item?.type === type)
    const value = trimmed(type === 'm.room.name' ? event?.content?.name : event?.content?.alias)
    if (value !== '') return value
  }
  return ''
}

// A named room is a group; an unnamed room with at most two members is a direct
// chat. Matrix has no direct flag on the room itself.
function kindOf(title, members, roomId) {
  if (title !== '' && title !== roomId) return 'group'
  return members > 2 ? 'group' : 'direct'
}

// The body an edit has to write. `send` spreads a long reply over several events
// and answers with the last one, so the edit belongs to that event's own chunk;
// a settled card arrives as the card plus the answer that came after it.
function editedText(text, sentLength) {
  const whole = String(text ?? '')
  if (sentLength === undefined || sentLength >= whole.length) return chunkMarkdown(whole, TEXT_LIMIT).at(-1) ?? ''
  const cut = Math.max(0, sentLength)
  const sent = whole.slice(0, cut)
  const tail = whole.slice(cut)
  const room = TEXT_LIMIT - Array.from(tail).length
  if (room <= 0) return Array.from(tail).slice(-TEXT_LIMIT).join('')
  const head = chunkMarkdown(sent, TEXT_LIMIT).at(-1) ?? ''
  return Array.from(head).slice(0, room).join('') + tail
}
