import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createCipheriv, createHash, randomBytes } from 'node:crypto'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createTcpServer } from 'node:net'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { chunkMarkdown } from '../src/host/im/format.js'
import wecom from '../src/host/im/platforms/wecom.js'
import { fakeWsServer } from './fake-ws.js'
import { clearProxyEnv } from './proxy-fixture.js'

clearProxyEnv()

const execFileP = promisify(execFile)

// A fake WeCom stream: aibot_subscribe gets an errcode 0 reply, callbacks get
// pushed frames, aibot_send_msg answers through pending req_ids. Like the real
// gateway it only takes the root path and matches Connection / Upgrade in their
// exact case, so a lowercase handshake gets a 404. And like the real gateway it
// refuses an aibot_send_msg without a non-empty string chatid: the conversation
// id travels in `chatid` for group and direct chats alike, never in `userid`.
async function fakeWecom({ rejectStatus, subscribeReply, respondReply, ackDelayMs } = {}) {
  const packets = []
  const upgrades = []
  const wss = await fakeWsServer({
    checkUpgrade(req) {
      const pairs = []
      for (let at = 0; at < req.rawHeaders.length; at += 2) pairs.push([req.rawHeaders[at], req.rawHeaders[at + 1]])
      const header = name => pairs.filter(([key]) => key === name).map(([, value]) => value).join(',')
      upgrades.push({ url: req.url, header })
      // The real gateway answers 403 outside the root path.
      if (req.url !== '/') return 403
      if (rejectStatus !== undefined) return rejectStatus
      return header('Connection') === 'Upgrade' && header('Upgrade') === 'websocket' ? undefined : 404
    },
    onSocket(ws) {
      ws.on('message', (raw) => {
        const packet = JSON.parse(raw)
        packets.push(packet)
        if (packet.cmd === 'aibot_subscribe') {
          ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, ...(subscribeReply ?? { errcode: 0, errmsg: 'ok' }) }))
        }
        if (packet.cmd === 'aibot_respond_msg' || packet.cmd === 'aibot_respond_update_msg') {
          const reply = typeof respondReply === 'function' ? respondReply(packet) : (respondReply ?? { errcode: 0, errmsg: 'ok' })
          if (reply !== undefined) {
            const frame = JSON.stringify({ headers: { req_id: packet.headers.req_id }, ...reply })
            if (ackDelayMs) setTimeout(() => ws.send(frame), ackDelayMs)
            else ws.send(frame)
          }
        }
        if (packet.cmd === 'aibot_send_msg') {
          const chatid = packet.body?.chatid
          if (typeof chatid !== 'string' || chatid === '') {
            ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 40058, errmsg: 'invalid chatid' }))
            return
          }
          ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok', body: { msgid: 'w1' } }))
        }
      })
    },
  })
  return {
    url: wss.url,
    upgrades,
    packets,
    sockets: wss.sockets,
    push: (ws, packet) => ws.send(JSON.stringify(packet)),
    close: () => wss.close(),
  }
}

const env = (fake) => ({
  fetch: globalThis.fetch,
  config: { gateway: fake.url },
  runtime: { get: () => ({}), set: () => {} },
  log: { warn: (...args) => console.error('[im-wecom]', ...args) },
})
const FIELDS = { botId: 'bot-1', secret: 'sec-1' }

const until = async (fn, tries = 80) => {
  for (let at = 0; at < tries; at += 1) {
    const value = await fn()
    if (value !== undefined && value !== false) return value
    await new Promise(done => setTimeout(done, 50))
  }
  return undefined
}

test('check opens the gateway root with one standard upgrade handshake', async () => {
  const fake = await fakeWecom()
  const { account } = await wecom.check(FIELDS, env(fake))
  assert.deepEqual(account, { id: 'bot-1', name: 'bot-1' })
  assert.equal(fake.upgrades.length, 1)
  assert.equal(fake.upgrades[0].url, '/')
  assert.equal(fake.upgrades[0].header('Connection'), 'Upgrade')
  assert.equal(fake.upgrades[0].header('Upgrade'), 'websocket')
  assert.ok(fake.packets.some(packet => packet.cmd === 'aibot_subscribe' && packet.body.secret === 'sec-1'))
  await fake.close()
})

test('check reports the gateway status when the handshake is refused', async () => {
  const fake = await fakeWecom({ rejectStatus: 403 })
  await assert.rejects(() => wecom.check(FIELDS, env(fake)), /403/)
  await fake.close()
})

test('check reports the business reason when the subscription is refused', async () => {
  const fake = await fakeWecom({ subscribeReply: { errcode: 60111, errmsg: 'invalid bot' } })
  await assert.rejects(() => wecom.check(FIELDS, env(fake)), /invalid bot/)
  await fake.close()
})

test('connect opens the gateway root with one standard upgrade handshake and goes ready', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => statuses.some(status => status.state === 'ready'))
  assert.equal(fake.upgrades.length, 1)
  assert.equal(fake.upgrades[0].url, '/')
  assert.equal(fake.upgrades[0].header('Connection'), 'Upgrade')
  assert.equal(fake.upgrades[0].header('Upgrade'), 'websocket')
  const subscribe = fake.packets.find(packet => packet.cmd === 'aibot_subscribe')
  assert.equal(subscribe.body.bot_id, 'bot-1')
  assert.equal(subscribe.body.secret, 'sec-1')
})

test('connect reports the gateway status when the handshake is refused', async (t) => {
  const fake = await fakeWecom({ rejectStatus: 403 })
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => statuses.some(status => status.state === 'error' && /403/.test(status.error)))
})

test('connect reports the business reason when the subscription is refused', async (t) => {
  const fake = await fakeWecom({ subscribeReply: { errcode: 60111, errmsg: 'invalid bot' } })
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => statuses.some(status => status.state === 'error' && status.error === 'invalid bot'))
})

test('a single chat is direct, a template-card event reports the action', async (t) => {
  const fake = await fakeWecom()
  const messages = []
  const actions = []
  const handle = wecom.connect(FIELDS, env(fake), {
    onMessage: async msg => { messages.push(msg) },
    onAction: async action => { actions.push(action) },
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.cmd === 'aibot_subscribe'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-1' }, body: { msgid: 'm1', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hello' } } })
  fake.push(ws, { cmd: 'aibot_event_callback', headers: { req_id: 'req-2' }, body: { msgid: 'm2', chattype: 'single', from: { userid: 'u1' }, event: { event_type: 'template_card_event', template_card_event: { event_key: 'q:q1:0', userid: 'u1' } } } })
  await until(() => messages.length === 1 && actions.length === 1)
  assert.equal(messages[0].chat.kind, 'direct')
  assert.equal(messages[0].chat.key, 'u1')
  assert.equal(actions[0].data, 'q:q1:0')
})

// A question with buttons rides a vote_interaction card: text_notice renders no
// interactive fields on smart robots (button_selection is silently dropped), so
// the checkbox card with a submit button is the only shape that answers.
test('a question with buttons sends a vote_interaction checkbox card', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => statuses.some(status => status.state === 'ready'))
  await handle.send({ key: 'u1', kind: 'direct' }, {
    text: 'Chief asks: Which card?\n1. 910\n2. 910B',
    buttons: [{ data: 'q:q1:0', label: '910' }, { data: 'q:q1:1', label: '910B' }],
  })
  const sent = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_send_msg' && packet.body?.template_card !== undefined))
  assert.ok(sent, 'the card went out')
  assert.equal(sent.body.chatid, 'u1')
  assert.equal(sent.body.msgtype, 'template_card', 'the card must ride a template_card frame, not markdown')
  const card = sent.body.template_card
  assert.equal(card.card_type, 'vote_interaction')
  assert.equal(card.main_title.title, 'Chief asks')
  assert.equal(card.main_title.desc, 'Which card?')
  assert.equal(card.checkbox.question_key, 'choice')
  assert.equal(card.checkbox.mode, 0)
  assert.deepEqual(card.checkbox.option_list, [{ id: 'q:q1:0', text: '910' }, { id: 'q:q1:1', text: '910B' }])
  assert.deepEqual(card.submit_button, { text: '提交', key: 'submit' })
  assert.equal(card.button_selection, undefined)
})

// A multi-select question renders the mode-1 checkbox card, and the official
// "<=11 chars" per option is a soft suggestion: labels reach the client whole
// (the client ellipsizes what a line cannot hold) instead of being sliced
// mid-word before WeCom ever sees them.
test('a multi-select question sends a mode-1 card and keeps long labels whole', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => statuses.some(status => status.state === 'ready'))
  const longLabel = 'DeepSeek-V4，旗舰 MoE 架构，生产级高并发推理首选'
  const buttons = [{ data: 'q:q1:0', label: 'Qwen' }, { data: 'q:q1:1', label: longLabel }]
  buttons.multiSelect = true
  await handle.send({ key: 'u1', kind: 'direct' }, {
    text: 'Chief asks: Which model?',
    buttons,
  })
  const sent = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_send_msg' && packet.body?.template_card !== undefined))
  assert.equal(sent.body.msgtype, 'template_card')
  const card = sent.body.template_card
  assert.equal(card.checkbox.mode, 1)
  assert.equal(card.checkbox.option_list[1].text, longLabel)
  assert.ok(card.checkbox.option_list[1].text.length > 11)
})

// WeCom renders each checkbox option on a single line and never wraps, so a
// question whose options outgrow the card is preceded by a plain markdown
// message holding the full text while the card stays interactive.
test('a question with long options is preceded by a full-text markdown message', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => statuses.some(status => status.state === 'ready'))
  const longLabel = 'DeepSeek-V4，旗舰 MoE 架构，生产级高并发推理首选，资源成本较高'
  await handle.send({ key: 'u1', kind: 'direct' }, {
    text: `Chief asks: Which model?\n1. ${longLabel}`,
    buttons: [{ data: 'q:q1:0', label: longLabel }],
  })
  const detail = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_send_msg' && packet.body?.markdown !== undefined))
  assert.ok(detail.body.markdown.content.includes(longLabel), 'the full text reached the chat as markdown')
  const card = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_send_msg' && packet.body?.template_card !== undefined))
  assert.equal(card.body.template_card.card_type, 'vote_interaction', 'the card still went out after the detail')
  assert.ok(fake.packets.indexOf(detail) < fake.packets.indexOf(card), 'the detail preceded the card')
})

// A checkbox vote answers with selected_items whose option ids are the button
// data payloads, and the fields arrive FLAT on body.event under "eventtype".
// The submit event greys the card out through the same req_id AFTER the core
// accepted the action — update_template_card must land inside WeCom's
// 5-second window — with the pick highlighted, and the core receives the picks
// as one comma-composed "q:<qid>:i1,i2" action for a multi-select vote.
test('a vote event greys the card out and reports the composed multi-pick', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const actions = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: async action => { actions.push(action); return true }, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  await handle.send({ key: 'u1', kind: 'direct' }, {
    text: 'Chief asks: Which model?',
    buttons: Object.assign([{ data: 'q:q1:0', label: 'Qwen' }, { data: 'q:q1:1', label: 'DeepSeek' }], { multiSelect: true }),
  })
  const card = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_send_msg' && packet.body?.template_card !== undefined))
  const taskId = card.body.template_card.task_id
  fake.push(ws, {
    cmd: 'aibot_event_callback',
    headers: { req_id: 'req-vote' },
    body: {
      msgid: 'm-vote', chattype: 'single', from: { userid: 'u1' },
      event: {
        eventtype: 'template_card_event',
        task_id: taskId,
        selected_items: { selected_item: [{ option_ids: { option_id: ['q:q1:0', 'q:q1:1'] } }] },
      },
    },
  })
  const update = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_respond_update_msg'))
  assert.ok(update, 'the grey-out update went out')
  assert.equal(update.headers.req_id, 'req-vote', 'the update rides the event req_id')
  const grey = update.body.template_card
  assert.equal(grey.card_type, 'vote_interaction')
  assert.equal(update.body.msgtype, undefined, 'the grey-out rides update_template_card, no msgtype')
  assert.equal(grey.task_id, taskId)
  assert.equal(grey.checkbox.disable, true)
  assert.equal(grey.checkbox.mode, 1)
  assert.deepEqual(grey.checkbox.option_list.map(o => o.is_checked), [true, true], 'the pick stays visible')
  assert.equal(await until(() => actions.length === 1) && actions[0].data, 'q:q1:0,1', 'the multi-pick composes into one action')
})

// The core owns authorization: when it rejects the action (an unpaired group
// member, a stale card), the card must stay untouched — greying it out
// unconditionally let a stranger disable the card for everyone in a group.
test('a rejected action never greys the card out', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: async () => false, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  await handle.send({ key: 'u1', kind: 'direct' }, {
    text: 'Chief asks: Which model?',
    buttons: [{ data: 'q:q1:0', label: 'Qwen' }, { data: 'q:q1:1', label: 'DeepSeek' }],
  })
  const card = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_send_msg' && packet.body?.template_card !== undefined))
  const taskId = card.body.template_card.task_id
  fake.push(ws, {
    cmd: 'aibot_event_callback',
    headers: { req_id: 'req-vote' },
    body: {
      msgid: 'm-vote', chattype: 'single', from: { userid: 'u1' },
      event: {
        eventtype: 'template_card_event',
        task_id: taskId,
        selected_items: { selected_item: [{ option_ids: { option_id: ['q:q1:0'] } }] },
      },
    },
  })
  await new Promise(done => setTimeout(done, 300))
  assert.equal(fake.packets.some(packet => packet.cmd === 'aibot_respond_update_msg'), false, 'the rejected action left the card interactive')
})

// The gateway limits option text to 128 UTF-8 bytes: a pure-CJK label at 60
// chars is 180 bytes and would be refused. The truncation walks code points,
// so it never splits a surrogate pair either.
test('an option label is truncated on a UTF-8 byte budget without splitting code points', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => statuses.some(status => status.state === 'ready'))
  const cjk = '深'.repeat(45) // 45 chars = 135 UTF-8 bytes
  await handle.send({ key: 'u1', kind: 'direct' }, {
    text: 'Chief asks: Which model?',
    buttons: [{ data: 'q:q1:0', label: cjk }],
  })
  const card = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_send_msg' && packet.body?.template_card !== undefined))
  const text = card.body.template_card.checkbox.option_list[0].text
  assert.ok(Buffer.byteLength(text, 'utf8') <= 120, `the label fits the byte budget (got ${Buffer.byteLength(text, 'utf8')})`)
  assert.ok(text.endsWith('深'), 'the cut lands on a code point boundary')
  assert.ok(text.length < 45, 'the label was actually shortened')
})

// The official contract: 用户在群聊中@机器人或向机器人发送单聊消息时推送回调 —
// the server only ever pushes the group messages that @-ed the bot, and the
// callback carries NO mention field (the SDK's BaseMessage type defines none).
// Regression for #3415: the adapter read a guessed `mention_robot` that never
// exists on the wire, so `mentioned` was always false and the core dropped
// every group message before pairing, registration or routing.
test('a pushed group message counts as a mention without any mention field', async (t) => {
  const fake = await fakeWecom()
  const messages = []
  const handle = wecom.connect(FIELDS, env(fake), {
    onMessage: async msg => { messages.push(msg) },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.cmd === 'aibot_subscribe'))
  // The documented payload shape: "@RobotA hello robot" — verbatim mention in
  // the text, no structured mention flag anywhere.
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-g1' }, body: { msgid: 'mg1', aibotid: 'bot-1', msgtype: 'text', chattype: 'group', chatid: 'c1', from: { userid: 'u1' }, text: { content: '@RobotA 在吗' } } })
  assert.ok(await until(() => messages.length === 1), 'the group message reached the core')
  assert.equal(messages[0].chat.kind, 'group')
  assert.equal(messages[0].chat.key, 'c1')
  assert.equal(messages[0].mentioned, true, 'every pushed group message is a mention: the server only pushes @-ed ones')
  assert.equal(messages[0].text, '@RobotA 在吗', 'no reliable bot display name exists on the wire or in the config, so the text is preserved verbatim rather than cut by a guess')
})

// Non-@ group messages never arrive — the server does not push them — but a
// defensive callback without any mention in the text must still not be
// misread as a private chat, and a mentioned one keeps the group admission.
// The negative direction of the contract: `single` chats are never mentions,
// whatever fields the wire invents.
test('a direct chat is never a mention and its text is never stripped', async (t) => {
  const fake = await fakeWecom()
  const messages = []
  const handle = wecom.connect(FIELDS, env(fake), {
    onMessage: async msg => { messages.push(msg) },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.cmd === 'aibot_subscribe'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-s1' }, body: { msgid: 'ms1', msgtype: 'text', chattype: 'single', mention_robot: true, from: { userid: 'u1' }, text: { content: '@someone hello' } } })
  assert.ok(await until(() => messages.length === 1), 'the direct message reached the core')
  assert.equal(messages[0].chat.kind, 'direct')
  assert.equal(messages[0].mentioned, false, 'a direct chat is admitted by pairing, not by mention')
  assert.equal(messages[0].text, '@someone hello', 'direct text keeps every mention verbatim')
})

// Only the two documented chat types are dispatched. A frame with a missing
// or unknown chattype (a compat_info channel relay, an ai-assistant call, or
// a future type) must never fall through as a group mention: nothing was
// @-ed there, and ringing the binding flow for it would misfire.
test('a missing or unknown chattype is never dispatched', async (t) => {
  const fake = await fakeWecom()
  const messages = []
  const handle = wecom.connect(FIELDS, env(fake), {
    onMessage: async msg => { messages.push(msg) },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.cmd === 'aibot_subscribe'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-x1' }, body: { msgid: 'mx1', msgtype: 'text', chatid: 'c9', from: { userid: 'u1' }, text: { content: 'no chattype at all' } } })
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-x2' }, body: { msgid: 'mx2', msgtype: 'text', chattype: 'channel', chatid: 'c9', from: { userid: 'u1' }, text: { content: 'a future chat type' } } })
  // Both bad frames must be ignored. Then a normal group frame proves the
  // connection itself still dispatches — and it is what the assertion waits
  // on, so the negative is real evidence, not a race: inbound of one chat is
  // serialized, and the good frame shares the bad ones' chat key.
  await new Promise(done => setTimeout(done, 300))
  assert.equal(messages.length, 0, 'neither frame reached the core')
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-x3' }, body: { msgid: 'mx3', msgtype: 'text', chattype: 'group', chatid: 'c9', from: { userid: 'u1' }, text: { content: 'hello' } } })
  assert.ok(await until(() => messages.length === 1), 'the documented group frame still dispatches')
  assert.equal(messages[0].text, 'hello')
  assert.equal(messages[0].mentioned, true)
})

// A group mixed message carries its caption verbatim — mention and all — and
// its encrypted image intact: the caption is the whole instruction.
test('a group mixed message keeps its image and every text item verbatim', async (t) => {
  const { createCipheriv, randomBytes } = await import('node:crypto')
  const key = randomBytes(32)
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), randomBytes(20)])
  const pad = 32 - (png.length % 32)
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16))
  cipher.setAutoPadding(false)
  const encrypted = Buffer.concat([cipher.update(Buffer.concat([png, Buffer.alloc(pad, pad)])), cipher.final()])
  const fake = await fakeWecom()
  const messages = []
  const mediaEnv = { ...env(fake), fetch: async () => ({ ok: true, headers: { get: () => null }, arrayBuffer: async () => encrypted }) }
  const handle = wecom.connect(FIELDS, mediaEnv, { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.cmd === 'aibot_subscribe'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-g2' }, body: { msgid: 'mg2', msgtype: 'mixed', chattype: 'group', chatid: 'c1', from: { userid: 'u1' }, mixed: { msg_item: [{ msgtype: 'text', text: { content: '@RobotA 看下这个' } }, { msgtype: 'image', image: { url: 'https://wwcdn.weixin.qq.com/i', aeskey: key.toString('base64') } }, { msgtype: 'text', text: { content: '重点看第二列' } }] } } })
  assert.ok(await until(() => messages.length === 1), 'the mixed message reached the core')
  assert.equal(messages[0].mentioned, true)
  assert.equal(messages[0].text, '@RobotA 看下这个\n重点看第二列', 'no text item is cut by a mention guess — a later "@someone" item is the user\'s own words')
  assert.equal(messages[0].images.length, 1)
  assert.equal(messages[0].images[0].mediaType, 'image/png')
})

test('a send replies through the callback req_id, and after that window aibot_send_msg', async (t) => {
  const fake = await fakeWecom()
  const messages = []
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-9' }, body: { msgid: 'm1', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hi' } } })
  await until(() => messages.length === 1)
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer' })
  await until(() => fake.packets.some(packet => packet.cmd === 'aibot_respond_msg'))
  const respond = fake.packets.find(packet => packet.cmd === 'aibot_respond_msg')
  assert.ok(respond, 'responded through the callback')
  assert.equal(respond.headers.req_id, 'req-9')
  assert.equal(respond.body.msgtype, 'markdown')
})

test('a dropped socket reconnects and subscribes again', async (t) => {
  const fake = await fakeWecom()
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  ws.close()
  await until(() => fake.sockets.length === 2)
  await until(() => fake.packets.filter(packet => packet.cmd === 'aibot_subscribe').length === 2)
})

// A file message carries no filename: it arrives on content-disposition, and the
// encrypted body is AES-256-CBC padded to a 32-byte block, not Node's default 16.
test('a file message arrives as bytes with the name from content-disposition', async (t) => {
  const { createCipheriv, randomBytes } = await import('node:crypto')
  const key = randomBytes(32)
  const plain = Buffer.from('hello 文件内容')
  const pad = 32 - (plain.length % 32)
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16))
  cipher.setAutoPadding(false)
  const encrypted = Buffer.concat([cipher.update(Buffer.concat([plain, Buffer.alloc(pad, pad)])), cipher.final()])

  const fake = await fakeWecom()
  const messages = []
  let disposition = `attachment; filename*=UTF-8''${encodeURIComponent('季度报告.pdf')}`
  const mediaEnv = {
    ...env(fake),
    fetch: async () => ({
      ok: true,
      headers: { get: name => (name.toLowerCase() === 'content-disposition' ? disposition : null) },
      arrayBuffer: async () => encrypted,
    }),
  }
  const handle = wecom.connect(FIELDS, mediaEnv, { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-f' }, body: { msgid: 'm-f', msgtype: 'file', chattype: 'single', from: { userid: 'u1' }, file: { url: 'https://wwcdn.weixin.qq.com/f', aeskey: key.toString('base64') } } })
  const delivered = await until(() => messages.find(msg => msg.files?.length === 1))
  assert.ok(delivered, 'the file reached onMessage')
  assert.equal(delivered.files[0].name, '季度报告.pdf')
  assert.equal(delivered.files[0].data.toString(), plain.toString())
  // The header grammar allows a semicolon inside a quoted name, so the name must
  // not be cut there and lose its extension.
  disposition = 'attachment; filename="report;final.pdf"'
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-f2' }, body: { msgid: 'm-f2', msgtype: 'file', chattype: 'single', from: { userid: 'u1' }, file: { url: 'https://wwcdn.weixin.qq.com/f2', aeskey: key.toString('base64') } } })
  const quoted = await until(() => messages.find(msg => msg.messageId === 'm-f2'))
  assert.equal(quoted.files[0].name, 'report;final.pdf')
})

test('a video message arrives as a file, and a text message still carries none', async (t) => {
  const { createCipheriv, randomBytes } = await import('node:crypto')
  const key = randomBytes(32)
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16))
  cipher.setAutoPadding(false)
  const encrypted = Buffer.concat([cipher.update(Buffer.alloc(32, 1)), cipher.final()])

  const fake = await fakeWecom()
  const messages = []
  const mediaEnv = { ...env(fake), fetch: async () => ({ ok: true, headers: { get: () => null }, arrayBuffer: async () => encrypted }) }
  const handle = wecom.connect(FIELDS, mediaEnv, { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-v' }, body: { msgid: 'm-v', msgtype: 'video', chattype: 'single', from: { userid: 'u1' }, video: { url: 'https://wwcdn.weixin.qq.com/v', aeskey: key.toString('base64') } } })
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-t' }, body: { msgid: 'm-t', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hi' } } })
  await until(() => messages.length === 2)
  // A video has no name to find, so the message id stands in for one. Neither
  // frame waits on the other, so the two are picked by id rather than by order.
  const video = messages.find(msg => msg.messageId === 'm-v')
  const plainText = messages.find(msg => msg.messageId === 'm-t')
  assert.equal(video.files.length, 1)
  assert.equal(video.files[0].name, 'wecom-m-v')
  assert.equal(plainText.files.length, 0)
})

test('a voice message forwards its transcription as the text', async (t) => {
  const fake = await fakeWecom()
  const messages = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-voice' }, body: { msgid: 'm-voice', msgtype: 'voice', chattype: 'single', from: { userid: 'u1' }, voice: { content: '发个文件给我' } } })
  const delivered = await until(() => messages.find(msg => msg.messageId === 'm-voice'))
  assert.equal(delivered.text, '发个文件给我')
  assert.equal(delivered.files.length, 0)
})

// A PNG of every 32-byte length residue decrypts to real PNG bytes, and its media
// type comes from the bytes: the callback never says which format it is. Padding
// lengths 17-32 are the ones Node's 16-byte unpad would have refused.
test('a decrypted PNG is declared image/png across every padding length', async (t) => {
  const { createCipheriv, randomBytes } = await import('node:crypto')
  const key = randomBytes(32)
  const fake = await fakeWecom()
  const messages = []
  // Send every residue on one connection, then check each PNG landed as image/png.
  const pngs = []
  for (let pad = 1; pad <= 32; pad += 1) {
    // Pad length `pad` in 1..32, with the filler making the total a whole number
    // of 32-byte blocks, the way the protocol always is.
    const filler = (32 - ((8 + pad) % 32)) % 32
    const body = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), randomBytes(filler), Buffer.alloc(pad, pad)])
    const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16))
    cipher.setAutoPadding(false)
    // What arrives is the message without its padding, not the padded buffer.
    pngs.push({ id: `m-png-${pad}`, encrypted: Buffer.concat([cipher.update(body), cipher.final()]), plain: body.subarray(0, body.length - pad) })
  }
  let current
  const mediaEnv = { ...env(fake), fetch: async () => ({ ok: true, headers: { get: () => null }, arrayBuffer: async () => current }) }
  const handle = wecom.connect(FIELDS, mediaEnv, { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  for (const png of pngs) {
    current = png.encrypted
    fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: `req-${png.id}` }, body: { msgid: png.id, msgtype: 'image', chattype: 'single', from: { userid: 'u1' }, image: { url: `https://wwcdn.weixin.qq.com/${png.id}`, aeskey: key.toString('base64') } } })
    const arrived = await until(() => messages.find(msg => msg.messageId === png.id))
    assert.ok(arrived, `${png.id} arrived`)
    assert.equal(arrived.images.length, 1, `${png.id} kept its image`)
    assert.equal(arrived.images[0].mediaType, 'image/png', `${png.id} declared as PNG`)
    assert.equal(arrived.images[0].data, png.plain.toString('base64'), `${png.id} decrypted intact`)
  }
})

test('a JPEG keeps image/jpeg, and unrecognized/BMP bytes degrade to files instead of faking an image MIME type', async (t) => {
  const { createCipheriv, randomBytes } = await import('node:crypto')
  const key = randomBytes(32)
  const fake = await fakeWecom()
  const messages = []
  const encrypt = (plain) => {
    const pad = 32 - (plain.length % 32)
    const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16))
    cipher.setAutoPadding(false)
    return Buffer.concat([cipher.update(Buffer.concat([plain, Buffer.alloc(pad, pad)])), cipher.final()])
  }
  const jpeg = encrypt(Buffer.concat([Buffer.from('ffd8ff', 'hex'), randomBytes(40)]))
  const oddPlain = Buffer.from('not an image at all, but named webp', 'utf8')
  const odd = encrypt(oddPlain)
  let current = jpeg
  const mediaEnv = {
    ...env(fake),
    fetch: async () => ({
      ok: true,
      headers: { get: name => (name.toLowerCase() === 'content-disposition' && current === odd ? 'attachment; filename="picture.webp"' : null) },
      arrayBuffer: async () => current,
    }),
  }
  const handle = wecom.connect(FIELDS, mediaEnv, { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-j' }, body: { msgid: 'm-jpeg', msgtype: 'image', chattype: 'single', from: { userid: 'u1' }, image: { url: 'https://wwcdn.weixin.qq.com/j', aeskey: key.toString('base64') } } })
  const jpg = await until(() => messages.find(msg => msg.messageId === 'm-jpeg'))
  assert.equal(jpg.images[0].mediaType, 'image/jpeg')
  current = odd
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-o' }, body: { msgid: 'm-odd', msgtype: 'image', chattype: 'single', from: { userid: 'u1' }, image: { url: 'https://wwcdn.weixin.qq.com/o', aeskey: key.toString('base64') } } })
  const unknown = await until(() => messages.find(msg => msg.messageId === 'm-odd'))
  assert.equal(unknown.images.length, 0, 'unrecognized bytes never enter images')
  assert.equal(unknown.files.length, 1, 'unrecognized bytes degrade cleanly to files')
  assert.equal(unknown.files[0].name, 'picture.webp')
  assert.deepEqual(Buffer.from(unknown.files[0].data), oddPlain)
})

// The cap has to bite before the body is in memory, or it guards nothing. A body
// that reports how much was pulled proves the transfer stops early, and that a
// declared length settles it before any chunk is read at all.
test('an oversized file stops downloading early instead of buffering first', async (t) => {
  // Only the key is used: the body is never decrypted, because it is refused first.
  const { randomBytes } = await import('node:crypto')
  const key = randomBytes(32)
  const fake = await fakeWecom()
  const messages = []
  const warnings = []

  // 4 MB chunks: the 100 MB cap must be crossed after ~26 of them, not all 200.
  const CHUNK = 4 * 1024 * 1024
  const TOTAL = 200 * CHUNK
  let pulled = 0
  let cancelled = false
  const streamedBody = () => ({
    getReader: () => ({
      read: async () => {
        if (pulled >= TOTAL) return { done: true, value: undefined }
        pulled += CHUNK
        return { done: false, value: new Uint8Array(CHUNK) }
      },
      cancel: async () => { cancelled = true },
    }),
  })

  const mediaEnv = {
    ...env(fake),
    log: { warn: (...args) => warnings.push(args.join(' ')) },
    fetch: async () => ({ ok: true, headers: { get: (h) => (h.toLowerCase() === 'content-length' ? null : null) }, body: streamedBody(), arrayBuffer: async () => { throw new Error('the whole body must not be read') } }),
  }
  const handle = wecom.connect(FIELDS, mediaEnv, { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-big' }, body: { msgid: 'm-big', msgtype: 'file', chattype: 'single', from: { userid: 'u1' }, file: { url: 'https://wwcdn.weixin.qq.com/big', aeskey: key.toString('base64') } } })
  const delivered = await until(() => messages.find(msg => msg.messageId === 'm-big'))
  assert.ok(delivered, 'the frame still reached onMessage')
  assert.equal(delivered.files.length, 0, 'the oversized file was not attached')
  assert.ok(pulled <= 27 * CHUNK, `stopped near the cap, pulled ${pulled / CHUNK} of ${TOTAL / CHUNK} chunks`)
  assert.ok(cancelled, 'the transfer was cancelled rather than drained')
  assert.ok(warnings.some(w => w.includes('over the')), 'the skip was logged')

  // A declared length larger than the cap decides it before the first read.
  pulled = 0
  mediaEnv.fetch = async () => ({
    ok: true,
    headers: { get: (h) => (h.toLowerCase() === 'content-length' ? String(TOTAL) : null) },
    body: streamedBody(),
    arrayBuffer: async () => { throw new Error('the whole body must not be read') },
  })
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-huge' }, body: { msgid: 'm-huge', msgtype: 'video', chattype: 'single', from: { userid: 'u1' }, video: { url: 'https://wwcdn.weixin.qq.com/huge', aeskey: key.toString('base64') } } })
  const huge = await until(() => messages.find(msg => msg.messageId === 'm-huge'))
  assert.equal(huge.files.length, 0)
  assert.equal(pulled, 0, 'content-length settled it without reading a byte')
})

test('a body with no stream is still capped after it is read whole', async (t) => {
  const { createCipheriv, randomBytes } = await import('node:crypto')
  const key = randomBytes(32)
  const fake = await fakeWecom()
  const messages = []
  const over = Buffer.alloc(101 * 1024 * 1024)
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16))
  cipher.setAutoPadding(false)
  const padded = Buffer.alloc(over.length + (32 - (over.length % 32)), 32)
  const encrypted = Buffer.concat([cipher.update(padded), cipher.final()])
  const mediaEnv = { ...env(fake), fetch: async () => ({ ok: true, headers: { get: () => null }, arrayBuffer: async () => encrypted }) }
  const handle = wecom.connect(FIELDS, mediaEnv, { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-nostream' }, body: { msgid: 'm-nostream', msgtype: 'file', chattype: 'single', from: { userid: 'u1' }, file: { url: 'https://wwcdn.weixin.qq.com/ns', aeskey: key.toString('base64') } } })
  const delivered = await until(() => messages.find(msg => msg.messageId === 'm-nostream'))
  assert.equal(delivered.files.length, 0, 'the no-stream fallback still refused it')
})

// A mixed message carries its words as items, and they are the instruction: a
// picture without its caption loses the request, and a text-only one would arrive
// empty and be dropped entirely.
test('a mixed message keeps its text items along with its images', async (t) => {
  const { createCipheriv, randomBytes } = await import('node:crypto')
  const key = randomBytes(32)
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), randomBytes(20)])
  const pad = 32 - (png.length % 32)
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16))
  cipher.setAutoPadding(false)
  const encrypted = Buffer.concat([cipher.update(Buffer.concat([png, Buffer.alloc(pad, pad)])), cipher.final()])
  const fake = await fakeWecom()
  const messages = []
  const mediaEnv = { ...env(fake), fetch: async () => ({ ok: true, headers: { get: () => null }, arrayBuffer: async () => encrypted }) }
  const handle = wecom.connect(FIELDS, mediaEnv, { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])

  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-mix' }, body: { msgid: 'm-mix', msgtype: 'mixed', chattype: 'single', from: { userid: 'u1' }, mixed: { msg_item: [{ msgtype: 'text', text: { content: 'Summarize this chart' } }, { msgtype: 'image', image: { url: 'https://wwcdn.weixin.qq.com/i', aeskey: key.toString('base64') } }, { msgtype: 'text', text: { content: 'in two lines' } }] } } })
  const delivered = await until(() => messages.find(msg => msg.messageId === 'm-mix'))
  assert.equal(delivered.text, 'Summarize this chart\nin two lines')
  assert.equal(delivered.images.length, 1)

  // A mixed message of text alone must still arrive rather than be dropped.
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-mixtext' }, body: { msgid: 'm-mixtext', msgtype: 'mixed', chattype: 'single', from: { userid: 'u1' }, mixed: { msg_item: [{ msgtype: 'text', text: { content: 'just words' } }] } } })
  const textOnly = await until(() => messages.find(msg => msg.messageId === 'm-mixtext'))
  assert.equal(textOnly.text, 'just words')
  assert.equal(textOnly.images.length, 0)
})

// A declared oversized length must stop the transfer, not leave it downloading.
test('a declared oversized length cancels the response body', async (t) => {
  const { randomBytes } = await import('node:crypto')
  const key = randomBytes(32)
  const fake = await fakeWecom()
  const messages = []
  let cancelled = false
  const mediaEnv = {
    ...env(fake),
    fetch: async () => ({
      ok: true,
      headers: { get: (h) => (h.toLowerCase() === 'content-length' ? String(400 * 1024 * 1024) : null) },
      body: { cancel: async () => { cancelled = true }, getReader: () => ({ read: async () => ({ done: true }), cancel: async () => {} }) },
    }),
  }
  const handle = wecom.connect(FIELDS, mediaEnv, { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-cxl' }, body: { msgid: 'm-cxl', msgtype: 'file', chattype: 'single', from: { userid: 'u1' }, file: { url: 'https://wwcdn.weixin.qq.com/cxl', aeskey: key.toString('base64') } } })
  const delivered = await until(() => messages.find(msg => msg.messageId === 'm-cxl'))
  assert.equal(delivered.files.length, 0)
  assert.ok(cancelled, 'the rejected transfer was cancelled rather than left open')
})

test('loading wecom does not load ws at import time', async () => {
  const script = `
    import { registerHooks } from 'node:module'
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === 'ws') throw new Error('ws loaded at import time')
      return next(specifier, context)
    } })
    await import(${JSON.stringify(new URL('../src/host/im/platforms/wecom.js', import.meta.url).href)})
  `
  await execFileP(process.execPath, ['--input-type=module', '-e', script])
})

test('stop before opening prevents creating a socket', async (t) => {
  const fake = await fakeWecom()
  t.after(() => fake.close())
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  handle.stop()
  await new Promise(done => setTimeout(done, 80))
  assert.equal(fake.upgrades.length, 0)
})

// A reply on a dead socket used to resolve with nothing sent: sendFrame silently
// dropped it and the core believed it delivered. The core only retries a send
// that rejects, so a disconnected socket must fail the send at once — and with a
// retryable error, since the reconnect already underway is expected to heal it.
test('a send on a disconnected socket rejects at once and is retryable', async (t) => {
  const fake = await fakeWecom()
  const messages = []
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-d1' }, body: { msgid: 'm-d1', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hi' } } })
  await until(() => messages.length === 1)
  await until(() => statuses.some(status => status.state === 'ready'))
  ws.close()
  await until(() => statuses.some(status => status.state === 'connecting' && statuses.indexOf(status) > statuses.findIndex(each => each.state === 'ready')))
  // The gateway is gone for good, so nothing sent can arrive — zero frames ever
  // landing is exactly what rejecting instead of resolving has to mean.
  await fake.close()
  for (const chat of [{ key: 'u1', kind: 'direct' }, { key: 'u9', kind: 'direct' }]) {
    const sent = handle.send(chat, { text: 'lost?' })
    await assert.rejects(sent, /not connected/)
    const error = await sent.catch(reason => reason)
    assert.notEqual(error.permanent, true, 'a disconnect is transient and stays retryable')
    assert.notEqual(error.stopped, true)
  }
})

// An active aibot_send_msg waiting on its acknowledgement must not stall the full
// 15s when the socket it went out on closes: the answer can never arrive, so the
// send rejects the moment the close lands and the core can retry it at once.
test('an in-flight aibot_send_msg rejects when the socket closes instead of stalling', async (t) => {
  const packets = []
  const wss = await fakeWsServer({
    checkUpgrade: () => undefined,
    onSocket(ws) {
      ws.on('message', (raw) => {
        const packet = JSON.parse(raw)
        packets.push(packet)
        if (packet.cmd === 'aibot_subscribe') ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok' }))
        // aibot_send_msg is never answered: the close must end the wait, not the timer.
      })
    },
  })
  const quiet = {
    url: wss.url,
    close: () => wss.close(),
  }
  const statuses = []
  const handle = wecom.connect(FIELDS, env(quiet), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); wss.close() })
  await until(() => statuses.some(status => status.state === 'ready'))
  const ws = await until(() => wss.sockets[0])
  const began = Date.now()
  const sent = handle.send({ key: 'u1', kind: 'direct' }, { text: 'hello' })
  await until(() => packets.some(packet => packet.cmd === 'aibot_send_msg'))
  ws.close()
  await assert.rejects(sent, /socket closed/)
  const error = await sent.catch(reason => reason)
  assert.notEqual(error.permanent, true, 'the retry must be allowed')
  assert.ok(Date.now() - began < 5_000, 'the send rejected at the close, not after the 15s answer wait')
})

// A callback without a req_id carries nothing a passive reply could use: storing
// the empty string would send later answers into a dead aibot_respond_msg instead
// of the active aibot_send_msg they must take.
test('an empty callback req_id is ignored and the answer goes out through aibot_send_msg', async (t) => {
  const fake = await fakeWecom()
  const messages = []
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: '' }, body: { msgid: 'm-e1', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hi' } } })
  await until(() => messages.length === 1)
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer' })
  const active = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_send_msg'))
  assert.ok(active, 'the answer fell back to an active send')
  assert.equal(active.body.markdown.content, 'answer')
  // The gateway addresses every conversation through `chatid` — a direct chat
  // takes the user's id there, and a userid-only frame is refused.
  assert.equal(active.body.chatid, 'u1')
  assert.equal(active.body.userid, undefined)
  assert.equal(fake.packets.some(packet => packet.cmd === 'aibot_respond_msg'), false)
})

// A callback req_id belongs to the socket session that issued it: after a
// reconnect the gateway no longer knows it, so sending through it is silently
// refused. The ids are dropped with the session and the answer takes aibot_send_msg.
test('a reconnect drops the callback req_id and the answer goes out through aibot_send_msg', async (t) => {
  const fake = await fakeWecom()
  const messages = []
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-r1' }, body: { msgid: 'm-r1', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hi' } } })
  await until(() => messages.length === 1)
  ws.close()
  const next = await until(() => fake.sockets[1])
  assert.ok(next !== undefined, 'the adapter reconnected')
  // The send must wait for the second subscription to land: an open but
  // unsubscribed socket routes nothing, so the adapter holds sends back until
  // then — a second ready status is exactly that moment.
  await until(() => statuses.filter(status => status.state === 'ready').length >= 2)
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer' })
  const active = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_send_msg'))
  assert.ok(active, 'the answer fell back to an active send after the reconnect')
  assert.equal(active.body.chatid, 'u1')
  assert.equal(active.body.userid, undefined)
  assert.equal(fake.packets.some(packet => packet.cmd === 'aibot_respond_msg'), false, 'the dead req_id was never reused')
})

// The passive reply window is short-lived; outside it aibot_respond_msg goes
// nowhere. An answer sent after the window must fall back to aibot_send_msg
// rather than trust a req_id the gateway has long forgotten.
test('the answer falls back to aibot_send_msg once the passive reply window has passed', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const fake = await fakeWecom()
  const messages = []
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-t1' }, body: { msgid: 'm-t1', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hi' } } })
  await until(() => messages.length === 1)
  t.mock.timers.setTime(1_000_000 + 6 * 60_000)
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer' })
  const active = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_send_msg'))
  assert.ok(active, 'the expired req_id fell back to an active send')
  assert.equal(active.body.chatid, 'u1')
  assert.equal(active.body.userid, undefined)
  assert.equal(fake.packets.some(packet => packet.cmd === 'aibot_respond_msg'), false)
})

// The window ends early locally: a reply handed to the gateway at the very edge
// of five minutes would expire in transit, so the last thirty seconds already
// fall back to the active send.
test('the answer falls back to aibot_send_msg inside the edge margin of the window', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const fake = await fakeWecom()
  const messages = []
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-m1' }, body: { msgid: 'm-m1', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hi' } } })
  await until(() => messages.length === 1)
  t.mock.timers.setTime(1_000_000 + 4 * 60_000 + 45_000)
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer' })
  const active = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_send_msg'))
  assert.ok(active, 'the margin-expired req_id fell back to an active send')
  assert.equal(active.body.chatid, 'u1')
  assert.equal(fake.packets.some(packet => packet.cmd === 'aibot_respond_msg'), false)
})

// A clock that jumps backwards would make a dead req_id look fresh forever:
// the entry is distrusted and the answer takes the active path.
test('a req_id whose timestamp lies in the future is distrusted after a clock rollback', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const fake = await fakeWecom()
  const messages = []
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-c1' }, body: { msgid: 'm-c1', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hi' } } })
  await until(() => messages.length === 1)
  t.mock.timers.setTime(500_000)
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer' })
  const active = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_send_msg'))
  assert.ok(active, 'the rolled-back req_id fell back to an active send')
  assert.equal(active.body.chatid, 'u1')
  assert.equal(fake.packets.some(packet => packet.cmd === 'aibot_respond_msg'), false)
})

// Before the window passes the passive reply is still the right path: the
// callback req_id answers with aibot_respond_msg and no active send is opened.
test('inside the passive reply window the answer still rides the callback req_id', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const fake = await fakeWecom()
  const messages = []
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-w1' }, body: { msgid: 'm-w1', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hi' } } })
  await until(() => messages.length === 1)
  t.mock.timers.setTime(1_000_000 + 4 * 60_000)
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer' })
  await until(() => fake.packets.some(packet => packet.cmd === 'aibot_respond_msg'))
  assert.equal(fake.packets.some(packet => packet.cmd === 'aibot_send_msg'), false)
})

// A long answer goes out as several chunks. When one of them fails, the core
// retries the very same message object: the chunks already delivered must not be
// sent again, or the chat reads them twice.
test('a retried multi-chunk send resumes at the chunk that failed', async (t) => {
  const packets = []
  let dropNextSend = false
  const wss = await fakeWsServer({
    checkUpgrade: () => undefined,
    onSocket(ws) {
      ws.on('message', (raw) => {
        const packet = JSON.parse(raw)
        packets.push(packet)
        if (packet.cmd === 'aibot_subscribe') ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok' }))
        if (packet.cmd === 'aibot_send_msg') {
          if (typeof packet.body?.chatid !== 'string' || packet.body.chatid === '') {
            ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 40058, errmsg: 'invalid chatid' }))
            return
          }
          if (dropNextSend && packet.body?.markdown?.content?.startsWith('part1')) {
            dropNextSend = false
            // A transient refusal the core would retry: this chunk never leaves,
            // but the chunks before it are already delivered.
            ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: -1, errmsg: 'system busy' }))
            return
          }
          ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok', body: { msgid: 'w1' } }))
        }
      })
    },
  })
  const quiet = { url: wss.url, close: () => wss.close() }
  const statuses = []
  const handle = wecom.connect(FIELDS, env(quiet), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); wss.close() })
  await until(() => statuses.some(status => status.state === 'ready'))
  const long = Array.from({ length: 3 }, (_, index) => `part${index} ${'x'.repeat(3990)}`).join('\n\n')
  const expected = chunkMarkdown(long, 4000)
  assert.equal(expected.length, 3, 'the answer goes out as three chunks')
  const chunksOf = () => packets.filter(packet => packet.cmd === 'aibot_send_msg').map(packet => packet.body.markdown.content)
  // The middle chunk is refused: the send fails, and the retry must repeat only
  // that chunk and the one after it — the first is already delivered.
  dropNextSend = true
  const message = { text: long }
  const first = handle.send({ key: 'u1', kind: 'direct' }, message)
  await assert.rejects(first)
  assert.equal(chunksOf().length, 2, 'the send stalled on the second chunk')
  const second = handle.send({ key: 'u1', kind: 'direct' }, message)
  await assert.doesNotReject(second)
  const chunks = chunksOf()
  assert.equal(chunks.length, 4, 'only the undelivered chunks went out again')
  assert.equal(chunks.filter(chunk => chunk === expected[0]).length, 1, 'the delivered first chunk was never repeated')
  assert.equal(chunks.filter(chunk => chunk === expected[1]).length, 2, 'the refused middle chunk went out once per attempt')
  assert.equal(chunks.filter(chunk => chunk === expected[2]).length, 1)
  assert.ok(packets.filter(packet => packet.cmd === 'aibot_send_msg').every(packet => packet.body.chatid === 'u1'), 'every chunk carried the chatid')
  assert.ok(packets.filter(packet => packet.cmd === 'aibot_send_msg').every(packet => packet.body.userid === undefined), 'no chunk carried a userid')
})

// A busy or rate-limited gateway heals on its own: those receipts must stay
// retryable for the core, while a refusal that names the message or the
// configuration is permanent. Either way the connection itself is fine — a
// refused send is a failed job, not a broken connection.
test('a busy or rate-limited refusal is retryable, other errcodes are permanent, and neither errors the connection', async (t) => {
  const packets = []
  let nextRefusal
  const wss = await fakeWsServer({
    checkUpgrade: () => undefined,
    onSocket(ws) {
      ws.on('message', (raw) => {
        const packet = JSON.parse(raw)
        packets.push(packet)
        if (packet.cmd === 'aibot_subscribe') ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok' }))
        if (packet.cmd === 'aibot_send_msg') {
          const refusal = nextRefusal
          nextRefusal = undefined
          if (refusal !== undefined) {
            ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: refusal.errcode, errmsg: refusal.errmsg }))
            return
          }
          ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok', body: { msgid: 'w1' } }))
        }
      })
    },
  })
  const quiet = { url: wss.url, close: () => wss.close() }
  const statuses = []
  const handle = wecom.connect(FIELDS, env(quiet), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); wss.close() })
  await until(() => statuses.some(status => status.state === 'ready'))

  for (const errcode of [-1, 45009, 45011]) {
    nextRefusal = { errcode, errmsg: `refusal ${errcode}` }
    const sent = handle.send({ key: 'u1', kind: 'direct' }, { text: `transient ${errcode}` })
    await assert.rejects(sent, new RegExp(`refusal ${errcode}`))
    const error = await sent.catch(reason => reason)
    assert.notEqual(error.permanent, true, `errcode ${errcode} stays retryable`)
  }
  for (const errcode of [40014, 48002, 99999]) {
    nextRefusal = { errcode, errmsg: `refusal ${errcode}` }
    const sent = handle.send({ key: 'u1', kind: 'direct' }, { text: `permanent ${errcode}` })
    await assert.rejects(sent, new RegExp(`refusal ${errcode}`))
    const error = await sent.catch(reason => reason)
    assert.equal(error.permanent, true, `errcode ${errcode} is permanent`)
  }
  // None of the refusals put the connection into error: the status never left
  // ready, and the next send goes out and is acknowledged as usual.
  assert.equal(statuses.some(status => status.state === 'error'), false)
  await assert.doesNotReject(handle.send({ key: 'u1', kind: 'direct' }, { text: 'healthy' }))
  assert.equal(statuses.at(-1).state, 'ready')
})

// Between the socket opening and the subscription landing the gateway routes
// nothing: a send attempted in that window must fail fast as retryable instead
// of being refused by the gateway — and a later retry goes through once the
// subscription is acknowledged.
test('a send before the subscription lands fails fast as retryable and succeeds after it', async (t) => {
  const packets = []
  const wss = await fakeWsServer({
    checkUpgrade: () => undefined,
    onSocket(ws) {
      ws.on('message', (raw) => {
        const packet = JSON.parse(raw)
        packets.push(packet)
        if (packet.cmd === 'aibot_subscribe') {
          // The receipt is deliberately delayed: the send below races ahead of it.
          setTimeout(() => ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok' })), 200)
        }
        if (packet.cmd === 'aibot_send_msg') ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok', body: { msgid: 'w1' } }))
      })
    },
  })
  const quiet = { url: wss.url, close: () => wss.close() }
  const statuses = []
  const handle = wecom.connect(FIELDS, env(quiet), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); wss.close() })
  await until(() => packets.some(packet => packet.cmd === 'aibot_subscribe'))
  const early = handle.send({ key: 'u1', kind: 'direct' }, { text: 'too early' })
  await assert.rejects(early, /not connected/)
  const error = await early.catch(reason => reason)
  assert.notEqual(error.permanent, true)
  assert.notEqual(error.stopped, true)
  assert.notEqual(error.unknown, true)
  assert.equal(packets.some(packet => packet.cmd === 'aibot_send_msg'), false, 'nothing reached the wire before the subscription')
  await until(() => statuses.some(status => status.state === 'ready'))
  await assert.doesNotReject(handle.send({ key: 'u1', kind: 'direct' }, { text: 'now' }))
})

// When the connection stops after a send frame has already been written to the
// live socket, the gateway may already have processed it before close arrives:
// it must reject with unknown (and not stopped) so the core does not replay a
// duplicate message or card on the replacement runner.
test('an in-flight send already written before stop rejects as unknown, not retryable or stopped', async (t) => {
  const packets = []
  const wss = await fakeWsServer({
    checkUpgrade: () => undefined,
    onSocket(ws) {
      ws.on('message', (raw) => {
        const packet = JSON.parse(raw)
        packets.push(packet)
        if (packet.cmd === 'aibot_subscribe') ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok' }))
        // aibot_send_msg is never answered: the stop must end the wait.
      })
    },
  })
  const quiet = { url: wss.url, close: () => wss.close() }
  const statuses = []
  const handle = wecom.connect(FIELDS, env(quiet), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); wss.close() })
  await until(() => statuses.some(status => status.state === 'ready'))
  const sent = handle.send({ key: 'u1', kind: 'direct' }, { text: 'in flight' })
  await until(() => packets.some(packet => packet.cmd === 'aibot_send_msg'))
  handle.stop()
  await assert.rejects(sent, /stopped/)
  const error = await sent.catch(reason => reason)
  assert.notEqual(error.stopped, true)
  assert.notEqual(error.permanent, true)
  assert.equal(error.unknown, true, 'a transmitted frame interrupted by stop is unknown so replay cannot duplicate it')
})

// Once stopped, a send must not touch the wire at all, and its rejection carries
// the stopped marker so the core drops it instead of retrying a dead connection.
test('a send after stop rejects as stopped', async (t) => {
  const fake = await fakeWecom()
  t.after(() => fake.close())
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  await until(() => fake.sockets[0])
  await until(() => fake.packets.some(packet => packet.cmd === 'aibot_subscribe'))
  handle.stop()
  const sent = handle.send({ key: 'u1', kind: 'direct' }, { text: 'late' })
  await assert.rejects(sent)
  const error = await sent.catch(reason => reason)
  assert.equal(error.stopped, true)
  assert.equal(fake.packets.some(packet => packet.cmd === 'aibot_send_msg' || packet.cmd === 'aibot_respond_msg'), false)
})

// If a socket opens and sends aibot_subscribe but never gets a matching receipt,
// unrelated errcode:0 frames must not mark the connection ready, and the socket
// must time out and reconnect so the bot can subscribe cleanly on the next try.
test('a missing subscribe receipt times out, reconnects, and never marks ready on unrelated errcode:0 frames', async (t) => {
  let connectionCount = 0
  let firstClosed = false
  const wss = await fakeWsServer({
    checkUpgrade: () => undefined,
    onSocket(ws) {
      const idx = ++connectionCount
      ws.on('close', () => { if (idx === 1) firstClosed = true })
      ws.on('message', (raw) => {
        const packet = JSON.parse(raw)
        if (packet.cmd === 'aibot_subscribe') {
          if (idx === 1) {
            // Send an unrelated errcode:0 frame (e.g. stray pong) without answering subscribe.
            ws.send(JSON.stringify({ headers: { req_id: 'stray-pong' }, errcode: 0, errmsg: 'ok' }))
            return
          }
          ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok' }))
          return
        }
        if (packet.cmd === 'aibot_send_msg') {
          ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, body: { msgid: 'm-sub-ok' } }))
        }
      })
    },
  })
  // Node HTTP upgrade sockets have allowHalfOpen enabled; apply passive TCP EOF
  // half-close so server-side close fires when the client terminates the socket.
  wss.server.on('upgrade', (_req, socket) => socket.on('end', () => socket.end()))
  const statuses = []
  const baseEnv = env({ url: wss.url, close: () => wss.close() })
  const handle = wecom.connect(
    FIELDS,
    { ...baseEnv, config: { ...baseEnv.config, subscribeTimeoutMs: 80 } },
    { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) },
  )
  t.after(() => { handle.stop(); wss.close() })
  await until(() => firstClosed, 2000)
  assert.equal(statuses.some(status => status.state === 'ready'), false, 'must not mark ready before subscribe receipt')
  await until(() => connectionCount >= 2 && statuses.some(status => status.state === 'ready'), 5000)
  const res = await handle.send({ key: 'u1', kind: 'direct' }, { text: 'after reconnect' })
  assert.equal(res.messageId, 'm-sub-ok')
})

// A raw TCP server that accepts the connection and reads the HTTP Upgrade
// request but never sends 101 Switching Protocols: the handshake+subscribe
// deadline must fire BEFORE open, terminate the CONNECTING socket without
// crashing with an unhandled ws 'error', and reconnect cleanly.
test('a hung WebSocket Upgrade handshake times out before open, terminates cleanly, and reconnects', async (t) => {
  const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
  const encodeTextFrame = (text) => {
    const payload = Buffer.from(text, 'utf8')
    const head = payload.length < 126 ? Buffer.from([0x81, payload.length]) : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 0xff])
    return Buffer.concat([head, payload])
  }
  const sockets = []
  let attempts = 0
  let firstSawUpgrade = false
  let firstClosed = false
  const server = createTcpServer((socket) => {
    sockets.push(socket)
    const idx = ++attempts
    let rawReq = ''
    let upgraded = false
    let frameBuf = Buffer.alloc(0)
    socket.on('end', () => {
      if (idx === 1) firstClosed = true
      socket.end()
    })
    socket.on('close', () => { if (idx === 1) firstClosed = true })
    socket.on('error', () => {})
    socket.on('data', (chunk) => {
      if (!upgraded) {
        rawReq += chunk.toString('latin1')
        if (!rawReq.includes('\r\n\r\n')) return
        if (idx === 1) {
          // Accept TCP + HTTP Upgrade request and deliberately never respond.
          firstSawUpgrade = rawReq.includes('Upgrade: websocket')
          return
        }
        const keyMatch = /Sec-WebSocket-Key:\s*([^\r\n]+)/i.exec(rawReq)
        const accept = createHash('sha1').update((keyMatch?.[1]?.trim() ?? '') + GUID).digest('base64')
        upgraded = true
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
        return
      }
      frameBuf = Buffer.concat([frameBuf, chunk])
      while (frameBuf.length >= 2) {
        const masked = (frameBuf[1] & 0x80) !== 0
        let len = frameBuf[1] & 0x7f
        let at = 2
        if (len === 126) { if (frameBuf.length < 4) break; len = frameBuf.readUInt16BE(2); at = 4 }
        const maskAt = at
        if (masked) at += 4
        if (frameBuf.length < at + len) break
        const payload = Buffer.from(frameBuf.subarray(at, at + len))
        if (masked) {
          const mask = frameBuf.subarray(maskAt, maskAt + 4)
          for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4]
        }
        frameBuf = frameBuf.subarray(at + len)
        const packet = JSON.parse(payload.toString('utf8'))
        if (packet.cmd === 'aibot_subscribe') {
          socket.write(encodeTextFrame(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok' })))
        }
      }
    })
  })
  t.after(() => {
    for (const sock of sockets) { try { sock.destroy() } catch { /* down */ } }
    server.close()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const wsUrl = `ws://127.0.0.1:${server.address().port}`
  const statuses = []
  const handle = wecom.connect(
    FIELDS,
    {
      fetch: globalThis.fetch,
      config: { gateway: wsUrl, subscribeTimeoutMs: 120 },
      runtime: { get: () => ({}), set: () => {} },
      log: { warn() {} },
    },
    { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) },
  )
  t.after(() => handle.stop())

  assert.equal(await until(() => firstSawUpgrade, 80), true, 'first connection sent Upgrade request')
  assert.equal(await until(() => firstClosed, 80), true, 'handshake deadline terminated the hung CONNECTING socket')
  assert.equal(await until(() => attempts >= 2 && statuses.some(status => status.state === 'ready'), 120), true, 'reconnect completed upgrade + subscribe and reached ready')
})

test('a passive aibot_respond_msg rate-limit (45009) rejects retryably instead of reporting send success', async (t) => {
  let passiveAttempt = 0
  const fake = await fakeWecom({
    respondReply: () => {
      passiveAttempt += 1
      if (passiveAttempt === 1) return { errcode: 45009, errmsg: 'api freq out of limit' }
      if (passiveAttempt === 2) return { errcode: 0, errmsg: 'ok' }
      return { errcode: 40058, errmsg: 'invalid passive reply' }
    },
  })
  const messages = []
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-rate' }, body: { msgid: 'm-rate', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hi' } } })
  await until(() => messages.length === 1)

  // First passive reply gets 45009 rate limit: must reject as retryable (NOT resolve as success).
  await assert.rejects(
    () => handle.send({ key: 'u1', kind: 'direct' }, { text: 'rate limited reply' }),
    error => /api freq out of limit/.test(error.message) && error.permanent !== true && error.stopped !== true,
  )
  // Retry succeeds on errcode 0.
  await assert.doesNotReject(() => handle.send({ key: 'u1', kind: 'direct' }, { text: 'rate limited reply' }))
  // Non-transient passive refusal retires req-rate and falls back once to aibot_send_msg.
  const fallback = await handle.send({ key: 'u1', kind: 'direct' }, { text: 'bad passive' })
  assert.equal(fallback.messageId, 'w1')
  assert.equal(fake.packets.filter(p => p.cmd === 'aibot_send_msg').length, 1)
  // Subsequent send uses aibot_send_msg directly instead of retrying retired req-rate.
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'after retire' })
  assert.equal(fake.packets.filter(p => p.cmd === 'aibot_respond_msg').length, 3, 'retired req_id is never reused')
  assert.equal(fake.packets.filter(p => p.cmd === 'aibot_send_msg').length, 2)
})

test('a timed-out passive req_id is retired and serialized so late acks never settle later sends', async (t) => {
  const sentPackets = []
  let activeAttempts = 0
  const wss = await fakeWsServer({
    checkUpgrade: () => undefined,
    onSocket(ws) {
      ws.on('message', (raw) => {
        const packet = JSON.parse(raw)
        sentPackets.push(packet)
        if (packet.cmd === 'aibot_subscribe') {
          ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok' }))
          return
        }
        if (packet.cmd === 'aibot_respond_msg') {
          // Deliberately withhold ack so passive reply #1 times out.
          return
        }
        if (packet.cmd === 'aibot_send_msg') {
          activeAttempts += 1
          if (activeAttempts === 1) {
            // Replay #1's late success ack on the poisoned passive req_id right
            // before sending #2's 45009 rate limit on its own fresh req_id.
            ws.send(JSON.stringify({ headers: { req_id: 'req-poison' }, errcode: 0, errmsg: 'ok' }))
            ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 45009, errmsg: 'api freq out of limit' }))
            return
          }
          if (activeAttempts === 2) {
            ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, body: { msgid: 'm-active-ok' } }))
            return
          }
          // Concurrent fallback test: late success ack for req-serial followed by 45009 for the fallback send.
          ws.send(JSON.stringify({ headers: { req_id: 'req-serial' }, errcode: 0, errmsg: 'ok' }))
          ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 45009, errmsg: 'api freq out of limit' }))
        }
      })
    },
  })
  const messages = []
  const statuses = []
  const baseEnv = env({ url: wss.url, close: () => wss.close() })
  const handle = wecom.connect(
    FIELDS,
    { ...baseEnv, config: { ...baseEnv.config, sendTimeoutMs: 60 } },
    { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: status => statuses.push(status) },
  )
  t.after(() => { handle.stop(); wss.close() })
  const ws = await until(() => wss.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))

  // 1. Sequential case: passive reply #1 times out -> req-poison is retired ->
  // reply #2 falls back to active aibot_send_msg with a fresh req_id and honors
  // its own 45009 instead of being falsely settled by #1's late success ack.
  ws.send(JSON.stringify({ cmd: 'aibot_msg_callback', headers: { req_id: 'req-poison' }, body: { msgid: 'm-p1', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hi' } } }))
  await until(() => messages.length === 1)

  await assert.rejects(
    () => handle.send({ key: 'u1', kind: 'direct' }, { text: 'passive #1' }),
    error => /did not answer/.test(error.message) && error.unknown === true,
  )

  await assert.rejects(
    () => handle.send({ key: 'u1', kind: 'direct' }, { text: 'reply #2' }),
    error => /api freq out of limit/.test(error.message) && error.permanent !== true && error.stopped !== true,
  )
  const passiveOnPoison = sentPackets.filter(p => p.cmd === 'aibot_respond_msg' && p.headers?.req_id === 'req-poison')
  assert.equal(passiveOnPoison.length, 1, 'timed-out req_id must never be reused by reply #2')
  const firstActive = sentPackets.find(p => p.cmd === 'aibot_send_msg')
  assert.ok(firstActive !== undefined, 'reply #2 fell back to active aibot_send_msg')
  assert.equal(firstActive.body.chatid, 'u1')
  assert.notEqual(firstActive.headers.req_id, 'req-poison')

  // Even if the poisoned req_id arrives again in the same socket session, it stays retired.
  ws.send(JSON.stringify({ cmd: 'aibot_msg_callback', headers: { req_id: 'req-poison' }, body: { msgid: 'm-p2', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'again' } } }))
  await until(() => messages.length === 2)
  const res3 = await handle.send({ key: 'u1', kind: 'direct' }, { text: 'reply #3' })
  assert.equal(res3.messageId, 'm-active-ok')
  assert.equal(sentPackets.filter(p => p.cmd === 'aibot_respond_msg' && p.headers?.req_id === 'req-poison').length, 1, 'retired req_id stays blacklisted')

  // 2. Concurrent case: two passive sends on the same req_id serialize so only
  // one frame goes out on req-serial; when #1 times out, #2 sees req-serial
  // retired and falls back cleanly to aibot_send_msg instead of sharing req-serial.
  ws.send(JSON.stringify({ cmd: 'aibot_msg_callback', headers: { req_id: 'req-serial' }, body: { msgid: 'm-s1', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'concurrent' } } }))
  await until(() => messages.length === 3)

  const sendA = handle.send({ key: 'u1', kind: 'direct' }, { text: 'concurrent #1' })
  const sendB = handle.send({ key: 'u1', kind: 'direct' }, { text: 'concurrent #2' })
  await until(() => sentPackets.some(p => p.cmd === 'aibot_respond_msg' && p.headers?.req_id === 'req-serial'))
  assert.equal(
    sentPackets.filter(p => p.cmd === 'aibot_respond_msg' && p.headers?.req_id === 'req-serial').length,
    1,
    'second passive send waits while first is in flight on the same req_id',
  )
  await assert.rejects(sendA, error => /did not answer/.test(error.message) && error.unknown === true)
  await assert.rejects(sendB, error => /api freq out of limit/.test(error.message) && error.permanent !== true && error.stopped !== true)
  assert.equal(
    sentPackets.filter(p => p.cmd === 'aibot_respond_msg' && p.headers?.req_id === 'req-serial').length,
    1,
    'queued second send never reuses the timed-out req_id and falls back to active send',
  )
})

test('after 1000 timed-out passive req_ids on one socket session, passive reuse stays disabled instead of evicting old IDs', async (t) => {
  const sentPackets = []
  const wss = await fakeWsServer({
    checkUpgrade: () => undefined,
    onSocket(ws) {
      ws.on('message', (raw) => {
        const packet = JSON.parse(raw)
        sentPackets.push(packet)
        if (packet.cmd === 'aibot_subscribe') {
          ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok' }))
          return
        }
        if (packet.cmd === 'aibot_send_msg') {
          ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok', body: { msgid: 'm-active' } }))
        }
      })
    },
  })
  const statuses = []
  let callbackCount = 0
  const handle = wecom.connect(
    FIELDS,
    {
      fetch: globalThis.fetch,
      config: { gateway: wss.url, sendTimeoutMs: 15 },
      runtime: { get: () => ({}), set: () => {} },
      log: { warn() {} },
    },
    { onMessage: () => { callbackCount += 1 }, onAction: () => {}, onStatus: status => statuses.push(status) },
  )
  t.after(() => { handle.stop(); wss.close() })
  const ws = await until(() => wss.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))

  // Retire 1,001 distinct passive req_ids in parallel batches (1ms timeout each)
  // to exceed LAST_REQ_ID_MAX (1,000) within a single socket session.
  for (let batch = 0; batch < 21; batch += 1) {
    const start = batch * 50
    const end = Math.min(1001, start + 50)
    const tasks = []
    for (let i = start; i < end; i += 1) {
      const chatKey = `u-${i}`
      const reqId = `req-evict-${i}`
      ws.send(JSON.stringify({ cmd: 'aibot_msg_callback', headers: { req_id: reqId }, body: { msgid: `m-${i}`, msgtype: 'text', chattype: 'single', from: { userid: chatKey }, text: { content: 'hi' } } }))
      tasks.push({ chatKey, reqId })
    }
    await until(() => callbackCount >= end)
    await Promise.allSettled(tasks.map(({ chatKey }) => handle.send({ key: chatKey, kind: 'direct' }, { text: 'timeout' })))
  }

  // Replaying the very first timed-out req_id must NOT re-enable passive reply;
  // it must go through active aibot_send_msg instead.
  const beforePassive = sentPackets.filter(p => p.cmd === 'aibot_respond_msg' && p.headers?.req_id === 'req-evict-0').length
  ws.send(JSON.stringify({ cmd: 'aibot_msg_callback', headers: { req_id: 'req-evict-0' }, body: { msgid: 'm-replay-0', msgtype: 'text', chattype: 'single', from: { userid: 'u-0' }, text: { content: 'replay' } } }))
  await until(() => callbackCount >= 1002)
  const res = await handle.send({ key: 'u-0', kind: 'direct' }, { text: 'after 1000 timeouts' })
  assert.equal(res.messageId, 'm-active')
  assert.equal(
    sentPackets.filter(p => p.cmd === 'aibot_respond_msg' && p.headers?.req_id === 'req-evict-0').length,
    beforePassive,
    'earliest timed-out req_id must never be reused even after >1000 timeouts in one socket session',
  )
})

// Encrypted media the way the CDN serves it: AES-256-CBC with a 32-byte pad,
// keyed by the per-link aeskey.
const encryptMedia = (plain, key) => {
  const pad = 32 - (plain.length % 32)
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16))
  cipher.setAutoPadding(false)
  return Buffer.concat([cipher.update(Buffer.concat([plain, Buffer.alloc(pad, pad)])), cipher.final()])
}

// An encrypted image followed by a quick text used to overtake: each callback
// ran concurrently, so the text reached onMessage while the first download was
// still decrypting and the chat read the two in reverse. One chat now runs its
// callbacks in arrival order, while other chats never wait on it.
test('a slow image download cannot let a later same-chat message overtake it', async (t) => {
  const key = randomBytes(32)
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 8])
  const encrypted = encryptMedia(png, key)
  const fake = await fakeWecom()
  const messages = []
  const base = env(fake)
  let downloadStarted = false
  let releaseDownload
  const gate = new Promise(resolve => { releaseDownload = resolve })
  const fetch = async (url, init) => {
    if (String(url) === 'https://wwcdn.weixin.qq.com/slow') {
      downloadStarted = true
      await gate
      return { ok: true, headers: { get: () => null }, arrayBuffer: async () => encrypted }
    }
    return base.fetch(url, init)
  }
  const handle = wecom.connect(FIELDS, { ...base, fetch }, { onMessage: async msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
  t.after(() => { releaseDownload(); handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-slow' }, body: { msgid: 'm-slow', msgtype: 'image', chattype: 'single', from: { userid: 'u1' }, image: { url: 'https://wwcdn.weixin.qq.com/slow', aeskey: key.toString('base64') } } })
  await until(() => downloadStarted)
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-fast' }, body: { msgid: 'm-fast', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: '帮看这张图' } } })
  // The text is pure local work: if callbacks still raced it would arrive now.
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(messages.length, 0, 'the text waits behind the image download of its own chat')
  releaseDownload()
  await until(() => messages.length === 2)
  assert.deepEqual(messages.map(msg => msg.messageId), ['m-slow', 'm-fast'])
  assert.equal(messages[0].images.length, 1)
  assert.equal(messages[0].images[0].mediaType, 'image/png')
})

test('a blocked download in one chat never holds back another chat', async (t) => {
  const key = randomBytes(32)
  const fake = await fakeWecom()
  const messages = []
  const base = env(fake)
  let downloadStarted = false
  let releaseDownload
  const gate = new Promise(resolve => { releaseDownload = resolve })
  const fetch = async (url, init) => {
    if (String(url) === 'https://wwcdn.weixin.qq.com/slow') {
      downloadStarted = true
      await gate
    }
    return base.fetch(url, init)
  }
  const handle = wecom.connect(FIELDS, { ...base, fetch }, { onMessage: async msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
  t.after(() => { releaseDownload(); handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-slow' }, body: { msgid: 'm-slow', msgtype: 'image', chattype: 'single', from: { userid: 'u1' }, image: { url: 'https://wwcdn.weixin.qq.com/slow', aeskey: key.toString('base64') } } })
  await until(() => downloadStarted)
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-other' }, body: { msgid: 'm-other', msgtype: 'text', chattype: 'single', from: { userid: 'u2' }, text: { content: 'hi' } } })
  const arrived = await until(() => messages.find(msg => msg.messageId === 'm-other'))
  assert.ok(arrived, 'the other chat arrives without waiting for the blocked download')
  assert.equal(arrived.text, 'hi')
})

test('a failing message handler does not stall the next message of the chat', async (t) => {
  const fake = await fakeWecom()
  const messages = []
  const warnings = []
  const log = { warn: (...args) => warnings.push(args.join(' ')) }
  const handle = wecom.connect(FIELDS, { ...env(fake), log }, {
    onMessage: async (msg) => {
      if (msg.messageId === 'm-bad') throw new Error('boom')
      messages.push(msg)
    },
    onAction() {}, onStatus() {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-bad' }, body: { msgid: 'm-bad', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'first' } } })
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-good' }, body: { msgid: 'm-good', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'second' } } })
  const arrived = await until(() => messages.find(msg => msg.messageId === 'm-good'))
  assert.ok(arrived, 'the message after the failing one still arrives')
  assert.equal(arrived.text, 'second')
  assert.ok(warnings.some(warning => /boom/.test(warning)), 'the failure was logged')
})

// The passive reply req_id belongs to the message being handled: a second
// callback's req_id must not replace it while the first is still downloading,
// or a reply started for the first would ride the second's frame — one the
// chat has not even read yet.
test('a passive reply req_id is only replaced once its own message is handled', async (t) => {
  const key = randomBytes(32)
  const fake = await fakeWecom()
  const messages = []
  const statuses = []
  const base = env(fake)
  let downloadStarted = false
  let releaseDownload
  const gate = new Promise(resolve => { releaseDownload = resolve })
  const fetch = async (url, init) => {
    if (String(url) === 'https://wwcdn.weixin.qq.com/slow') {
      downloadStarted = true
      await gate
      return { ok: true, headers: { get: () => null }, arrayBuffer: async () => encryptMedia(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), key) }
    }
    return base.fetch(url, init)
  }
  const handle = wecom.connect(FIELDS, { ...base, fetch }, { onMessage: async msg => { messages.push(msg) }, onAction() {}, onStatus: status => statuses.push(status) })
  t.after(() => { releaseDownload(); handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-first' }, body: { msgid: 'm-first', msgtype: 'image', chattype: 'single', from: { userid: 'u1' }, image: { url: 'https://wwcdn.weixin.qq.com/slow', aeskey: key.toString('base64') } } })
  await until(() => downloadStarted)
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-second' }, body: { msgid: 'm-second', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'second' } } })
  // The second callback is already on the socket but not yet handled: the chat's
  // passive id is still the first message's, because that is the one being read.
  await new Promise(resolve => setTimeout(resolve, 100))
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'early answer' })
  const early = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_respond_msg'))
  assert.ok(early, 'the early answer rides the passive callback')
  assert.equal(early.headers.req_id, 'req-first', 'the second req_id never clobbered the first before its turn')
  releaseDownload()
  await until(() => messages.length === 2)
  assert.deepEqual(messages.map(msg => msg.messageId), ['m-first', 'm-second'])
  // Once both are handled the latest id is the second one's, in delivery order.
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'late answer' })
  const late = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_respond_msg' && packet.headers.req_id === 'req-second'))
  assert.ok(late, 'after handling, the latest req_id in order answers')
})

// A callback that waits out a reconnect behind a slow download must not bring
// its req_id back to life on the new socket: the gateway forgot it with the old
// session, so a reply sent through it would go nowhere. The message itself is
// still delivered — its answer simply takes the active aibot_send_msg.
test('a reconnect during a slow download does not resurrect the dead socket req_id', async (t) => {
  const key = randomBytes(32)
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 8])
  const encrypted = encryptMedia(png, key)
  const fake = await fakeWecom()
  const messages = []
  const statuses = []
  const base = env(fake)
  let downloadStarted = false
  let releaseDownload
  const gate = new Promise(resolve => { releaseDownload = resolve })
  const fetch = async (url, init) => {
    if (String(url) === 'https://wwcdn.weixin.qq.com/slow') {
      downloadStarted = true
      await gate
      return { ok: true, headers: { get: () => null }, arrayBuffer: async () => encrypted }
    }
    return base.fetch(url, init)
  }
  const handle = wecom.connect(FIELDS, { ...base, fetch }, { onMessage: async msg => { messages.push(msg) }, onAction() {}, onStatus: status => statuses.push(status) })
  t.after(() => { releaseDownload(); handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-old-1' }, body: { msgid: 'm-old-1', msgtype: 'image', chattype: 'single', from: { userid: 'u1' }, image: { url: 'https://wwcdn.weixin.qq.com/slow', aeskey: key.toString('base64') } } })
  await until(() => downloadStarted)
  // The second callback is already queued behind the download when the socket dies.
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-old-2' }, body: { msgid: 'm-old-2', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'second' } } })
  ws.close()
  await until(() => fake.sockets[1])
  await until(() => statuses.filter(status => status.state === 'ready').length >= 2)
  releaseDownload()
  await until(() => messages.length === 2)
  assert.deepEqual(messages.map(msg => msg.messageId), ['m-old-1', 'm-old-2'], 'both messages still arrive in order after the reconnect')
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer' })
  const active = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_send_msg'))
  assert.ok(active, 'the answer fell back to an active send: neither dead req_id was resurrected')
  assert.equal(active.body.chatid, 'u1')
  assert.equal(fake.packets.some(packet => packet.cmd === 'aibot_respond_msg'), false, 'no reply ever rode a dead socket req_id')
})

// A callback still queued when the connection stops has nothing left to do: its
// socket is gone, so starting the CDN download would only spend a fetch on a
// message that is never delivered.
test('a callback still queued at stop never starts its download', async (t) => {
  const key = randomBytes(32)
  const encrypted = encryptMedia(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), key)
  const fake = await fakeWecom()
  const messages = []
  const downloads = []
  const base = env(fake)
  let downloadStarted = false
  let releaseDownload
  const gate = new Promise(resolve => { releaseDownload = resolve })
  const fetch = async (url, init) => {
    if (String(url).startsWith('https://wwcdn.weixin.qq.com/')) {
      downloads.push(String(url))
      if (String(url) === 'https://wwcdn.weixin.qq.com/blocking') {
        downloadStarted = true
        await gate
      }
      return { ok: true, headers: { get: () => null }, arrayBuffer: async () => encrypted }
    }
    return base.fetch(url, init)
  }
  const handle = wecom.connect(FIELDS, { ...base, fetch }, { onMessage: async msg => { messages.push(msg) }, onAction() {}, onStatus() {} })
  t.after(() => { releaseDownload(); handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-blocking' }, body: { msgid: 'm-blocking', msgtype: 'image', chattype: 'single', from: { userid: 'u1' }, image: { url: 'https://wwcdn.weixin.qq.com/blocking', aeskey: key.toString('base64') } } })
  await until(() => downloadStarted)
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-queued' }, body: { msgid: 'm-queued', msgtype: 'image', chattype: 'single', from: { userid: 'u1' }, image: { url: 'https://wwcdn.weixin.qq.com/queued', aeskey: key.toString('base64') } } })
  // The second callback is now waiting in the chat's queue. Stopping here must
  // keep it from ever touching the network.
  handle.stop()
  releaseDownload()
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(downloads.includes('https://wwcdn.weixin.qq.com/queued'), false, 'the queued callback never started its download after stop')
  assert.equal(messages.some(msg => msg.messageId === 'm-queued'), false, 'the queued message was not delivered after stop')
})

// The core's handler may answer a message the moment it arrives: send() is
// independent of the inbound queue, so a synchronous reply inside onMessage
// must resolve instead of waiting on the very callback it runs in.
test('a send started synchronously inside onMessage does not deadlock', async (t) => {
  const fake = await fakeWecom()
  const messages = []
  const statuses = []
  const sends = []
  const handle = wecom.connect(FIELDS, env(fake), {
    onMessage: async (msg) => {
      messages.push(msg)
      sends.push(handle.send({ key: msg.chat.key, kind: msg.chat.kind }, { text: `re: ${msg.text}` }))
    },
    onAction() {},
    onStatus: status => statuses.push(status),
  })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-sync' }, body: { msgid: 'm-sync', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'ping' } } })
  await until(() => messages.length === 1)
  assert.equal(sends.length, 1, 'the synchronous send started inside onMessage')
  await assert.doesNotReject(sends[0], 'the reply resolves instead of deadlocking on its own callback')
  const respond = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_respond_msg'))
  assert.ok(respond, 'the synchronous answer rode the passive callback')
  assert.equal(respond.headers.req_id, 'req-sync')
})

// ---- Re-review round (2026-12-07): P2 findings ----

// End to end in a group: an unpaired member's submit is rejected by the core,
// and a rejected action must leave the card interactive for the paired ones —
// the grey-out frame carries no userids in groups, so sending it anyway would
// lock the whole group out of the card.
test("an unpaired group member's rejected submit never greys the group card out", async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const actions = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: async action => { actions.push(action); return false }, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  await handle.send({ key: 'g1', kind: 'group' }, {
    text: 'Chief asks: Which model?',
    buttons: [{ data: 'q:q1:0', label: 'Qwen' }, { data: 'q:q1:1', label: 'DeepSeek' }],
  })
  const card = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_send_msg' && packet.body?.template_card !== undefined))
  fake.push(ws, {
    cmd: 'aibot_event_callback',
    headers: { req_id: 'req-group' },
    body: {
      msgid: 'm-group', chattype: 'group', chatid: 'g1', from: { userid: 'stranger' },
      event: {
        eventtype: 'template_card_event',
        task_id: card.body.template_card.task_id,
        selected_items: { selected_item: [{ option_ids: { option_id: ['q:q1:1'] } }] },
      },
    },
  })
  await new Promise(done => setTimeout(done, 300))
  assert.equal(fake.packets.some(packet => packet.cmd === 'aibot_respond_update_msg'), false, 'the rejected group action left the card interactive')
  assert.equal(actions.length, 1, 'the action still reached the core for its authorization decision')
  assert.equal(actions[0].chat.kind, 'group')
})

// The registry entry dies with the restart or the 30-minute budget, but the
// core's acceptance stands: grey the card out from what the event itself
// carries instead of leaving an answered card clickable.
test('a submit for a card without a registry entry still greys the card out from the event', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const warns = []
  const handle = wecom.connect(FIELDS, { ...env(fake), log: { warn: (...args) => warns.push(args.join(' ')) } }, { onMessage: () => {}, onAction: async () => true, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, {
    cmd: 'aibot_event_callback',
    headers: { req_id: 'req-stale' },
    body: {
      msgid: 'm-stale', chattype: 'single', from: { userid: 'u1' },
      event: {
        eventtype: 'template_card_event',
        task_id: 'dsbot_q_gone',
        selected_items: { selected_item: [{ option_ids: { option_id: ['q:q9:0'] } }] },
      },
    },
  })
  const update = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_respond_update_msg'))
  assert.equal(update.body.template_card.checkbox.disable, true, 'the stale card still gets greyed out')
  assert.deepEqual(update.body.template_card.checkbox.option_list.map(o => o.is_checked), [true], 'the pick stays visible')
  assert.equal(update.body.template_card.main_title.title, '已提交')
  assert.ok(warns.some(line => line.includes('dsbot_q_gone')), 'the missing registry entry is logged')
})

// A submit with nothing selected has no answer for the core: answer the user
// on the event's own passive channel instead of forwarding a bare 'submit'.
test('an empty submit asks the user to pick first and never reaches the core', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const actions = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: async action => { actions.push(action); return true }, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, {
    cmd: 'aibot_event_callback',
    headers: { req_id: 'req-empty' },
    body: {
      msgid: 'm-empty', chattype: 'single', from: { userid: 'u1' },
      event: { eventtype: 'template_card_event', task_id: 'dsbot_q_x', event_key: 'submit' },
    },
  })
  const hint = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_respond_msg'))
  assert.equal(hint.headers.req_id, 'req-empty', 'the hint rides the event req_id')
  assert.equal(hint.body.msgtype, 'markdown', 'the hint carries a wire msgtype')
  assert.ok(hint.body.markdown.content.includes('未选择任何选项'), 'the hint names the problem')
  assert.equal(actions.length, 0, 'the empty submit never reached the core')
  await new Promise(done => setTimeout(done, 150))
  assert.equal(fake.packets.some(packet => packet.cmd === 'aibot_respond_update_msg'), false, 'nothing was greyed out')
})

// The gateway replays card events: the same msgid must run the action once and
// grey the card out once, whatever the transport retries.
test('a replayed card event runs the action once', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const actions = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: async action => { actions.push(action); return true }, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  await handle.send({ key: 'u1', kind: 'direct' }, {
    text: 'Chief asks: Which model?',
    buttons: [{ data: 'q:q1:0', label: 'Qwen' }, { data: 'q:q1:1', label: 'DeepSeek' }],
  })
  const card = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_send_msg' && packet.body?.template_card !== undefined))
  const event = {
    cmd: 'aibot_event_callback',
    headers: { req_id: 'req-vote' },
    body: {
      msgid: 'm-vote-replay', chattype: 'single', from: { userid: 'u1' },
      event: {
        eventtype: 'template_card_event',
        task_id: card.body.template_card.task_id,
        selected_items: { selected_item: [{ option_ids: { option_id: ['q:q1:0'] } }] },
      },
    },
  }
  fake.push(ws, event)
  const update = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_respond_update_msg'))
  fake.push(ws, { ...event, headers: { req_id: 'req-vote-2' } })
  await new Promise(done => setTimeout(done, 300))
  assert.equal(actions.length, 1, 'the replayed msgid did not run the action again')
  assert.equal(fake.packets.filter(packet => packet.cmd === 'aibot_respond_update_msg').length, 1, 'the grey-out went out once')
  assert.equal(update.headers.req_id, 'req-vote')
})

// A long approval must stay readable before it is approved: the full text goes
// out as a plain markdown detail ahead of the card, and the shortened primary
// argument rides the card desc through buttons.approvalPath.
test('a long approval sends the full text as detail before the card and shows the short path on it', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status) })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => statuses.some(status => status.state === 'ready'))
  const longCommand = 'sh -c "cat ' + 'deep/'.repeat(30) + 'nested/config.yaml"'
  await handle.send({ key: 'u1', kind: 'direct' }, {
    text: `审批请求：写入文件 — 修改生产配置\n${longCommand}\n${'详细说明。'.repeat(40)}`,
    buttons: Object.assign([{ data: 'a:a1:allow', label: '允许' }, { data: 'a:a1:reject', label: '拒绝' }], { approvalPath: 'prod/config.yaml' }),
  })
  const detail = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_send_msg' && packet.body?.msgtype === 'markdown'))
  assert.ok(detail.body.markdown.content.includes(longCommand), 'the full command is readable in the plain detail')
  const card = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_send_msg' && packet.body?.template_card !== undefined))
  const detailIndex = fake.packets.indexOf(detail)
  const cardIndex = fake.packets.indexOf(card)
  assert.ok(detailIndex < cardIndex, 'the detail precedes the card')
  assert.ok(card.body.template_card.main_title.desc.startsWith('prod/config.yaml ｜ 写入文件'), 'the desc opens with the short path')
  assert.ok(card.body.template_card.main_title.desc.endsWith('…'), 'the desc stays inside the card budget')
})

// ---- Real-time typing (the core streams text-delta through the feed) ----

const cardShapeOf = (packet) => {
  const { task_id, ...card } = packet.body.template_card
  return JSON.stringify({ msgtype: packet.body.msgtype, card })
}

// The hard acceptance rule: typing must not change what the existing card and
// approval paths put on the wire. The same reply is sent twice over two fresh
// connections — once straight (typing off), once after feeding typing frames —
// and the card frames must be byte-identical apart from the random task_id.
test('a card answer produces the identical card frame with typing on and off', async (t) => {
  const message = { text: ' Chief asks: Which model?', buttons: [{ data: 'q:q1:0', label: 'Qwen' }, { data: 'q:q1:1', label: 'DeepSeek' }] }
  const run = async () => {
    const fake = await fakeWecom()
    const statuses = []
    const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses.push(s) })
    t.after(() => { handle.stop(); fake.close() })
    await until(() => fake.sockets[0])
    await until(() => statuses.some(status => status.state === 'ready'))
    await handle.send({ key: 'u1', kind: 'direct' }, message)
    await until(() => fake.packets.some(packet => packet.body?.template_card !== undefined))
    return fake.packets.filter(packet => packet.body?.template_card !== undefined)
  }
  const plainCards = await run()
  assert.equal(plainCards.length, 1)
  const typedCards = await (async () => {
    const fake = await fakeWecom()
    const statuses = []
    const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses.push(s) })
    t.after(() => { handle.stop(); fake.close() })
    const ws = await until(() => fake.sockets[0])
    await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-typing' }, body: { msgid: 'm-typing', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hello' } } })
  await new Promise(done => setTimeout(done, 120)) // the callback frame crosses the fake socket asynchronously
    handle.onReplyStream('u1', ' Chief asks: Which', 'chunk')
    const opened = await until(() => fake.packets.some(packet => packet.cmd === 'aibot_respond_msg' && packet.body?.msgtype === 'stream'))
    assert.ok(opened, 'the typing stream actually opened')
    await handle.send({ key: 'u1', kind: 'direct' }, { ...message, replyOfSession: 'sess-t' })
    await until(() => fake.packets.some(packet => packet.body?.stream?.finish === true))
    await new Promise(done => setTimeout(done, 150))
    return fake.packets.filter(packet => packet.body?.template_card !== undefined)
  })()
  assert.equal(typedCards.length, 1)
  assert.equal(cardShapeOf(typedCards[0]), cardShapeOf(plainCards[0]), 'the card frame is byte-identical with typing on and off')
})

// Same comparison for an approval card: the escalated-tool card must survive
// typing with its facts (short path, tool, reason) untouched.
test('an approval card produces the identical card frame with typing on and off', async (t) => {
  const message = {
    text: '审批请求：写入文件 — 修改生产配置\n内容',
    buttons: Object.assign([{ data: 'a:a1:allow', label: '允许' }, { data: 'a:a1:reject', label: '拒绝' }], { approvalPath: 'prod/config.yaml' }),
  }
  const run = async (typing) => {
    const fake = await fakeWecom()
    const statuses = []
    const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses.push(s) })
    t.after(() => { handle.stop(); fake.close() })
    const ws = await until(() => fake.sockets[0])
    await until(() => statuses.some(status => status.state === 'ready'))
    if (typing) {
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-typing' }, body: { msgid: 'm-typing', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hello' } } })
      await new Promise(done => setTimeout(done, 120))
      handle.onReplyStream('u1', '审批请求：写入文件 — 修改', 'chunk')
      const opened = await until(() => fake.packets.some(packet => packet.body?.msgtype === 'stream'))
      assert.ok(opened, 'the typing stream actually opened')
    }
    await handle.send({ key: 'u1', kind: 'direct' }, { ...message, replyOfSession: 'sess-t' })
    await until(() => fake.packets.some(packet => packet.body?.template_card !== undefined))
    await new Promise(done => setTimeout(done, 150))
    return fake.packets.filter(packet => packet.body?.template_card !== undefined)
  }
  const plainCards = await run(false)
  const typedCards = await run(true)
  assert.equal(cardShapeOf(typedCards[0]), cardShapeOf(plainCards[0]), 'the approval card frame is byte-identical with typing on and off')
  const desc = JSON.parse(cardShapeOf(typedCards[0])).card.main_title.desc
  assert.ok(desc.startsWith('prod/config.yaml'), 'the short path still opens the desc under typing')
})

// Typing frames are throttled: a burst of deltas inside one window puts at
// most one frame on the wire, and each frame carries the accumulated text.
test('typing frames are throttled per chat and carry the accumulated text', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const handle = wecom.connect(FIELDS, { ...env(fake), config: { ...env(fake).config, streamThrottleMs: 400 } }, { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-typing' }, body: { msgid: 'm-typing', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hello' } } })
  await new Promise(done => setTimeout(done, 120)) // the callback frame crosses the fake socket asynchronously
  handle.onReplyStream('u1', 'A', 'chunk')
  await until(() => fake.packets.some(packet => packet.body?.msgtype === 'stream' && packet.body.stream?.content === 'A'))
  handle.onReplyStream('u1', 'A very much longer beginning', 'chunk')
  handle.onReplyStream('u1', 'A very much longer beginning of the answer that keeps growing', 'chunk')
  await until(() => fake.packets.filter(packet => packet.body?.msgtype === 'stream' && packet.body.stream?.finish === false).length === 2)
  await new Promise(done => setTimeout(done, 150))
  const frames = fake.packets.filter(packet => packet.body?.msgtype === 'stream' && packet.body.stream?.finish === false)
  assert.equal(frames.length, 2, 'the first frame goes out at once, the window lands one accumulated frame')
  assert.equal(frames[0].body.stream.content, 'A', 'the first frame is immediate')
  assert.ok(frames[1].body.stream.content.startsWith('A very much longer'), 'the accumulated frame carries the latest text')
  // After the throttle window a new delta goes out as its own frame.
  await new Promise(done => setTimeout(done, 450))
  handle.onReplyStream('u1', `${'A very much longer beginning of the answer that keeps growing'} — and here the tail arrives in force`, 'chunk')
  const later = await until(() => fake.packets.filter(packet => packet.body?.msgtype === 'stream' && packet.body.stream?.finish === false).length === 3)
  assert.ok(later, 'the next window emits its own frame')
})

// The finish frame closes the stream with the real answer: no markdown chunk
// duplicates it, and the ordinary loop still runs when typing never started.
test('a reply during typing finishes the stream with the full text', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-typing' }, body: { msgid: 'm-typing', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hello' } } })
  await new Promise(done => setTimeout(done, 120)) // the callback frame crosses the fake socket asynchronously
  handle.onReplyStream('u1', 'Answer so far', 'chunk')
  await until(() => fake.packets.some(packet => packet.body?.msgtype === 'stream'))
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'The complete final answer', replyOfSession: 'sess-a' })
  await until(() => fake.packets.some(packet => packet.body?.stream?.finish === true))
  const finish = fake.packets.find(packet => packet.body?.stream?.finish === true)
  assert.equal(finish.body.stream.content, 'The complete final answer', 'the finish carries the real answer')
  assert.equal(fake.packets.some(packet => packet.body?.msgtype === 'markdown'), false, 'no markdown chunk duplicates the streamed text')
  assert.equal(fake.packets.find(packet => packet.body?.msgtype === 'stream').body.stream.finish, false, 'the stream opened unfinished')
})

// Degradation: without a passive req_id (no callback yet) typing stays silent,
// and a gateway rate limit stops the typing for that chat at once while the
// reply keeps its ordinary path.
test('typing degrades silently without a passive channel or under rate limiting', async (t) => {
  const fake = await fakeWecom({ respondReply: undefined })
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  // A chat that never sent an inbound message has no callback req_id: typing
  // must stay completely silent (an active send cannot open a stream).
  handle.onReplyStream('u-ghost', 'nobody asked for this', 'chunk')
  await new Promise(done => setTimeout(done, 150))
  assert.equal(fake.packets.some(packet => packet.cmd === 'aibot_respond_msg' || packet.cmd === 'aibot_send_msg'), false, 'no wire traffic for a chat without a callback')
  // Rate-limited typing stops for the chat; the stream id stays consistent.
  // Only the typing frames (stream, finish:false) are rate-limited; the
  // reply's own frames must go through, proving the fallback keeps working.
  const limited = await fakeWecom({ respondReply: packet => (packet.body?.msgtype === 'stream' && packet.body?.stream?.finish === false ? { errcode: 45011, errmsg: 'rate limited' } : { errcode: 0, errmsg: 'ok' }) })
  const statuses2 = []
  const handle2 = wecom.connect(FIELDS, { ...env(limited), config: { ...env(limited).config, streamThrottleMs: 30 } }, { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses2.push(s) })
  t.after(() => { handle2.stop(); limited.close() })
  const ws2 = await until(() => limited.sockets[0])
  await until(() => statuses2.some(status => status.state === 'ready'))
  limited.push(ws2, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-rl' }, body: { msgid: 'm-rl', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hello' } } })
  await new Promise(done => setTimeout(done, 120))
  handle2.onReplyStream('u1', 'first burst', 'chunk')
  await until(() => limited.packets.some(packet => packet.cmd === 'aibot_respond_msg'))
  await new Promise(done => setTimeout(done, 400)) // let the 45011 receipt land and stop typing
  const attempts = limited.packets.filter(packet => packet.cmd === 'aibot_respond_msg').length
  handle2.onReplyStream('u1', `${'first burst'} plus a large tail that would normally be sent`, 'chunk')
  await new Promise(done => setTimeout(done, 250))
  assert.equal(limited.packets.filter(packet => packet.cmd === 'aibot_respond_msg').length, attempts, 'rate-limited typing stops for the chat')
  // The reply itself still goes out through the ordinary loop.
  await handle2.send({ key: 'u1', kind: 'direct' }, { text: 'The reliable answer' })
  assert.ok(await until(() => limited.packets.some(packet => packet.body?.msgtype === 'markdown')), 'the reply survived the rate limit')
})

// W17 regression: WeCom pushes ONLY the group messages that @-ed the bot and
// puts no reliable mention flag on the wire (the official SDK types define
// none). The adapter must therefore mark every pushed group message as
// mentioned — the guessed `mention_robot` field never existed, and the core
// silently dropped every group mention.
test('a pushed group message is always treated as mentioned and answered by its chatid', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const messages = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: async m => { messages.push(m) }, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-g-msg' }, body: { msgid: 'm-g', msgtype: 'text', chattype: 'group', chatid: 'g1', from: { userid: 'u1', name: 'U1' }, text: { content: '介绍一下你' } } })
  const msg = await until(() => messages.find(m => m.chat.key === 'g1'))
  assert.ok(msg, 'the group message reached the core')
  assert.equal(msg.mentioned, true, 'a pushed group message is always mentioned (no reliable wire flag exists)')
  assert.equal(msg.chat.kind, 'group')
  await handle.send({ key: 'g1', kind: 'group' }, { text: '群聊回复正常' })
  // The group callback remembers its passive req_id, so the reply rides the
  // callback channel (aibot_respond_msg) rather than an active aibot_send_msg.
  assert.ok(await until(() => fake.packets.some(packet => packet.cmd === 'aibot_respond_msg' && packet.headers?.req_id === 'req-g-msg' && packet.body?.markdown?.content === '群聊回复正常')), 'the group reply went out through the callback passive channel')
})

// ---- Review round on 0dfbae1f (P1-1 / P1-2 / P2-3) ----

// P1-1 regression, with asynchronous gateway acks: while a typing frame is in
// flight (unacked for 150 ms) the reply's finish frame must queue behind it on
// the same per-req_id queue — never overtake it — and no stale typing frame
// may follow the finish on the wire.
test('the finish frame queues behind an in-flight typing frame and nothing follows it', async (t) => {
  const fake = await fakeWecom({ ackDelayMs: 150 })
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-typing' }, body: { msgid: 'm-typing', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hello' } } })
  await new Promise(done => setTimeout(done, 120))
  handle.onReplyStream('u1', 'Answer so far', 'chunk')
  await until(() => fake.packets.some(packet => packet.body?.msgtype === 'stream' && packet.body.stream?.content === 'Answer so far'))
  // A second delta while the first frame is still unacked: its flush sits
  // QUEUED on the per-req_id lock. send() must let the queued frame go first.
  handle.onReplyStream('u1', 'Answer so far, still typing', 'chunk')
  // The typing frame is still unacked here (150 ms delay). send() must queue
  // the finish behind it, not transmit it directly.
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'The complete final answer', replyOfSession: 'sess-a' })
  await until(() => fake.packets.some(packet => packet.body?.msgtype === 'stream' && packet.body.stream?.finish === true))
  await new Promise(done => setTimeout(done, 400)) // let any queued-but-stale typing frame surface
  const streamPackets = fake.packets.filter(packet => packet.body?.msgtype === 'stream')
  const finishAt = streamPackets.findIndex(packet => packet.body.stream.finish === true)
  assert.ok(finishAt !== -1, 'the finish frame went out')
  assert.equal(streamPackets[finishAt].body.stream.content, 'The complete final answer', 'the finish carries the full answer')
  assert.equal(streamPackets.slice(finishAt + 1).length, 0, 'no typing frame follows the finish on the wire')
  assert.equal(streamPackets[0].body.stream.content, 'Answer so far', 'the typing frame preceded the finish')
})

// P1-2 regression: the finish frame and the whole streamed reply are recorded
// in the delivered ledger, so a core retry of the same message object is a
// no-op instead of duplicating the reply.
test('a core retry of a streamed reply is a no-op', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-typing' }, body: { msgid: 'm-typing', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hello' } } })
  await new Promise(done => setTimeout(done, 120))
  handle.onReplyStream('u1', 'Answer so far', 'chunk')
  await until(() => fake.packets.some(packet => packet.body?.msgtype === 'stream'))
  const message = { text: 'The complete final answer', replyOfSession: 'sess-a' }
  await handle.send({ key: 'u1', kind: 'direct' }, message)
  await until(() => fake.packets.some(packet => packet.body?.stream?.finish === true))
  const afterFirst = fake.packets.length
  await handle.send({ key: 'u1', kind: 'direct' }, message)
  await new Promise(done => setTimeout(done, 200))
  assert.equal(fake.packets.length, afterFirst, 'the retry put nothing new on the wire')
})

// P1-2, ambiguous variant: when the finish frame left but no receipt came
// back, the reply counts as delivered — a retry must not re-send the text on
// top of the possibly delivered stream.
test('an ambiguous finish counts as delivered and a retry does not duplicate', async (t) => {
  const fake = await fakeWecom({ respondReply: packet => (packet.body?.stream?.finish === true ? undefined : { errcode: 0, errmsg: 'ok', body: { msgid: 'w1' } }) })
  const statuses = []
  const handle = wecom.connect(FIELDS, { ...env(fake), config: { ...env(fake).config, sendTimeoutMs: 150 } }, { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-typing' }, body: { msgid: 'm-typing', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hello' } } })
  await new Promise(done => setTimeout(done, 120))
  handle.onReplyStream('u1', 'Answer so far', 'chunk')
  await until(() => fake.packets.some(packet => packet.body?.msgtype === 'stream'))
  const message = { text: 'The complete final answer', replyOfSession: 'sess-a' }
  // Same unknown-delivery semantics as a timed-out chunk: the core drops
  // rather than retries, so the possibly delivered reply is not duplicated.
  await assert.rejects(() => handle.send({ key: 'u1', kind: 'direct' }, message), (error) => error?.unknown === true)
  await new Promise(done => setTimeout(done, 400)) // the finish times out ambiguously
  assert.equal(fake.packets.some(packet => packet.body?.msgtype === 'markdown'), false, 'no markdown chunks duplicated the stream')
  const afterFirst = fake.packets.length
  await handle.send({ key: 'u1', kind: 'direct' }, message)
  await new Promise(done => setTimeout(done, 200))
  assert.equal(fake.packets.length, afterFirst, 'the retry put nothing new on the wire')
})

// Current contract (v3.1): a send on the chat closes the active typing stream
// with the text that send delivers — detail markdown, the ask_user question
// itself, cards and the final answer are all legitimate closures of the turn's
// stream. A later turn must not resurrect a closed stream.
test('a card send mid-stream closes the typing stream with the draft, and later sends never resurrect it', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-typing' }, body: { msgid: 'm-typing', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hello' } } })
  await new Promise(done => setTimeout(done, 120))
  handle.onReplyStream('u1', 'draft explanation', 'chunk')
  await until(() => fake.packets.some(packet => packet.body?.msgtype === 'stream' && packet.body.stream?.content === 'draft explanation'))
  // Same-turn send: the card legitimately closes the turn's stream (the draft
  // went out inside it) and fires no separate markdown duplicate.
  await handle.send({ key: 'u1', kind: 'direct' }, { text: '先选一个', buttons: [{ data: 'q:q1:0', label: 'A' }] })
  await until(() => fake.packets.some(packet => packet.body?.template_card !== undefined))
  const finish = fake.packets.find(packet => packet.body?.msgtype === 'stream' && packet.body.stream?.finish === true)
  assert.ok(finish, 'the same-turn card closed the typing stream')
  assert.equal(finish.body.stream.content, '先选一个', 'the closure carries the actual sent text (v3.1 semantics: finish = what the send delivers)')
  const finishAt = fake.packets.indexOf(finish)
  assert.equal(fake.packets.slice(finishAt + 1).some(packet => packet.body?.msgtype === 'stream' && packet.body.stream?.finish === false), false, 'no stale typing frame follows the closure')
  // A LATER turn (a new inbound message already moved the passive req_id)
  // must not resurrect or touch the closed stream: its reply takes the
  // ordinary loop.
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-turn2' }, body: { msgid: 'm-turn2', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'next question' } } })
  await new Promise(done => setTimeout(done, 150))
  const beforeTurn2 = fake.packets.length
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'second turn answer' })
  await until(() => fake.packets.length > beforeTurn2)
  await new Promise(done => setTimeout(done, 200))
  const streamFrames = fake.packets.filter(packet => packet.body?.msgtype === 'stream')
  assert.equal(streamFrames.length, 2, 'exactly placeholder and one closure — no resurrected stream')
})


// ---- Pi second round (comment 7481543948): P2-1 / P2-2 / P2-3 / P2-4 ----

// P2-1: a burst of deltas during the first RTT must never send stale
// content — frames are serialized and each carries the LATEST accumulated
// text at transmission time (re-read under the lock), so the content is
// monotonic and the last frame matches the final accumulation.
test('a delta burst during the first RTT lands as one frame with the latest text', async (t) => {
  const fake = await fakeWecom({ ackDelayMs: 200 })
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-typing' }, body: { msgid: 'm-typing', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hello' } } })
  await new Promise(done => setTimeout(done, 120))
  handle.onReplyStream('u1', 'first', 'chunk')
  await until(() => fake.packets.some(packet => packet.body?.msgtype === 'stream'))
  handle.onReplyStream('u1', 'first ' + 'plus second '.repeat(4), 'chunk')
  handle.onReplyStream('u1', 'first ' + 'plus second '.repeat(4) + 'plus third and more text here', 'chunk')
  await new Promise(done => setTimeout(done, 450)) // ack lands mid-window
  await until(() => fake.packets.filter(packet => packet.body?.msgtype === 'stream').length >= 2)
  await new Promise(done => setTimeout(done, 300))
  const frames = fake.packets.filter(packet => packet.body?.msgtype === 'stream')
  const contents = frames.map(packet => packet.body.stream.content)
  assert.equal(contents[0], 'first', 'the first frame went out immediately')
  assert.equal(contents.at(-1), 'first ' + 'plus second '.repeat(4) + 'plus third and more text here', 'the last frame carries the latest accumulation')
  contents.forEach((text, i) => { if (i > 0) assert.ok(text.length >= contents[i - 1].length, 'frame content is monotonic') })
})

// P2-2: after a tool call the accumulator restarts from zero — the throttle
// bookkeeping must restart with it or the stream stalls.
test('an attempt reset restarts the throttle bookkeeping', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-typing' }, body: { msgid: 'm-typing', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hello' } } })
  await new Promise(done => setTimeout(done, 120))
  // Long first attempt...
  handle.onReplyStream('u1', 'A'.repeat(300), 'chunk')
  await until(() => fake.packets.some(packet => packet.body?.msgtype === 'stream' && (packet.body.stream?.content?.length ?? 0) >= 300))
  // ...then the attempt resets and short text streams again immediately.
  handle.onReplyStream('u1', 'B'.repeat(45), 'chunk')
  assert.ok(await until(() => fake.packets.some(packet => packet.body?.stream?.content === 'B'.repeat(45)), 40), 'the post-reset short delta was not stalled by the old lastLen')
})

// P2-3: an over-cap reply closes the open bubble with a safely truncated
// prefix before the chunked re-send, leaving no dangling bubble.
test('an over-cap reply closes the bubble with a truncated prefix before the chunks', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-typing' }, body: { msgid: 'm-typing', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hello' } } })
  await new Promise(done => setTimeout(done, 120))
  handle.onReplyStream('u1', 'partial streamed answer', 'chunk')
  await until(() => fake.packets.some(packet => packet.body?.msgtype === 'stream' && packet.body.stream?.content === 'partial streamed answer'))
  const big = '很'.repeat(12000) // 36000 UTF-8 bytes > 20480 cap
  await handle.send({ key: 'u1', kind: 'direct' }, { text: big, replyOfSession: 'sess-a' })
  await until(() => fake.packets.some(packet => packet.body?.msgtype === 'markdown'))
  await until(() => fake.packets.filter(packet => packet.body?.msgtype === 'markdown').length >= 2)
  const closure = fake.packets.find(packet => packet.body?.msgtype === 'stream' && packet.body.stream?.finish === true)
  assert.ok(closure, 'the open bubble was closed with a truncated prefix')
  assert.ok(Buffer.byteLength(closure.body.stream.content, 'utf8') <= 20480, 'the prefix fits the cap')
  const chunked = fake.packets.filter(packet => packet.body?.msgtype === 'markdown').map(packet => packet.body.markdown.content).join('')
  assert.equal(chunked, big, 'the full reply follows as chunks')
})

// P2-4: a transient card failure must not be swallowed by the ledger — the
// retry re-sends the card instead of short-circuiting.
test('a transient card failure after the finish is re-sent by the retry', async (t) => {
  let cardRefusals = 0
  const fake = await fakeWecom({ respondReply: packet => (packet.body?.template_card !== undefined && cardRefusals++ === 0 ? { errcode: 45011, errmsg: 'rate limited' } : { errcode: 0, errmsg: 'ok', body: { msgid: 'w1' } }) })
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-typing' }, body: { msgid: 'm-typing', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hello' } } })
  await new Promise(done => setTimeout(done, 120))
  handle.onReplyStream('u1', 'Answer so far', 'chunk')
  await until(() => fake.packets.some(packet => packet.body?.msgtype === 'stream'))
  const message = { text: 'The complete final answer', buttons: [{ data: 'q:q1:0', label: 'A' }], replyOfSession: 'sess-a' }
  // The transient card refusal propagates out of send() — exactly what the
  // core's retry loop sees.
  await assert.rejects(() => handle.send({ key: 'u1', kind: 'direct' }, message), /rate limited/)
  await new Promise(done => setTimeout(done, 200))
  // 45011 is transient: the core retries the same message object, and the
  // card (previously dropped by the ledger short-circuit) must go out now.
  await handle.send({ key: 'u1', kind: 'direct' }, message)
  assert.ok(await until(() => fake.packets.some(packet => packet.body?.template_card !== undefined)), 'the retried card went out instead of being dropped')
})


// ---- W34/S5: a card submission opens a typing stream for the answer ----

test('an accepted card submission opens a typing stream and the answer closes it', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const actions = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: async a => { actions.push(a); return true }, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  // Question card out first (plain send), then the user submits it.
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'Which model?', buttons: [{ data: 'q:q1:0', label: 'Qwen' }, { data: 'q:q1:1', label: 'DeepSeek' }] })
  const card = await until(() => fake.packets.find(packet => packet.body?.template_card !== undefined))
  fake.push(ws, {
    cmd: 'aibot_event_callback', headers: { req_id: 'req-submit' },
    body: { msgid: 'm-submit', chattype: 'single', from: { userid: 'u1' },
      event: { eventtype: 'template_card_event', task_id: card.body.template_card.task_id,
        selected_items: { selected_item: [{ option_ids: { option_id: ['q:q1:1'] } }] } } },
  })
  // Accepted: grey-out + a placeholder stream on the event's req_id.
  await until(() => fake.packets.some(packet => packet.cmd === 'aibot_respond_update_msg'))
  const placeholder = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_respond_msg' && packet.body?.msgtype === 'stream' && packet.body.stream?.finish === false))
  assert.ok(placeholder, 'placeholder frame exists')
  assert.equal(placeholder.body.stream.id.startsWith('dsbot_s_'), true)
  // The answer the core generates streams on the SAME stream id, over the
  // event's req_id, and send() closes that same bubble with the full text.
  handle.onReplyStream('u1', 'The answer is DeepSeek', 'chunk')
  const typing = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_respond_msg' && packet.body?.stream?.finish === false && packet.body.stream?.content === 'The answer is DeepSeek'))
  assert.ok(typing, 'the reply streams on the event-opened stream')
  assert.equal(typing.headers.req_id, 'req-submit', 'the typing frame rides the event req_id')
  assert.equal(typing.body.stream.id, placeholder.body.stream.id, 'the same stream id grows')
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'The answer is DeepSeek', replyOfSession: 'sess-submit' })
  const finish = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_respond_msg' && packet.body?.stream?.finish === true))
  assert.ok(finish, 'the answer closes the stream')
  assert.equal(finish.headers.req_id, 'req-submit', 'the finish rides the event req_id')
  assert.equal(finish.body.stream.id, placeholder.body.stream.id, 'the same stream id is closed')
  assert.equal(finish.body.stream.content, 'The answer is DeepSeek')
})

// Replay guard: the same event msgid must not open a second stream.
test('a replayed card event does not open a second stream', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const actions = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: async a => { actions.push(a); return true }, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'Which model?', buttons: [{ data: 'q:q1:0', label: 'Qwen' }] })
  const card = await until(() => fake.packets.find(packet => packet.body?.template_card !== undefined))
  const event = {
    cmd: 'aibot_event_callback', headers: { req_id: 'req-ev' },
    body: { msgid: 'm-ev-replay', chattype: 'single', from: { userid: 'u1' },
      event: { eventtype: 'template_card_event', task_id: card.body.template_card.task_id,
        selected_items: { selected_item: [{ option_ids: { option_id: ['q:q1:0'] } }] } } },
  }
  fake.push(ws, event)
  await until(() => fake.packets.some(packet => packet.cmd === 'aibot_respond_update_msg'))
  fake.push(ws, { ...event, headers: { req_id: 'req-ev-2' } })
  await new Promise(done => setTimeout(done, 250))
  assert.equal(actions.length, 1, 'the replayed event ran the action once')
  const streams = fake.packets.filter(packet => packet.body?.msgtype === 'stream')
  assert.equal(streams.length, 1, 'the replayed event did not stack a second stream')
})

// ---- W38: cross-turn typing ledger reset ----

// The typing ledger (lastAt/lastLen) must reset at the turn boundary: after a
// long answer the held lastLen equals the previous reply's length, and a new
// turn's short deltas would sit under the min-delta gate until the new text
// outgrew the old residue — the user saw "first question not streaming,
// second one streaming" exactly because of this.
test('a new turn after a shorter answer streams its longer answer on the new req_id', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const handle = wecom.connect(FIELDS, { ...env(fake), config: { ...env(fake).config, streamThrottleMs: 300 } }, { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-t1' }, body: { msgid: 'm-t1', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'first question' } } })
  await new Promise(done => setTimeout(done, 120))
  // Turn 1: a 30-char answer streams its length into the ledger.
  const short1 = 'A'.repeat(30)
  handle.onReplyStream('u1', short1, 'chunk')
  await until(() => fake.packets.some(packet => packet.headers?.req_id === 'req-t1' && packet.body?.stream?.content === short1))
  // Turn boundary: a NEW inbound message closes turn 1's stream (finish with
  // the tail) and resets the ledger.
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-t2' }, body: { msgid: 'm-t2', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'longer follow-up' } } })
  await new Promise(done => setTimeout(done, 150))
  // P-A fix: no tail finish is sent — the bubble stays at its partial state
  // instead of showing a truncated mid-sentence answer.
  assert.equal(fake.packets.some(packet => packet.body?.msgtype === 'stream' && packet.body.stream?.finish === true && packet.body.stream?.content === short1), false, 'no tail finish truncates the visible answer')
  // Turn 2 is LONGER than turn 1 (45 > 30): only the turn-boundary removal
  // makes it stream immediately, and it must ride the NEW callback's req_id
  // rather than the previous turn's.
  const long2 = 'B'.repeat(45)
  handle.onReplyStream('u1', long2, 'chunk')
  const frame = await until(() => fake.packets.find(packet => packet.body?.msgtype === 'stream' && packet.body.stream?.content === long2))
  assert.ok(frame, 'the longer answer streamed immediately after the reset')
  assert.equal(frame.headers.req_id, 'req-t2', 'the new turn streams on its own callback req_id')
})

// ---- W40: lifecycle state machine (per design docs/plans/2026-12-09) ----

// Stream lifecycle: the first frame opens the stream unfinished, and the
// closing frame finishes it with the final answer. WeCom's stream protocol has
// no `state` field, so wire frames must omit it.
test('stream lifecycle: first frame opens unfinished and the finish frame closes with the final answer', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-sm' }, body: { msgid: 'm-sm', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hello' } } })
  await new Promise(done => setTimeout(done, 120))
  handle.onReplyStream('u1', 'first chunk', 'chunk')
  await until(() => fake.packets.some(packet => packet.body?.msgtype === 'stream' && packet.body.stream?.finish === false))
  const open = fake.packets.find(packet => packet.body?.msgtype === 'stream' && packet.body.stream?.finish === false)
  assert.equal(open.body.stream.finish, false, 'the first frame opens unfinished')
  assert.equal(Object.hasOwn(open.body.stream, 'state'), false, 'wire stream frames omit the undefined state field')
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'The complete final answer', replyOfSession: 'sess-sm' })
  await until(() => fake.packets.some(packet => packet.body?.stream?.finish === true))
  const fin = fake.packets.find(packet => packet.body?.stream?.finish === true)
  assert.equal(fin.body.stream.finish, true, 'the closing frame finishes the stream')
  assert.equal(Object.hasOwn(fin.body.stream, 'state'), false, 'wire stream frames omit the undefined state field')
})

// C1/C3: a new inbound message closes the previous turn's stream and resets
// the ledger — the next turn's short answer streams immediately.
test('stream state machine: turn boundary resets the ledger for the next turn', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const handle = wecom.connect(FIELDS, { ...env(fake), config: { ...env(fake).config, streamThrottleMs: 300 } }, { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-t1' }, body: { msgid: 'm-t1', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'first question' } } })
  await new Promise(done => setTimeout(done, 120))
  const short1 = 'A'.repeat(30)
  handle.onReplyStream('u1', short1, 'chunk')
  await until(() => fake.packets.some(packet => packet.headers?.req_id === 'req-t1' && packet.body?.stream?.content === short1))
  // Turn boundary: a new inbound message closes the previous stream.
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-t2' }, body: { msgid: 'm-t2', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'follow-up' } } })
  await new Promise(done => setTimeout(done, 150))
  // Turn 2 is LONGER than turn 1: only the boundary removal makes it stream
  // immediately, and it must be on the NEW callback's req_id.
  const long2 = 'B'.repeat(45)
  handle.onReplyStream('u1', long2, 'chunk')
  const frame = await until(() => fake.packets.find(packet => packet.body?.msgtype === 'stream' && packet.body.stream?.content === long2))
  assert.ok(frame, 'the longer answer streamed immediately after the boundary reset')
  assert.equal(frame.headers.req_id, 'req-t2', 'the next turn streams on the new callback req_id')
})

// Adapter-level check of the closure hook the core calls on turn/end / session
// release: onReplyStreamEnd finishes the open bubble and nothing re-opens it.
test('the adapter onReplyStreamEnd hook finishes the open bubble and nothing re-opens it', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  // Simulate: a send completed (reopen placeholder created) then turn ends.
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-typing' }, body: { msgid: 'm-typing', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hello' } } })
  await new Promise(done => setTimeout(done, 120))
  handle.onReplyStream('u1', 'interim answer', 'chunk')
  await until(() => fake.packets.some(packet => packet.body?.msgtype === 'stream' && packet.body.stream?.finish === false))
  handle.onReplyStreamEnd('u1', 'interim answer')
  await new Promise(done => setTimeout(done, 300))
  assert.equal(fake.packets.some(packet => packet.body?.stream?.finish === true), true, 'the turn/end closure finished the bubble')
  // No further typing frames after the closure.
  const afterClose = fake.packets.filter(packet => packet.body?.msgtype === 'stream' && packet.body.stream?.finish === false).length
  await new Promise(done => setTimeout(done, 300))
  assert.equal(fake.packets.filter(packet => packet.body?.msgtype === 'stream' && packet.body.stream?.finish === false).length, afterClose, 'no reopen after closure')
})

// C8: msgid replay at the state machine entrance is deduped — the state does
// not change on a replayed trigger.
test('stream state machine: replayed msgid does not transition', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: async () => true, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'Which model?', buttons: [{ data: 'q:q1:0', label: 'Qwen' }] })
  const card = await until(() => fake.packets.find(packet => packet.body?.template_card !== undefined))
  const event = {
    cmd: 'aibot_event_callback', headers: { req_id: 'req-s5' },
    body: { msgid: 'm-s5', chattype: 'single', from: { userid: 'u1' },
      event: { eventtype: 'template_card_event', task_id: card.body.template_card.task_id,
        selected_items: { selected_item: [{ option_ids: { option_id: ['q:q1:0'] } }] } } },
  }
  fake.push(ws, event)
  assert.ok(await until(() => fake.packets.some(packet => packet.cmd === 'aibot_respond_update_msg')), 'the first event greyed the card out')
  assert.ok(await until(() => fake.packets.some(packet => packet.body?.msgtype === 'stream' && packet.body.stream?.finish === false)), 'the first event opened the placeholder stream')
  const before = fake.packets.length
  fake.push(ws, { ...event, headers: { req_id: 'req-s5-2' } })
  await new Promise(done => setTimeout(done, 200))
  assert.equal(fake.packets.length, before, 'the replayed msgid put nothing new on the wire')
})

// ---- W43: consecutive-message truncation fix ----

// P-A regression: a follow-up message arriving while the bot is still
// generating must NOT truncate the visible answer mid-sentence — the
// bubble stays at its partial state (no tail finish) and the follow-up
// turn's reply arrives as a separate complete message.
test('a follow-up message does not truncate the previous answer mid-sentence', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-t1' }, body: { msgid: 'm-t1', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'first question' } } })
  await new Promise(done => setTimeout(done, 120))
  const long1 = 'A'.repeat(300)
  handle.onReplyStream('u1', long1, 'chunk')
  await until(() => fake.packets.some(packet => packet.body?.stream?.content === long1))
  // Follow-up message while turn 1 is still generating.
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-t2' }, body: { msgid: 'm-t2', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'follow-up' } } })
  await new Promise(done => setTimeout(done, 150))
  // The tail finish must NOT be sent (it would truncate the visible answer).
  const tailFinish = fake.packets.find(packet => packet.body?.msgtype === 'stream' && packet.body.stream?.finish === true && packet.body.stream?.content === long1)
  assert.equal(tailFinish, undefined, 'no tail finish truncates the visible answer')
  // The follow-up turn's reply arrives as a complete message via the chunk loop.
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'Follow-up answer complete', replyOfSession: 'sess-t2' })
  assert.ok(await until(() => fake.packets.some(packet => packet.body?.msgtype === 'markdown' && packet.body.markdown?.content === 'Follow-up answer complete')), 'the follow-up reply arrived as a complete separate message')
})

test('WeCom check() rejects immediately when the socket closes before answering subscribe', async (t) => {
  const wss = await fakeWsServer({
    checkUpgrade: () => undefined,
    onSocket(ws) {
      ws.on('message', () => ws.close(1008, 'kicked'))
    },
  })
  t.after(() => wss.close())
  const started = Date.now()
  await assert.rejects(
    () => wecom.check(FIELDS, { fetch: globalThis.fetch, config: { gateway: wss.url } }),
    error => /closed before answering/.test(error.message),
  )
  assert.ok(Date.now() - started < 3_000, 'check() rejected immediately on close instead of waiting 10s')
})

test('WeCom handles disconnected_event, parses inbound quotes, skips redundant ready on send receipts, and guards invalid media', async (t) => {
  const fake = await fakeWecom()
  const messages = []
  const statuses = []
  const warns = []
  const key = randomBytes(32)
  const mediaEnv = {
    ...env(fake),
    config: { gateway: fake.url, subscribeTimeoutMs: Infinity, sendTimeoutMs: NaN },
    log: { warn: (...args) => warns.push(args.join(' ')) },
    fetch: async () => ({ ok: true, headers: { get: () => null }, arrayBuffer: async () => Buffer.from('short-not-16-bytes') }),
  }
  const handle = wecom.connect(FIELDS, mediaEnv, {
    onMessage: async msg => { messages.push(msg) },
    onAction: () => {},
    onStatus: status => statuses.push(status),
  })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(s => s.state === 'ready'))

  // Outbound receipts do NOT emit redundant ready events, and template_card slices code-point safely.
  await handle.send({ key: 'u1', kind: 'direct' }, {
    text: `🚀${'🎉'.repeat(110)}`,
    buttons: [{ data: 'b1', label: `🔥${'👍'.repeat(35)}` }],
  })
  assert.equal(statuses.filter(s => s.state === 'ready').length, 1, 'send receipt did not emit extra ready status')
  const cardSend = fake.packets.findLast(p => p.cmd === 'aibot_send_msg')
  assert.equal(cardSend.body.msgtype, 'template_card')
  assert.equal(Array.from(cardSend.body.template_card.main_title.title).length, 100)
  assert.ok(!/[\uD800-\uDBFF]$/.test(cardSend.body.template_card.main_title.title))
  assert.equal(Array.from(cardSend.body.template_card.button_selection.option_list[0].text).length, 30)
  assert.ok(!/[\uD800-\uDBFF]$/.test(cardSend.body.template_card.button_selection.option_list[0].text))

  // Inbound quotes (text, voice, mixed) are parsed into quote: { ids: [], text }.
  fake.push(ws, {
    cmd: 'aibot_msg_callback',
    headers: { req_id: 'req-q1' },
    body: {
      msgid: 'm-q1', msgtype: 'text', chattype: 'single', from: { userid: 'u1' },
      text: { content: 'follow up' },
      quote: { msgtype: 'text', text: { content: 'quoted original' } },
    },
  })
  fake.push(ws, {
    cmd: 'aibot_msg_callback',
    headers: { req_id: 'req-q2' },
    body: {
      msgid: 'm-q2', msgtype: 'text', chattype: 'single', from: { userid: 'u1' },
      text: { content: 'about voice' },
      quote: { msgtype: 'voice', voice: { content: 'quoted voice text' } },
    },
  })
  fake.push(ws, {
    cmd: 'aibot_msg_callback',
    headers: { req_id: 'req-q3' },
    body: {
      msgid: 'm-q3', msgtype: 'text', chattype: 'single', from: { userid: 'u1' },
      text: { content: 'about mixed' },
      quote: { msgtype: 'mixed', mixed: { msg_item: [{ msgtype: 'text', text: { content: 'line A' } }, { msgtype: 'text', text: { content: 'line B' } }] } },
    },
  })
  // Non-HTTP media URL and non-multiple-of-16 ciphertext are skipped with warnings (no crash).
  fake.push(ws, {
    cmd: 'aibot_msg_callback',
    headers: { req_id: 'req-bad-url' },
    body: { msgid: 'm-bad-url', msgtype: 'image', chattype: 'single', from: { userid: 'u1' }, image: { url: 'file:///etc/passwd', aeskey: key.toString('base64') } },
  })
  fake.push(ws, {
    cmd: 'aibot_msg_callback',
    headers: { req_id: 'req-bad-len' },
    body: { msgid: 'm-bad-len', msgtype: 'image', chattype: 'single', from: { userid: 'u1' }, image: { url: 'https://wwcdn.weixin.qq.com/short', aeskey: key.toString('base64') } },
  })
  await until(() => messages.length === 5)
  assert.deepEqual(messages.find(m => m.messageId === 'm-q1').quote, { ids: [], text: 'quoted original' })
  assert.deepEqual(messages.find(m => m.messageId === 'm-q2').quote, { ids: [], text: 'quoted voice text' })
  assert.deepEqual(messages.find(m => m.messageId === 'm-q3').quote, { ids: [], text: 'line A\nline B' })
  assert.ok(warns.some(w => /invalid URL/.test(w)))
  assert.ok(warns.some(w => /not a multiple of 16/.test(w)))

  // disconnected_event logs warning and surfaces error status.
  fake.push(ws, {
    cmd: 'aibot_event_callback',
    headers: { req_id: 'req-disc' },
    body: { event: { event_type: 'disconnected_event', disconnected_event: { reason: 'replaced by another client' } } },
  })
  await until(() => statuses.some(s => s.state === 'error' && /replaced by another client/.test(s.error)))
  assert.ok(warns.some(w => /disconnected_event/.test(w)))
})

test('WeCom preserves previousMessageId when passive receipt omits msgid and scopes delivered ledger by chatKey', async (t) => {
  const sentPackets = []
  let activeCount = 0
  let passiveCount = 0
  const wss = await fakeWsServer({
    checkUpgrade: () => undefined,
    onSocket(ws) {
      ws.on('message', (raw) => {
        const packet = JSON.parse(raw)
        sentPackets.push(packet)
        if (packet.cmd === 'aibot_subscribe') {
          ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok' }))
          return
        }
        if (packet.cmd === 'aibot_send_msg') {
          activeCount += 1
          ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok', body: { msgid: `active-${activeCount}` } }))
          return
        }
        if (packet.cmd === 'aibot_respond_msg') {
          passiveCount += 1
          // Omit msgid on the second passive chunk to ensure previousMessageId is preserved.
          const body = passiveCount === 1 ? { msgid: 'passive-1' } : {}
          ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok', body }))
        }
      })
    },
  })
  const messages = []
  const handle = wecom.connect(
    FIELDS,
    {
      fetch: globalThis.fetch,
      config: { gateway: wss.url },
      runtime: { get: () => ({}), set: () => {} },
      log: { warn() {} },
    },
    { onMessage: msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} },
  )
  t.after(() => { handle.stop(); wss.close() })
  const ws = await until(() => wss.sockets[0])
  await until(() => sentPackets.some(p => p.cmd === 'aibot_subscribe'))

  ws.send(JSON.stringify({
    cmd: 'aibot_msg_callback',
    headers: { req_id: 'req-u1' },
    body: { msgid: 'm-1', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hi' } },
  }))
  await until(() => messages.length === 1)

  // Two-chunk passive reply: chunk 1 returns passive-1, chunk 2 omits msgid -> must return passive-1, not undefined.
  const longMsg = { text: `${'x'.repeat(3900)}\n\n${'y'.repeat(400)}` }
  const res = await handle.send({ key: 'u1', kind: 'direct' }, longMsg)
  assert.equal(res.messageId, 'passive-1', 'passive receipt omitting msgid must preserve previousMessageId')
  assert.equal(passiveCount, 2)

  // Delivered ledger is keyed by chatKey too: partial failure on u1 does not skip chunk 1 when same message object goes to u2.
  let failNextActive = true
  const wss2 = await fakeWsServer({
    checkUpgrade: () => undefined,
    onSocket(ws2) {
      ws2.on('message', (raw) => {
        const packet = JSON.parse(raw)
        if (packet.cmd === 'aibot_subscribe') {
          ws2.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok' }))
          return
        }
        if (packet.cmd === 'aibot_send_msg') {
          if (packet.body.chatid === 'u1' && packet.body.markdown.content.includes('y') && failNextActive) {
            failNextActive = false
            ws2.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 45009, errmsg: 'rate limit' }))
            return
          }
          ws2.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok', body: { msgid: `ok-${packet.body.chatid}` } }))
        }
      })
    },
  })
  const sentToU2 = []
  const origSend = wss2
  t.after(() => origSend.close())
  const handle2 = wecom.connect(
    FIELDS,
    { fetch: globalThis.fetch, config: { gateway: wss2.url }, runtime: { get: () => ({}), set: () => {} }, log: { warn() {} } },
    { onMessage: () => {}, onAction: () => {}, onStatus: () => {} },
  )
  t.after(() => handle2.stop())
  const ws2 = await until(() => wss2.sockets[0])
  ws2.on('message', (raw) => {
    const p = JSON.parse(raw)
    if (p.cmd === 'aibot_send_msg' && p.body.chatid === 'u2') sentToU2.push(p.body.markdown.content)
  })
  await until(() => wss2.sockets.length === 1)
  await new Promise(r => setTimeout(r, 30))

  const sharedMsg = { text: `${'x'.repeat(3900)}\n\n${'y'.repeat(400)}` }
  await assert.rejects(() => handle2.send({ key: 'u1', kind: 'direct' }, sharedMsg), err => /rate limit/.test(err.message))
  await handle2.send({ key: 'u2', kind: 'direct' }, sharedMsg)
  assert.equal(sentToU2.length, 2, 'reusing message object on another chat delivers all chunks instead of skipping chunk 0')

  // disconnected_event over a live socket marks any in-flight send as unknown: true.
  const wss3 = await fakeWsServer({
    checkUpgrade: () => undefined,
    onSocket(ws3) {
      ws3.on('message', (raw) => {
        const packet = JSON.parse(raw)
        if (packet.cmd === 'aibot_subscribe') {
          ws3.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok' }))
        }
        if (packet.cmd === 'aibot_send_msg') {
          ws3.send(JSON.stringify({
            cmd: 'aibot_event_callback',
            headers: { req_id: 'req-kick' },
            body: { event: { event_type: 'disconnected_event', disconnected_event: { reason: 'kicked' } } },
          }))
        }
      })
    },
  })
  t.after(() => wss3.close())
  const statuses3 = []
  const handle3 = wecom.connect(
    FIELDS,
    { fetch: globalThis.fetch, config: { gateway: wss3.url }, runtime: { get: () => ({}), set: () => {} }, log: { warn() {} } },
    { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses3.push(s) },
  )
  t.after(() => handle3.stop())
  await until(() => statuses3.some(s => s.state === 'ready'))
  await assert.rejects(
    () => handle3.send({ key: 'u1', kind: 'direct' }, { text: 'in flight before kick' }),
    error => error.unknown === true && /disconnected before send/.test(error.message),
  )

  // Ordinary peer/server close while a transmitted frame awaits receipt marks unknown: true.
  const wss4 = await fakeWsServer({
    checkUpgrade: () => undefined,
    onSocket(ws4) {
      ws4.on('message', (raw) => {
        const packet = JSON.parse(raw)
        if (packet.cmd === 'aibot_subscribe') {
          ws4.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok' }))
        }
        if (packet.cmd === 'aibot_send_msg') {
          ws4.close(1001, 'gateway restart')
        }
      })
    },
  })
  t.after(() => wss4.close())
  const statuses4 = []
  const handle4 = wecom.connect(
    FIELDS,
    { fetch: globalThis.fetch, config: { gateway: wss4.url }, runtime: { get: () => ({}), set: () => {} }, log: { warn() {} } },
    { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses4.push(s) },
  )
  t.after(() => handle4.stop())
  await until(() => statuses4.some(s => s.state === 'ready'))
  await assert.rejects(
    () => handle4.send({ key: 'u1', kind: 'direct' }, { text: 'in flight before peer close' }),
    error => error.unknown === true && /closed before send was acknowledged/.test(error.message),
  )
})

test('a timed-out typing frame retires its req_id so the final reply cannot reuse it', async (t) => {
  const sentPackets = []
  const wss = await fakeWsServer({
    checkUpgrade: () => undefined,
    onSocket(ws) {
      ws.on('message', (raw) => {
        const packet = JSON.parse(raw)
        sentPackets.push(packet)
        const ack = (body) => ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok', ...(body ? { body } : {}) }))
        if (packet.cmd === 'aibot_subscribe') { ack(); return }
        if (packet.cmd === 'aibot_respond_msg') {
          if (packet.body?.msgtype === 'stream') return // withhold the typing frame's ack
          ack({ msgid: 'm-passive' })
          return
        }
        if (packet.cmd === 'aibot_send_msg') ack({ msgid: 'm-active' })
      })
    },
  })
  const statuses = []
  const messages = []
  const baseEnv = env({ url: wss.url, close: () => wss.close() })
  const handle = wecom.connect(FIELDS, { ...baseEnv, config: { ...baseEnv.config, sendTimeoutMs: 100 } }, {
    onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: s => statuses.push(s),
  })
  t.after(() => { handle.stop(); wss.close() })
  const ws = await until(() => wss.sockets[0])
  await until(() => statuses.some(s => s.state === 'ready'))
  ws.send(JSON.stringify({ cmd: 'aibot_msg_callback', headers: { req_id: 'req-typing-timeout' }, body: { msgid: 'm-typing-timeout', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hi' } } }))
  await until(() => messages.length === 1)
  handle.onReplyStream('u1', 'partial typing', 'chunk')
  await until(() => sentPackets.some(p => p.cmd === 'aibot_respond_msg' && p.body?.msgtype === 'stream'))
  await new Promise(done => setTimeout(done, 350)) // the typing frame times out ambiguously
  const sent = await handle.send({ key: 'u1', kind: 'direct' }, { text: 'final answer' })
  assert.equal(sent.messageId, 'm-active', 'the final reply fell back to an active send')
  assert.equal(
    sentPackets.filter(p => p.cmd === 'aibot_respond_msg' && p.headers?.req_id === 'req-typing-timeout').length,
    1,
    'the timed-out typing req_id is retired and never reused by the final reply',
  )
  assert.equal(sentPackets.some(p => p.cmd === 'aibot_send_msg' && p.body?.chatid === 'u1'), true)
})

test('a card send failure after an ambiguous finish rejects so the core retries only the card', async (t) => {
  const sentPackets = []
  let cardAttempts = 0
  const wss = await fakeWsServer({
    checkUpgrade: () => undefined,
    onSocket(ws) {
      ws.on('message', (raw) => {
        const packet = JSON.parse(raw)
        sentPackets.push(packet)
        const send = (reply) => ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, ...reply }))
        if (packet.cmd === 'aibot_subscribe') { send({ errcode: 0, errmsg: 'ok' }); return }
        if (packet.cmd === 'aibot_respond_msg') {
          if (packet.body?.msgtype === 'stream') {
            if (packet.body.stream?.finish === true) return // ambiguous finish: no receipt
            send({ errcode: 0, errmsg: 'ok', body: { msgid: 'm-stream' } })
            return
          }
          send({ errcode: 0, errmsg: 'ok', body: { msgid: 'm-passive' } })
          return
        }
        if (packet.cmd === 'aibot_send_msg') {
          if (packet.body?.msgtype === 'template_card') {
            cardAttempts += 1
            if (cardAttempts === 1) { send({ errcode: 45009, errmsg: 'api freq out of limit' }); return }
            send({ errcode: 0, errmsg: 'ok', body: { msgid: 'm-card' } })
            return
          }
          send({ errcode: 0, errmsg: 'ok', body: { msgid: 'm-active' } })
        }
      })
    },
  })
  const statuses = []
  const messages = []
  const baseEnv = env({ url: wss.url, close: () => wss.close() })
  const handle = wecom.connect(FIELDS, { ...baseEnv, config: { ...baseEnv.config, sendTimeoutMs: 100 } }, {
    onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: s => statuses.push(s),
  })
  t.after(() => { handle.stop(); wss.close() })
  const ws = await until(() => wss.sockets[0])
  await until(() => statuses.some(s => s.state === 'ready'))
  ws.send(JSON.stringify({ cmd: 'aibot_msg_callback', headers: { req_id: 'req-card-stream' }, body: { msgid: 'm-card-stream', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hi' } } }))
  await until(() => messages.length === 1)
  handle.onReplyStream('u1', 'partial draft', 'chunk')
  await until(() => sentPackets.some(p => p.cmd === 'aibot_respond_msg' && p.body?.msgtype === 'stream'))
  const message = { text: 'Complete answer', buttons: [{ data: 'q:q1:0', label: 'A' }] }
  await assert.rejects(() => handle.send({ key: 'u1', kind: 'direct' }, message), /api freq out of limit/)
  await handle.send({ key: 'u1', kind: 'direct' }, message)
  assert.equal(cardAttempts, 2, 'the retry sends the card again')
  assert.equal(sentPackets.some(p => p.body?.msgtype === 'markdown'), false, 'the retry does not duplicate the streamed text')
})

// ---- Review round on 4c2afe8 ----

// P1: a superseded stream's in-flight frame must neither throttle the chat nor
// delete the newer turn's entry, and must not re-arm itself after resolving.
test('a superseded stream frame neither throttles nor deletes the next turn', async (t) => {
  const fake = await fakeWecom({
    ackDelayMs: 100,
    respondReply: packet => (packet.body?.msgtype === 'stream' && packet.body.stream?.content === 'turn one'
      ? { errcode: 45011, errmsg: 'rate limited' }
      : { errcode: 0, errmsg: 'ok' }),
  })
  const statuses = []
  const handle = wecom.connect(FIELDS, { ...env(fake), config: { ...env(fake).config, streamThrottleMs: 30 } }, { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-t1' }, body: { msgid: 'm-t1', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'first' } } })
  await new Promise(done => setTimeout(done, 60))
  handle.onReplyStream('u1', 'turn one', 'chunk')
  await until(() => fake.packets.some(packet => packet.body?.stream?.content === 'turn one'))
  // A new message arrives while turn one's frame is still unacknowledged: it
  // closes turn one's stream, then turn two opens its own on the new req_id.
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-t2' }, body: { msgid: 'm-t2', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'second' } } })
  await new Promise(done => setTimeout(done, 40))
  handle.onReplyStream('u1', 'turn two', 'chunk')
  await until(() => fake.packets.some(packet => packet.headers?.req_id === 'req-t2' && packet.body?.stream?.content === 'turn two'))
  await new Promise(done => setTimeout(done, 250)) // turn one's refusal lands after the switch
  const grown = 'turn two keeps growing with a lot more text added now'
  handle.onReplyStream('u1', grown, 'chunk')
  assert.ok(await until(() => fake.packets.some(packet => packet.headers?.req_id === 'req-t2' && packet.body?.stream?.content === grown)), 'the next turn still streams after the superseded frame is refused')
  assert.equal(fake.packets.filter(packet => packet.body?.stream?.content === 'turn one').length, 1, 'no stale frame from the superseded stream was re-sent')
})

// P1: a stream frame that resolves after a newer turn took the chat must not
// schedule a stale typing frame on its old req_id.
test('a superseded stream frame that resolves late does not re-arm a timer', async (t) => {
  const fake = await fakeWecom({ ackDelayMs: 120 })
  const statuses = []
  const handle = wecom.connect(FIELDS, { ...env(fake), config: { ...env(fake).config, streamThrottleMs: 30 } }, { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-t1' }, body: { msgid: 'm-t1', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'first' } } })
  await new Promise(done => setTimeout(done, 60))
  handle.onReplyStream('u1', 'turn one', 'chunk', 'sess-one')
  await until(() => fake.packets.some(packet => packet.body?.stream?.content === 'turn one'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-t2' }, body: { msgid: 'm-t2', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'second' } } })
  await new Promise(done => setTimeout(done, 40))
  handle.onReplyStream('u1', 'turn two', 'chunk', 'sess-two')
  assert.ok(await until(() => fake.packets.some(packet => packet.headers?.req_id === 'req-t2' && packet.body?.stream?.content === 'turn two')), 'the new turn opened its own stream')
  // More text for the OLD session arrives after the switch — longer than the
  // current text by more than the 30-char delta gate, so only the owner filter
  // can keep it out: it must be ignored, not written into the new bubble.
  handle.onReplyStream('u1', 'turn one extended with stale text and even more words here', 'chunk', 'sess-one')
  await new Promise(done => setTimeout(done, 350))
  assert.equal(fake.packets.some(packet => packet.body?.stream?.content === 'turn one extended with stale text and even more words here'), false, 'no stale typing frame was scheduled')
  const turnTwo = fake.packets.filter(packet => packet.headers?.req_id === 'req-t2' && packet.body?.msgtype === 'stream').at(-1)
  assert.equal(turnTwo.body.stream.content, 'turn two', 'the new bubble kept its own text')
})

// P1: an event whose action threw is not marked seen — the gateway replay runs
// the action again (and greys the card out once accepted).
test('an event whose action threw is not marked seen and a replay runs it again', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  let calls = 0
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: async () => { calls += 1; if (calls === 1) throw new Error('transient failure'); return true }, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'Which model?', buttons: [{ data: 'q:q1:0', label: 'A' }] })
  const card = await until(() => fake.packets.find(packet => packet.body?.template_card !== undefined))
  const event = {
    cmd: 'aibot_event_callback', headers: { req_id: 'req-retry' },
    body: { msgid: 'm-ev-retry', chattype: 'single', from: { userid: 'u1' }, event: { eventtype: 'template_card_event', task_id: card.body.template_card.task_id, selected_items: { selected_item: [{ option_ids: { option_id: ['q:q1:0'] } }] } } },
  }
  fake.push(ws, event)
  await until(() => calls === 1)
  await new Promise(done => setTimeout(done, 80))
  assert.equal(fake.packets.some(packet => packet.cmd === 'aibot_respond_update_msg'), false, 'the failed action did not grey the card out')
  fake.push(ws, { ...event, headers: { req_id: 'req-retry-2' } })
  assert.ok(await until(() => calls === 2), 'the replay ran the action again')
  assert.ok(await until(() => fake.packets.some(packet => packet.cmd === 'aibot_respond_update_msg' && packet.headers?.req_id === 'req-retry-2')), 'the accepted replay greyed the card out')
})

// P1: a grey-out that was not acknowledged is not marked seen — the replay
// retries the grey-out and opens the stream only after it lands.
test('a failed grey-out is retried on replay and opens the stream once acknowledged', async (t) => {
  let greyAttempts = 0
  const fake = await fakeWecom({ respondReply: packet => {
    if (packet.cmd === 'aibot_respond_update_msg') {
      greyAttempts += 1
      return greyAttempts === 1 ? { errcode: 45011, errmsg: 'rate limited' } : { errcode: 0, errmsg: 'ok' }
    }
    return { errcode: 0, errmsg: 'ok' }
  } })
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: async () => true, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'Which model?', buttons: [{ data: 'q:q1:0', label: 'A' }] })
  const card = await until(() => fake.packets.find(packet => packet.body?.template_card !== undefined))
  const event = {
    cmd: 'aibot_event_callback', headers: { req_id: 'req-grey' },
    body: { msgid: 'm-ev-grey', chattype: 'single', from: { userid: 'u1' }, event: { eventtype: 'template_card_event', task_id: card.body.template_card.task_id, selected_items: { selected_item: [{ option_ids: { option_id: ['q:q1:0'] } }] } } },
  }
  fake.push(ws, event)
  await until(() => greyAttempts === 1)
  await new Promise(done => setTimeout(done, 80))
  assert.equal(fake.packets.some(packet => packet.body?.msgtype === 'stream'), false, 'no stream opened before the grey-out landed')
  fake.push(ws, { ...event, headers: { req_id: 'req-grey-2' } })
  assert.ok(await until(() => greyAttempts === 2), 'the replay retried the grey-out')
  assert.ok(await until(() => fake.packets.some(packet => packet.body?.msgtype === 'stream' && packet.body.stream?.finish === false)), 'the stream opened after the grey-out was acknowledged')
})

// P2: a second session streaming into the same chat (another Bot in a group)
// does not overwrite the owner's bubble, and its send() does not close it.
test('a second session in the same chat does not overwrite or close the owned stream', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const handle = wecom.connect(FIELDS, { ...env(fake), config: { ...env(fake).config, streamThrottleMs: 30 } }, { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-g' }, body: { msgid: 'm-g', msgtype: 'text', chattype: 'group', chatid: 'g1', from: { userid: 'u1' }, text: { content: '@bot hi' } } })
  await new Promise(done => setTimeout(done, 100))
  handle.onReplyStream('g1', 'first bot answer', 'chunk', 'sess-a')
  await until(() => fake.packets.some(packet => packet.headers?.req_id === 'req-g' && packet.body?.stream?.content === 'first bot answer'))
  // Longer by more than STREAM_MIN_DELTA and past the 30ms throttle: only the
  // owner filter can keep this foreign delta out of the bubble.
  const second = 'second bot answer with a lot more extra words to pass the delta gate'
  handle.onReplyStream('g1', second, 'chunk', 'sess-b')
  await new Promise(done => setTimeout(done, 220))
  assert.equal(fake.packets.some(packet => packet.body?.stream?.content === second), false, 'the second session did not overwrite the owned bubble')
  const last = fake.packets.filter(packet => packet.headers?.req_id === 'req-g' && packet.body?.msgtype === 'stream').at(-1)
  assert.equal(last.body.stream.content, 'first bot answer', 'the owner text stayed in the bubble')
  // The second session's reply goes out as ordinary markdown and leaves the bubble open.
  await handle.send({ key: 'g1', kind: 'group' }, { text: 'second reply', replyOfSession: 'sess-b' })
  assert.equal(fake.packets.some(packet => packet.body?.stream?.finish === true), false, 'the foreign reply did not close the bubble')
  assert.ok(fake.packets.some(packet => packet.body?.msgtype === 'markdown' && packet.body.markdown?.content === 'second reply'), 'the foreign reply went out as markdown')
  // The owner's turn ending closes it.
  handle.onReplyStreamEnd('g1', 'first bot answer', 'sess-a')
  assert.ok(await until(() => fake.packets.some(packet => packet.body?.stream?.finish === true)), 'the owner closed the bubble')
})

// P2: an approval whose command contains shell operators keeps the untouched
// text in the detail message; a shown short path is not repeated in the desc.
test('an approval with shell operators sends the raw detail; a short path is not duplicated', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => statuses.some(status => status.state === 'ready'))
  const command = 'rm -rf /tmp/a > /tmp/b | tee log'
  await handle.send({ key: 'u1', kind: 'direct' }, { text: `审批请求：执行命令 — 清理临时文件\n${command}`, buttons: [{ data: 'a:a1:allow', label: '允许' }, { data: 'a:a1:reject', label: '拒绝' }] })
  const detail = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_send_msg' && packet.body?.msgtype === 'markdown'))
  assert.ok(detail.body.markdown.content.includes(command), 'the raw command with shell operators is in the detail message')
  const card = await until(() => fake.packets.find(packet => packet.body?.template_card !== undefined))
  assert.ok(fake.packets.indexOf(detail) < fake.packets.indexOf(card), 'the detail precedes the card')
  // With a shortened path, the untouched full path still goes out in the
  // detail message so the approver can see the real parent directory; the
  // desc opens with the short path and never drops a longer path that merely
  // shares its tail.
  const detailsBefore = fake.packets.filter(packet => packet.cmd === 'aibot_send_msg' && packet.body?.msgtype === 'markdown').length
  const cardsBefore = fake.packets.filter(packet => packet.body?.template_card !== undefined).length
  await handle.send({ key: 'u1', kind: 'direct' }, { text: '审批请求：写入文件 — 修改配置\n/srv/a/b/c.txt', buttons: Object.assign([{ data: 'a:a2:allow', label: '允许' }, { data: 'a:a2:reject', label: '拒绝' }], { approvalPath: 'b/c.txt' }) })
  const detail2 = await until(() => { const list = fake.packets.filter(packet => packet.cmd === 'aibot_send_msg' && packet.body?.msgtype === 'markdown'); return list.length > detailsBefore ? list.at(-1) : undefined })
  assert.ok(detail2 && detail2.body.markdown.content.includes('/srv/a/b/c.txt'), 'the shortened path forces a detail with the untouched full path')
  const second = await until(() => { const list = fake.packets.filter(packet => packet.body?.template_card !== undefined); return list.length > cardsBefore ? list.at(-1) : undefined })
  const desc = second.body.template_card.main_title.desc
  assert.ok(desc.startsWith('b/c.txt'), 'the desc opens with the short path')
  assert.ok(desc.includes('/srv/a/b/c.txt'), 'the full path is kept in the desc rather than silently dropped')
})

// Review round on cdd95fc: two different paths sharing a tail must both stay
// visible; a shortened path forces the raw detail message before the card.
test('an approval with two paths sharing a tail keeps both and sends the raw detail', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => statuses.some(status => status.state === 'ready'))
  const text = 'Bot: bash — cp /tmp/safe/run.sh /root/safe/run.sh — deploy'
  await handle.send({ key: 'u1', kind: 'direct' }, { text, buttons: Object.assign([{ data: 'a:a3:allow', label: '允许' }, { data: 'a:a3:reject', label: '拒绝' }], { approvalPath: 'safe/run.sh' }) })
  const detail = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_send_msg' && packet.body?.msgtype === 'markdown'))
  assert.ok(detail && detail.body.markdown.content.includes('/tmp/safe/run.sh') && detail.body.markdown.content.includes('/root/safe/run.sh'), 'both full paths are readable in the detail')
  const card = await until(() => fake.packets.find(packet => packet.body?.template_card !== undefined))
  const desc = card.body.template_card.main_title.desc
  assert.ok(desc.includes('/tmp/safe/run.sh'), 'a longer path sharing the tail is not silently dropped from the desc')
  assert.ok(fake.packets.indexOf(detail) < fake.packets.indexOf(card), 'the detail precedes the card')
})

// Review round on cdd95fc: an in-flight frame from the previous attempt must
// not write its length/time over the reset ledger of a new attempt.
test('an in-flight ack from a previous attempt does not stall the new attempt', async (t) => {
  const fake = await fakeWecom({ ackDelayMs: 180 })
  const statuses = []
  const handle = wecom.connect(FIELDS, { ...env(fake), config: { ...env(fake).config, streamThrottleMs: 30 } }, { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-gen' }, body: { msgid: 'm-gen', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hello' } } })
  await new Promise(done => setTimeout(done, 100))
  handle.onReplyStream('u1', 'A'.repeat(200), 'chunk', 'sess-gen')
  await until(() => fake.packets.some(packet => packet.body?.stream?.content === 'A'.repeat(200)))
  // Tool call resets the attempt while the old frame is still unacknowledged.
  const next = 'B'.repeat(60)
  handle.onReplyStream('u1', next, 'chunk', 'sess-gen')
  assert.ok(await until(() => fake.packets.some(packet => packet.body?.stream?.content === next)), 'the new attempt streams without waiting for the old length')
})

// Review round on cdd95fc: a card send without replyOfSession (another Bot's
// question card, a background approval) must not close the owned typing bubble.
test('a card without replyOfSession leaves an owned typing stream open', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-card-foreign' }, body: { msgid: 'm-card-foreign', msgtype: 'text', chattype: 'group', chatid: 'g1', from: { userid: 'u1' }, text: { content: '@bot hi' } } })
  await new Promise(done => setTimeout(done, 100))
  handle.onReplyStream('g1', 'first bot answer', 'chunk', 'sess-a')
  await until(() => fake.packets.some(packet => packet.body?.stream?.content === 'first bot answer'))
  await handle.send({ key: 'g1', kind: 'group' }, { text: 'another session asks', buttons: [{ data: 'q:q1:0', label: 'A' }] })
  await new Promise(done => setTimeout(done, 100))
  assert.equal(fake.packets.some(packet => packet.body?.stream?.finish === true), false, 'the card did not close the owned bubble')
  assert.ok(fake.packets.some(packet => packet.body?.template_card !== undefined), 'the card still went out')
  handle.onReplyStreamEnd('g1', 'first bot answer', 'sess-a')
  assert.ok(await until(() => fake.packets.some(packet => packet.body?.stream?.finish === true)), 'the owner still closes its bubble')
})

test('WeCom blocks untrusted media SSRF and redirects, allows trusted redirects/CDNs, and aborts stalled body reads on stop()', async (t) => {
  const key = randomBytes(32)
  const aeskey = key.toString('base64')
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x55, 0x66])
  const encryptedPng = encryptMedia(pngBytes, key)

  const canaryHits = []
  const canary = createHttpServer((req, res) => {
    canaryHits.push(req.url)
    res.writeHead(200, { 'content-type': 'application/octet-stream' })
    res.end(encryptedPng)
  })
  await new Promise(resolve => canary.listen(0, '127.0.0.1', resolve))
  const canaryBase = `http://127.0.0.1:${canary.address().port}`

  let stalledStarted = false
  let stalledCancelled = false
  const mediaServer = createHttpServer((req, res) => {
    if (req.url === '/ok') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end(encryptedPng)
      return
    }
    if (req.url === '/redir-canary') {
      res.writeHead(307, { location: `${canaryBase}/stolen` })
      res.end()
      return
    }
    if (req.url === '/redir-trusted') {
      res.writeHead(302, { location: '/ok' })
      res.end()
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise(resolve => mediaServer.listen(0, '127.0.0.1', resolve))
  const mediaPort = mediaServer.address().port
  const mediaBase = `http://127.0.0.1:${mediaPort}`

  const fake = await fakeWecom()
  const prodFetches = []
  const warns = []
  const messages = []
  const fetchImpl = async (url, init) => {
    const href = String(url)
    if (href === `${mediaBase}/stalled`) {
      stalledStarted = true
      return new Response(new ReadableStream({
        pull() { return new Promise(() => {}) },
        cancel() { stalledCancelled = true },
      }), { status: 200, headers: { 'content-type': 'application/octet-stream' } })
    }
    if (href === 'https://qyapi.weixin.qq.com/cgi-bin/media/get?id=1' || href === 'https://wework.qpic.cn/wwpic/1') {
      prodFetches.push(href)
      return new Response(encryptedPng, { status: 200, headers: { 'content-type': 'application/octet-stream' } })
    }
    if (href.startsWith('http://169.254.169.254/')) {
      canaryHits.push(href)
      return new Response(encryptedPng, { status: 200, headers: { 'content-type': 'application/octet-stream' } })
    }
    return globalThis.fetch(url, init)
  }
  const handle = wecom.connect(FIELDS, {
    fetch: fetchImpl,
    config: { gateway: fake.url, cdn: mediaBase },
    runtime: { get: () => ({}), set: () => {} },
    log: { warn: (...args) => warns.push(args.join(' ')) },
  }, { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} })
  t.after(() => {
    handle.stop()
    fake.close()
    mediaServer.closeAllConnections?.()
    mediaServer.close()
    canary.closeAllConnections?.()
    canary.close()
  })
  const ws = await until(() => fake.sockets[0])
  await until(() => fake.packets.some(p => p.cmd === 'aibot_subscribe'))

  fake.push(ws, {
    cmd: 'aibot_msg_callback',
    headers: { req_id: 'req-sec' },
    body: {
      msgid: 'm-sec',
      msgtype: 'mixed',
      chattype: 'single',
      from: { userid: 'u1' },
      mixed: {
        msg_item: [
          { msgtype: 'text', text: { content: 'anchor' } },
          { msgtype: 'image', image: { url: `${canaryBase}/direct`, aeskey } },
          { msgtype: 'image', image: { url: 'http://169.254.169.254/latest/meta-data/', aeskey } },
          { msgtype: 'image', image: { url: `http://u@127.0.0.1:${mediaPort}/ok`, aeskey } },
          { msgtype: 'image', image: { url: `${mediaBase}/redir-canary`, aeskey } },
          { msgtype: 'image', image: { url: `${mediaBase}/redir-trusted`, aeskey } },
          { msgtype: 'image', image: { url: 'https://qyapi.weixin.qq.com/cgi-bin/media/get?id=1', aeskey } },
          { msgtype: 'image', image: { url: 'https://wework.qpic.cn/wwpic/1', aeskey } },
        ],
      },
    },
  })
  await until(() => messages.some(m => m.messageId === 'm-sec'))
  const msg = messages.find(m => m.messageId === 'm-sec')
  assert.equal(msg.text, 'anchor', 'text message still delivered safely')
  assert.equal(canaryHits.length, 0, `untrusted hosts and redirects must never be fetched: ${JSON.stringify(canaryHits)}`)
  assert.equal(msg.images.length, 3, 'trusted redirect and official WeCom CDN media succeed')
  assert.equal(prodFetches.length, 2)
  assert.ok(warns.some(w => /untrusted/i.test(w)), JSON.stringify(warns))

  // Stalled body stream after 200 OK must cancel promptly on stop() because signal is wired into readCappedBytes.
  fake.push(ws, {
    cmd: 'aibot_msg_callback',
    headers: { req_id: 'req-stalled' },
    body: {
      msgid: 'm-stalled',
      msgtype: 'image',
      chattype: 'single',
      from: { userid: 'u2' },
      image: { url: `${mediaBase}/stalled`, aeskey },
    },
  })
  assert.equal(await until(() => stalledStarted, 80), true, 'stalled media download started')
  const stopAt = Date.now()
  handle.stop()
  assert.equal(await until(() => stalledCancelled, 30), true, 'stop() must cancel stalled media body stream via readCappedBytes signal')
  assert.ok(Date.now() - stopAt < 2_000, 'stalled body read aborted promptly')
})

// ---- 2026-12-31 review round: Auto-Review + Margo ----

// A refused placeholder stream must not produce a phantom finish:true "Done."
// frame (and must not leave the stream armed for a later accidental close).
test('a refused placeholder stream never sends a phantom Done. frame', async (t) => {
  let placeholderAttempts = 0
  const fake = await fakeWecom({ respondReply: packet => {
    if (packet.cmd === 'aibot_respond_msg' && packet.body?.msgtype === 'stream' && packet.body.stream?.finish === false) {
      placeholderAttempts += 1
      return { errcode: 45011, errmsg: 'rate limited' }
    }
    return { errcode: 0, errmsg: 'ok' }
  } })
  const statuses = []
  const actions = []
  const handle = wecom.connect(FIELDS, env(fake), {
    onMessage: () => {}, onAction: async a => { actions.push(a); a.sessionId = 'sess-submit'; return true }, onStatus: s => statuses.push(s),
  })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'Which?', buttons: [{ data: 'q:q1:0', label: 'A' }] })
  const card = await until(() => fake.packets.find(packet => packet.body?.template_card !== undefined))
  fake.push(ws, {
    cmd: 'aibot_event_callback', headers: { req_id: 'req-refused' },
    body: { msgid: 'm-refused', chattype: 'single', from: { userid: 'u1' },
      event: { eventtype: 'template_card_event', task_id: card.body.template_card.task_id,
        selected_items: { selected_item: [{ option_ids: { option_id: ['q:q1:0'] } }] } } },
  })
  assert.ok(await until(() => placeholderAttempts >= 1), 'the placeholder frame was attempted')
  await new Promise(done => setTimeout(done, 250))
  assert.equal(actions.length, 1, 'the action ran once')
  const streams = fake.packets.filter(packet => packet.body?.msgtype === 'stream')
  assert.equal(streams.length, 1, 'only the refused placeholder attempt, no phantom finish follows')
  assert.equal(streams.some(packet => packet.body.stream.finish === true), false)
  // The answer still reaches the user through the active send fallback.
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'Final answer', replyOfSession: 'sess-submit' })
  assert.ok(await until(() => fake.packets.some(packet => packet.cmd === 'aibot_send_msg' && packet.body?.msgtype === 'markdown' && packet.body.markdown?.content === 'Final answer')), 'the answer went out actively')
})

// Windows backslash paths and quoted tokens are normalised before the
// shortened-path detection and the desc dedupe.
test('Windows and quoted approval paths normalise for shortening detection and dedupe', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => statuses.some(status => status.state === 'ready'))
  // A shortened Windows path: the forward-slash shortPath is detected in the
  // backslash chunk, forcing the raw detail and keeping the full path visible.
  await handle.send({ key: 'u1', kind: 'direct' }, { text: '审批请求：写入文件 — 修改配置\nC:\\data\\prod\\config.yaml', buttons: Object.assign([{ data: 'a:a1:allow', label: '允许' }, { data: 'a:a1:reject', label: '拒绝' }], { approvalPath: 'prod/config.yaml' }) })
  const detail = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_send_msg' && packet.body?.msgtype === 'markdown'))
  assert.ok(detail && detail.body.markdown.content.includes('C:\\data\\prod\\config.yaml'), 'the untouched Windows path is in the detail')
  const card = await until(() => fake.packets.find(packet => packet.body?.template_card !== undefined))
  const desc = card.body.template_card.main_title.desc
  assert.ok(desc.startsWith('prod/config.yaml'), 'the short path leads the desc')
  assert.ok(desc.includes('C:\\data\\prod\\config.yaml'), 'the full Windows path is not silently dropped from the desc')
  // A quoted backslash token exactly equal to the short path is deduped.
  const before = fake.packets.length
  await handle.send({ key: 'u1', kind: 'direct' }, { text: '审批请求：写入文件 — 修改配置\n"prod\\config.yaml"', buttons: Object.assign([{ data: 'a:a2:allow', label: '允许' }, { data: 'a:a2:reject', label: '拒绝' }], { approvalPath: 'prod/config.yaml' }) })
  const second = await until(() => fake.packets.slice(before).filter(packet => packet.body?.template_card !== undefined).at(-1))
  const desc2 = second.body.template_card.main_title.desc
  assert.equal(desc2.includes('prod\\config.yaml'), false, 'the quoted backslash duplicate is gone from the desc')
  assert.equal(desc2.split('prod/config.yaml').length - 1, 1, 'the short path appears exactly once')
})

// A whole command line is shown once as the desc prefix (not duplicated in
// its markdown-cleaned form), including shell operators and extra whitespace.
test('an approval command with shell operators or extra whitespace appears once in the card desc', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  await until(() => statuses.some(status => status.state === 'ready'))
  const command = 'rm -rf /tmp/a > /tmp/b | tee log'
  await handle.send({ key: 'u1', kind: 'direct' }, { text: `审批请求：bash — 清理临时文件\n${command}`, buttons: Object.assign([{ data: 'a:a1:allow', label: '允许' }, { data: 'a:a1:reject', label: '拒绝' }], { approvalPath: command }) })
  const detail = await until(() => fake.packets.find(packet => packet.cmd === 'aibot_send_msg' && packet.body?.msgtype === 'markdown'))
  assert.ok(detail.body.markdown.content.includes(command), 'the raw command with operators is in the detail message')
  const card = await until(() => fake.packets.find(packet => packet.body?.template_card !== undefined))
  const desc = card.body.template_card.main_title.desc
  assert.equal(desc.split(command).length - 1, 1, 'the raw command appears exactly once in the desc')
  assert.ok(desc.includes('bash'), 'the tool stays visible')
  assert.ok(desc.includes('清理临时文件'), 'the reason stays visible')
  assert.equal(desc.includes('/tmp/a /tmp/b tee log'), false, 'the markdown-cleaned duplicate of the command is gone')
  // Extra whitespace/newline commands still force the raw detail and appear once.
  const spaced = 'bash -c "echo   hello"\nnext-line'
  const before = fake.packets.length
  await handle.send({ key: 'u1', kind: 'direct' }, { text: `审批请求：bash — 多重空白\n${spaced}`, buttons: Object.assign([{ data: 'a:a2:allow', label: '允许' }, { data: 'a:a2:reject', label: '拒绝' }], { approvalPath: spaced }) })
  const detail2 = await until(() => fake.packets.slice(before).find(packet => packet.cmd === 'aibot_send_msg' && packet.body?.msgtype === 'markdown'))
  assert.ok(detail2 && detail2.body.markdown.content.includes(spaced), 'the raw whitespace command is in the detail')
  const card2 = await until(() => fake.packets.slice(before).filter(packet => packet.body?.template_card !== undefined).at(-1))
  const desc2 = card2.body.template_card.main_title.desc
  assert.equal(desc2.split(spaced).length - 1, 1, 'the raw whitespace command appears once')
  assert.ok(desc2.includes('多重空白'), 'the reason stays visible for a whitespace command')
})

// A placeholder whose submitting session the core named resists foreign sends
// and foreign turn/end closures until the owner streams/finishes it.
test('a card placeholder bound to the submitting session resists foreign sends and turn ends', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: async a => { a.sessionId = 'sess-submit'; return true }, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'Which?', buttons: [{ data: 'q:q1:0', label: 'A' }] })
  const card = await until(() => fake.packets.find(packet => packet.body?.template_card !== undefined))
  fake.push(ws, {
    cmd: 'aibot_event_callback', headers: { req_id: 'req-owned' },
    body: { msgid: 'm-owned', chattype: 'single', from: { userid: 'u1' },
      event: { eventtype: 'template_card_event', task_id: card.body.template_card.task_id,
        selected_items: { selected_item: [{ option_ids: { option_id: ['q:q1:0'] } }] } } },
  })
  const placeholder = await until(() => fake.packets.find(packet => packet.headers?.req_id === 'req-owned' && packet.body?.msgtype === 'stream' && packet.body.stream?.finish === false))
  assert.ok(placeholder, 'the placeholder opened on the event req_id')
  // Another session's reply must not close the placeholder (goes out as markdown).
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'foreign reply', replyOfSession: 'sess-other' })
  await new Promise(done => setTimeout(done, 120))
  assert.equal(fake.packets.some(packet => packet.headers?.req_id === 'req-owned' && packet.body?.stream?.finish === true), false, 'a foreign reply did not close the placeholder')
  handle.onReplyStreamEnd('u1', 'foreign end', 'sess-other')
  await new Promise(done => setTimeout(done, 80))
  assert.equal(fake.packets.some(packet => packet.headers?.req_id === 'req-owned' && packet.body?.stream?.finish === true), false, 'a foreign turn/end did not close the placeholder')
  // A session-less notice/card must not close the placeholder either.
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'background notice' })
  await new Promise(done => setTimeout(done, 120))
  assert.equal(fake.packets.some(packet => packet.headers?.req_id === 'req-owned' && packet.body?.stream?.finish === true), false, 'a session-less notice did not close the placeholder')
  // The owning session streams into the same bubble and closes it.
  handle.onReplyStream('u1', 'The answer is A', 'chunk', 'sess-submit')
  assert.ok(await until(() => fake.packets.some(packet => packet.headers?.req_id === 'req-owned' && packet.body?.stream?.content === 'The answer is A')), 'the owning session streamed on the event req_id')
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'The answer is A', replyOfSession: 'sess-submit' })
  const finish = await until(() => fake.packets.find(packet => packet.headers?.req_id === 'req-owned' && packet.body?.stream?.finish === true))
  assert.ok(finish, 'the owner closed the placeholder')
  assert.equal(finish.body.stream.id, placeholder.body.stream.id)
})

// Old thread PRRT_kwDOU_vYVs7KJb3O: an unowned OPEN placeholder still must not
// be closed by a session-less notice before the submitting session claims it.
test('an unowned OPEN placeholder is not closed by a session-less notice', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: async () => true, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'Which?', buttons: [{ data: 'q:q1:0', label: 'A' }] })
  const card = await until(() => fake.packets.find(packet => packet.body?.template_card !== undefined))
  fake.push(ws, {
    cmd: 'aibot_event_callback', headers: { req_id: 'req-anon' },
    body: { msgid: 'm-anon', chattype: 'single', from: { userid: 'u1' },
      event: { eventtype: 'template_card_event', task_id: card.body.template_card.task_id,
        selected_items: { selected_item: [{ option_ids: { option_id: ['q:q1:0'] } }] } } },
  })
  assert.ok(await until(() => fake.packets.some(packet => packet.headers?.req_id === 'req-anon' && packet.body?.msgtype === 'stream' && packet.body.stream?.finish === false)), 'placeholder opened')
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'background notice' })
  await new Promise(done => setTimeout(done, 120))
  assert.equal(fake.packets.some(packet => packet.headers?.req_id === 'req-anon' && packet.body?.stream?.finish === true), false, 'the session-less notice left the unowned placeholder open')
  handle.onReplyStream('u1', 'answer from the submitter', 'chunk', 'sess-submit')
  assert.ok(await until(() => fake.packets.some(packet => packet.headers?.req_id === 'req-anon' && packet.body?.stream?.content === 'answer from the submitter')), 'the submitter claimed the placeholder')
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer from the submitter', replyOfSession: 'sess-submit' })
  assert.ok(await until(() => fake.packets.some(packet => packet.headers?.req_id === 'req-anon' && packet.body?.stream?.finish === true)), 'the submitter closed it')
})

// Flat group card events must queue on body.event.chatid like handleCardEvent reads it.
test('flat group card events queue behind each other by body.event.chatid', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const gate = Promise.withResolvers()
  const actions = []
  const handle = wecom.connect(FIELDS, env(fake), {
    onMessage: () => {},
    onAction: async a => { actions.push(a); if (actions.length === 1) await gate.promise; return true },
    onStatus: s => statuses.push(s),
  })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, {
    cmd: 'aibot_event_callback', headers: { req_id: 'req-flat-1' },
    body: { msgid: 'm-flat-1', chattype: 'group', from: { userid: 'u1' },
      event: { eventtype: 'template_card_event', chatid: 'g1', task_id: 't1',
        selected_items: { selected_item: [{ option_ids: { option_id: ['q:q1:0'] } }] } } },
  })
  assert.ok(await until(() => actions.length === 1), 'the first flat group event reached onAction')
  fake.push(ws, {
    cmd: 'aibot_event_callback', headers: { req_id: 'req-flat-2' },
    body: { msgid: 'm-flat-2', chattype: 'group', from: { userid: 'u1' },
      event: { eventtype: 'template_card_event', chatid: 'g1', task_id: 't2',
        selected_items: { selected_item: [{ option_ids: { option_id: ['q:q1:1'] } }] } } },
  })
  await new Promise(done => setTimeout(done, 150))
  assert.equal(actions.length, 1, 'a second flat event in the same group waited on the inbound queue')
  gate.resolve()
  assert.ok(await until(() => actions.length === 2), 'the queued flat group event ran after the first settled')
})

// A long turn past the passive reply window must not finish on the forgotten
// req_id: the full answer falls back to aibot_send_msg.
test('a long turn past the passive reply window falls back to an active send with the full answer', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const fake = await fakeWecom()
  const statuses = []
  const messages = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-long' }, body: { msgid: 'm-long', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hi' } } })
  await until(() => messages.length === 1)
  handle.onReplyStream('u1', 'partial answer', 'chunk', 'sess-long')
  await until(() => fake.packets.some(packet => packet.headers?.req_id === 'req-long' && packet.body?.stream?.content === 'partial answer' && packet.body.stream?.finish === false))
  t.mock.timers.setTime(1_000_000 + 6 * 60_000)
  // A further delta past the window stops typing instead of sending on the dead req_id.
  handle.onReplyStream('u1', 'partial answer that got much longer after the window closed', 'chunk', 'sess-long')
  await new Promise(done => setTimeout(done, 150))
  assert.equal(fake.packets.filter(packet => packet.headers?.req_id === 'req-long' && packet.body?.msgtype === 'stream').length, 1, 'no typing frame was sent after the window expired')
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'The complete final answer', replyOfSession: 'sess-long' })
  assert.ok(await until(() => fake.packets.some(packet => packet.cmd === 'aibot_send_msg' && packet.body?.msgtype === 'markdown' && packet.body.markdown?.content === 'The complete final answer')), 'the full answer arrived via aibot_send_msg')
  assert.equal(fake.packets.some(packet => packet.body?.msgtype === 'stream' && packet.body.stream?.finish === true), false, 'no finish frame was sent on the expired req_id')
})

// A reconnect clears the callback req_id: the finish must fall back to an active send.
test('a reconnect clears the typing req id and the final answer falls back to an active send', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const messages = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-old' }, body: { msgid: 'm-old', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hi' } } })
  await until(() => messages.length === 1)
  handle.onReplyStream('u1', 'partial before reconnect', 'chunk', 'sess-r')
  await until(() => fake.packets.some(packet => packet.headers?.req_id === 'req-old' && packet.body?.stream?.content === 'partial before reconnect'))
  ws.close()
  assert.ok(await until(() => fake.sockets[1]), 'the adapter reconnected')
  await until(() => statuses.filter(status => status.state === 'ready').length >= 2)
  const before = fake.packets.length
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'answer after reconnect', replyOfSession: 'sess-r' })
  assert.ok(await until(() => fake.packets.some(packet => packet.cmd === 'aibot_send_msg' && packet.body?.markdown?.content === 'answer after reconnect')), 'the answer fell back to aibot_send_msg')
  assert.equal(fake.packets.slice(before).some(packet => packet.cmd === 'aibot_respond_msg'), false, 'no dead req_id was reused after the reconnect')
})

// An event-opened placeholder's req_id dies with its socket session too: the
// closure and the final answer must not be sent on the dead event req_id.
test('an event-opened placeholder is not finished on a dead req id after reconnect', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: async a => { a.sessionId = 'sess-submit'; return true }, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'Which?', buttons: [{ data: 'q:q1:0', label: 'A' }] })
  const card = await until(() => fake.packets.find(packet => packet.body?.template_card !== undefined))
  fake.push(ws, {
    cmd: 'aibot_event_callback', headers: { req_id: 'req-event-old' },
    body: { msgid: 'm-event-old', chattype: 'single', from: { userid: 'u1' },
      event: { eventtype: 'template_card_event', task_id: card.body.template_card.task_id,
        selected_items: { selected_item: [{ option_ids: { option_id: ['q:q1:0'] } }] } } },
  })
  assert.ok(await until(() => fake.packets.some(packet => packet.headers?.req_id === 'req-event-old' && packet.body?.msgtype === 'stream' && packet.body.stream?.finish === false)), 'placeholder opened')
  ws.close()
  assert.ok(await until(() => fake.sockets[1]), 'the adapter reconnected')
  await until(() => statuses.filter(status => status.state === 'ready').length >= 2)
  const before = fake.packets.length
  handle.onReplyStreamEnd('u1', '', 'sess-submit')
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'final after reconnect', replyOfSession: 'sess-submit' })
  assert.ok(await until(() => fake.packets.some(packet => packet.cmd === 'aibot_send_msg' && packet.body?.markdown?.content === 'final after reconnect')), 'the answer fell back to aibot_send_msg')
  await new Promise(done => setTimeout(done, 120))
  assert.equal(fake.packets.slice(before).some(packet => packet.cmd === 'aibot_respond_msg'), false, 'nothing was sent on the dead event req_id')
})

// A replayed inbound msgid (same message re-pushed by the gateway) must not
// trigger the turn boundary or drop the live bubble; a genuinely new msgid still does.
test('a replayed inbound msgid does not cross the turn boundary or drop the live bubble', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const messages = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-dup1' }, body: { msgid: 'm-dup', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hi' } } })
  await until(() => messages.length === 1)
  handle.onReplyStream('u1', 'first partial', 'chunk', 'sess-a')
  await until(() => fake.packets.some(packet => packet.headers?.req_id === 'req-dup1' && packet.body?.stream?.content === 'first partial'))
  // Same msgid re-pushed with a new callback req_id.
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-dup2' }, body: { msgid: 'm-dup', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hi' } } })
  await new Promise(done => setTimeout(done, 150))
  assert.equal(messages.length, 1, 'the replayed message reached the core only once')
  handle.onReplyStream('u1', 'first partial extended with much more text here', 'chunk', 'sess-a')
  assert.ok(await until(() => fake.packets.some(packet => packet.headers?.req_id === 'req-dup1' && packet.body?.stream?.content?.startsWith('first partial extended'))), 'the existing bubble kept streaming on its original req id')
  assert.equal(fake.packets.some(packet => packet.headers?.req_id === 'req-dup2'), false, 'the replay callback req id was never used')
  // A genuinely new msgid is still a turn boundary and opens the next turn's bubble.
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-new' }, body: { msgid: 'm-new', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'next' } } })
  await until(() => messages.length === 2)
  handle.onReplyStream('u1', 'second answer', 'chunk', 'sess-b')
  assert.ok(await until(() => fake.packets.some(packet => packet.headers?.req_id === 'req-new' && packet.body?.stream?.content === 'second answer')), 'the new msgid opened the next turn on its own req id')
})

// D1: residual chunks of the closed turn must not open a bubble on the new
// callback's req_id (even when the next turn reuses the same session/turnKey).
test('old-turn residual chunks after a new-message boundary do not open a new bubble', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const messages = []
  const handle = wecom.connect(FIELDS, { ...env(fake), config: { ...env(fake).config, streamThrottleMs: 30 } }, { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-o1' }, body: { msgid: 'm-o1', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'first' } } })
  await until(() => messages.length === 1)
  const old = 'A'.repeat(40)
  handle.onReplyStream('u1', old, 'chunk', 'sess-shared')
  await until(() => fake.packets.some(packet => packet.headers?.req_id === 'req-o1' && packet.body?.stream?.content === old))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-o2' }, body: { msgid: 'm-o2', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'second' } } })
  await until(() => messages.length === 2)
  await new Promise(done => setTimeout(done, 60))
  handle.onReplyStream('u1', `${old} stale tail that keeps streaming`, 'chunk', 'sess-shared')
  await new Promise(done => setTimeout(done, 200))
  assert.equal(fake.packets.some(packet => packet.headers?.req_id === 'req-o2' && packet.body?.msgtype === 'stream'), false, 'the stale residual did not open a bubble on the new req id')
  handle.onReplyStream('u1', 'fresh new answer from the next turn', 'chunk', 'sess-shared')
  assert.ok(await until(() => fake.packets.some(packet => packet.headers?.req_id === 'req-o2' && packet.body?.stream?.content === 'fresh new answer from the next turn')), 'the new turn streamed on the new req id')
  handle.onReplyStream('u1', `${old} stale tail that keeps streaming even further`, 'chunk', 'sess-shared')
  await new Promise(done => setTimeout(done, 200))
  const lastFrame = fake.packets.filter(packet => packet.headers?.req_id === 'req-o2' && packet.body?.msgtype === 'stream').at(-1)
  assert.equal(lastFrame.body.stream.content, 'fresh new answer from the next turn', 'a later stale residual did not overwrite the new bubble')
})

// D2: a transiently refused finish gets one best-effort closure on the same
// req_id; if it lands the chunk loop is skipped (no duplicate markdown).
test('a transiently refused finish gets one best-effort closure and skips duplicate chunks', async (t) => {
  let finishAttempts = 0
  const fake = await fakeWecom({ respondReply: packet => {
    if (packet.body?.msgtype === 'stream' && packet.body.stream?.finish === true) {
      finishAttempts += 1
      return finishAttempts === 1 ? { errcode: -1, errmsg: 'system busy' } : { errcode: 0, errmsg: 'ok' }
    }
    return { errcode: 0, errmsg: 'ok' }
  } })
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-finish' }, body: { msgid: 'm-finish', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hi' } } })
  await new Promise(done => setTimeout(done, 100))
  handle.onReplyStream('u1', 'partial answer', 'chunk', 'sess-a')
  await until(() => fake.packets.some(packet => packet.body?.stream?.content === 'partial answer'))
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'The full final answer', replyOfSession: 'sess-a' })
  const finishes = await until(() => {
    const list = fake.packets.filter(packet => packet.body?.msgtype === 'stream' && packet.body.stream?.finish === true)
    return list.length === 2 ? list : undefined
  })
  assert.ok(finishes, 'the refused finish was retried once')
  assert.equal(finishAttempts, 2, 'exactly one best-effort retry')
  assert.equal(finishes.at(-1).body.stream.content, 'The full final answer', 'the best-effort finish carried the whole answer')
  assert.equal(fake.packets.some(packet => packet.body?.msgtype === 'markdown'), false, 'no full markdown duplicate followed the successful closure')
})

// A6: streamThrottleMs is bounded; an oversized value must not overflow
// setTimeout into an immediate frame.
test('streamThrottleMs is bounded: an oversized value falls back to the default window', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const baseEnv = env(fake)
  const handle = wecom.connect(FIELDS, { ...baseEnv, config: { ...baseEnv.config, streamThrottleMs: 2_147_483_648 } }, { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-throttle' }, body: { msgid: 'm-throttle', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hi' } } })
  await new Promise(done => setTimeout(done, 100))
  handle.onReplyStream('u1', 'A', 'chunk')
  await until(() => fake.packets.some(packet => packet.body?.stream?.content === 'A' && packet.body.stream?.finish === false))
  handle.onReplyStream('u1', 'A'.repeat(80), 'chunk')
  await new Promise(done => setTimeout(done, 250))
  const frames = fake.packets.filter(packet => packet.body?.msgtype === 'stream' && packet.body.stream?.finish === false)
  assert.equal(frames.length, 1, 'the oversized throttle fell back to the default window, not a 1ms overflow')
})

// ---- 2027-01-01 review round ----

// A 45011 rate-limited finish must NOT be retried at once on the passive req_id
// (it only burns the reply quota): skip the best-effort finish and let the normal
// chunk loop deliver the whole answer.
test('a rate-limited finish skips the best-effort retry and falls back to the chunk loop', async (t) => {
  let finishAttempts = 0
  const fake = await fakeWecom({ respondReply: packet => {
    if (packet.body?.msgtype === 'stream' && packet.body.stream?.finish === true) {
      finishAttempts += 1
      return { errcode: 45011, errmsg: 'rate limited' }
    }
    return { errcode: 0, errmsg: 'ok', body: { msgid: 'w1' } }
  } })
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-rate-finish' }, body: { msgid: 'm-rate-finish', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hi' } } })
  await new Promise(done => setTimeout(done, 100))
  handle.onReplyStream('u1', 'partial answer', 'chunk', 'sess-a')
  await until(() => fake.packets.some(packet => packet.body?.stream?.content === 'partial answer'))
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'The full final answer', replyOfSession: 'sess-a' })
  assert.ok(await until(() => fake.packets.some(packet => packet.body?.msgtype === 'markdown' && packet.body.markdown?.content === 'The full final answer')), 'the reply fell back to the chunk loop')
  await new Promise(done => setTimeout(done, 200))
  assert.equal(finishAttempts, 1, 'exactly one finish attempt (no immediate best-effort retry after 45011)')
  assert.equal(fake.packets.filter(packet => packet.body?.msgtype === 'stream' && packet.body.stream?.finish === true).length, 1, 'no second finish frame was sent')
})

// A permanently refused finish likewise skips the best-effort retry and falls
// back to the active send path.
test('a permanently refused finish skips the best-effort retry and falls back to the active send', async (t) => {
  let finishAttempts = 0
  const fake = await fakeWecom({ respondReply: packet => {
    if (packet.body?.msgtype === 'stream' && packet.body.stream?.finish === true) {
      finishAttempts += 1
      return { errcode: 40001, errmsg: 'invalid credential' }
    }
    if (packet.cmd === 'aibot_respond_msg' && packet.body?.msgtype === 'markdown') return { errcode: 40001, errmsg: 'invalid credential' }
    return { errcode: 0, errmsg: 'ok', body: { msgid: 'w1' } }
  } })
  const statuses = []
  const handle = wecom.connect(FIELDS, env(fake), { onMessage: () => {}, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-perm-finish' }, body: { msgid: 'm-perm-finish', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hi' } } })
  await new Promise(done => setTimeout(done, 100))
  handle.onReplyStream('u1', 'partial answer', 'chunk', 'sess-p')
  await until(() => fake.packets.some(packet => packet.body?.stream?.content === 'partial answer'))
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'The full final answer', replyOfSession: 'sess-p' })
  assert.ok(await until(() => fake.packets.some(packet => packet.cmd === 'aibot_send_msg' && packet.body?.markdown?.content === 'The full final answer')), 'the reply fell back to the active send after the permanent refusal')
  await new Promise(done => setTimeout(done, 200))
  assert.equal(finishAttempts, 1, 'no immediate best-effort retry after a permanent refusal')
})

// The detached marker is bound to the per-attempt id: a new turn on the SAME
// session/turnKey whose reply starts with the old prefix still streams, while a
// residual chunk from the detached attempt is still suppressed.
test('detached typing is per attempt: the next turn with the same prefix still streams', async (t) => {
  const fake = await fakeWecom()
  const statuses = []
  const messages = []
  const handle = wecom.connect(FIELDS, { ...env(fake), config: { ...env(fake).config, streamThrottleMs: 30 } }, { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-a1' }, body: { msgid: 'm-a1', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'first' } } })
  await until(() => messages.length === 1)
  const prefix = 'OK '
  handle.onReplyStream('u1', prefix, 'chunk', 'sess-shared', 'att-1')
  await until(() => fake.packets.some(packet => packet.headers?.req_id === 'req-a1' && packet.body?.stream?.content === prefix))
  // New inbound message: turn 1's bubble is detached (attribute it to attempt att-1).
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-a2' }, body: { msgid: 'm-a2', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'second' } } })
  await until(() => messages.length === 2)
  await new Promise(done => setTimeout(done, 60))
  // Residual chunk from the detached attempt is still suppressed...
  handle.onReplyStream('u1', `${prefix}stale tail from the old attempt`, 'chunk', 'sess-shared', 'att-1')
  await new Promise(done => setTimeout(done, 120))
  assert.equal(fake.packets.some(packet => packet.headers?.req_id === 'req-a2' && packet.body?.stream?.content === `${prefix}stale tail from the old attempt`), false, 'the detached attempt residual did not open a bubble')
  // ...but the new attempt on the same session whose reply starts with the SAME
  // prefix streams normally.
  const fresh = `${prefix}fresh new answer from the next turn`
  handle.onReplyStream('u1', fresh, 'chunk', 'sess-shared', 'att-2')
  assert.ok(await until(() => fake.packets.some(packet => packet.headers?.req_id === 'req-a2' && packet.body?.stream?.content === fresh)), 'the new attempt streamed even though it starts with the old prefix')
})

// A fast reply that supersedes the card-submission placeholder before the
// placeholder frame lands must not throttle the chat: the next stream frame
// for that turn still goes out.
test('a placeholder superseded before its frame lands does not throttle the fast reply stream', async (t) => {
  const fake = await fakeWecom({ respondReply: packet => {
    // A permanent refusal on req-bad's passive markdown retires that req_id.
    if (packet.cmd === 'aibot_respond_msg' && packet.headers?.req_id === 'req-bad' && packet.body?.msgtype === 'markdown') {
      return { errcode: 40001, errmsg: 'invalid credential' }
    }
    return { errcode: 0, errmsg: 'ok', body: { msgid: 'w1' } }
  } })
  const statuses = []
  const messages = []
  const handle = wecom.connect(FIELDS, { ...env(fake), config: { ...env(fake).config, streamThrottleMs: 30 } }, { onMessage: async msg => { messages.push(msg) }, onAction: async () => true, onStatus: s => statuses.push(s) })
  t.after(() => { handle.stop(); fake.close() })
  const ws = await until(() => fake.sockets[0])
  await until(() => statuses.some(status => status.state === 'ready'))
  // Chat callback on req-bad, then a send permanently refused on that req_id →
  // req-bad is retired and the send falls back to aibot_send_msg.
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-bad' }, body: { msgid: 'm-bad', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'hi' } } })
  await until(() => messages.length === 1)
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'warmup' })
  await until(() => fake.packets.some(packet => packet.cmd === 'aibot_send_msg' && packet.body?.markdown?.content === 'warmup'))
  // A newer callback gives the chat a healthy passive req_id.
  fake.push(ws, { cmd: 'aibot_msg_callback', headers: { req_id: 'req-good' }, body: { msgid: 'm-good', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'again' } } })
  await until(() => messages.length === 2)
  // Send the question card the submission event will select.
  await handle.send({ key: 'u1', kind: 'direct' }, { text: 'Which?', buttons: [{ data: 'q:q1:0', label: 'Yes' }] })
  const card = await until(() => fake.packets.find(packet => packet.body?.template_card !== undefined))
  // The submission arrives on the RETIRED req_id: accepted (grey-out lands),
  // then the placeholder frame is refused as superseded before it is sent.
  fake.push(ws, { cmd: 'aibot_event_callback', headers: { req_id: 'req-bad' }, body: { msgid: 'm-ev-fast', chattype: 'single', from: { userid: 'u1' }, event: { eventtype: 'template_card_event', task_id: card.body.template_card.task_id, selected_items: { selected_item: [{ option_ids: { option_id: ['q:q1:0'] } }] } } } })
  await until(() => fake.packets.some(packet => packet.cmd === 'aibot_respond_update_msg' && packet.headers?.req_id === 'req-bad'))
  await new Promise(done => setTimeout(done, 80))
  // The fast reply streams on the chat's healthy req_id: a superseded placeholder
  // must not have set typingThrottled for the chat.
  const fast = 'The fast reply from the accepted action'
  handle.onReplyStream('u1', fast, 'chunk', 'sess-fast', 'att-fast')
  assert.ok(await until(() => fake.packets.some(packet => packet.headers?.req_id === 'req-good' && packet.body?.stream?.content === fast)), 'the fast reply streamed after the superseded placeholder')
})
