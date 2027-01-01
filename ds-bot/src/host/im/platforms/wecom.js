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
  createChatQueue, detectImageMediaType, discardBody, fetchTrustedMedia,
  FILE_LIMIT, IMAGE_LIMIT, isHttpUrl, isTrustedUrl, mediaSignal, readCappedBytes,
  sanitizeFilename,
} from './media.js'
import { retryDelay } from './retry.js'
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
// Bound the grey-out registry: entries expire after 30 minutes anyway, but a
// burst of cards must not grow the map without limit.
const CARD_REGISTRY_MAX = 200
// S5 (W34): the placeholder copy for streams opened by a card submission.
const STREAM_PLACEHOLDER = '正在处理您的选择，请稍候...'
const STREAM_EMPTY_COPY = 'Done.'
// Real-time typing: a stream frame no sooner than this many ms per chat, and
// only after this many new characters — a trade-off between liveliness and the
// gateway's rate budgets. The final content always goes out whole in the
// finish frame, so throttled-away middles lose nothing.
const STREAM_THROTTLE_MS = 2000
const STREAM_MIN_DELTA = 30
const STREAM_CONTENT_MAX = 20480
// Bounded memory for turn-boundary detached prefixes (one per chat+session).
const STREAM_TYPING_DETACHED_MAX = 64
// The empty-submit hint rides the event's passive channel; it is copy, not a
// data payload, so it lives with the other wire-facing strings here.
const EMPTY_PICK_HINT = '未选择任何选项，请先勾选后再提交'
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
const LAST_INBOUND_MSGID_MAX = 1000
// Approval card text cleanup, shared by the approvalPath dedupe so the short
// path/command and the card body are normalised the same way.
const approvalPlain = (value) => String(value ?? '').replace(/[#*>|`]/g, '').replace(/\s+/g, ' ').trim()
const normalizeApprovalPath = (value) => String(value ?? '').replace(/\\/g, '/').replace(/^["'“‘]+|["'”’]+$/g, '')
const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
// A callback req_id dies with the socket session that issued it, and the passive
// reply window itself is short-lived. Past it, aibot_respond_msg goes nowhere —
// the chat falls back to an active aibot_send_msg instead. A send near the edge
// would still expire in transit, so the local copy ends one margin early.
const PASSIVE_REPLY_TTL_MS = 5 * 60_000
const PASSIVE_REPLY_MARGIN_MS = 30_000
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

const socketUrl = env => String(env.config?.gateway ?? env.config?.api ?? WSS).replace(/\/+$/, '')
const TRUSTED_MEDIA_HOSTS = /(^|\.)(qpic\.cn|qq\.com|wecom\.work|myqcloud\.com)$/i

const isTrustedWecomMediaUrl = (raw, env) => isTrustedUrl(raw, {
  hosts: TRUSTED_MEDIA_HOSTS,
  customBases: [env?.config?.cdn, env?.config?.api, env?.config?.gateway],
})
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
        if (packet === null || typeof packet !== 'object' || Array.isArray(packet)) return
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
    // task_id -> { title, desc, sub, mode, optionList } so a vote card can grey
    // itself out, with the pick highlighted, inside WeCom's 5-second
    // update_template_card window after the submit event arrives.
    const cardRegistry = new Map()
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

    const processCallback = async (headers, body, session = {}) => {
      if (stopped) return
      // Only the two documented chat types are dispatched. A callback with a
      // missing or unknown chattype would otherwise fall through as a "group"
      // with mentioned=true — a channel/ai-assistant compat frame or a future
      // chat type would ring the group binding flow for a message nobody
      // @-ed. Undispatched frames must not be remembered either: nothing of
      // theirs is ever answered through the passive req_id.
      if (body.chattype !== 'single' && body.chattype !== 'group') return
      const key = chatKeyOf(body)
      closePrevTurnStream(key) // W24 turn boundary: close the previous turn's stream (see below)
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
      const safeMsgId = sanitizeFilename(body.msgid, '')
      const fallbackName = kind => sanitizeFilename(`wecom-${safeMsgId || kind}`, `wecom-${kind}`)
      const images = []
      const files = []
      if (body.msgtype === 'image' && body.image?.url !== undefined) {
        const got = await downloadMedium(body.image, env, IMAGE_LIMIT, stopping.signal).catch(error => error)
        if (got?.overLimit === true) env.log?.warn?.('ds-bot im: wecom image is over the %d byte cap, skipped', IMAGE_LIMIT)
        else if (got instanceof Error) { if (!stopped) env.log?.warn?.('ds-bot im: wecom image download failed: %s', got.message) }
        else if (got?.bytes !== undefined) {
          const mediaType = detectImageMediaType(got.bytes)
          if (mediaType !== undefined) images.push({ mediaType, data: got.bytes.toString('base64') })
          else files.push({ name: sanitizeFilename(got.name, '') || fallbackName('image'), data: got.bytes })
        }
      }
      if (body.msgtype === 'file' || body.msgtype === 'video') {
        const media = body[body.msgtype]
        if (media?.url !== undefined) {
          const got = await downloadMedium(media, env, FILE_LIMIT, stopping.signal).catch(error => error)
          if (got?.overLimit === true) env.log?.warn?.('ds-bot im: wecom %s is over the %d byte cap, skipped', body.msgtype, FILE_LIMIT)
          else if (got instanceof Error) { if (!stopped) env.log?.warn?.('ds-bot im: wecom %s download failed: %s', body.msgtype, got.message) }
          else if (got?.bytes !== undefined) files.push({ name: sanitizeFilename(got.name, '') || fallbackName('file'), data: got.bytes })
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
            else files.push({ name: sanitizeFilename(got.name, '') || fallbackName('image'), data: got.bytes })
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
    // The gateway replays a message callback whose receipt timed out (same
    // msgid). A replay must not run the turn boundary again: that would drop
    // the bubble the original message opened without closing it. Replays are
    // ignored before any typing state is touched; the core still keeps its own
    // messageId dedupe for replays that reach it another way.
    const seenInboundMsgIds = new Map()
    const inboundMsgInFlight = new Set()
    const onCallback = async (headers, body, session = {}) => {
      if (stopped) return
      if (body.chattype !== 'single' && body.chattype !== 'group') return
      const inboundId = String(body.msgid ?? '')
      if (inboundId !== '') {
        if (seenInboundMsgIds.has(inboundId) || inboundMsgInFlight.has(inboundId)) return
        inboundMsgInFlight.add(inboundId)
      }
      try {
        await processCallback(headers, body, session)
        if (inboundId !== '') {
          seenInboundMsgIds.set(inboundId, Date.now())
          while (seenInboundMsgIds.size > LAST_INBOUND_MSGID_MAX) seenInboundMsgIds.delete(seenInboundMsgIds.keys().next().value)
        }
      } finally {
        if (inboundId !== '') inboundMsgInFlight.delete(inboundId)
      }
    }

    // The gateway replays card events after timeouts (the 12-06 upgrade hit a
    // replay regression on the send side): a replayed event must not run the
    // action twice, so each event msgid is answered once. Bounded like the
    // other ledgers.
    const seenEventIds = new Map()
    // Events still being handled: a concurrent redelivery is dropped, but a
    // replay after a failed action or an unacknowledged grey-out is processed
    // again. Only a settled, fully handled event earns its place in seenEventIds.
    const eventInFlight = new Set()
    const rememberEvent = (eventMsgId) => {
      if (eventMsgId === '') return
      seenEventIds.set(eventMsgId, Date.now())
      while (seenEventIds.size >= LAST_EVENT_ID_MAX) seenEventIds.delete(seenEventIds.keys().next().value)
    }
    const onEvent = async (headers, body, session = {}) => {
      if (stopped) return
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
      if (eventMsgId !== '') {
        if (seenEventIds.has(eventMsgId) || eventInFlight.has(eventMsgId)) return
        eventInFlight.add(eventMsgId)
      }
      try {
        await handleCardEvent(headers, body, card, eventMsgId, evt, session)
      } finally {
        if (eventMsgId !== '') eventInFlight.delete(eventMsgId)
      }
    }
    const handleCardEvent = async (headers, body, card, eventMsgId, evt, session) => {
      // The socket this event arrived on is already gone: drop it silently so a
      // replay on the live socket can run (do not remember it as handled).
      if (session?.isCurrentSession?.() === false) return
      const key = chatKeyOf(body, card)
      // Checkbox votes answer with selected_items, whose option ids are this
      // adapter's button data payloads; button taps answer with event_key.
      // selected_items wins over event_key: the submit button's key ("submit")
      // also arrives in event_key and must not shadow the real selection.
      let actionData = ''
      const selItems = card.selected_items?.selected_item ?? []
      const ids = selItems.flatMap(item => item?.option_ids?.option_id ?? item?.option_ids ?? [])
      if (ids.length > 0) {
        // Compose multi-pick answers as "q:<qid>:i1,i2" — the cardKey prefix is
        // shared, the core splits the comma-separated indices.
        const prefix = ids[0].slice(0, ids[0].lastIndexOf(':'))
        actionData = ids.length === 1 ? String(ids[0]) : `${prefix}:${ids.map(id => id.slice(id.lastIndexOf(':') + 1)).join(',')}`
      }
      // A submit with nothing selected has no answer for the core to accept:
      // tell the user right away on the event's own passive channel instead of
      // forwarding a bare 'submit' the core would silently drop.
      const eventKey = String(card.event_key ?? card.key ?? '')
      if (ids.length === 0 && eventKey === 'submit') {
        if (headers?.req_id !== undefined) {
          sendFrame({
            cmd: 'aibot_respond_msg',
            headers: { req_id: headers.req_id },
            body: { msgtype: 'markdown', markdown: { content: EMPTY_PICK_HINT } },
          })
        }
        rememberEvent(eventMsgId)
        return
      }
      if (actionData === '') actionData = eventKey
      // The core owns authorization and state: let it accept or reject the
      // action BEFORE the card is touched. Greying out unconditionally let an
      // unpaired group member disable the card for everyone (the update frame
      // carries no userids in groups) and locked in a stranger's pick even
      // when the core then rejected the action. The core's answer path is
      // in-memory work, well inside WeCom's 5-second update window.
      const action = {
        chat: { key, kind: body.chattype === 'single' ? 'direct' : 'group', title: '' },
        sender: { id: String(body.from?.userid ?? card.userid ?? ''), name: '' },
        data: actionData,
        id: eventMsgId,
        messageId: eventMsgId,
      }
      const accepted = await handlers.onAction(action) === true
      // A reconnect while the core was handling the action: the old socket's
      // req_id cannot be answered on the new one, so leave the event unhandled
      // for the gateway's replay instead of greying out into the void.
      if (session?.isCurrentSession?.() === false) return
      if (!accepted || headers?.req_id === undefined || ids.length === 0) {
        rememberEvent(eventMsgId)
        return
      }
      const eventReqId = headers.req_id
      const greyTaskId = card.task_id ?? evt.task_id
      const reg = greyTaskId !== undefined ? cardRegistry.get(greyTaskId) : undefined
      // The grey-out and the placeholder stream both ride the event's req_id.
      // Send them one at a time through the per-req_id queue: two unacked
      // frames on one req_id would let the FIFO receipt match settle the wrong
      // waiter (a rate-limited grey-out would reject the stream's OPEN frame,
      // and a rejected grey-out would leave the OPEN receipt unclaimed).
      let greyBody
      if (reg === undefined) {
        // The registry entry is gone (restart, the 30-minute budget, an unknown
        // task_id): the core accepted the action, so grey the card out with
        // what the event itself carries — the picks stay visible, everything
        // else unticked — instead of leaving an answered card clickable. The
        // option texts are best-effort reconstructions from the payload ids.
        env.log?.warn?.('ds-bot im: wecom card %s has no registry entry, greying out from the event', String(greyTaskId ?? '<none>'))
        greyBody = {
          response_type: 'update_template_card',
          ...(body.chattype === 'single' && body.from?.userid ? { userids: [String(body.from.userid)] } : {}),
          template_card: {
            card_type: 'vote_interaction',
            ...(greyTaskId !== undefined ? { task_id: greyTaskId } : {}),
            main_title: { title: '已提交' },
            card_action: { type: 1, url: 'https://work.weixin.qq.com' },
            checkbox: {
              question_key: 'choice',
              disable: true,
              mode: 0,
              option_list: ids.map(id => ({ id, text: id.slice(id.lastIndexOf(':') + 1), is_checked: true })),
            },
            submit_button: { text: '已提交', key: 'submit' },
          },
        }
      } else {
        // Accepted: grey the card out — update_template_card must land inside
        // WeCom's 5-second window, with the pick kept visible on the card.
        const selSet = new Set(ids)
        greyBody = {
          response_type: 'update_template_card',
          ...(body.chattype === 'single' && body.from?.userid ? { userids: [String(body.from.userid)] } : {}),
          template_card: {
            card_type: 'vote_interaction',
            task_id: greyTaskId,
            main_title: { title: reg.title, ...(reg.desc ? { desc: reg.desc } : {}) },
            card_action: { type: 1, url: 'https://work.weixin.qq.com' },
            checkbox: {
              question_key: 'choice',
              disable: true,
              mode: reg.mode ?? 0,
              option_list: reg.optionList.map(o => ({ id: o.id, text: o.text, is_checked: selSet.has(o.id) })),
            },
            submit_button: { text: '已提交', key: 'submit' },
          },
        }
      }
      let greyed = false
      try {
        await serializePassive(eventReqId, () => {
          if (stopped || stopping.signal.aborted) return Promise.reject(new Error('stopped'))
          return request('aibot_respond_update_msg', greyBody, eventReqId, { retireOnAmbiguous: true })
        })
        greyed = true
      } catch (error) {
        env.log?.warn?.('ds-bot im: wecom grey-out for card %s was not acknowledged: %s', String(greyTaskId ?? '<none>'), String(error?.message ?? error))
      }
      // Dropping the entry before the frame was acknowledged would waste the
      // replay: if the grey-out never landed, a later replay of this event can
      // still grey the card out through the surviving registry entry.
      if (greyed && greyTaskId !== undefined) cardRegistry.delete(greyTaskId)
      // S5 (W34): the accepted action opens a typing stream on the event's
      // req_id — the answer for this submission grows in the chat. Only once
      // the grey-out is settled, so one req_id carries one unacked frame. An
      // unacknowledged grey-out is not remembered as handled: the gateway's
      // replay retries the grey-out (the core returns the cached acceptance)
      // instead of being dropped by the dedupe ledger.
      if (greyed) {
        rememberEvent(eventMsgId)
        openEventStream(key, eventReqId, typeof action.sessionId === 'string' && action.sessionId !== '' ? action.sessionId : undefined)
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
        if (packet === null || typeof packet !== 'object' || Array.isArray(packet)) return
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
          const key = chatKeyOf(body, body.event?.template_card_event ?? body.template_card_event ?? body.event ?? {})
          // Pin the socket session the event arrived on: a reconnect while the
          // core handles the action must not send the old req_id on the new socket.
          const session = {
            isCurrentSession: () => !stopped && generation === gen && socket === next,
            receivedAt: Date.now(),
          }
          const task = () => onEvent(packet.headers, body, session)
          void (key === '' ? task() : inboundOrder(key, task))
            .catch(error => env.log?.warn?.('ds-bot im: wecom event failed: %s', error?.message ?? error))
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

    // ---- Real-time typing (the core streams text-delta through the feed) ----
    // chatKey → { id, text, lastAt, lastLen, timer, closed }. The frames ride
    // the callback's passive req_id (an active aibot_send_msg cannot open a
    // stream), serialize on the same per-req_id queue as every other passive
    // send, and carry the accumulated text — the client renders a stream frame
    // by replacing the message content. A failure (rate limit, retired req_id,
    // socket loss) drops the session at once and the reply falls back to the
    // ordinary chunk loop; typing never makes a reply less reliable.
    const typing = new Map()
    // Chats whose typing hit the gateway's rate budget: frames stop for the
    // rest of the turn, and the next send() re-opens the window for a fresh
    // try — a rate limit must not wedge typing off forever, just quiet.
    const typingThrottled = new Set()
    const typingConfig = {
      enabled: env.config?.streamTypingEnabled !== false,
      // Bounded like the socket timeouts: 0, negative, Infinity or a value past
      // setTimeout's 32-bit range fall back to the default instead of arming a
      // timer that fires immediately or never.
      throttleMs: parseBoundedTimeout(env.config?.streamThrottleMs, STREAM_THROTTLE_MS),
    }
    // Recent typing bubbles closed by a new-message turn boundary keep their
    // owner and prefix so the old turn's residual chunks cannot open a second
    // bubble on the new callback's req_id while the new turn is running.
    // Keyed by the per-attempt id when the core provides one: a new turn on the
    // same session/turnKey is a NEW attempt, so a reply that starts with the old
    // prefix must still stream (keying by sessionId suppressed the whole next
    // turn whenever it opened with the same words). Callers without an attempt
    // id (direct adapter calls) fall back to the turnKey.
    const detachedTyping = new Map() // `${chatKey}\0a:${attemptId}` or `${chatKey}\0t:${turnKey}` → prefix
    const detachedKeyOf = (chatKey, identity) => identity === undefined ? undefined : `${chatKey}\0${identity}`
    const rememberDetached = (chatKey, identity, prefix) => {
      const key = detachedKeyOf(chatKey, identity)
      if (key === undefined || prefix === '') return
      detachedTyping.delete(key)
      detachedTyping.set(key, prefix)
      while (detachedTyping.size > STREAM_TYPING_DETACHED_MAX) detachedTyping.delete(detachedTyping.keys().next().value)
    }
    const detachedPrefixOf = (chatKey, turnKey, attemptId) => {
      const identity = attemptId !== undefined
        ? `a:${attemptId}`
        : (turnKey === undefined ? undefined : `t:${turnKey}`)
      const key = detachedKeyOf(chatKey, identity)
      return key === undefined ? undefined : detachedTyping.get(key)
    }
    // Whether the req_id a typing bubble was opened on is still usable. A
    // passive bubble must still own the chat's current passive window (a long
    // turn past the 4.5-minute window or a reconnect clears it); an event
    // bubble lives on its event req_id until the socket session changes or the
    // reply window passes. Anything else must not receive a finish frame: the
    // gateway has forgotten that req_id and the reply falls back to an active
    // aibot_send_msg instead.
    const streamReqIdValid = (chatKey, held) => {
      if (held.reqId === undefined || retiredReqIds.has(held.reqId)) return undefined
      if (held.reqSource === 'event') {
        if (held.socketGen !== generation || !subscribed) return undefined
        if (held.expiresAt !== undefined && Date.now() >= held.expiresAt) return undefined
        return held.reqId
      }
      const current = passiveReqId(chatKey)
      if (current === undefined || current !== held.reqId) return undefined
      return current
    }
    const finishTyping = async (chatKey, held, content) => {
      // The stream is bound to the reqId it was opened on. Re-resolve the
      // channel now: a long turn can outlive the passive window, or a reconnect
      // can clear every req_id. In that case do NOT finish on the dead req_id
      // (the gateway drops it and the answer is lost) — return false so send()
      // falls back to the chunk loop / active aibot_send_msg.
      const reqId = streamReqIdValid(chatKey, held)
      if (reqId === undefined) return false
      if (Buffer.byteLength(content, 'utf8') > STREAM_CONTENT_MAX) {
        // The full reply overflows the stream cap: close the open bubble with
        // a safely truncated prefix (P2-3) instead of leaving it dangling
        // next to the chunked re-send of the whole reply.
        const prefix = byteTruncate(content, STREAM_CONTENT_MAX)
        const body = { msgtype: 'stream', stream: { id: held.id, finish: true, content: prefix } }
        if (body.msgtype !== 'stream') throw new Error('wire msgtype assert failed')
        await serializePassive(reqId, () => {
          // Re-check under the lock: the queue may have waited a while.
          if (stopped || stopping.signal.aborted) return Promise.reject(new Error('typing stream closed before finish'))
          if (streamReqIdValid(chatKey, held) !== reqId) return Promise.reject(Object.assign(new Error('typing window closed before finish'), { staleWindow: true }))
          return request('aibot_respond_msg', body, reqId, { retireOnAmbiguous: true })
        })
        return false
      }
      const body = { msgtype: 'stream', stream: { id: held.id, finish: true, content } }
      if (body.msgtype !== 'stream') throw new Error('wire msgtype assert failed')
      // The finish frame joins the same per-req_id queue as the typing frames:
      // sent directly it would overtake a queued typing frame (WeCom stream
      // frames replace content wholesale, so the stale partial text would
      // overwrite the finished answer) and two unacked frames on one req_id
      // break the FIFO ack matching.
      await serializePassive(reqId, () => {
        // Re-check under the lock: the queue may have waited a while. Note
        // held.closed is NOT checked here — send() closes the entry before
        // calling finishTyping, and this frame IS the closing action; only a
        // dead connection or an expired/moved real req_id window may abort it.
        if (stopped || stopping.signal.aborted) return Promise.reject(new Error('typing stream closed before finish'))
        if (streamReqIdValid(chatKey, held) !== reqId) return Promise.reject(Object.assign(new Error('typing window closed before finish'), { staleWindow: true }))
        return request('aibot_respond_msg', body, reqId, { retireOnAmbiguous: true })
      })
      return true
    }
    // Turn boundary (W24): a NEW inbound message ends the previous turn's
    // typing stream on this chat. Close it now — with the OLD callback req_id,
    // which rememberReqId is about to replace — so a legitimately long
    // multi-send turn (detail markdown, ask_user question, card, then the
    // final answer) is never left with a dangling partial bubble, and the
    // per-chat typing entry does not linger. Hoisted: onCallback calls it
    // before this lexical position.
    function closePrevTurnStream(chatKey) {
      // A new inbound message starts a new turn: a throttle latch from the old
      // (possibly cancelled, never-sent) turn must not silence this one.
      typingThrottled.delete(chatKey)
      const held = typing.get(chatKey)
      if (held === undefined || held.closed) return
      // P-A (W43): do NOT send a tail finish here — a follow-up message
      // arriving while the bot is still generating would truncate the visible
      // answer mid-sentence (the tail is partial text). The bubble stays at
      // its partial state; the follow-up turn's reply arrives as a separate
      // complete message via the chunk loop. Remember the detached owner's
      // prefix so its residual chunks cannot open a new bubble on the next
      // message's req_id.
      rememberDetached(chatKey, held.attemptId !== undefined
        ? `a:${held.attemptId}`
        : (held.owner === undefined ? undefined : `t:${held.owner}`), held.text)
      stopTyping(chatKey)
    }
    const closePlaceholder = (chatKey, held) => {
      // A card-submission placeholder has no text yet; stopping it must close
      // it explicitly or WeCom shows the placeholder forever. Only when the
      // placeholder frame actually landed (opened) and its window is still
      // valid: a failed/queued placeholder must not get a phantom Done. frame.
      if (held?.state !== 'OPEN' || held.opened !== true || held.reqId === undefined || stopped || stopping.signal.aborted) return
      if (retiredReqIds.has(held.reqId)) return
      const reqId = streamReqIdValid(chatKey, held)
      if (reqId === undefined) return
      const body = { msgtype: 'stream', stream: { id: held.id, finish: true, content: STREAM_EMPTY_COPY } }
      if (body.msgtype !== 'stream') return
      void serializePassive(reqId, () => {
        if (stopped || stopping.signal.aborted) return Promise.resolve()
        if (streamReqIdValid(chatKey, held) !== reqId) return Promise.resolve()
        return request('aibot_respond_msg', body, reqId, { retireOnAmbiguous: true })
      }).catch(() => {})
    }
    const stopTyping = (chatKey) => {
      const held = typing.get(chatKey)
      if (held === undefined) return
      // Mark the entry closed before removing it: an in-flight flush() for this
      // entry must not re-arm its timer or treat a failure as the chat's
      // current stream (a newer turn may already own typing.get(chatKey)).
      held.closed = true
      if (held.timer !== undefined) clearTimeout(held.timer)
      typing.delete(chatKey)
      closePlaceholder(chatKey, held)
    }
    // P1-2: turn/end / abort / session-release closure — the core asks the
    // adapter to finish the bubble with whatever was generated. Bound to the
    // reqId the stream was opened on: if onCallback has rotated the req_id
    // (a newer turn started), the stale state is dropped instead of written
    // over the newer bubble.
    const onReplyStreamEnd = (chatKey, text, turnKey) => {
      const held = typing.get(chatKey)
      if (held === undefined || held.closed) return
      // Another session's turn ending must not close the bubble this one owns.
      if (turnKey !== undefined && held.owner !== undefined && held.owner !== turnKey) return
      // A placeholder whose owner is still unknown must not be closed by a
      // session-less turn/end notification before the submitting session's
      // first chunk or send claims it.
      if (held.owner === undefined && held.state === 'OPEN' && turnKey === undefined) return
      held.closed = true
      if (held.timer !== undefined) clearTimeout(held.timer)
      typing.delete(chatKey)
      // Re-resolve the real req_id window once: a long turn or reconnect may
      // have made a passive/event req_id unusable, in which case sending a
      // finish frame to it would be lost. Never fall back to a fresh req_id.
      const reqId = streamReqIdValid(chatKey, held)
      if (reqId === undefined) return
      void (async () => {
        try {
          const content = String(text ?? '').trim() === '' ? STREAM_EMPTY_COPY : String(text ?? '')
          const body = { msgtype: 'stream', stream: { id: held.id, finish: true, content: byteTruncate(content, STREAM_CONTENT_MAX) } }
          if (body.msgtype !== 'stream') throw new Error('wire msgtype assert failed')
          await serializePassive(reqId, () => {
            if (stopped || stopping.signal.aborted) return Promise.resolve()
            if (streamReqIdValid(chatKey, held) !== reqId) return Promise.resolve()
            return request('aibot_respond_msg', body, reqId, { retireOnAmbiguous: true })
          })
        } catch { /* best effort: the bubble just stays partial */ }
      })()
    }
    // S5 (W34): a card submission also opens a typing stream — the answer the
    // core generates for the accepted action grows in the chat like any other
    // reply. The placeholder rides the event's req_id (serialized behind the
    // grey-out update, which the 5-second window makes urgent). A failure
    // drops the stream at once; the answer falls back to the ordinary loop.
    const openEventStream = (chatKey, reqId, owner) => {
      if (!typingConfig.enabled || stopped || stopping.signal.aborted) return
      // A turn is already streaming text into this chat: a card submission
      // must not tear its bubble down for a placeholder.
      const active = typing.get(chatKey)
      if (active !== undefined && active.closed === false && active.state !== 'OPEN') return
      // W39 Bug①: a stale typing held from the previous turn (card submissions
      // do not trigger the turn-boundary reset in onCallback — that only fires
      // on message callbacks) is bookkeeping residue: clear it so the event
      // can open a fresh stream.
      stopTyping(chatKey)
      if (typingThrottled.has(chatKey)) return
      const held = {
        id: `dsbot_s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        reqId, reqSource: 'event', socketGen: generation,
        expiresAt: Date.now() + PASSIVE_REPLY_TTL_MS - PASSIVE_REPLY_MARGIN_MS,
        owner: owner ?? undefined, state: 'OPEN', text: '', lastAt: 0, lastLen: 0,
        timer: undefined, closed: false, opened: false,
      }
      typing.set(chatKey, held)
      void (async () => {
        try {
          const frame = { msgtype: 'stream', stream: { id: held.id, finish: false, content: STREAM_PLACEHOLDER } }
          if (frame.msgtype !== 'stream') throw new Error('wire msgtype assert failed')
          await serializePassive(reqId, () => {
            // Re-check under the lock: the queue may have waited behind a
            // previous frame while a new message closed this placeholder or the
            // connection stopped. No frame may leave for a dead entry.
            if (held.closed || typing.get(chatKey) !== held || stopped || stopping.signal.aborted || retiredReqIds.has(reqId)) {
              return Promise.reject(Object.assign(new Error('typing placeholder closed before open'), { superseded: true }))
            }
            if (streamReqIdValid(chatKey, held) !== reqId) {
              return Promise.reject(Object.assign(new Error('typing placeholder window closed'), { staleWindow: true }))
            }
            return request('aibot_respond_msg', frame, reqId, { retireOnAmbiguous: true })
          })
          // Only a placeholder frame that actually reached the wire has a
          // bubble to close later: closePlaceholder checks this flag.
          held.opened = true
          if (held.closed || typing.get(chatKey) !== held) closePlaceholder(chatKey, held)
        } catch (error) {
          // Only tear down this stream: a newer stream may have replaced the entry.
          if (typing.get(chatKey) === held) {
            if (error?.permanent === true) retireReqId(reqId)
            // A placeholder superseded by send() (held closed by the reply at the
            // same moment) or by a moved req_id window did not fail on its own
            // account: it must not silence the chat's next turn.
            if (!stopped && !stopping.signal.aborted && error?.superseded !== true && error?.staleWindow !== true) typingThrottled.add(chatKey)
            // Nothing was opened, so drop the entry WITHOUT closePlaceholder:
            // sending a finish:true "Done." frame after a refused/failed
            // placeholder would be a phantom reply the user never asked for.
            held.closed = true
            if (held.timer !== undefined) clearTimeout(held.timer)
            typing.delete(chatKey)
          }
        }
      })()
    }
    // One last attempt to close a bubble that a refused finish left open. Only
    // on the same still-valid req_id; if the window is gone this gives up and
    // send() falls back to the ordinary chunk loop.
    const finishTypingBestEffort = async (chatKey, held, content) => {
      if (held.lastAt === 0 && held.opened !== true) return false
      const reqId = streamReqIdValid(chatKey, held)
      if (reqId === undefined) return false
      const body = { msgtype: 'stream', stream: { id: held.id, finish: true, content: byteTruncate(content, STREAM_CONTENT_MAX) } }
      try {
        let sent = false
        await serializePassive(reqId, () => {
          if (stopped || stopping.signal.aborted) return Promise.resolve()
          if (streamReqIdValid(chatKey, held) !== reqId) return Promise.resolve()
          return request('aibot_respond_msg', body, reqId, { retireOnAmbiguous: true }).then(() => { sent = true })
        })
        return sent
      } catch {
        return false
      }
    }
    const onReplyStream = (chatKey, text, phase, turnKey, attemptId) => {
      const nextText = String(text ?? '')
      let held = typing.get(chatKey)
      // A held stream whose real req_id window has expired (long turn,
      // reconnect) can no longer send typing frames: stop it here so the final
      // send() falls back to the active chunk path instead of stalling 15s on
      // a dead passive req_id.
      if (held !== undefined && held.closed === false && streamReqIdValid(chatKey, held) === undefined) {
        // The owner's text still needs to leave: keep the typed prefix's
        // detached marker out of the way here — stopTyping just drops it.
        stopTyping(chatKey)
        held = undefined
      }
      // Residual chunks of a turn closed by a new-message boundary must not
      // open a second bubble on the new callback's req_id. A new attempt on the
      // same session/turnKey carries a different attemptId and is NOT detached.
      const detachedPrefix = detachedPrefixOf(chatKey, turnKey, attemptId)
      if (detachedPrefix !== undefined && nextText.startsWith(detachedPrefix)
        && (held === undefined || !held.text.startsWith(detachedPrefix))) return
      const reason = (!typingConfig.enabled ? 'disabled' : stopped || stopping.signal.aborted ? 'stopped' : typingThrottled.has(chatKey) ? 'throttled' : (typing.get(chatKey)?.reqId ?? passiveReqId(chatKey)) === undefined ? 'no-reqid' : undefined)
      if (reason) return
      if (held?.closed === true) return
      if (held !== undefined) {
        // A second session streaming into the same chat (a group with more
        // than one Bot): the first stream owns the chat's bubble, the other
        // reply goes out through the ordinary chunk loop when its send() runs.
        if (turnKey !== undefined && held.owner !== undefined && held.owner !== turnKey) return
        if (held.owner === undefined && turnKey !== undefined) held.owner = turnKey
      }
      if (held === undefined) {
        if (phase === 'end') return
        held = { id: `dsbot_s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`, reqId: passiveReqId(chatKey), reqSource: 'passive', owner: turnKey, attemptId, state: 'TYPING', text: '', lastAt: 0, lastLen: 0, timer: undefined, closed: false, inFlight: false }
        typing.set(chatKey, held)
      } else if (attemptId !== undefined) {
        held.attemptId = attemptId
      }
      // A new attempt after a tool call restarts the accumulator from zero:
      // reset the throttle bookkeeping with it, or the new attempt stays
      // silent until it grows past the previous attempt's length.
      if (nextText.length < held.text.length) {
        // Drop any timer armed for the old attempt so it cannot fire an extra frame.
        if (held.timer !== undefined) clearTimeout(held.timer)
        held.timer = undefined
        held.lastLen = 0
        held.lastAt = 0
        // A new attempt: a frame still in flight belongs to the previous one
        // and must not write its length/time back over this attempt's ledger.
        held.gen = (held.gen ?? 0) + 1
      }
      held.text = nextText
      if (nextText !== '') held.state = 'TYPING'
      const flush = async () => {
        if (held.timer !== undefined) clearTimeout(held.timer)
        held.timer = undefined
        if (held.closed || stopped || stopping.signal.aborted || held.inFlight) return
        // The entry was replaced or removed (turn boundary, card stream, send):
        // this flush belongs to a dead stream and must not send or re-arm.
        if (typing.get(chatKey) !== held) return
        if (held.text === '' && held.lastLen === 0) return
        const reqId = held.reqId
        if (reqId === undefined || streamReqIdValid(chatKey, held) !== reqId) { stopTyping(chatKey); return }
        // The first frame goes out whatever its size (the chat should see the
        // stream start right away); later frames wait for a worthwhile delta
        // inside an open throttle window.
        const first = held.lastAt === 0
        if (!first && held.text.length - held.lastLen < STREAM_MIN_DELTA) return
        // Past the protocol content cap the gateway would refuse the frame: stop
        // sending typing frames, but keep the entry so the reply's send() can
        // finish the open bubble (deleting it here would orphan the bubble).
        if (Buffer.byteLength(held.text, 'utf8') > STREAM_CONTENT_MAX) {
          typingThrottled.add(chatKey)
          return
        }
        held.inFlight = true
        const genAtSend = held.gen ?? 0
        let sent = false
        try {
          // The typing frame joins the same per-req_id serialization as the
          // reply chunks, so a finish frame can never overtake a queued typing
          // frame. The content is read under the lock so deltas that arrived
          // during the previous round trip are coalesced into one latest frame.
          await serializePassive(reqId, () => {
            if (held.closed || typing.get(chatKey) !== held || stopped || stopping.signal.aborted) return Promise.resolve()
            if (streamReqIdValid(chatKey, held) !== reqId) return Promise.resolve()
            const content = held.text
            // Deltas that arrived while the lock was held may have pushed the
            // text past the cap: stop typing, keep the entry for send()'s
            // truncated finish frame.
            if (Buffer.byteLength(content, 'utf8') > STREAM_CONTENT_MAX) {
              typingThrottled.add(chatKey)
              return Promise.resolve()
            }
            const body = { msgtype: 'stream', stream: { id: held.id, finish: false, content } }
            if (body.msgtype !== 'stream') throw new Error('wire msgtype assert failed')
            return request('aibot_respond_msg', body, reqId, { retireOnAmbiguous: true }).then((result) => {
              sent = true
              // Only the attempt that sent this frame may record its progress:
              // after an attempt reset the new attempt starts from its own zero.
              if ((held.gen ?? 0) === genAtSend) {
                held.lastAt = Date.now()
                // Bookkeeping reflect what actually went on the wire, not text
                // that arrived while the frame was unacknowledged.
                held.lastLen = content.length
              }
              return result
            })
          })
        } catch (error) {
          // Rate limit, retired req_id, lost socket: stop typing for this chat
          // at once — the reply itself still goes out through the ordinary loop.
          // Only when this entry still owns the chat: a failure of a superseded
          // stream must not tear down the newer turn's bubble.
          if (typing.get(chatKey) === held) {
            if (error?.permanent === true) retireReqId(reqId)
            if (error?.staleWindow !== true && !stopped && !stopping.signal.aborted) typingThrottled.add(chatKey)
            stopTyping(chatKey)
          }
          held.inFlight = false
          return
        }
        held.inFlight = false
        if (!sent || held.closed || typing.get(chatKey) !== held) return
        if ((held.gen ?? 0) !== genAtSend) {
          // A new attempt began while this frame was in flight: the old ack's
          // bookkeeping must not stall it — send the new attempt's first frame now.
          if (held.text !== '') void flush()
          return
        }
        // Text that arrived while the frame was in flight still needs a frame:
        // wait out the rest of the throttle window, then send the latest text.
        if (held.text.length > held.lastLen && held.timer === undefined) {
          held.timer = setTimeout(() => { void flush() }, Math.max(0, typingConfig.throttleMs - (Date.now() - held.lastAt)))
          held.timer.unref?.()
        }
      }
      // First frame immediately, later frames inside the throttle window.
      if (held.inFlight) return
      if (held.lastAt !== 0 && Date.now() - held.lastAt < typingConfig.throttleMs) {
        if (held.timer === undefined) {
          held.timer = setTimeout(() => { void flush() }, typingConfig.throttleMs - (Date.now() - held.lastAt))
          held.timer.unref?.()
        }
        return
      }
      void flush()
    }

    // Builds the vote_interaction card frame for a reply's last chunk, shared
    // by the ordinary chunk loop and the typing-stream finish path (which
    // passes withDetail=false: the stream already carried the full text, so
    // the plain-message detail would only repeat it). The wire keeps
    // msgtype:'template_card' — losing it silently degrades the card to plain
    // text with errcode 0 (the 2026-12-06 production regression).
    const buildCardFrame = async (chatKey, chunk, buttons, withDetail) => {
      const body = { msgtype: 'markdown', markdown: { content: chunk } }
      body.msgtype = 'template_card'
      // Generic (non-vote) buttons keep the upstream text_notice shape with
      // code-point-safe truncation (100/30 code points). Vote cards — question
      // and approval payloads use the q:/a: data prefixes — take the
      // vote_interaction checkbox path below.
      if (!buttons.every(b => /^[qa]:/.test(String(b.data ?? '')))) {
        body.template_card = {
          card_type: 'text_notice',
          main_title: { title: Array.from(chunk).slice(0, 100).join('') },
          card_action: { type: 2, url: 'https://work.weixin.qq.com' },
          button_selection: {
            question_key: 'choice',
            option_list: buttons.slice(0, 10).map(b => ({
              id: b.data,
              text: Array.from(String(b.label ?? '')).slice(0, 30).join(''),
            })),
          },
        }
        return body
      }
      // vote_interaction + checkbox + submit_button is the shape verified
      // end-to-end against WeCom smart robots: text_notice renders NO
      // interactive fields (button_selection is silently dropped there),
      // and button_interaction + button_selection alone answers 40016
      // "invalid button size". Approvals are told from questions by the
      // button data prefix ("a:" vs "q:").
      const plain = chunk.replace(/[#*>|`]/g, '').replace(/\s+/g, ' ').trim()
      // Split the markdown chunk at a natural break (。/，/—/space) so the
      // main title stays within WeCom's ~26-char ellipsis budget.
      let cardTitle = plain.slice(0, 26)
      const cutAt = Math.max(
        plain.lastIndexOf('。', 26),
        plain.lastIndexOf('，', 26),
        plain.lastIndexOf('—', 26),
        plain.lastIndexOf(' ', 26),
      )
      if (cutAt > 10) cardTitle = plain.slice(0, cutAt + 1).trim()
      const isApproval = buttons.some(b => String(b.data ?? '').startsWith('a:'))
      // The markdown cleanup above strips characters that are meaningful in a
      // shell command (redirection, pipes, wildcards, backticks). An approval
      // whose command would lose them must show the untouched text in the
      // plain detail message first.
      const shellSensitive = isApproval && /[#*>|`]/.test(chunk)
      let cardDesc = ''
      let descTruncated = false
      let pathShortened = false
      let rawCommandDetail = false
      const headAt = plain.search(/[:：]/)
      if (headAt > 0 && headAt <= 14) cardTitle = plain.slice(0, headAt).trim()
      if (isApproval) {
        // WeCom narrow screens ellipse main_title.title at ~13 display
        // chars, and vote_interaction officially supports NO
        // sub_title_text (it is silently dropped). Keep the greeting
        // header in a short title and pack the decision facts
        // (tool ｜ primary argument ｜ reason) into main_title.desc,
        // which vote_interaction renders. The "escalate sandbox to …"
        // phrasing is harness mechanism copy, not a human reason. A bot
        // name long enough to push the first colon past the title budget
        // leaves no header to strip: keep the full text instead of
        // slicing at a fixed offset that would cut mid-word.
        const packed = plain.slice(headAt > 0 && headAt <= 14 ? headAt + 1 : 0)
          .replace(/escalate sandbox to [^:：]+[:：]\s*/gi, '')
        // No dedup regex here: `(.{4,}) \1` also collapsed legitimate
        // repeated arguments like `cp data1 data1`, and the escalation
        // strip above already removes the phrase it was guarding.
        const shortPath = typeof buttons.approvalPath === 'string' && buttons.approvalPath !== '' ? buttons.approvalPath : ''
        // approvalPath has two shapes: a shortened pure path ('prod/config.yaml'
        // from approval-path.js) and a whole command line kept verbatim because
        // whitespace makes truncation unsafe. They need different dedupe:
        // - path: compare/list token-by-token with separators normalised
        //   (\ → /) and surrounding quotes stripped, so Windows paths and
        //   quoted JSON values still match the displayed short path; only an
        //   exact token is dropped (a longer path sharing its tail stays).
        // - command: normalise it with the same markdown cleanup as `plain`
        //   (strip # * > | ` and collapse whitespace) before removing the
        //   cleaned copy from the body, so the command is shown only once as
        //   the desc prefix and does not push tool/reason out of the budget.
        const approvalIsCommand = shortPath !== '' && /\s/.test(shortPath)
        rawCommandDetail = approvalIsCommand && /[\n\r]|\s{2,}/.test(shortPath)
        let descBody = packed
        if (shortPath !== '') {
          if (approvalIsCommand) {
            const normalized = approvalPlain(shortPath)
            if (normalized !== '') {
              const pattern = escapeRegex(normalized)
              descBody = packed.replace(new RegExp(`(^|\\s)${pattern}(?=\\s|$)`, 'g'), '$1').replace(/\s+/g, ' ').trim()
            }
          } else {
            const normalized = normalizeApprovalPath(shortPath)
            pathShortened = chunk.split(/[\s，。；;,|｜()（）]+/).some(token => {
              const candidate = normalizeApprovalPath(token)
              return candidate.length > normalized.length && candidate.endsWith(normalized)
            })
            const pattern = normalized.split('/').map(escapeRegex).join('[/\\\\]')
            descBody = packed.replace(new RegExp(`(^|\\s)["'“‘]?${pattern}["'”’]?(?=\\s|$)`, 'g'), '$1').replace(/\s+/g, ' ').trim()
          }
        }
        cardDesc = [shortPath, ...descBody.split(/\s+—\s+/).filter(Boolean)].filter(Boolean).join(' ｜ ')
        const descPoints = Array.from(cardDesc)
        if (descPoints.length > CARD_DESC_MAX) {
          cardDesc = descPoints.slice(0, CARD_DESC_MAX - 1).join('') + '…'
          descTruncated = true
        }
      } else {
        // Question cards: header in the title, the question line in desc.
        const qLine = (chunk.split('\n').find(l => l.trim() !== '') ?? '').replace(/[#*>|`]/g, '').trim()
        const qAt = qLine.search(/[:：]/)
        if (qAt > 0) {
          cardDesc = qLine.slice(qAt + 1).trim()
          const descPoints = Array.from(cardDesc)
          if (descPoints.length > CARD_DESC_MAX) {
            cardDesc = descPoints.slice(0, CARD_DESC_MAX - 1).join('') + '…'
            descTruncated = true
          }
        }
      }
      // WeCom renders each checkbox option on a single line (~14 chars)
      // with its own ellipsis and never wraps, so long question/option
      // text cannot live on the card alone. When the content outgrows
      // the card — a long option label, a long question line, option
      // descriptions riding the text, more options than the schema
      // carries, or a truncated desc — precede it with a plain markdown
      // message holding the full text (markdown wraps freely); the card
      // stays interactive. Approvals get the same treatment when their
      // facts were truncated: a destructive command must be readable
      // before it is approved. Best effort: a retried card chunk can
      // duplicate the detail message.
      // The first non-empty line is the "<header>: <question>" skeleton the
      // title and desc are built from; only the lines after it are body the
      // card would lose (the header itself is not evidence of a long question).
      const chunkLines = chunk.split('\n')
      const firstLineAt = chunkLines.findIndex(l => l.trim() !== '')
      const bodyLines = firstLineAt === -1 ? [] : chunkLines.slice(firstLineAt + 1)
      // The trailing "(reply with numbers…)" hint line is chrome, not question
      // content: its length must not trigger a duplicate full-detail message.
      const detailLines = bodyLines.filter(l => !/^[（(].*[）)]$/.test(l.trim()))
      const needDetail = withDetail && (!isApproval
        ? (buttons.some(b => String(b.label ?? '').length > CARD_DETAIL_OPTION_CHARS)
          || cardDesc.length > CARD_DETAIL_DESC_CHARS
          || buttons.length > 20
          || descTruncated
          || detailLines.some(l => l.trim().length > CARD_DETAIL_LINE_CHARS)
          || detailLines.some(l => /^\d+\.\s.*\s—\s.+/.test(l.trim())))
        : (descTruncated || plain.length > 120 || shellSensitive || pathShortened || rawCommandDetail))
      if (needDetail) {
        try { await request('aibot_send_msg', { msgtype: 'markdown', markdown: { content: chunk }, chatid: chatKey }) } catch { /* best effort */ }
      }
      const optionList = buttons.slice(0, 20).map(b => ({ id: byteTruncate(String(b.data ?? ''), CARD_OPTION_BYTES), text: byteTruncate(String(b.label ?? ''), CARD_OPTION_BYTES) }))
      body.template_card = {
        card_type: 'vote_interaction',
        task_id: `dsbot_q_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        main_title: { title: cardTitle, ...(cardDesc ? { desc: cardDesc } : {}) },
        card_action: { type: 1, url: 'https://work.weixin.qq.com' },
        checkbox: {
          question_key: 'choice',
          mode: buttons.multiSelect === true ? 1 : 0,
          option_list: optionList,
        },
        submit_button: { text: '提交', key: 'submit' },
      }
      // Registered so the submit event can grey this card out with the
      // pick highlighted; the entry dies with the question's own budget.
      while (cardRegistry.size >= CARD_REGISTRY_MAX) cardRegistry.delete(cardRegistry.keys().next().value)
      cardRegistry.set(body.template_card.task_id, {
        title: cardTitle,
        desc: cardDesc,
        mode: buttons.multiSelect === true ? 1 : 0,
        optionList,
      })
      const regTimer = setTimeout(() => cardRegistry.delete(body.template_card.task_id), 30 * 60_000)
      regTimer.unref?.()
      return body
    }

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
      // Expose the streaming hooks only when typing is enabled: the core's feed
      // tap is mounted while a runner has onReplyStream, and feed.listening()
      // must stay false for deployments that turned streaming off.
      ...(typingConfig.enabled ? { onReplyStream, onReplyStreamEnd } : {}),
      send: async (chat, message) => {
        if (stopped || stopping.signal.aborted) throw stoppedError()
        const { text, buttons } = message
        const fullText = String(text ?? '')
        // Any send on this chat may close the chat's live typing stream —
        // detail markdown, the ask_user question itself, cards, the final
        // answer are all legitimate closures of the turn's stream. The turn
        // boundary itself is enforced in onCallback: a NEW inbound message
        // closes the previous stream (watchdog included) before this send
        // runs, so a stale stream can never be closed by a LATER turn's send.
        // Exception: a reply from a different session than the one that owns
        // the streaming bubble (another Bot in the same group) leaves that
        // bubble alone and goes out through the ordinary chunk loop.
        const typingHeld = typing.get(chat.key)
        const replySession = typeof message === 'object' && message !== null && typeof message.replyOfSession === 'string'
          ? message.replyOfSession
          : ''
        // Only the session that owns the bubble (matching replyOfSession) may
        // close it: cards, notices and other sessions' replies leave it alone.
        // A card-submission placeholder whose owner was not resolvable at
        // creation is likewise not closed by a session-less send (a notice or
        // card) while it is still OPEN — only a reply or the first chunk claims it.
        const placeholderUnowned = typingHeld !== undefined && typingHeld.closed === false
          && typingHeld.owner === undefined && typingHeld.state === 'OPEN' && replySession === ''
        const foreignStream = typingHeld !== undefined && typingHeld.closed === false
          && ((typingHeld.owner !== undefined && (replySession === '' || typingHeld.owner !== replySession))
            || placeholderUnowned)
        if (!foreignStream) {
          if (typingHeld !== undefined && typingHeld.closed === false && typingHeld.owner === undefined && replySession !== '') {
            // The core could not name the submitting session at creation: the
            // first reply carrying replyOfSession adopts the placeholder.
            typingHeld.owner = replySession
          }
          typingThrottled.delete(chat.key)
        }
        const chunks = chunkMarkdown(fullText, TEXT_LIMIT)
        // The core retries the same message object when a chunk fails, so the
        // chunks already out must not go again — the chat would read them twice.
        const prev = typeof message === 'object' && message !== null ? delivered.get(message) : undefined
        const done = prev?.text === String(text ?? '') && prev?.chatKey === chat.key ? prev : undefined
        if (done !== undefined && done.count >= chunks.length) return { messageId: done.messageId }
        let count = done?.count ?? 0
        let messageId = done?.messageId

        // A live typing stream turns this reply into one finish frame carrying
        // the full text — the stream the chat has been watching is closed with
        // the real answer, and the chunk loop is skipped (its markdown would
        // duplicate the stream). Any failure here falls back to the ordinary
        // loop below, which is exactly the pre-typing behavior; the card still
        // rides its own template_card frame either way.
        if (typingHeld !== undefined && typingHeld.closed === false && !foreignStream) {
          typingHeld.closed = true
          if (typingHeld.timer !== undefined) clearTimeout(typingHeld.timer)
          let finished = false
          try {
            finished = await finishTyping(chat.key, typingHeld, fullText)
          } catch (error) {
            // An ambiguous finish (the frame left but no receipt came back in
            // time) must count as sent: a core retry re-running send() would
            // otherwise duplicate the whole reply on top of the possibly
            // delivered stream. The ledger below makes that retry a no-op.
            if (error?.unknown === true) {
              typing.delete(chat.key)
              // The finish frame may have landed, but the interactive card is a
              // separate frame and has NOT been sent yet. Send it now; if it
              // also fails transiently, leave it unaccounted in the ledger so
              // the core's retry delivers it.
              delivered.set(message, { chatKey: chat.key, text: fullText, count: chunks.length, messageId })
              if (buttons?.length > 0) {
                try {
                  const body = await buildCardFrame(chat.key, chunks[chunks.length - 1], buttons, false)
                  messageId = await sendChunk(chat.key, body, messageId)
                } catch (cardError) {
                  // Retrying only needs the card: the stream already carried
                  // the full text, so the retry must not prepend a detail copy.
                  // Rethrow so the core retries instead of marking the card sent.
                  delivered.set(message, { chatKey: chat.key, text: fullText, count: chunks.length - 1, messageId, streamed: true })
                  throw cardError
                }
                return { messageId }
              }
              // No card to send after the ambiguous finish: report the same
              // unknown-delivery outcome sendChunk gives the core (it drops
              // rather than retrying, so the possibly delivered reply is not
              // duplicated); the ledger above keeps an explicit retry a no-op.
              throw error
            }
            // Non-ambiguous refusal: if a bubble was already opened, try one
            // best-effort finish on the still-valid req_id so the partial bubble
            // does not hang; if that fails too, fall through to the chunk loop
            // (whose active fallback still delivers the whole answer). A permanent
            // refusal or a rate-limit receipt (45009/45011) must NOT be retried
            // immediately without backoff — that only burns the passive reply
            // quota. Skip the best-effort finish and fall straight back to the
            // chunk loop / active message path.
            const refusedPermanentlyOrThrottled = error?.permanent === true
              || error?.errcode === 45009 || error?.errcode === 45011
              || error?.code === 45009 || error?.code === 45011
            finished = refusedPermanentlyOrThrottled ? false : await finishTypingBestEffort(chat.key, typingHeld, fullText)
          }
          typing.delete(chat.key)
          if (finished) {
            // The finish frame is part of the delivered ledger — but the
            // interactive card is NOT yet (P2-4): a transient card failure
            // must let the retry re-send the card instead of short-circuiting
            // and dropping it.
            delivered.set(message, { chatKey: chat.key, text: fullText, count: chunks.length - (buttons?.length > 0 ? 1 : 0), messageId, streamed: true })
            // The stream carried the full text, so the detail markdown that
            // guards long cards would only repeat it: the card is built with
            // detail suppressed, exactly like the chunk loop's own last chunk.
            if (buttons?.length > 0) {
              const body = await buildCardFrame(chat.key, chunks[chunks.length - 1], buttons, false)
              messageId = await sendChunk(chat.key, body, messageId)
            }
            // The ledger stays: a core retry of this message object must be a
            // no-op (the finish frame and the card are already on the wire).
            delivered.set(message, { chatKey: chat.key, text: fullText, count: chunks.length, messageId })
            return { messageId }
          }
        }

        for (const [index, chunk] of chunks.entries()) {
          if (index < count) continue
          let body = { msgtype: 'markdown', markdown: { content: chunk } }
          // Buttons ride a template card on the last chunk.
          if (index === chunks.length - 1 && buttons?.length > 0) {
            // A retry after a streamed finish only needs the card itself.
            body = await buildCardFrame(chat.key, chunk, buttons, done?.streamed !== true)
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
        // not land after the socket went away anyway.
        cardRegistry.clear()
        typingThrottled.clear()
        // Deleting the current entry while a Map iterates is safe.
        for (const chatKey of typing.keys()) stopTyping(chatKey)
        detachedTyping.clear()
        seenEventIds.clear()
        eventInFlight.clear()
        seenInboundMsgIds.clear()
        inboundMsgInFlight.clear()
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
  const sig = mediaSignal(signal)
  const fetched = await fetchTrustedMedia(url, {
    fetch: env.fetch,
    signal: sig,
    isTrusted: candidate => isTrustedWecomMediaUrl(candidate, env),
  })
  if (fetched.rejected !== undefined) {
    env.log?.warn?.('ds-bot im: wecom media from untrusted URL (%s), skipped', fetched.rejected)
    return undefined
  }
  const { response } = fetched
  if (!response.ok) {
    await discardBody(response)
    env.log?.warn?.('ds-bot im: wecom media download answered %s', response.status)
    return undefined
  }
  const got = await readCappedBytes(response, limit, sig)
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
    return { bytes: decryptMedia(got.bytes, key), name: sanitizeFilename(filenameOf(response.headers?.get?.('content-disposition')), '') }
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
    try {
      const safe = sanitizeFilename(decodeURIComponent(utf8[1]), '')
      if (safe !== '') return safe
    } catch { /* a malformed escape keeps the plain name */ }
  }
  // A quoted filename may itself contain a semicolon, so it runs to its closing
  // quote; an unquoted one ends at the first semicolon, as the header grammar says.
  const plain = header.match(/(?:^|;)\s*filename\s*=\s*(?:"([^"]*)"|([^;\s]+))/i)
  const name = (plain?.[1] ?? plain?.[2] ?? '').trim()
  if (name === '') return ''
  let decoded = name
  try { decoded = decodeURIComponent(name) } catch { /* keep raw name */ }
  return sanitizeFilename(decoded, '')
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
