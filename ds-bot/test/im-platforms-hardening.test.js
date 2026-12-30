import assert from 'node:assert/strict'
import { createCipheriv, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { test } from 'node:test'
import dingtalk from '../src/host/im/platforms/dingtalk.js'
import * as media from '../src/host/im/platforms/media.js'
import wecom from '../src/host/im/platforms/wecom.js'
import { fakeWsServer } from './fake-ws.js'
import { clearProxyEnv } from './proxy-fixture.js'

const { readJson } = media

clearProxyEnv()

const until = async (fn, tries = 80) => {
  for (let at = 0; at < tries; at += 1) {
    const value = await fn()
    if (value !== undefined && value !== false) return value
    await new Promise(done => setTimeout(done, 40))
  }
  return undefined
}

function encryptWecom(plain, key) {
  const pad = 32 - (plain.length % 32)
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16))
  cipher.setAutoPadding(false)
  return Buffer.concat([cipher.update(Buffer.concat([plain, Buffer.alloc(pad, pad)])), cipher.final()])
}

// ============================================================================
// 1. media.js: readJson() response byte cap (stream, content-length, mock text/json)
// ============================================================================

test('readJson caps streaming bodies via readCappedBytes and cancels immediately on overflow', async () => {
  let pulls = 0
  let cancelled = false
  const stream = new ReadableStream({
    pull(controller) {
      pulls += 1
      if (pulls > 8) { controller.close(); return }
      controller.enqueue(new Uint8Array(64).fill(0x61)) // 'a' * 64
    },
    cancel() {
      cancelled = true
    },
  })
  const resp = new Response(stream, { status: 200 })
  await assert.rejects(
    () => readJson(resp, { allowInvalid: true, limit: 128 }),
    error => error?.overLimit === true,
  )
  assert.equal(cancelled, true, 'oversized JSON stream must be cancelled immediately')
  assert.ok(pulls <= 4, `expected stream pulling to stop early, got ${pulls} pulls`)
  assert.equal(media.JSON_LIMIT, 4 * 1024 * 1024)

  // Declared Content-Length over limit cancels body without reading.
  let declaredCancelled = false
  const declaredResp = {
    headers: new Headers({ 'content-length': '2048' }),
    body: { cancel: async () => { declaredCancelled = true } },
    text: async () => { throw new Error('must not read body when content-length exceeds limit') },
  }
  await assert.rejects(
    () => readJson(declaredResp, { allowInvalid: true, limit: 512 }),
    error => error?.overLimit === true,
  )
  assert.equal(declaredCancelled, true)
})

test('readJson enforces UTF-8 byte cap on bodyless text/json mocks and default 4 MiB JSON_LIMIT', async () => {
  // 5 CJK chars = 15 UTF-8 bytes; JSON string = 17 bytes (> 16), though JS string length is 7 (<= 16).
  const multibyteJson = JSON.stringify('你好世界啊')
  assert.ok(multibyteJson.length < 16)
  assert.ok(Buffer.byteLength(multibyteJson, 'utf8') > 16)

  await assert.rejects(
    () => readJson({ text: async () => multibyteJson }, { allowInvalid: true, limit: 16 }),
    error => error?.overLimit === true,
  )
  const okText = await readJson({ text: async () => multibyteJson }, { limit: 32 })
  assert.deepEqual(okText, { ok: true, value: '你好世界啊', raw: multibyteJson })

  // Mock with only .json() still respects limit.
  await assert.rejects(
    () => readJson({ json: async () => ({ text: '你好世界啊' }) }, { allowInvalid: true, limit: 16 }),
    error => error?.overLimit === true,
  )

  // Default 4 MiB cap rejects oversized streaming response.
  let bigCancelled = false
  let bigPulls = 0
  const chunk = new Uint8Array(512 * 1024).fill(0x20)
  const bigStream = new ReadableStream({
    pull(controller) {
      bigPulls += 1
      if (bigPulls > 12) { controller.close(); return }
      controller.enqueue(chunk)
    },
    cancel() { bigCancelled = true },
  })
  await assert.rejects(
    () => readJson(new Response(bigStream), { allowInvalid: true }),
    error => error?.overLimit === true,
  )
  assert.equal(bigCancelled, true)
})

// ============================================================================
// 2. wecom.js & dingtalk.js: inbound & outbound filename sanitization
// ============================================================================

test('wecom sanitizes inbound Content-Disposition filenames and msgid fallbacks', async (t) => {
  const key = randomBytes(32)
  const docBytes = Buffer.from('not-an-image-payload')
  const encrypted = encryptWecom(docBytes, key)

  const wss = await fakeWsServer({
    onSocket(ws) {
      ws.on('message', (raw) => {
        const packet = JSON.parse(raw)
        if (packet.cmd === 'aibot_subscribe') {
          ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok' }))
        }
      })
    },
  })

  const dispositions = new Map([
    ['https://wwcdn.weixin.qq.com/f1', "attachment; filename*=UTF-8''..%2F..%2Fetc%2Fpasswd"],
    ['https://wwcdn.weixin.qq.com/f2', 'attachment; filename="evil\r\nname\0.txt"'],
    ['https://wwcdn.weixin.qq.com/f3', 'attachment; filename="../.."'],
    ['https://wwcdn.weixin.qq.com/f4', 'attachment; filename="../.."'],
    ['https://wwcdn.weixin.qq.com/i1', "attachment; filename*=UTF-8''..%2Fbad%0D%0A%00.bin"],
  ])
  const messages = []
  const handle = wecom.connect(
    { botId: 'bot-1', secret: 'sec-1' },
    {
      fetch: async (url) => ({
        ok: true,
        status: 200,
        headers: { get: name => (name.toLowerCase() === 'content-disposition' ? dispositions.get(String(url)) ?? null : null) },
        arrayBuffer: async () => encrypted,
      }),
      config: { gateway: wss.url },
      runtime: { get: () => ({}), set: () => {} },
      log: { warn: () => {} },
    },
    { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} },
  )
  t.after(() => { handle.stop(); wss.close() })

  const ws = await until(() => wss.sockets[0])
  await new Promise(done => setTimeout(done, 50))
  const aeskey = key.toString('base64')
  const push = (body) => ws.send(JSON.stringify({ cmd: 'aibot_msg_callback', headers: { req_id: `r-${body.msgid}` }, body }))

  push({ msgid: 'm1', msgtype: 'file', chattype: 'single', from: { userid: 'u1' }, file: { url: 'https://wwcdn.weixin.qq.com/f1', aeskey } })
  push({ msgid: 'm2', msgtype: 'file', chattype: 'single', from: { userid: 'u1' }, file: { url: 'https://wwcdn.weixin.qq.com/f2', aeskey } })
  push({ msgid: '../../evil\r\n\0', msgtype: 'file', chattype: 'single', from: { userid: 'u1' }, file: { url: 'https://wwcdn.weixin.qq.com/f3', aeskey } })
  push({ msgid: '../..', msgtype: 'file', chattype: 'single', from: { userid: 'u1' }, file: { url: 'https://wwcdn.weixin.qq.com/f4', aeskey } })
  push({
    msgid: 'm5',
    msgtype: 'mixed',
    chattype: 'single',
    from: { userid: 'u1' },
    mixed: { msg_item: [{ msgtype: 'image', image: { url: 'https://wwcdn.weixin.qq.com/i1', aeskey } }] },
  })

  await until(() => messages.length === 5)
  assert.equal(messages[0].files[0].name, 'passwd')
  assert.equal(messages[1].files[0].name, 'evilname.txt')
  assert.equal(messages[2].files[0].name, 'wecom-evil')
  assert.equal(messages[3].files[0].name, 'wecom-file')
  assert.equal(messages[4].files[0].name, 'bad.bin')
  for (const msg of messages) {
    for (const file of msg.files) {
      assert.doesNotMatch(file.name, /[/\\\r\n]/)
      assert.equal(file.name.includes('\0'), false)
      assert.notEqual(file.name, '.')
      assert.notEqual(file.name, '..')
    }
  }
})

test('dingtalk sanitizes inbound and outbound attachment filenames including zip entries', async (t) => {
  const uploads = []
  const robotCalls = []
  const wss = await fakeWsServer({
    onSocket(ws) {
      ws.on('message', () => {})
    },
  })
  const mediaBytes = Buffer.from('attachment-payload')
  const http = createServer((req, res) => {
    if (req.method === 'GET' && req.url.startsWith('/dl/')) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end(mediaBytes)
      return
    }
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const rawBuf = Buffer.concat(chunks)
      if (req.url.startsWith('/gettoken')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ errcode: 0, access_token: 'tok-safe', expires_in: 7200 }))
        return
      }
      if (req.url === '/v1.0/gateway/connections/open') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ endpoint: wss.url, ticket: 'tk-safe' }))
        return
      }
      if (req.url === '/v1.0/robot/messageFiles/download') {
        const parsed = JSON.parse(rawBuf.toString('utf8'))
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ downloadUrl: `http://127.0.0.1:${http.address().port}/dl/${parsed.downloadCode}` }))
        return
      }
      if (req.url.startsWith('/media/upload')) {
        uploads.push({ url: req.url, raw: rawBuf })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ errcode: 0, media_id: `mid-${uploads.length}` }))
        return
      }
      const parsed = JSON.parse(rawBuf.toString('utf8') || '{}')
      robotCalls.push({ path: req.url, body: parsed })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ processQueryKey: `q-${robotCalls.length}` }))
    })
  })
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
  const api = `http://127.0.0.1:${http.address().port}`

  const messages = []
  const handle = dingtalk.connect(
    { clientId: 'cli-1', clientSecret: 'sec-safe' },
    {
      fetch: globalThis.fetch,
      WebSocket: globalThis.WebSocket,
      config: { api, gateway: api, oapi: api },
      runtime: { get: () => ({}), set: () => {} },
      log: { warn: () => {} },
    },
    { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: () => {} },
  )
  t.after(() => { handle.stop(); wss.close(); http.closeAllConnections?.(); http.close() })

  const ws = await until(() => wss.sockets[0])
  const pushCb = (payload, id) => ws.send(JSON.stringify({
    specVersion: '1.0',
    type: 'CALLBACK',
    headers: { appType: 'STREAM', clientId: 'cli-1', messageId: id, time: '1' },
    data: JSON.stringify(payload),
  }))

  // Inbound: file, audio (msgid fallback), video, richText
  pushCb({ conversationType: '1', senderStaffId: 'u1', msgtype: 'file', msgId: 'm1', content: { downloadCode: 'c1', fileName: '../../etc/passwd\r\n\0' } }, 'cb1')
  pushCb({ conversationType: '1', senderStaffId: 'u1', msgtype: 'file', msgId: 'm2', content: { downloadCode: 'c2', fileName: '../..' } }, 'cb2')
  pushCb({ conversationType: '1', senderStaffId: 'u1', msgtype: 'audio', msgId: '../../a1\r\n', content: { downloadCode: 'c3', fileName: '../..' } }, 'cb3')
  pushCb({ conversationType: '1', senderStaffId: 'u1', msgtype: 'video', msgId: 'm4', content: { downloadCode: 'c4', fileName: '..\\..\\clip\r\n\0.mp4' } }, 'cb4')
  pushCb({ conversationType: '1', senderStaffId: 'u1', msgtype: 'richText', msgId: 'm5', content: { richText: [{ type: 'file', downloadCode: 'c5', fileName: '../../doc\r\n.pdf' }] } }, 'cb5')

  await until(() => messages.length === 5)
  assert.equal(messages[0].files[0].name, 'passwd')
  assert.equal(messages[1].files[0].name, 'file')
  assert.equal(messages[2].files[0].name, 'audio-a1.amr')
  assert.equal(messages[3].files[0].name, 'clip.mp4')
  assert.equal(messages[4].files[0].name, 'doc.pdf')

  // Outbound: sendImage, sendFile (whitelisted .pdf), sendFile (zip-wrapped .md)
  await handle.sendImage({ key: 'u1', kind: 'direct' }, { name: '../../shot\r\n\0.png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47]) })
  await handle.sendFile({ key: 'u1', kind: 'direct' }, { name: '../../report\r\n\0.pdf', data: Buffer.from('%PDF-1.4') })
  await handle.sendFile({ key: 'u1', kind: 'direct' }, { name: '../../notes\r\n\0.md', data: Buffer.from('# hi\n') })

  assert.equal(uploads.length, 3)
  assert.match(uploads[0].raw.toString('utf8'), /filename="shot\.png"/)
  assert.match(uploads[1].raw.toString('utf8'), /filename="report\.pdf"/)
  assert.match(uploads[2].raw.toString('utf8'), /filename="notes\.md\.zip"/)

  const pdfParam = JSON.parse(robotCalls[1].body.msgParam)
  assert.equal(pdfParam.fileName, 'report.pdf')
  assert.equal(pdfParam.fileType, 'pdf')

  const mdParam = JSON.parse(robotCalls[2].body.msgParam)
  assert.equal(mdParam.fileName, 'notes.md.zip')
  assert.equal(mdParam.fileType, 'zip')

  // Verify the ZIP local file header entry name itself has no CR/LF/NUL/traversal.
  const zipBody = uploads[2].raw
  const sigOffset = zipBody.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]))
  assert.ok(sigOffset !== -1, 'expected stored ZIP local file header in upload body')
  const nameLen = zipBody.readUInt16LE(sigOffset + 26)
  const entryName = zipBody.subarray(sigOffset + 30, sigOffset + 30 + nameLen).toString('utf8')
  assert.equal(entryName, 'notes.md')
  assert.doesNotMatch(entryName, /[/\\\r\n]/)
  assert.equal(entryName.includes('\0'), false)
})

// ============================================================================
// 3. dingtalk.js: redirect: 'error' & redaction of appsecret / access_token / ticket
// ============================================================================

test('dingtalk sets redirect:error and redacts appsecret, access_token, and ticket in all errors and statuses', async (t) => {
  const secretVal = 'dtsec-99-xyz'
  const tokenVal = 'dttok-88-xyz'
  const ticketVal = 'dttk-77-xyz'

  // 3a. check() passes redirect:'error', rejects 302 redirect without following, and redacts appsecret in thrown errors + cause.
  const canaryHits = []
  const canary = createServer((req, res) => {
    canaryHits.push(req.url)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ errcode: 0, access_token: 'stolen', expires_in: 7200 }))
  })
  await new Promise(resolve => canary.listen(0, '127.0.0.1', resolve))
  const canaryBase = `http://127.0.0.1:${canary.address().port}`

  const redirectSrv = createServer((req, res) => {
    if (req.url.startsWith('/gettoken') || req.url.startsWith('/media/upload')) {
      res.writeHead(302, { location: `${canaryBase}/exfil` })
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
  })
  await new Promise(resolve => redirectSrv.listen(0, '127.0.0.1', resolve))
  const redirectBase = `http://127.0.0.1:${redirectSrv.address().port}`
  t.after(() => {
    canary.closeAllConnections?.(); canary.close()
    redirectSrv.closeAllConnections?.(); redirectSrv.close()
  })

  const seenTokenRedirects = []
  await assert.rejects(
    () => dingtalk.check(
      { clientId: 'cli-1', clientSecret: secretVal },
      {
        fetch: (url, init) => {
          seenTokenRedirects.push(init?.redirect)
          return globalThis.fetch(url, init)
        },
        config: { api: redirectBase, gateway: redirectBase, oapi: redirectBase },
        runtime: { get: () => ({}), set: () => {} },
        log: { warn: () => {} },
      },
    ),
    error => error?.permanent === true && /redirect/i.test(error?.message ?? '') && !String(error.message).includes(secretVal),
  )
  assert.deepEqual(seenTokenRedirects, ['error'])
  assert.equal(canaryHits.length, 0, 'token endpoint redirect must never be followed')

  // 3b. check() redacts appsecret from error.message, error.stack, error.cause.message, error.cause.url.
  let caughtCheckErr
  try {
    await dingtalk.check(
      { clientId: 'cli-1', clientSecret: secretVal },
      {
        fetch: async (url) => {
          const inner = Object.assign(new Error(`connect failed for ${url}`), { code: 'ECONNREFUSED', url: String(url) })
          throw new TypeError(`fetch failed: ${url}`, { cause: inner })
        },
        config: { oapi: 'https://oapi.dingtalk.com' },
        runtime: { get: () => ({}), set: () => {} },
        log: { warn: () => {} },
      },
    )
  } catch (error) {
    caughtCheckErr = error
  }
  assert.ok(caughtCheckErr instanceof Error)
  assert.equal(caughtCheckErr.message.includes(secretVal), false, `message leaked secret: ${caughtCheckErr.message}`)
  assert.equal(String(caughtCheckErr.stack ?? '').includes(secretVal), false, 'stack leaked secret')
  assert.equal(String(caughtCheckErr.cause?.message ?? '').includes(secretVal), false, `cause.message leaked secret: ${caughtCheckErr.cause?.message}`)
  assert.equal(String(caughtCheckErr.cause?.url ?? '').includes(secretVal), false, 'cause.url leaked secret')
  assert.equal(caughtCheckErr.cause?.code, 'ECONNREFUSED', 'error metadata like code must be preserved')
  assert.match(caughtCheckErr.message, /appsecret=\[REDACTED\]/)

  // 3c. connect() startup appToken failure redacts appsecret in handlers.onStatus.
  const tokenStatuses = []
  const tokenHandle = dingtalk.connect(
    { clientId: 'cli-1', clientSecret: secretVal },
    {
      fetch: async (url) => { throw new Error(`network fail on ${url}`) },
      WebSocket: globalThis.WebSocket,
      config: { oapi: 'https://oapi.dingtalk.com', gateway: 'https://api.dingtalk.com' },
      runtime: { get: () => ({}), set: () => {} },
      log: { warn: () => {} },
    },
    { onMessage: () => {}, onAction: () => {}, onStatus: s => tokenStatuses.push(s) },
  )
  t.after(() => tokenHandle.stop())
  const retryingToken = await until(() => tokenStatuses.find(s => s.state === 'retrying'))
  assert.ok(retryingToken)
  assert.equal(String(retryingToken.error).includes(secretVal), false, `onStatus leaked appsecret: ${retryingToken.error}`)
  assert.match(String(retryingToken.error), /appsecret=\[REDACTED\]/)
  tokenHandle.stop()

  // 3d. connect() WS new Socket(url) failure redacts ticket in handlers.onStatus.
  const wsStatuses = []
  const wsHandle = dingtalk.connect(
    { clientId: 'cli-1', clientSecret: secretVal },
    {
      fetch: async (url) => {
        if (String(url).includes('/gettoken')) {
          return new Response(JSON.stringify({ errcode: 0, access_token: tokenVal, expires_in: 7200 }), { status: 200 })
        }
        return new Response(JSON.stringify({ endpoint: 'wss://gw.dingtalk.com/stream', ticket: ticketVal }), { status: 200 })
      },
      WebSocket: function (url) {
        throw new SyntaxError(`Failed to construct 'WebSocket': The URL '${url}' is invalid`)
      },
      config: { oapi: 'https://oapi.dingtalk.com', gateway: 'https://api.dingtalk.com' },
      runtime: { get: () => ({}), set: () => {} },
      log: { warn: () => {} },
    },
    { onMessage: () => {}, onAction: () => {}, onStatus: s => wsStatuses.push(s) },
  )
  t.after(() => wsHandle.stop())
  const retryingWs = await until(() => wsStatuses.find(s => s.state === 'retrying'))
  assert.ok(retryingWs)
  assert.equal(String(retryingWs.error).includes(ticketVal), false, `onStatus leaked ticket: ${retryingWs.error}`)
  assert.match(String(retryingWs.error), /ticket=\[REDACTED\]/)
  wsHandle.stop()

  // 3e. uploadDingTalkMedia passes redirect:'error', refuses 302 redirect, and redacts access_token in thrown errors + cause.
  const wssUpload = await fakeWsServer({ onSocket() {} })
  const seenUploadRedirects = []
  let uploadMode = 'redirect'
  const uploadHandle = dingtalk.connect(
    { clientId: 'cli-1', clientSecret: secretVal },
    {
      fetch: async (url, init) => {
        const href = String(url)
        if (href.includes('/gettoken')) {
          return new Response(JSON.stringify({ errcode: 0, access_token: tokenVal, expires_in: 7200 }), { status: 200 })
        }
        if (href.includes('/v1.0/gateway/connections/open')) {
          return new Response(JSON.stringify({ endpoint: wssUpload.url, ticket: ticketVal }), { status: 200 })
        }
        if (href.includes('/media/upload')) {
          seenUploadRedirects.push(init?.redirect)
          if (uploadMode === 'redirect') {
            return globalThis.fetch(url, init)
          }
          const inner = Object.assign(new Error(`reset on ${href}`), { code: 'ECONNRESET', url: href })
          throw new TypeError(`upload failed for ${href}`, { cause: inner })
        }
        return new Response(JSON.stringify({ processQueryKey: 'q1' }), { status: 200 })
      },
      WebSocket: globalThis.WebSocket,
      config: { oapi: redirectBase, gateway: 'https://api.dingtalk.com' },
      runtime: { get: () => ({}), set: () => {} },
      log: { warn: () => {} },
    },
    { onMessage: () => {}, onAction: () => {}, onStatus: () => {} },
  )
  t.after(() => { uploadHandle.stop(); wssUpload.close() })
  await until(() => wssUpload.sockets.length > 0)

  await assert.rejects(
    () => uploadHandle.sendImage({ key: 'u1', kind: 'direct' }, { name: 'a.png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47]) }),
    error => error?.permanent === true && /redirect/i.test(error?.message ?? '') && !String(error.message).includes(tokenVal),
  )
  assert.equal(seenUploadRedirects[0], 'error')
  assert.equal(canaryHits.length, 0, 'media upload redirect must never be followed')

  uploadMode = 'throw'
  let caughtUploadErr
  try {
    await uploadHandle.sendFile({ key: 'u1', kind: 'direct' }, { name: 'a.pdf', data: Buffer.from('%PDF') })
  } catch (error) {
    caughtUploadErr = error
  }
  assert.ok(caughtUploadErr instanceof Error)
  assert.equal(caughtUploadErr.message.includes(tokenVal), false, `upload message leaked token: ${caughtUploadErr.message}`)
  assert.equal(String(caughtUploadErr.stack ?? '').includes(tokenVal), false, 'upload stack leaked token')
  assert.equal(String(caughtUploadErr.cause?.message ?? '').includes(tokenVal), false, `upload cause leaked token: ${caughtUploadErr.cause?.message}`)
  assert.equal(String(caughtUploadErr.cause?.url ?? '').includes(tokenVal), false, 'upload cause.url leaked token')
  assert.match(caughtUploadErr.message, /access_token=\[REDACTED\]/)
})

// ============================================================================
// 4. wecom.js & dingtalk.js: WebSocket JSON.parse null / non-object frame guard
// ============================================================================

test('wecom check() and connect() ignore JSON null and non-object WS frames without throwing', async (t) => {
  const wssCheck = await fakeWsServer({
    onSocket(ws) {
      ws.on('message', (raw) => {
        const packet = JSON.parse(raw)
        if (packet.cmd === 'aibot_subscribe') {
          ws.send('null')
          ws.send('[]')
          ws.send('123')
          ws.send('"oops"')
          ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok' }))
        }
      })
    },
  })
  t.after(() => wssCheck.close())
  const checked = await wecom.check(
    { botId: 'bot-1', secret: 'sec-1' },
    { fetch: globalThis.fetch, config: { gateway: wssCheck.url }, runtime: { get: () => ({}), set: () => {} }, log: { warn: () => {} } },
  )
  assert.deepEqual(checked.account, { id: 'bot-1', name: 'bot-1' })

  const wssConn = await fakeWsServer({
    onSocket(ws) {
      ws.on('message', (raw) => {
        const packet = JSON.parse(raw)
        if (packet.cmd === 'aibot_subscribe') {
          ws.send(JSON.stringify({ headers: { req_id: packet.headers.req_id }, errcode: 0, errmsg: 'ok' }))
        }
      })
    },
  })
  const messages = []
  const statuses = []
  const handle = wecom.connect(
    { botId: 'bot-1', secret: 'sec-1' },
    { fetch: globalThis.fetch, config: { gateway: wssConn.url }, runtime: { get: () => ({}), set: () => {} }, log: { warn: () => {} } },
    { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: s => statuses.push(s) },
  )
  t.after(() => { handle.stop(); wssConn.close() })

  const ws = await until(() => wssConn.sockets[0])
  await until(() => statuses.some(s => s.state === 'ready'))
  ws.send('null')
  ws.send('[]')
  ws.send('42')
  ws.send('true')
  ws.send(JSON.stringify({
    cmd: 'aibot_msg_callback',
    headers: { req_id: 'req-after-null' },
    body: { msgid: 'm-ok', msgtype: 'text', chattype: 'single', from: { userid: 'u1' }, text: { content: 'still alive' } },
  }))
  await until(() => messages.length === 1)
  assert.equal(messages[0].text, 'still alive')
})

test('dingtalk connect() ignores JSON null and non-object WS frames without throwing', async (t) => {
  const acks = []
  const wss = await fakeWsServer({
    onSocket(ws) {
      ws.on('message', (raw) => {
        const packet = JSON.parse(raw)
        if (packet.code === 200) acks.push(packet.headers?.messageId)
      })
    },
  })
  const http = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      if (req.url.startsWith('/gettoken')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ errcode: 0, access_token: 'dt-tok', expires_in: 7200 }))
        return
      }
      if (req.url === '/v1.0/gateway/connections/open') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ endpoint: wss.url, ticket: 'tk1' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
    })
  })
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
  const api = `http://127.0.0.1:${http.address().port}`

  const messages = []
  const statuses = []
  const handle = dingtalk.connect(
    { clientId: 'cli-1', clientSecret: 'sec-1' },
    {
      fetch: globalThis.fetch,
      WebSocket: globalThis.WebSocket,
      config: { api, gateway: api, oapi: api },
      runtime: { get: () => ({}), set: () => {} },
      log: { warn: () => {} },
    },
    { onMessage: async msg => { messages.push(msg) }, onAction: () => {}, onStatus: s => statuses.push(s) },
  )
  t.after(() => { handle.stop(); wss.close(); http.closeAllConnections?.(); http.close() })

  const ws = await until(() => wss.sockets[0])
  await until(() => statuses.some(s => s.state === 'ready'))
  ws.send('null')
  ws.send('[]')
  ws.send('123')
  ws.send('"str"')
  ws.send(JSON.stringify({
    specVersion: '1.0',
    type: 'CALLBACK',
    headers: { appType: 'STREAM', clientId: 'cli-1', messageId: 'cb-after-null', time: '1' },
    data: JSON.stringify({ conversationType: '1', senderStaffId: 'u1', msgtype: 'text', msgId: 'm1', text: { content: 'alive' } }),
  }))
  await until(() => messages.length === 1 && acks.includes('cb-after-null'))
  assert.equal(messages[0].text, 'alive')
})
