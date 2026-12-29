// WeCom intelligent robot: one long-lived WebSocket, a { cmd, headers: {
// req_id }, body } protocol — aibot_subscribe authenticates, ping heartbeats,
// aibot_msg_callback carries inbound messages answered through
// aibot_respond_msg with the callback's req_id, later messages use
// aibot_send_msg. Template-card buttons come back as aibot_event_callback.
// Encrypted images download with their per-link AES-256 key. Markdown.
// Wire details ported from @wecom/aibot-node-sdk (MIT, see NOTICE).
// The gateway takes a WebSocket on its root path only (/wss answers 403) and
// matches Connection / Upgrade case-sensitively, so the socket comes from `ws`:
// Node's built-in WebSocket sends those header names in lowercase.
import { createDecipheriv, randomBytes } from 'node:crypto'
import { chunkMarkdown } from '../format.js'
import {
  createChatQueue, detectImageMediaType, discardBody, FILE_LIMIT, IMAGE_LIMIT,
  isHttpUrl, mediaSignal, readCappedBytes,
} from './media.js'
import { retryDelay } from './retry.js'
import { stripEscalationReasonPrefix } from '../../../shared/approval-reason.js'
// `ws` is unconditional here even in tests: the gateway matches Connection /
// Upgrade case-sensitively and Node's built-in WebSocket lowercases them, so
// there is no injected-socket path to preserve. `ws` also carries terminate(),
// without which a blackholed gateway's close frame never finishes and every
// reconnect would leave one more TCP socket open forever.
import { boundPeerClose, loadWs, terminateSocket } from './socket.js'

const WSS = 'wss://openws.work.weixin.qq.com'
const TEXT_LIMIT = 4000
// Card budgets measured against the WeCom client: desc and option caps are
// schema-side sanity bounds (the official "<=11 chars" per option is a soft
// suggestion, and the client ellipsizes whatever a line cannot hold anyway);
// the detail trigger is where a card stops being able to carry its own text.
const CARD_DESC_MAX = 60
const CARD_DETAIL_OPTION_CHARS = 14
const CARD_DETAIL_DESC_CHARS = 24
// A question line longer than this cannot be the plain "<header>: <question>"
// skeleton — it carries option descriptions or extra body a card would lose.
const CARD_DETAIL_LINE_CHARS = 24
// Wire fields are byte-limited by the gateway (option text/id <= 128 UTF-8
// bytes); keep a margin under the cap.
const CARD_OPTION_BYTES = 120
// Bound the grey-out registry: entries live for the card's lifecycle (no time
// expiry; removed when greyed or evicted), and a burst of cards must not grow
// the map without limit.
const CARD_REGISTRY_MAX = 200
// Card chrome defaults (English); the core passes localized strings through
// handlers.strings so the same card follows the active IM language.
const DEFAULT_CARD_STRINGS = {
  submit: 'Submit',
  submitted: 'Submitted',
  emptyPickHint: 'Select at least one option before submitting.',
}
// Bounded outbox for accepted-card receipts / hints (retry when ready or transient).
const CARD_RECEIPT_QUEUE_MAX = 100
const CARD_RECEIPT_MAX_ATTEMPTS = 6
// Truncate to a UTF-8 byte budget without splitting a code point (UTF-8
// encodes whole code points, so walking code points is surrogate-pair-safe).
const byteTruncate = (text, maxBytes) => {
  const value = String(text ?? '')
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value
  let out = ''
  for (const ch of value) {
    if (Buffer.byteLength(out + ch, 'utf8') > maxBytes) break
    out += ch
  }
  return out
}
const LAST_REQ_ID_MAX = 1000
const LAST_EVENT_ID_MAX = 1000
// A callback req_id dies with the socket session that issued it, and the passive
// reply window itself is short-lived. Past it, aibot_respond_msg goes nowhere —
// the chat falls back to an active aibot_send_msg instead. A send near the edge
// would still expire in transit, so the local copy ends one margin early.
const PASSIVE_REPLY_TTL_MS = 5 * 60_000
const PASSIVE_REPLY_MARGIN_MS = 30_000
// Passive card-update frames (aibot_respond_update_msg) must land inside
// WeCom's ~5 second callback window; keep a safety margin before giving up and
// falling back to an active receipt message.
const CARD_UPDATE_WINDOW_MS = 4_500
const SUBSCRIBE_TIMEOUT_MS = 15_000
const SEND_TIMEOUT_MS = 15_000
// The liveness check the gateway expects, as @wecom/aibot-node-sdk runs it: once
// the subscription lands, a { cmd: 'ping' } frame every 30s, answered by a
// receipt { headers: { req_id }, errcode: 0 } that carries no cmd. A half-open
// TCP path (a NAT or proxy that dropped the flow, a sleeping laptop) raises no
// error and no close, so without the receipt check the socket stays `ready`
// while every reply times out into an unknown-delivery drop.
const HEARTBEAT_INTERVAL_MS = 30_000
const MIN_HEARTBEAT_INTERVAL_MS = 50
const MAX_TIMER_MS = 2_147_483_647
// The SDK forgives one ping without a receipt and drops the socket when a
// second one in a row also goes unanswered; the next tick after that does it
// here too. A late receipt for either ping still proves the path alive.
const HEARTBEAT_MISS_LIMIT = 2
// Known permanent WeCom credential/config errcodes (invalid secret/corpid/token/agentid/bot or disabled API).
// Transient errors (-1, 45009/45011 rate limits, session conflicts, unknown codes) retry with backoff.
const FATAL_SUBSCRIBE_ERRCODES = new Set([40001, 40013, 40014, 40056, 41002, 41004, 48002, 60111])
// Errcodes on an aibot_send_msg receipt that mean nothing about the message
// itself: the system is busy or the bot is being rate limited, so the core
// retries instead of parking the reply in failed sends.
const TRANSIENT_SEND_ERRCODES = new Set([-1, 45009, 45011])

// Retried multi-chunk sends must not repeat the chunks already out: the core
// retries the same message object, so what it already delivered is tracked here
// and the retry picks up at the first chunk that never left.
const delivered = new WeakMap()
// One stable task_id per outgoing card message object: a retry of the same
// message (after a failed send) replaces its registry entry instead of adding
// another keyed by a fresh id.
const cardTaskIds = new WeakMap()

const socketUrl = env => String(env.config?.gateway ?? env.config?.api ?? WSS).replace(/\/+$/, '')
// Keep the cause on screen: a refused handshake reports its HTTP status here.
const socketError = (error) => {
  const code = error?.code ?? error?.cause?.code
  const message = String(error?.message ?? error)
  return code !== undefined && !message.includes(code) ? `${message} (${code})` : message
}

export default {
  id: 'wecom',

  // The subscription itself is the credential check: a bad bot id or secret
  // fails the aibot_subscribe response.
  async check(fields, env) {
    const WebSocket = await loadWs()
    const botId = String(fields.botId ?? '').trim()
    const secret = String(fields.secret ?? '').trim()
    return await new Promise((resolve, reject) => {
      let socket
      let settled = false
      const finish = (error, account) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try { socket?.terminate() } catch { /* not open */ }
        if (error === undefined) resolve({ account })
        else reject(error)
      }
      const timer = setTimeout(() => finish(new Error('WeCom did not answer the subscription')), 10_000)
      timer.unref?.()
      try { socket = new WebSocket(socketUrl(env)) } catch (error) {
        finish(new Error(`WeCom could not open a socket: ${socketError(error)}`))
        return
      }
      socket.on('open', () => {
        socket.send(JSON.stringify({ cmd: 'aibot_subscribe', headers: { req_id: 'check-1' }, body: { secret, bot_id: botId } }))
      })
      socket.on('message', (data) => {
        let packet
        try { packet = JSON.parse(String(data)) } catch { return }
        if (packet.errcode === undefined) return
        if (packet.errcode === 0) finish(undefined, { id: botId, name: botId })
        else finish(new Error(String(packet.errmsg ?? `WeCom answered ${packet.errcode}`)))
      })
      socket.on('error', error => finish(new Error(`WeCom could not connect: ${socketError(error)}`)))
      socket.on('close', (code, reason) => {
        const detail = Buffer.isBuffer(reason) ? reason.toString('utf8') : String(reason ?? '')
        finish(new Error(`WeCom closed before answering the subscription (${code}${detail ? `: ${detail}` : ''})`))
      })
    })
  },

  connect(fields, env, handlers) {
    const botId = String(fields.botId ?? '').trim()
    const secret = String(fields.secret ?? '').trim()
    const cardStrings = {
      ...DEFAULT_CARD_STRINGS,
      ...(handlers?.strings !== null && typeof handlers?.strings === 'object' ? handlers.strings : {}),
    }
    let stopped = false
    const stopping = new AbortController()
    let socket
    let generation = 0
    let reconnectTimer
    let reconnectAttempt = 0
    let fatalAuth = false
    let pingTimer
    let subscribeTimer
    const parseBoundedTimeout = (raw, fallback) => {
      const value = typeof raw === 'number' || (typeof raw === 'string' && raw.trim() !== '') ? Number(raw) : NaN
      return Number.isFinite(value) && value > 0 && value <= MAX_TIMER_MS ? value : fallback
    }
    const subscribeTimeoutMs = parseBoundedTimeout(env.config?.subscribeTimeoutMs, SUBSCRIBE_TIMEOUT_MS)
    const sendTimeoutMs = parseBoundedTimeout(env.config?.sendTimeoutMs, SEND_TIMEOUT_MS)
    const rawHeartbeatInterval = env.config?.heartbeatIntervalMs
    const parsedHeartbeatInterval = typeof rawHeartbeatInterval === 'number' || (typeof rawHeartbeatInterval === 'string' && rawHeartbeatInterval.trim() !== '')
      ? Number(rawHeartbeatInterval)
      : NaN
    const heartbeatIntervalMs = Number.isFinite(parsedHeartbeatInterval)
      && parsedHeartbeatInterval >= MIN_HEARTBEAT_INTERVAL_MS
      && parsedHeartbeatInterval <= MAX_TIMER_MS
      ? parsedHeartbeatInterval
      : HEARTBEAT_INTERVAL_MS
    // Pings carry a per-connection random namespace (`ping-<nonce>-<n>`) so
    // their receipts never collide with outbound `r<n>` sends or server-issued
    // passive callback req_ids, and late/out-of-order ping receipts stay inside
    // heartbeat bookkeeping instead of re-emitting `ready`.
    const pingPrefix = `ping-${randomBytes(6).toString('hex')}-`
    const unansweredPings = new Set()
    let reqCounter = 0
    // True only between the current socket's aibot_subscribe receipt and its
    // replacement: the open frame alone does not mean the gateway routes sends.
    let subscribed = false
    // A refusal is kept on the status while the adapter retries.
    let lastError
    const fail = (message) => {
      lastError = message
      handlers.onStatus({ state: 'error', error: message })
    }
    // Passive replies reuse the last callback req_id per chat, while it is valid:
    // only a non-empty id, only within the passive reply window, never after a
    // timeout/ambiguous failure poisoned that req_id, and never across a socket
    // session — a reconnect clears them all.
    const lastReqId = new Map()
    const retiredReqIds = new Set()
    let passiveDisabled = false
    const serializePassive = createChatQueue()
    // Two callbacks of one chat run in arrival order: a slow encrypted download
    // on the first must not let the second overtake it into onMessage — that
    // would invert the conversation and clobber the passive reply req_id with
    // one from a message the chat has not even read yet. Unrelated chats still
    // run freely. `serializePassive` keys on req_ids instead, so they cannot share.
    const inboundOrder = createChatQueue()
    // The key every inbound branch hands to the core: the user id of a direct
    // chat, the chat id of a group, falling back to where the template card sits.
    // The socket listener reads it before queueing so only one chat serializes.
    const chatKeyOf = (body, card = {}) => String(body.chattype === 'single' ? body.from?.userid ?? '' : body.chatid ?? card.chatid ?? '')
    const retireReqId = (reqId) => {
      if (typeof reqId !== 'string' || reqId === '') return
      if (!passiveDisabled) {
        if (!retiredReqIds.has(reqId) && retiredReqIds.size >= LAST_REQ_ID_MAX) {
          // Once a single socket session accumulates LAST_REQ_ID_MAX timed-out
          // passive req_ids, disable passive reuse for the rest of this session
          // rather than evicting old entries and risking late-ack mismatches.
          passiveDisabled = true
          lastReqId.clear()
          retiredReqIds.clear()
        } else {
          retiredReqIds.add(reqId)
        }
      }
      for (const [key, held] of lastReqId.entries()) {
        if (held.reqId === reqId) lastReqId.delete(key)
      }
    }
    const clearSessionReqIds = () => {
      lastReqId.clear()
      retiredReqIds.clear()
      passiveDisabled = false
    }
    const rememberReqId = (key, reqId, receivedAt) => {
      if (passiveDisabled || typeof reqId !== 'string' || reqId.trim() === '' || retiredReqIds.has(reqId)) return
      lastReqId.delete(key)
      // The window runs from when the frame arrived, not from when the queue got
      // around to it: time spent behind a slow download eats the reply window.
      const at = receivedAt ?? Date.now()
      const expiresAt = at + PASSIVE_REPLY_TTL_MS - PASSIVE_REPLY_MARGIN_MS
      if (expiresAt <= Date.now()) return
      lastReqId.set(key, { reqId, at, expiresAt })
      while (lastReqId.size > LAST_REQ_ID_MAX) lastReqId.delete(lastReqId.keys().next().value)
    }
    const passiveReqId = (key) => {
      if (passiveDisabled) return undefined
      const held = lastReqId.get(key)
      if (held === undefined) return undefined
      if (retiredReqIds.has(held.reqId)) {
        lastReqId.delete(key)
        return undefined
      }
      // A clock that ran backwards makes the entry look fresh forever: distrust
      // it the same way as an expired one.
      const now = Date.now()
      if (now < held.at || held.expiresAt <= now) {
        lastReqId.delete(key)
        return undefined
      }
      return held.reqId
    }
    const pending = new Map() // req_id → [{resolve, reject, timer}]
    const enqueuePending = (reqId, entry) => {
      let list = pending.get(reqId)
      if (list === undefined) pending.set(reqId, list = [])
      list.push(entry)
    }
    const shiftPending = (reqId) => {
      if (reqId === undefined) return undefined
      const list = pending.get(reqId)
      if (list === undefined || list.length === 0) return undefined
      const held = list.shift()
      if (list.length === 0) pending.delete(reqId)
      return held
    }
    const removePending = (reqId, entry) => {
      const list = pending.get(reqId)
      if (list === undefined) return false
      const index = list.indexOf(entry)
      if (index === -1) return false
      list.splice(index, 1)
      if (list.length === 0) pending.delete(reqId)
      return true
    }
    const rejectPending = (error) => {
      for (const list of pending.values()) {
        for (const held of list) held.reject(error)
      }
      pending.clear()
    }
    const stoppedError = () => Object.assign(new Error('stopped'), { stopped: true })

    const nextReqId = () => `r${++reqCounter}`
    const nextPingId = () => `${pingPrefix}${++reqCounter}`
    // Fire-and-forget frames (ping, aibot_subscribe): sent only on an open socket,
    // a closed or failing one is simply skipped. Returns whether it went out.
    const sendFrame = (packet) => {
      if (socket?.readyState !== 1) return false
      try {
        socket.send(JSON.stringify(packet))
        return true
      } catch {
        return false
      }
    }
    // task_id -> { title, desc, sub, mode, optionList, pendingGrey? } so a vote card
    // can grey itself out, with the pick highlighted, inside WeCom's 5-second
    // update_template_card window after the submit event arrives. Entries live for
    // the card's lifecycle (bounded LRU, removed when greyed) and are mirrored to
    // the connection runtime so a restart can still rebuild the original card.
    const cardRegistry = new Map()
    const pendingGreys = new Map()
    const pendingGreyInFlight = new Set()
    const savedCards = env.runtime?.get?.()?.wecomCardRegistry
    if (savedCards !== null && typeof savedCards === 'object' && !Array.isArray(savedCards)) {
      for (const [taskId, entry] of Object.entries(savedCards)) {
        if (cardRegistry.size >= CARD_REGISTRY_MAX) break
        if (entry === null || typeof entry !== 'object') continue
        const optionList = Array.isArray(entry.optionList)
          ? entry.optionList.filter(option => option && typeof option.id === 'string' && typeof option.text === 'string').slice(0, 20)
          : []
        cardRegistry.set(taskId, {
          title: String(entry.title ?? cardStrings.submitted),
          desc: String(entry.desc ?? ''),
          mode: entry.mode === 1 ? 1 : 0,
          optionList,
          ...(typeof entry.chatKey === 'string' && entry.chatKey !== '' ? { chatKey: entry.chatKey } : {}),
          ...(typeof entry.cardKey === 'string' && entry.cardKey !== '' ? { cardKey: entry.cardKey } : {}),
          ...(Array.isArray(entry.pendingGrey) && entry.pendingGrey.length > 0 ? { pendingGrey: entry.pendingGrey.filter(id => typeof id === 'string').slice(0, 20) } : {}),
        })
        if (Array.isArray(entry.pendingGrey) && entry.pendingGrey.length > 0) {
          pendingGreys.set(taskId, { ids: entry.pendingGrey.filter(id => typeof id === 'string').slice(0, 20) })
        }
      }
    }
    const persistCardRegistry = () => {
      try { env.runtime?.set?.({ wecomCardRegistry: Object.fromEntries(cardRegistry) }) } catch (error) {
        env.log?.warn?.('ds-bot im: wecom card registry persist failed: %s', error?.message ?? error)
      }
    }
    const stopHeartbeat = () => {
      clearInterval(pingTimer)
      pingTimer = undefined
      unansweredPings.clear()
    }
    // Every tick first judges the pings already out, then sends the next one.
    // A dead path is terminated rather than closed: a close frame cannot cross
    // it, and terminate() fires 'close' without waiting on the peer, so the
    // socket's own close handler rejects the waiting sends as retryable and
    // reconnects with backoff. A send that already timed out stays an unknown
    // delivery: one slow receipt says nothing about the path, the heartbeat does.
    const startHeartbeat = (gen, target) => {
      stopHeartbeat()
      const timer = setInterval(() => {
        // A timer of a replaced or stopped socket must never judge the live one.
        if (stopped || generation !== gen || socket !== target || !subscribed) {
          clearInterval(timer)
          return
        }
        let lost
        // A socket that is no longer open (the peer's close frame came but its
        // FIN did not) is waiting out ws's own close timer: drop it now.
        if (target.readyState !== 1) lost = 'socket closing'
        else if (unansweredPings.size >= HEARTBEAT_MISS_LIMIT) lost = `heartbeat lost (${unansweredPings.size} pings unanswered)`
        else {
          const req_id = nextPingId()
          unansweredPings.add(req_id)
          if (!sendFrame({ cmd: 'ping', headers: { req_id } })) lost = 'heartbeat could not be sent'
        }
        if (lost === undefined) return
        stopHeartbeat()
        // Sends from here on reject as not connected — retryable — instead of
        // going into the dead socket. Any frame ALREADY written to the socket
        // before heartbeat loss may have reached the gateway on an asymmetric
        // drop (only receipts/pongs lost), so reject pending sends with
        // unknown: true (consistent with timeout, peer close, disconnected_event
        // and stop) rather than risking duplicate replies or approval cards.
        subscribed = false
        clearSessionReqIds()
        rejectPending(Object.assign(new Error('WeCom socket closed before send was acknowledged'), { unknown: true }))
        env.log?.warn?.('ds-bot im: wecom %s, reconnecting', lost)
        terminateSocket(target, 4000, 'heartbeat lost')
      }, heartbeatIntervalMs)
      timer.unref?.()
      pingTimer = timer
    }
    // Outbound user traffic is the opposite: a message that cannot leave must
    // reject, so the core retries it instead of silently losing the reply. The
    // gateway routes nothing before the subscription lands, so an open but
    // unsubscribed socket counts as not connected — a send then would be refused
    // by the gateway instead of retried here.
    const transmit = (packet) => {
      if (stopped || stopping.signal.aborted) throw stoppedError()
      if (socket?.readyState !== 1 || !subscribed) throw new Error('WeCom socket is not connected')
      socket.send(JSON.stringify(packet))
    }
    const request = (cmd, body, reqId, { retireOnAmbiguous = false } = {}) => {
      const req_id = reqId ?? nextReqId()
      // The frame goes out before the wait is registered: a socket that cannot
      // send rejects at once instead of stalling on a 15s answer that never comes.
      try {
        transmit({ cmd, headers: { req_id }, body })
      } catch (error) {
        if (retireOnAmbiguous) retireReqId(req_id)
        throw error
      }
      return new Promise((resolve, reject) => {
        const entry = {
          timer: undefined,
          resolve: (value) => { clearTimeout(entry.timer); resolve(value) },
          reject: (error) => { clearTimeout(entry.timer); reject(error) },
        }
        entry.timer = setTimeout(() => {
          // The frame is on the wire but the receipt never came: whether the
          // gateway delivered it is unknown, so the core drops rather than
          // retries and risks the chat reading the answer twice — the same
          // trade-off the REST adapters take on a written-but-unanswered send.
          // Retire the passive req_id so a late receipt for this send can never
          // falsely settle a subsequent passive send on the same req_id.
          if (removePending(req_id, entry)) {
            if (retireOnAmbiguous) retireReqId(req_id)
            reject(Object.assign(new Error('WeCom did not answer the send'), { unknown: true }))
          }
        }, sendTimeoutMs)
        entry.timer.unref?.()
        enqueuePending(req_id, entry)
      })
    }

    const onCallback = async (headers, body, session = {}) => {
      if (stopped) return
      // Only the two documented chat types are dispatched. A callback with a
      // missing or unknown chattype would otherwise fall through as a "group"
      // with mentioned=true — a channel/ai-assistant compat frame or a future
      // chat type would ring the group binding flow for a message nobody
      // @-ed. Undispatched frames must not be remembered either: nothing of
      // theirs is ever answered through the passive req_id.
      if (body.chattype !== 'single' && body.chattype !== 'group') return
      const key = chatKeyOf(body)
      // Inside the serialized item, so the id replaces the previous chat's one
      // only once the message it came with is the one being handled. Only a
      // frame of the live socket session counts: a callback that waited out a
      // reconnect behind a slow download would otherwise resurrect the dead
      // socket's req_id on the new one, and aibot_respond_msg would go nowhere.
      // The message itself is still delivered — replies to it take the active
      // aibot_send_msg instead.
      if (session.isCurrentSession?.() !== false) {
        rememberReqId(key, headers?.req_id === undefined || headers.req_id === null ? undefined : String(headers.req_id), session.receivedAt)
      }
      const direct = body.chattype === 'single'
      // A voice message carries its own transcription, which is all of the text
      // there is to send on. A mixed message carries its words as items, so those
      // are gathered here rather than dropped: a caption is the whole instruction.
      const text = String(body.text?.content ?? body.voice?.content ?? '').trim()
      const images = []
      const files = []
      if (body.msgtype === 'image' && body.image?.url !== undefined) {
        const got = await downloadMedium(body.image, env, IMAGE_LIMIT, stopping.signal).catch(error => error)
        if (got?.overLimit === true) env.log?.warn?.('ds-bot im: wecom image is over the %d byte cap, skipped', IMAGE_LIMIT)
        else if (got instanceof Error) { if (!stopped) env.log?.warn?.('ds-bot im: wecom image download failed: %s', got.message) }
        else if (got?.bytes !== undefined) {
          const mediaType = detectImageMediaType(got.bytes)
          if (mediaType !== undefined) images.push({ mediaType, data: got.bytes.toString('base64') })
          else files.push({ name: got.name || `wecom-${body.msgid ?? 'image'}`, data: got.bytes })
        }
      }
      if (body.msgtype === 'file' || body.msgtype === 'video') {
        const media = body[body.msgtype]
        if (media?.url !== undefined) {
          const got = await downloadMedium(media, env, FILE_LIMIT, stopping.signal).catch(error => error)
          if (got?.overLimit === true) env.log?.warn?.('ds-bot im: wecom %s is over the %d byte cap, skipped', body.msgtype, FILE_LIMIT)
          else if (got instanceof Error) { if (!stopped) env.log?.warn?.('ds-bot im: wecom %s download failed: %s', body.msgtype, got.message) }
          else if (got?.bytes !== undefined) files.push({ name: got.name || `wecom-${body.msgid ?? 'file'}`, data: got.bytes })
        }
      }
      // 图文混排: the words and the pictures of one message. Both matter — a picture
      // without its caption loses the instruction, and a text-only one would otherwise
      // arrive empty and be dropped.
      const mixedText = []
      if (body.msgtype === 'mixed' && Array.isArray(body.mixed?.msg_item)) {
        for (const item of body.mixed.msg_item) {
          if (item?.msgtype === 'text') {
            const itemText = String(item.text?.content ?? '').trim()
            if (itemText !== '') mixedText.push(itemText)
            continue
          }
          if (item?.msgtype !== 'image' || item.image?.url === undefined) continue
          const got = await downloadMedium(item.image, env, IMAGE_LIMIT, stopping.signal).catch(error => error)
          if (got?.overLimit === true) env.log?.warn?.('ds-bot im: wecom mixed image is over the %d byte cap, skipped', IMAGE_LIMIT)
          else if (got instanceof Error) { if (!stopped) env.log?.warn?.('ds-bot im: wecom mixed image download failed: %s', got.message) }
          else if (got?.bytes !== undefined) {
            const mediaType = detectImageMediaType(got.bytes)
            if (mediaType !== undefined) images.push({ mediaType, data: got.bytes.toString('base64') })
            else files.push({ name: got.name || `wecom-${body.msgid ?? 'image'}`, data: got.bytes })
          }
        }
      }
      // The core places one text part before every image, so splitting a mixed
      // message into its parts loses which caption sat beside which picture. The
      // words are joined rather than dropped: a caption is the whole instruction.
      const words = mixedText.length === 0 ? text : [text, ...mixedText].filter(part => part !== '').join('\n')
      // Reply frames go out with the callback's req_id; a failed reply is
      // logged but the message itself still lands in the core.
      if (stopped) return
      await handlers.onMessage({
        chat: { key, kind: direct ? 'direct' : 'group', title: '' },
        sender: { id: String(body.from?.userid ?? ''), name: String(body.from?.name ?? body.from?.userid ?? '') },
        text: words, images, files,
        // WeCom pushes ONLY the group messages that @-ed the bot (the official
        // contract: 用户在群聊中@机器人或向机器人发送单聊消息时推送回调), and the
        // wire carries no mention flag at all — mention_robot was a guessed field
        // that never exists, so requiring it dropped every group mention in the
        // core before pairing, registration or routing ever ran. The leading
        // "@BotName" is NOT stripped here: nothing on the wire or in the config
        // names the bot's display name (botId is the id, not the mention text),
        // so guessing a cut would eat what the user wrote.
        mentioned: body.chattype === 'group',
        messageId: String(body.msgid ?? ''),
        quote: quotedOf(body.quote),
      })
    }

    // The gateway replays card events after timeouts (the 12-06 upgrade hit a
    // replay regression on the send side): a replayed event must not run the
    // action twice, so each event msgid is answered once. Bounded like the
    // other ledgers.
    const seenEventIds = new Map()
    const pickedLabels = (reg, ids) => {
      const options = reg?.optionList ?? []
      const labels = options.filter(option => ids.includes(option.id)).map(option => option.text)
      return labels.length > 0 ? labels : ids.map(id => String(id).slice(id.lastIndexOf(':') + 1))
    }
    // Bounded pending outbox for accepted-card receipts and empty-pick hints:
    // transient failures or a disconnected/unsubscribed socket wait for ready and
    // retry with backoff; stop cancels and clears it. Never silently swallowed.
    const receiptQueue = []
    let receiptDraining = false
    let receiptRetryTimer
    let receiptBackoff = 0
    function scheduleReceiptDrain() {
      if (stopped || receiptRetryTimer !== undefined) return
      receiptRetryTimer = setTimeout(() => {
        receiptRetryTimer = undefined
        void drainAcceptedReceipts()
      }, retryDelay(receiptBackoff))
      receiptRetryTimer.unref?.()
    }
    const queueReceiptText = (chatKey, content) => {
      if (chatKey === '' || content === '') return false
      if (receiptQueue.length >= CARD_RECEIPT_QUEUE_MAX) {
        const dropped = receiptQueue.shift()
        env.log?.warn?.('ds-bot im: wecom receipt queue full, dropped oldest for chat %s', dropped?.chatKey ?? '')
      }
      receiptQueue.push({ chatKey, content, attempts: 0 })
      void drainAcceptedReceipts()
      return true
    }
    async function drainAcceptedReceipts() {
      if (receiptDraining || stopped) return
      if (receiptQueue.length === 0) return
      if (socket?.readyState !== 1 || !subscribed) return // drained once subscribe lands
      receiptDraining = true
      try {
        while (receiptQueue.length > 0 && !stopped && socket?.readyState === 1 && subscribed) {
          const item = receiptQueue[0]
          try {
            await request('aibot_send_msg', { msgtype: 'markdown', markdown: { content: item.content }, chatid: item.chatKey })
            receiptQueue.shift()
            receiptBackoff = 0
          } catch (error) {
            if (stopped) return
            if (error?.permanent === true) {
              receiptQueue.shift()
              env.log?.warn?.('ds-bot im: wecom accepted-card receipt rejected permanently for chat %s: %s', item.chatKey, error?.message ?? error)
              continue
            }
            item.attempts += 1
            receiptBackoff = Math.min(receiptBackoff + 1, 5)
            if (item.attempts >= CARD_RECEIPT_MAX_ATTEMPTS) {
              receiptQueue.shift()
              env.log?.warn?.('ds-bot im: wecom accepted-card receipt failed after %d attempts for chat %s: %s', item.attempts, item.chatKey, error?.message ?? error)
              continue
            }
            env.log?.warn?.('ds-bot im: wecom accepted-card receipt for chat %s failed (attempt %d/%d), retrying: %s', item.chatKey, item.attempts, CARD_RECEIPT_MAX_ATTEMPTS, error?.message ?? error)
            scheduleReceiptDrain()
            return
          }
        }
      } finally {
        receiptDraining = false
      }
    }
    const sendAcceptedReceipt = (chatKey, reg, ids) => {
      if (chatKey === '') return false
      const content = pickedLabels(reg, ids).join(', ')
      if (content === '') return false
      return queueReceiptText(chatKey, content)
    }
    const rememberSeenEvent = (eventMsgId) => {
      if (eventMsgId === '') return
      seenEventIds.set(eventMsgId, Date.now())
      while (seenEventIds.size >= LAST_EVENT_ID_MAX) seenEventIds.delete(seenEventIds.keys().next().value)
    }
    const releaseSeenEvent = (eventMsgId) => { if (eventMsgId !== '') seenEventIds.delete(eventMsgId) }
    const pendingGreyIds = (taskId) => {
      if (taskId === undefined) return undefined
      const stored = pendingGreys.get(taskId)
      if (stored !== undefined) return stored.ids
      const reg = cardRegistry.get(taskId)
      return reg?.pendingGrey !== undefined ? reg.pendingGrey : undefined
    }
    const rememberPendingGrey = (taskId, ids) => {
      if (taskId === undefined) return
      if (pendingGreys.size >= CARD_REGISTRY_MAX && !pendingGreys.has(taskId)) pendingGreys.delete(pendingGreys.keys().next().value)
      pendingGreys.set(taskId, { ids: [...ids] })
      const reg = cardRegistry.get(taskId)
      if (reg !== undefined) { reg.pendingGrey = [...ids]; persistCardRegistry() }
    }
    const greyTemplate = (reg, taskId, ids) => {
      const chosen = new Set(ids)
      if (reg !== undefined) {
        return {
          card_type: 'vote_interaction',
          ...(taskId !== undefined ? { task_id: taskId } : {}),
          main_title: { title: reg.title, ...(reg.desc ? { desc: reg.desc } : {}) },
          card_action: { type: 1, url: 'https://work.weixin.qq.com' },
          checkbox: {
            question_key: 'choice',
            disable: true,
            mode: reg.mode ?? 0,
            option_list: reg.optionList.map(o => ({ id: o.id, text: o.text, is_checked: chosen.has(o.id) })),
          },
          submit_button: { text: cardStrings.submitted, key: 'submit' },
        }
      }
      return {
        card_type: 'vote_interaction',
        ...(taskId !== undefined ? { task_id: taskId } : {}),
        main_title: { title: cardStrings.submitted },
        card_action: { type: 1, url: 'https://work.weixin.qq.com' },
        checkbox: {
          question_key: 'choice',
          disable: true,
          mode: 0,
          option_list: ids.map(id => ({ id, text: id.slice(id.lastIndexOf(':') + 1), is_checked: true })),
        },
        submit_button: { text: cardStrings.submitted, key: 'submit' },
      }
    }
    async function sendGreyUpdate(reqId, eventBody, taskId, reg, ids) {
      if (reg === undefined) env.log?.warn?.('ds-bot im: wecom card %s has no registry entry, greying out from the event', String(taskId ?? '<none>'))
      try {
        await request('aibot_respond_update_msg', {
          response_type: 'update_template_card',
          ...(eventBody.chattype === 'single' && eventBody.from?.userid ? { userids: [String(eventBody.from.userid)] } : {}),
          template_card: greyTemplate(reg, taskId, ids),
        }, reqId)
        if (taskId !== undefined) {
          cardRegistry.delete(taskId)
          pendingGreys.delete(taskId)
          persistCardRegistry()
        }
        return true
      } catch (error) {
        env.log?.warn?.('ds-bot im: wecom grey-out for card %s failed: %s', String(taskId ?? '<none>'), error?.message ?? error)
        return false
      }
    }
    const onEvent = async (headers, body, session = {}) => {
      if (stopped) return
      const receivedAt = Number.isFinite(session?.receivedAt) ? session.receivedAt : Date.now()
      const isCurrentSession = () => (typeof session?.isCurrentSession === 'function' ? session.isCurrentSession() : true)
      // The wire puts the card event fields FLAT on body.event and names the
      // discriminator "eventtype" (SDK EventMessage.event: EventContent), not
      // "event_type", and there is no nested template_card_event object. The
      // nested/snake_case shapes stay accepted for the documented form.
      const evt = body.event ?? body
      const isCardEvent = evt.eventtype === 'template_card_event'
        || evt.event_type === 'template_card_event'
        || evt.template_card_event !== undefined
      if (!isCardEvent) return
      const card = evt.template_card_event ?? evt
      const eventMsgId = String(body.msgid ?? '')
      if (eventMsgId !== '' && seenEventIds.has(eventMsgId)) return
      const key = chatKeyOf(body, card)
      const taskId = card.task_id ?? evt.task_id
      const reqIdUsable = () => headers?.req_id !== undefined && headers?.req_id !== null
        && isCurrentSession() && Date.now() - receivedAt <= CARD_UPDATE_WINDOW_MS
      // A previous accepted answer could not confirm its grey-out (socket down,
      // gateway refusal). Retry it now, before re-running the core action, using
      // this event's fresh callback req_id; the answer itself is already accepted.
      if (taskId !== undefined) {
        const pendingIds = pendingGreyIds(taskId)
        if (pendingIds !== undefined) {
          // One retry per task/event at a time: take the msgid and a per-task
          // in-flight mark BEFORE awaiting the gateway receipt, so a duplicate
          // copy arriving during the 15s wait is dropped instead of racing a
          // second grey-out frame/markdown receipt.
          if (pendingGreyInFlight.has(taskId)) return
          // Only the paired sender in the original chat may retry the grey-out;
          // an unrelated event must not retrieve the card summary or clear the retry.
          const reg = cardRegistry.get(taskId)
          const senderId = String(body.from?.userid ?? card.userid ?? '')
          if (reg === undefined || reg.chatKey === undefined || key !== reg.chatKey) return
          if (typeof handlers.isPaired !== 'function' || !handlers.isPaired(senderId)) return
          pendingGreyInFlight.add(taskId)
          try {
            if (reqIdUsable()) {
              rememberSeenEvent(eventMsgId)
              const greyed = await sendGreyUpdate(headers.req_id, body, taskId, reg, pendingIds)
              if (greyed) return
              releaseSeenEvent(eventMsgId)
            }
          } finally {
            pendingGreyInFlight.delete(taskId)
          }
          releaseSeenEvent(eventMsgId)
          return
        }
      }
      // Checkbox votes answer with selected_items, whose option ids are this
      // adapter's button data payloads; button taps answer with event_key.
      // selected_items wins over event_key: the submit button's key ("submit")
      // also arrives in event_key and must not shadow the real selection.
      let actionData = ''
      const selItems = Array.isArray(card.selected_items?.selected_item) ? card.selected_items.selected_item : []
      const selectedIds = selItems.flatMap(item => {
        const value = item?.option_ids?.option_id ?? item?.option_ids
        return Array.isArray(value) ? value : value === undefined ? [] : [value]
      })
      const ids = selectedIds
      if (selectedIds.length > 0) {
        // Every selected id must be a string of the form <kind>:<cardId>:<suffix>,
        // and all picks must share the exact same card prefix; a malformed or
        // cross-card payload is ignored instead of being rewritten into a valid
        // answer for ids[0]'s card.
        const firstOk = typeof selectedIds[0] === 'string'
        const firstAt = firstOk ? selectedIds[0].lastIndexOf(':') : -1
        const prefix = firstAt > 0 ? selectedIds[0].slice(0, firstAt) : ''
        const uniform = firstOk && firstAt > 0
          && selectedIds.every(id => typeof id === 'string' && id.lastIndexOf(':') === firstAt
            && id.slice(0, firstAt) === prefix && id.length > firstAt + 1)
        if (!uniform || !/^[qav]:/.test(prefix)) return
        // Compose multi-pick answers as "q:<qid>:i1,i2" — all picks share the
        // cardKey prefix; the core splits the comma-separated indices.
        actionData = selectedIds.length === 1 ? selectedIds[0] : `${prefix}:${selectedIds.map(id => id.slice(firstAt + 1)).join(',')}`
      }
      // A submit with nothing selected has no answer for the core to accept:
      // tell the user right away instead of forwarding a bare 'submit'.
      const eventKey = String(card.event_key ?? card.key ?? '')
      if (ids.length === 0 && eventKey === 'submit') {
        // Only an authorized sender gets a reply: an unpaired group member must
        // not be able to make the bot post hint messages into the group chat.
        const senderId = String(body.from?.userid ?? card.userid ?? '')
        if (typeof handlers.isPaired !== 'function' || !handlers.isPaired(senderId)) return
        rememberSeenEvent(eventMsgId)
        let hinted = false
        if (reqIdUsable()) {
          try {
            await request('aibot_respond_msg', { msgtype: 'markdown', markdown: { content: cardStrings.emptyPickHint } }, headers.req_id)
            hinted = true
          } catch (error) {
            env.log?.warn?.('ds-bot im: wecom empty-pick hint via passive reply failed: %s', error?.message ?? error)
          }
        }
        if (!hinted) hinted = queueReceiptText(key, cardStrings.emptyPickHint)
        if (!hinted) {
          env.log?.warn?.('ds-bot im: wecom empty-pick hint was not sent and no channel was available')
          releaseSeenEvent(eventMsgId)
        }
        return
      }
      if (actionData === '') actionData = eventKey
      // The core owns authorization and state: let it accept or reject the
      // action BEFORE the card is touched. In-flight msgid dedupe lasts only
      // until acceptance; a temporary failure or rejection releases it so a
      // gateway replay is processed again instead of being swallowed.
      rememberSeenEvent(eventMsgId)
      let accepted = false
      try {
        accepted = await handlers.onAction({
          chat: { key, kind: body.chattype === 'single' ? 'direct' : 'group', title: '' },
          sender: { id: String(body.from?.userid ?? card.userid ?? ''), name: '' },
          data: actionData,
          ...(eventMsgId !== '' ? { id: eventMsgId } : {}),
          messageId: eventMsgId,
        }) === true
      } catch (error) {
        releaseSeenEvent(eventMsgId)
        throw error
      }
      if (!accepted) {
        releaseSeenEvent(eventMsgId)
        return
      }
      if (ids.length === 0) return
      const reg = taskId !== undefined ? cardRegistry.get(taskId) : undefined
      // Grey out only after the gateway acknowledges the update frame; keep the
      // registry entry (and the selected ids) for a retry when it does not.
      if (!reqIdUsable()) {
        rememberPendingGrey(taskId, ids)
        sendAcceptedReceipt(key, reg, ids)
        releaseSeenEvent(eventMsgId)
        return
      }
      const greyed = await sendGreyUpdate(headers.req_id, body, taskId, reg, ids)
      if (!greyed) {
        rememberPendingGrey(taskId, ids)
        sendAcceptedReceipt(key, reg, ids)
        releaseSeenEvent(eventMsgId)
      }
    }
    const open = async () => {
      if (stopped || fatalAuth) return
      const gen = ++generation
      stopHeartbeat()
      clearTimeout(subscribeTimer)
      subscribeTimer = undefined
      const previous = socket
      socket = undefined
      subscribed = false
      // The session behind the old socket is gone: its callback req_ids no longer
      // answer, and a send waiting on it is retried rather than stalled 15s.
      clearSessionReqIds()
      // Any frame already transmitted on the replaced socket may have reached
      // the gateway before teardown; mark unknown rather than risking duplicates.
      rejectPending(Object.assign(new Error('WeCom socket closed before send was acknowledged'), { unknown: true }))
      terminateSocket(previous, 4001, 'reconnect')
      let next
      try {
        const WebSocket = await loadWs()
        if (stopped || generation !== gen) return
        next = new WebSocket(socketUrl(env))
        socket = next
        boundPeerClose(next)
      } catch (error) {
        if (stopped || generation !== gen) return
        fail(`WeCom could not open a socket: ${socketError(error)}`)
        clearTimeout(reconnectTimer)
        reconnectTimer = setTimeout(() => { if (!stopped) void open() }, retryDelay(reconnectAttempt++))
        reconnectTimer.unref?.()
        return
      }
      let subscribeReqId
      let timedOut = false
      // Attach the error handler synchronously before arming the handshake
      // deadline so terminate() during CONNECTING never emits an unhandled error.
      next.on('error', (error) => {
        if (stopped || generation !== gen || socket !== next || timedOut) return
        fail(`WeCom socket failed: ${socketError(error)}`)
      })
      next.on('open', () => {
        if (stopped || generation !== gen || socket !== next) return
        subscribeReqId = nextReqId()
        sendFrame({ cmd: 'aibot_subscribe', headers: { req_id: subscribeReqId }, body: { secret, bot_id: botId } })
      })
      next.on('message', (data) => {
        if (stopped || generation !== gen || socket !== next) return
        let packet
        try { packet = JSON.parse(String(data)) } catch { return }
        if (packet.errcode !== undefined) {
          // A ping receipt is heartbeat bookkeeping only: it settles no send and
          // changes no status. Match only our per-connection ping namespace and
          // cumulatively ack up to the answered ping so newer in-flight pings
          // stay tracked, while late out-of-order ping receipts still return
          // here instead of falling through to emit a redundant `ready`.
          const receiptId = packet.headers?.req_id
          const id = receiptId !== undefined && receiptId !== null ? String(receiptId) : ''
          if ((packet.cmd === undefined || packet.cmd === 'ping') && id.startsWith(pingPrefix) && !pending.has(id)) {
            if (unansweredPings.has(id)) {
              if (packet.errcode === 0) {
                for (const pendingPingId of unansweredPings) {
                  unansweredPings.delete(pendingPingId)
                  if (pendingPingId === id) break
                }
              } else {
                env.log?.warn?.('ds-bot im: wecom heartbeat refused: %s', String(packet.errmsg ?? packet.errcode))
              }
            } else if (packet.errcode !== 0) {
              env.log?.warn?.('ds-bot im: wecom heartbeat refused: %s', String(packet.errmsg ?? packet.errcode))
            }
            return
          }
          if (packet.errcode !== 0) {
            const held = shiftPending(packet.headers?.req_id)
            if (held !== undefined) {
              const code = Number(packet.errcode)
              const baseMsg = String(packet.errmsg ?? `WeCom refused (${packet.errcode})`)
              const refusal = new Error(baseMsg.includes(String(packet.errcode)) ? baseMsg : `${baseMsg} (errcode ${packet.errcode})`)
              refusal.errcode = code
              // A busy gateway or a rate limit heals on its own, so only those
              // receipts stay retryable; anything else names a message or a
              // configuration the gateway cannot ever accept.
              if (!TRANSIENT_SEND_ERRCODES.has(code)) refusal.permanent = true
              held.reject(refusal)
            }
            // A refused send is a failed job, not a broken connection: only a
            // subscribe refusal puts the connection itself into error.
            if (subscribeReqId !== undefined && packet.headers?.req_id === subscribeReqId) {
              subscribeReqId = undefined
              clearTimeout(subscribeTimer)
              subscribeTimer = undefined
              fail(String(packet.errmsg ?? `WeCom answered ${packet.errcode}`))
              if (FATAL_SUBSCRIBE_ERRCODES.has(Number(packet.errcode))) fatalAuth = true
              stopHeartbeat()
              terminateSocket(next, 1000, fatalAuth ? 'auth refused' : 'subscribe failed')
            }
            return
          }
          const held = shiftPending(packet.headers?.req_id)
          if (held !== undefined) held.resolve(packet.body)
          if (subscribeReqId !== undefined && packet.headers?.req_id === subscribeReqId) {
            subscribeReqId = undefined
            clearTimeout(subscribeTimer)
            subscribeTimer = undefined
            subscribed = true
            reconnectAttempt = 0
            lastError = undefined
            // The heartbeat belongs to the subscribed session: it starts here,
            // not at socket creation, so every ping has a full interval to come
            // back and none is judged before the session exists.
            startHeartbeat(gen, next)
            handlers.onStatus({ state: 'ready', account: { id: botId, name: botId } })
            // Flush accepted-card receipts/hints queued while the socket was down.
            clearTimeout(receiptRetryTimer)
            receiptRetryTimer = undefined
            void drainAcceptedReceipts()
          }
          return
        }
        if (packet.cmd === 'aibot_msg_callback') {
          const body = packet.body ?? {}
          // The session and the arrival time are pinned now: the queue can run
          // this callback long after a reconnect replaced the socket, and only
          // the pinned checks can tell whether its req_id is still usable and
          // how much of the passive reply window is already gone.
          const session = {
            isCurrentSession: () => !stopped && generation === gen && socket === next,
            receivedAt: Date.now(),
          }
          const key = chatKeyOf(body)
          // A frame with no chat at all orders nothing, so keyless events do
          // not wait on each other in a shared empty-key queue.
          const task = () => onCallback(packet.headers, body, session)
          void (key === '' ? task() : inboundOrder(key, task))
            .catch(error => env.log?.warn?.('ds-bot im: wecom message failed: %s', error?.message ?? error))
        } else if (packet.cmd === 'aibot_event_callback') {
          const body = packet.body ?? {}
          const eventType = body.event?.event_type ?? body.event_type
          if (eventType === 'disconnected_event') {
            const reason = String(
              body.event?.disconnected_event?.reason
              ?? body.disconnected_event?.reason
              ?? 'WeCom disconnected this session (another client may have connected)',
            )
            env.log?.warn?.('ds-bot im: wecom disconnected_event: %s', reason)
            subscribed = false
            stopHeartbeat()
            clearSessionReqIds()
            // The gateway actively sent disconnected_event over a live socket,
            // so any in-flight send may already have been processed before the
            // disconnect kicked in — mark unknown rather than risking duplicates.
            rejectPending(Object.assign(new Error('WeCom disconnected before send was acknowledged'), { unknown: true }))
            reconnectAttempt = Math.max(reconnectAttempt, 3)
            fail(reason)
            terminateSocket(next, 4000, 'disconnected_event')
            return
          }
          // Card actions are time-sensitive (5s update window) and must not
          // wait behind media downloads/uploads in the per-chat inbound queue.
          const session = {
            isCurrentSession: () => !stopped && generation === gen && socket === next,
            receivedAt: Date.now(),
          }
          const task = () => onEvent(packet.headers, body, session)
          void task().catch(error => env.log?.warn?.('ds-bot im: wecom event failed: %s', error?.message ?? error))
        }
      })
      next.on('close', () => {
        if (socket === next) {
          socket = undefined
          subscribed = false
          stopHeartbeat()
          clearTimeout(subscribeTimer)
          subscribeTimer = undefined
          clearSessionReqIds()
          // Heartbeat-proven dead/half-open links already rejected their
          // pending sends synchronously as retryable in startHeartbeat(). Any
          // send still pending on an ordinary peer/server close was transmitted
          // over a live socket and may already have been processed, so mark it
          // unknown (consistent with disconnected_event and send timeouts).
          rejectPending(Object.assign(new Error('WeCom socket closed before send was acknowledged'), { unknown: true }))
        }
        if (stopped || generation !== gen || fatalAuth) return
        // A refusal stays on screen until a socket subscribes again.
        if (lastError === undefined) handlers.onStatus({ state: 'connecting' })
        clearTimeout(reconnectTimer)
        reconnectTimer = setTimeout(() => { if (!stopped) void open() }, retryDelay(reconnectAttempt++))
        reconnectTimer.unref?.()
      })
      // Bound the entire WebSocket Upgrade handshake + aibot_subscribe receipt
      // from socket creation so a stalled Upgrade never hangs connecting forever.
      clearTimeout(subscribeTimer)
      subscribeTimer = setTimeout(() => {
        subscribeTimer = undefined
        if (stopped || generation !== gen || socket !== next || subscribed) return
        timedOut = true
        fail('WeCom did not complete handshake and subscription in time')
        terminateSocket(next, 1000, 'subscribe timeout')
      }, subscribeTimeoutMs)
      subscribeTimer.unref?.()
    }

    handlers.onStatus({ state: 'connecting' })
    void open()

    const sendChunk = async (chatKey, body, previousMessageId) => {
      let fellBackFromPassive = false
      for (;;) {
        if (stopped || stopping.signal.aborted) {
          throw new Error('WeCom connection stopped before the send was acknowledged')
        }
        const reqId = fellBackFromPassive ? undefined : passiveReqId(chatKey)
        if (reqId === undefined) {
          // aibot_send_msg takes the conversation id in `chatid` for group and
          // direct chats alike: a direct chat is addressed by the user's id
          // there, and the gateway refuses a frame that carries userid instead.
          const result = await request('aibot_send_msg', { ...body, chatid: chatKey })
          return String(result?.msgid ?? previousMessageId ?? '')
        }
        // Serialize passive sends per req_id so at most one aibot_respond_msg
        // awaits a receipt on a given callback req_id at a time. If an earlier
        // send on that req_id times out or disconnects before ack, or receives a
        // non-transient refusal, the req_id is retired and the send falls back
        // once to aibot_send_msg with a fresh unique req_id instead of poisoning
        // lastReqId for the rest of the passive window.
        const outcome = await serializePassive(reqId, async () => {
          if (stopped || stopping.signal.aborted) {
            throw new Error('WeCom connection stopped before the send was acknowledged')
          }
          if (retiredReqIds.has(reqId) || passiveReqId(chatKey) !== reqId) {
            return { retry: true, fallback: false }
          }
          try {
            const result = await request('aibot_respond_msg', body, reqId, { retireOnAmbiguous: true })
            return { retry: false, messageId: result?.msgid !== undefined ? String(result.msgid) : previousMessageId }
          } catch (error) {
            if (error?.permanent === true) {
              retireReqId(reqId)
              env.log?.warn?.('ds-bot im: wecom passive reply refused (%s), falling back to aibot_send_msg', error.message)
              return { retry: true, fallback: true }
            }
            throw error
          }
        })
        if (!outcome.retry) return outcome.messageId
        if (outcome.fallback) fellBackFromPassive = true
      }
    }

    return {
      send: async (chat, message) => {
        if (stopped || stopping.signal.aborted) throw stoppedError()
        const { text, buttons } = message
        const chunks = chunkMarkdown(String(text ?? ''), TEXT_LIMIT)
        // The core retries the same message object when a chunk fails, so the
        // chunks already out must not go again — the chat would read them twice.
        const prev = typeof message === 'object' && message !== null ? delivered.get(message) : undefined
        const done = prev?.text === String(text ?? '') && prev?.chatKey === chat.key ? prev : undefined
        let count = done?.count ?? 0
        let messageId = done?.messageId
        for (const [index, chunk] of chunks.entries()) {
          if (index < count) continue
          const body = { msgtype: 'markdown', markdown: { content: chunk } }
          // Buttons ride a template card on the last chunk.
          if (index === chunks.length - 1 && buttons?.length > 0) {
            body.msgtype = 'template_card'
            // vote_interaction + checkbox + submit_button is the shape verified
            // end-to-end against WeCom smart robots: text_notice renders NO
            // interactive fields (button_selection is silently dropped there),
            // and button_interaction + button_selection alone answers 40016
            // "invalid button size". Approvals are told from questions by the
            // button data prefix ("a:" vs "q:").
            const cardMeta = message?.card && typeof message.card === 'object' ? message.card : undefined
            const isApproval = cardMeta?.kind === 'approval' || buttons.some(b => String(b.data ?? '').startsWith('a:'))
            let cardTitle = ''
            let cardDesc = ''
            let descTruncated = false
            let headerOnlyDesc = false
            let needDetail = false
            let cardMode = buttons.multiSelect === true ? 1 : 0
            let optionList
            if (cardMeta?.kind === 'question') {
              const questionText = String(cardMeta.text ?? '')
              const sourceOptions = Array.isArray(cardMeta.options) ? cardMeta.options : []
              cardTitle = Array.from(String(cardMeta.title ?? '')).slice(0, 26).join('')
              const compactQuestion = questionText.replace(/\s+/g, ' ').trim()
              if (Array.from(compactQuestion).length > CARD_DESC_MAX) {
                cardDesc = Array.from(compactQuestion).slice(0, CARD_DESC_MAX - 1).join('') + '…'
                descTruncated = true
              } else cardDesc = compactQuestion
              optionList = sourceOptions.slice(0, 20).map(option => ({
                id: byteTruncate(String(option.id ?? ''), CARD_OPTION_BYTES),
                text: byteTruncate(String(option.label ?? ''), CARD_OPTION_BYTES),
              }))
              cardMode = cardMeta.multiSelect === true ? 1 : 0
              needDetail = (typeof cardMeta.detail === 'string' && cardMeta.detail !== '')
                || questionText.includes('\n')
                || sourceOptions.some(option => typeof option.description === 'string' && option.description !== '')
                || sourceOptions.length > 20
                || sourceOptions.some(option => Array.from(String(option.label ?? '')).length > CARD_DETAIL_OPTION_CHARS)
                || Array.from(compactQuestion).length > CARD_DETAIL_DESC_CHARS
                || descTruncated
            } else if (cardMeta?.kind === 'approval') {
              cardTitle = Array.from(String(cardMeta.title ?? '')).slice(0, 26).join('')
              const shortPath = typeof cardMeta.shortPath === 'string' ? cardMeta.shortPath : ''
              const detailCode = String(cardMeta.detailCode ?? '').trim()
              const detailCodeField = String(cardMeta.detailCodeField ?? '')
              // A shortened path (detailCodeField file_path/path, or legacy pure
              // path) is still represented by its tail in desc; commands, queries
              // and URLs must appear verbatim or force the full detail message.
              const codePath = detailCodeField === 'file_path' || detailCodeField === 'path'
                || (detailCodeField === '' && detailCode !== '' && !/\s/.test(detailCode)
                  && !/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(detailCode) && !/[$`{}()[\];|&<>*?!"']/.test(detailCode)
                  && /[\\/]/.test(detailCode))
              const codeCovered = detailCode === '' || detailCode === shortPath || (codePath && shortPath !== '')
              const rawReason = String(cardMeta.reason ?? '').trim()
              const reason = stripEscalationReasonPrefix(cardMeta.reason)
              const reasonOmitted = rawReason !== '' && reason.trim() === ''
              const detailText = String(cardMeta.detailText ?? '').trim()
              // The human-facing description/justification (detail.text) belongs
              // on the card: append it to the facts when the reason does not
              // already carry it, and force the full pre-card detail whenever the
              // compact desc would lose it (or lose a stripped escalation reason).
              const factsParts = [shortPath, String(cardMeta.tool ?? '').trim(), reason]
              if (detailText !== '' && !reason.includes(detailText)) factsParts.push(detailText)
              const facts = factsParts.filter(part => part !== '').join(' ｜ ')
              if (Array.from(facts).length > CARD_DESC_MAX) {
                cardDesc = Array.from(facts).slice(0, CARD_DESC_MAX - 1).join('') + '…'
                descTruncated = true
              } else cardDesc = facts
              optionList = buttons.slice(0, 20).map(b => ({
                id: byteTruncate(String(b.data ?? ''), CARD_OPTION_BYTES),
                text: byteTruncate(String(b.label ?? ''), CARD_OPTION_BYTES),
              }))
              cardMode = buttons.multiSelect === true ? 1 : 0
              // The compact desc may omit part of detail.code (a shortened path, a
              // command cut by the budget). When it does not show detail.code
              // verbatim (and it isn't a safely shortened path), send the full plain
              // detail before the card.
              needDetail = descTruncated || !codeCovered || Array.from(chunk).length > 120
                || reasonOmitted || (detailText !== '' && !cardDesc.includes(detailText))
            } else {
              // Manual/legacy messages without structured metadata: keep the
              // previous parsing fallback, without deleting literal * # > | `
              // characters from business text. Work on code points throughout so
              // emoji never split a surrogate pair or trip a UTF‑16 length check.
              const plain = chunk.replace(/\s+/g, ' ').trim()
              const plainChars = Array.from(plain)
              let titleChars = plainChars.slice(0, 26)
              const cutAt = Math.max(
                titleChars.lastIndexOf('。'),
                titleChars.lastIndexOf('，'),
                titleChars.lastIndexOf('—'),
                titleChars.lastIndexOf(' '),
              )
              if (cutAt > 10) titleChars = titleChars.slice(0, cutAt + 1)
              const headAt = plainChars.findIndex(ch => ch === ':' || ch === '：')
              if (headAt > 0 && headAt <= 14) titleChars = plainChars.slice(0, headAt)
              cardTitle = titleChars.join('').trim()
              if (isApproval) {
                // Keep the previous compact approval summary for unannotated
                // messages; structured approval cards use the branch above.
                const packed = plainChars.slice(headAt > 0 && headAt <= 14 ? headAt + 1 : 0).join('')
                  .replace(/Allow this operation with danger-full-access permissions:\s*|escalate sandbox to danger-full-access:\s*/gi, '')
                const shortPath = typeof buttons.approvalPath === 'string' && buttons.approvalPath !== '' ? buttons.approvalPath : ''
                cardDesc = [shortPath, ...packed.split(/\s+—\s+/).filter(Boolean)].filter(Boolean).join(' ｜ ')
                if (Array.from(cardDesc).length > CARD_DESC_MAX) {
                  cardDesc = Array.from(cardDesc).slice(0, CARD_DESC_MAX - 1).join('') + '…'
                  descTruncated = true
                }
              } else {
                const lines = chunk.split('\n')
                const qLine = (lines.find(line => line.trim() !== '') ?? '').trim()
                const qChars = Array.from(qLine)
                const qAt = qChars.findIndex(ch => ch === ':' || ch === '：')
                if (qAt > 0) {
                  cardDesc = qChars.slice(qAt + 1).join('').trim()
                  if (Array.from(cardDesc).length > CARD_DESC_MAX) {
                    cardDesc = Array.from(cardDesc).slice(0, CARD_DESC_MAX - 1).join('') + '…'
                    descTruncated = true
                  }
                }
                // Header-only cards (wecom view/choice cards): use the next non-empty
                // line as the description so the card shows the body, while the
                // headerOnlyDesc flag still forces the full detail message.
                if (cardDesc === '') {
                  const nextLine = lines.map(line => line.trim()).find(line => line !== '' && line !== qLine) ?? ''
                  if (nextLine !== '') {
                    headerOnlyDesc = true
                    cardDesc = Array.from(nextLine).slice(0, CARD_DESC_MAX).join('')
                    if (Array.from(nextLine).length > CARD_DESC_MAX) {
                      cardDesc = Array.from(nextLine).slice(0, CARD_DESC_MAX - 1).join('') + '…'
                      descTruncated = true
                    }
                  }
                }
              }
              optionList = buttons.slice(0, 20).map(b => ({
                id: byteTruncate(String(b.data ?? ''), CARD_OPTION_BYTES),
                text: byteTruncate(String(b.label ?? ''), CARD_OPTION_BYTES),
              }))
              const plainLength = plainChars.length
              needDetail = !isApproval
                ? (cardDesc === '' || headerOnlyDesc
                  || buttons.some(b => Array.from(String(b.label ?? '')).length > CARD_DETAIL_OPTION_CHARS)
                  || Array.from(cardDesc).length > CARD_DETAIL_DESC_CHARS
                  || buttons.length > 20
                  || descTruncated
                  || chunk.split('\n').some(line => Array.from(line.trim()).length > CARD_DETAIL_LINE_CHARS))
                : (descTruncated || plainLength > 120)
            }
            if (needDetail) {
              // The full text is required before an interactive card can be
              // approved; a failed detail send must fail the send, not silently
              // deliver a truncated card alone.
              await request('aibot_send_msg', { msgtype: 'markdown', markdown: { content: chunk }, chatid: chat.key })
            }
            // A retry of the same message keeps one stable task_id, replacing its
            // registry entry instead of registering a fresh duplicate each attempt.
            const cardMessage = message !== null && typeof message === 'object' ? message : undefined
            let taskId = cardMessage !== undefined ? cardTaskIds.get(cardMessage) : undefined
            if (taskId === undefined) {
              taskId = `dsbot_q_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`
              if (cardMessage !== undefined) cardTaskIds.set(cardMessage, taskId)
            }
            const firstData = buttons.find(b => /^[qav]:/.test(String(b.data ?? '')))?.data ?? ''
            const dataCut = String(firstData).lastIndexOf(':')
            const cardKeyForRegistry = dataCut > 0 ? String(firstData).slice(0, dataCut) : undefined
            body.template_card = {
              card_type: 'vote_interaction',
              task_id: taskId,
              main_title: { title: cardTitle, ...(cardDesc ? { desc: cardDesc } : {}) },
              card_action: { type: 1, url: 'https://work.weixin.qq.com' },
              checkbox: {
                question_key: 'choice',
                mode: cardMode,
                option_list: optionList,
              },
              submit_button: { text: cardStrings.submit, key: 'submit' },
            }
            // Registered so the submit event can grey this card out with the
            // pick highlighted; entries live until greyed (bounded LRU) and are
            // mirrored to the connection runtime so a restart can rebuild the card.
            if (!cardRegistry.has(taskId) && cardRegistry.size >= CARD_REGISTRY_MAX) {
              const oldest = cardRegistry.keys().next().value
              cardRegistry.delete(oldest)
              pendingGreys.delete(oldest)
            }
            cardRegistry.set(taskId, {
              title: cardTitle,
              desc: cardDesc,
              mode: cardMode,
              optionList,
              chatKey: chat.key,
              ...(cardKeyForRegistry !== undefined ? { cardKey: cardKeyForRegistry } : {}),
            })
            pendingGreys.delete(taskId)
            persistCardRegistry()
          }
          // One callback req_id answers the whole turn: the protocol streams a
          // reply across several frames on the same req_id, so the id is reused
          // for every chunk rather than spent once — but only within its window,
          // inside the socket session that issued it, and never after a timeout.
          messageId = await sendChunk(chat.key, body, messageId)
          count += 1
          if (typeof message === 'object' && message !== null) {
            delivered.set(message, { chatKey: chat.key, text: String(text ?? ''), count, messageId })
          }
        }
        if (typeof message === 'object' && message !== null) delivered.delete(message)
        return { messageId }
      },
      stop: () => {
        stopped = true
        stopping.abort()
        generation += 1
        clearTimeout(reconnectTimer)
        stopHeartbeat()
        clearTimeout(subscribeTimer)
        subscribeTimer = undefined
        clearSessionReqIds()
        // Pending grey-outs die with the connection: their update frames could
        // not land after the socket went away anyway. The persisted registry
        // snapshot is kept so the next connection can rebuild the original card.
        cardRegistry.clear()
        pendingGreys.clear()
        seenEventIds.clear()
        clearTimeout(receiptRetryTimer)
        receiptRetryTimer = undefined
        if (receiptQueue.length > 0) env.log?.warn?.('ds-bot im: wecom stopped with %d pending accepted-card receipt(s)', receiptQueue.length)
        receiptQueue.length = 0
        // An interrupted send is indistinguishable from a socket close: its frame
        // may or may not have left. The rejection stays retryable — without the
        // stopped marker the core hands it to the replacement runner on a
        // settings save or keeps it for Try again — and the delivered-chunk
        // Any frame already written to the live socket before stop() may have
        // been processed by the gateway before the close arrived; mark unknown
        // rather than replaying a duplicate message or card.
        rejectPending(Object.assign(new Error('WeCom connection stopped before the send was acknowledged'), { unknown: true }))
        subscribed = false
        const previous = socket
        socket = undefined
        terminateSocket(previous, 1000, 'stop')
      },
    }
  },
}

// Inbound media (images, files, video, mixed items) downloads from its CDN URL and
// decrypts with the per-link AES-256 key (base64). The name comes from
// Content-Disposition: the callback body carries none for a file.
//
// The body is read in chunks and abandoned the moment it passes `limit`, so an
// oversized attachment costs neither the buffer nor the decrypt. Checking the size
// after buffering would have guarded nothing: the memory is already spent by then.
async function downloadMedium(medium, env, limit, signal) {
  const url = String(medium?.url ?? '').trim()
  if (!isHttpUrl(url)) {
    env.log?.warn?.('ds-bot im: wecom media has invalid URL, skipped')
    return undefined
  }
  const response = await env.fetch(url, { signal: mediaSignal(signal) })
  if (!response.ok) {
    await discardBody(response)
    env.log?.warn?.('ds-bot im: wecom media download answered %s', response.status)
    return undefined
  }
  const got = await readCappedBytes(response, limit)
  if (got.overLimit) throw Object.assign(new Error('over the media cap'), { overLimit: true })
  if (got.bytes === undefined || got.bytes.length === 0) return undefined
  const key = Buffer.from(String(medium.aeskey ?? ''), 'base64')
  if (key.length !== 32) {
    env.log?.warn?.('ds-bot im: wecom media missing valid AES-256 key, skipped')
    return undefined
  }
  if (got.bytes.length % 16 !== 0) {
    env.log?.warn?.('ds-bot im: wecom media ciphertext length %d is not a multiple of 16, skipped', got.bytes.length)
    return undefined
  }
  try {
    return { bytes: decryptMedia(got.bytes, key), name: filenameOf(response.headers?.get?.('content-disposition')) }
  } catch (error) {
    env.log?.warn?.('ds-bot im: wecom media decrypt failed: %s', error?.message ?? error)
    return undefined
  }
}

// WeCom pads to a 32-byte block, not the 16 that `setAutoPadding` assumes, so the
// padding is removed here: leaving it on makes `final()` throw on a bad decrypt.
function decryptMedia(encrypted, key) {
  const decipher = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16))
  decipher.setAutoPadding(false)
  const plain = Buffer.concat([decipher.update(encrypted), decipher.final()])
  const pad = plain[plain.length - 1]
  if (pad < 1 || pad > 32 || pad > plain.length) return plain
  for (let i = plain.length - pad; i < plain.length; i += 1) if (plain[i] !== pad) return plain
  return plain.subarray(0, plain.length - pad)
}

function filenameOf(contentDisposition) {
  const header = String(contentDisposition ?? '')
  if (header === '') return ''
  const utf8 = header.match(/filename\*=UTF-8''([^;\s]+)/i)
  if (utf8 !== null) {
    try { return decodeURIComponent(utf8[1]) } catch { /* a malformed escape keeps the plain name */ }
  }
  // A quoted filename may itself contain a semicolon, so it runs to its closing
  // quote; an unquoted one ends at the first semicolon, as the header grammar says.
  const plain = header.match(/(?:^|;)\s*filename\s*=\s*(?:"([^"]*)"|([^;\s]+))/i)
  const name = (plain?.[1] ?? plain?.[2] ?? '').trim()
  if (name === '') return ''
  try { return decodeURIComponent(name) } catch { return name }
}

function quotedOf(quote) {
  if (quote === null || typeof quote !== 'object') return undefined
  const parts = []
  if (quote.msgtype === 'mixed' || Array.isArray(quote.mixed?.msg_item)) {
    for (const item of Array.isArray(quote.mixed?.msg_item) ? quote.mixed.msg_item : []) {
      if (item?.msgtype === 'text' || item?.text?.content !== undefined) {
        const text = String(item?.text?.content ?? '').trim()
        if (text !== '') parts.push(text)
      }
    }
  }
  const directText = String(quote.text?.content ?? quote.voice?.content ?? '').trim()
  if (directText !== '' && !parts.includes(directText)) parts.unshift(directText)
  const text = parts.join('\n').trim()
  if (text === '') return undefined
  return { ids: [], text }
}
