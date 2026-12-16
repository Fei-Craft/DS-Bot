import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import {
  CALLBACK_SECRET_NAME,
  generateWebhookSecret,
  signStandardWebhook,
  targetSecretName,
  validateListenHost,
  validatePublicBaseUrl,
  validateWebhookUrl,
  verifyStandardWebhook,
} from '../src/host/connectors/grok-bot/protocol.js'
import { fakeContext } from './fake-ctx.js'

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 },
    b2: { id: 'b2', sessionId: 'b2', name: 'Worker', role: 'Worker', instructions: '', createdAt: 2 },
  },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

function teamHome() {
  const home = mkdtempSync(join(tmpdir(), 'dsb-grok-bot-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  return home
}

function capture(ctx) {
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (route) => { ctx.route = route; return register(route) }
}

async function call(ctx, endpoint, payload) {
  const response = await ctx.route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST',
    body: JSON.stringify({ endpoint, payload }),
  }))
  return response.json()
}

function setupHost(extraConfig = {}) {
  const home = teamHome()
  const deliveries = []
  const ctx = fakeContext()
  capture(ctx)
  const rt = createRuntime(ctx, {
    home,
    github: false,
    grokBotConnector: { callbackPort: 0, ...extraConfig },
  })
  const origDeliver = rt.deliver
  rt.deliver = async (msg) => {
    deliveries.push(msg)
    return origDeliver ? origDeliver(msg).catch(() => ({ ok: true })) : { ok: true }
  }
  return { ctx, home, rt, deliveries }
}

async function startMockGrokServer(handler) {
  const received = []
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', async () => {
      const rawBody = Buffer.concat(chunks)
      const json = rawBody.length > 0 ? JSON.parse(rawBody.toString('utf8')) : {}
      const item = { method: req.method, url: req.url, headers: req.headers, rawBody, json }
      received.push(item)
      try {
        await handler(item, res)
      } catch (error) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: String(error) }))
      }
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}/api/v1/automations/webhook/test`,
    received,
    close: () => new Promise(resolve => server.close(() => resolve())),
  }
}

test('Standard Webhooks sign and verify handle whsec_ secrets, rotation lists, and stale timestamps', () => {
  const secretA = generateWebhookSecret()
  const secretB = generateWebhookSecret()
  const rawBody = Buffer.from(JSON.stringify({ event: 'dsbot.message', message: 'hello' }), 'utf8')
  const nowSec = 1_750_000_000

  const signedA = signStandardWebhook({ secret: secretA, webhookId: 'msg_1', timestamp: nowSec, rawBody })
  const signedB = signStandardWebhook({ secret: secretB, webhookId: 'msg_1', timestamp: nowSec, rawBody })

  assert.equal(verifyStandardWebhook({ secret: secretA, headers: signedA.headers, rawBody, nowSec }).ok, true)
  // Multiple space-delimited signatures during rotation
  const multiHeaders = { ...signedA.headers, 'webhook-signature': `${signedB.signature} ${signedA.signature}` }
  assert.equal(verifyStandardWebhook({ secret: secretA, headers: multiHeaders, rawBody, nowSec }).ok, true)
  // Tampered body fails
  assert.equal(verifyStandardWebhook({ secret: secretA, headers: signedA.headers, rawBody: Buffer.from('{}'), nowSec }).reason, 'signature-mismatch')
  // Stale timestamp (> 5 min) fails
  assert.equal(verifyStandardWebhook({ secret: secretA, headers: signedA.headers, rawBody, nowSec: nowSec + 400 }).reason, 'stale-timestamp')
})

test('URL validation enforces https (allowing loopback for local dev) and rejects embedded credentials', () => {
  assert.equal(validateWebhookUrl('https://grok.com/api/v1/automations/webhook/abc'), 'https://grok.com/api/v1/automations/webhook/abc')
  assert.equal(validateWebhookUrl('http://127.0.0.1:9999/hook'), 'http://127.0.0.1:9999/hook')
  assert.throws(() => validateWebhookUrl('http://example.com/hook'), /https:\/\//)
  assert.throws(() => validateWebhookUrl('https://user:pass@grok.com/hook'), /credentials/)
  assert.equal(validatePublicBaseUrl('https://cb.example.com///'), 'https://cb.example.com')
  assert.throws(() => validatePublicBaseUrl('http://public.example.com'), /https:\/\//)
  assert.equal(validateListenHost('::1'), '::1')
  assert.equal(validateListenHost('[::1]'), '::1')
  assert.throws(() => validateListenHost('localhost:8080'), /Invalid callback listen host/)
})

test('built-in Grok Bot connector supports signed outbound triggers, async & sync callbacks, HMAC enforcement, cancel, and clean disconnect', async (t) => {
  const { ctx, home, rt, deliveries } = setupHost()
  const targetSecret = generateWebhookSecret()
  let lastTriggerPayload = null

  const mockGrok = await startMockGrokServer(async (req, res) => {
    const check = verifyStandardWebhook({ secret: targetSecret, headers: req.headers, rawBody: req.rawBody })
    if (!check.ok) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: false, reason: check.reason }))
      return
    }
    lastTriggerPayload = req.json
    res.writeHead(202, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, accepted: true }))
  })

  t.after(async () => {
    await mockGrok.close()
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  await rt.load()
  const before = await call(ctx, 'state', {})
  const rowBefore = before.value.connectors.connectors.find(c => c.id === 'grok-bot')
  assert.equal(rowBefore.state, 'off')
  assert.equal(rowBefore.bridged, true)
  assert.equal(rowBefore.tools, 0)

  // Reject secret-ref smuggling over HTTP
  const smuggled = await call(ctx, 'connector-connect', {
    id: 'grok-bot',
    name: 'Researcher',
    webhookUrl: mockGrok.url,
    secret: 'secret-ref:0123456789abcdef0123456789abcdef',
  })
  assert.equal(smuggled.ok, false)

  // Connect first target
  const connected = await call(ctx, 'connector-connect', {
    id: 'grok-bot',
    name: 'Researcher',
    description: 'Deep X and web research',
    webhookUrl: mockGrok.url,
    secret: targetSecret,
  })
  assert.equal(connected.ok, true, JSON.stringify(connected))
  const grokRow = connected.value.connectors.find(c => c.id === 'grok-bot')
  assert.equal(grokRow.state, 'ready')
  assert.equal(grokRow.tools, 4)
  assert.equal(grokRow.grokBot.targets.length, 1)
  assert.equal(grokRow.grokBot.targets[0].id, 'researcher')
  assert.equal(grokRow.grokBot.callback.running, true)
  assert.ok(grokRow.grokBot.callback.boundPort > 0)

  // Secrets stay in encrypted vault with scope: [], never in state.json
  const diskState = readFileSync(join(home, 'state.json'), 'utf8')
  assert.ok(!diskState.includes(targetSecret), 'target secret must never appear in state.json')
  const stateSnap = await call(ctx, 'state', {})
  const secretNames = stateSnap.value.secrets.map(s => [s.name, s.scope])
  assert.ok(secretNames.some(([n, scope]) => n === targetSecretName('researcher') && scope.length === 0))
  assert.ok(secretNames.some(([n, scope]) => n === CALLBACK_SECRET_NAME && scope.length === 0))

  // Health endpoint responds 200
  const healthRes = await fetch(grokRow.grokBot.callback.healthUrl)
  assert.equal(healthRes.status, 200)
  assert.equal((await healthRes.json()).ok, true)

  // Test target sends signed ping
  const ping = await call(ctx, 'connector-connect', { id: 'grok-bot', action: 'test-target', targetId: 'researcher' })
  assert.equal(ping.ok, true)
  assert.equal(ping.value.testResult.ok, true)
  assert.equal(lastTriggerPayload.event, 'dsbot.ping')

  // Retrieve registered bridged team tools
  const tools = new Map(rt.connectorsInternals.grokBotApi._internals.tools.map(tool => [tool.name, tool]))
  const execM1 = { agent: { id: 'm1' } }

  // 1) grok_bot_list
  const listOut = await tools.get('grok_bot_list').execute({}, execM1)
  assert.match(listOut, /Researcher \(id: researcher\)/)
  assert.match(listOut, /Bidirectional callback: listening/)

  // 2) Asynchronous send + progress callback + terminal callback via reply_token
  const sendAsyncOut = await tools.get('grok_bot_send').execute({
    message: 'Analyze latest release notes',
    context: '{"repo":"DS-Bot"}',
  }, execM1)
  assert.match(sendAsyncOut, /Sent to Grok Bot "Researcher"/)
  const reqId1 = lastTriggerPayload.request_id
  assert.ok(reqId1)
  assert.equal(lastTriggerPayload.event, 'dsbot.message')
  assert.deepEqual(lastTriggerPayload.context, { repo: 'DS-Bot' })
  assert.ok(lastTriggerPayload.callback.url.endsWith(`/v1/grok-bot/callback/${reqId1}`))
  assert.ok(lastTriggerPayload.callback.reply_token)

  // Unauthorized callback without token/signature is rejected 401
  const badCb = await fetch(lastTriggerPayload.callback.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'completed', reply: 'spoofed' }),
  })
  assert.equal(badCb.status, 401)

  // Progress update using reply_token succeeds without delivering terminal wake
  const progCb = await fetch(lastTriggerPayload.callback.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-DSBot-Callback-Token': lastTriggerPayload.callback.reply_token,
    },
    body: JSON.stringify({ status: 'progress', reply: 'Scanning 12 posts…' }),
  })
  assert.equal(progCb.status, 200)
  assert.equal(deliveries.length, 0)
  const statusMid = await tools.get('grok_bot_status').execute({ request_id: reqId1 }, execM1)
  assert.match(statusMid, /Status: pending/)
  assert.match(statusMid, /Scanning 12 posts…/)

  // Terminal callback delivers reply automatically to originating Bot
  const doneCb = await fetch(lastTriggerPayload.callback.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-DSBot-Callback-Token': lastTriggerPayload.callback.reply_token,
    },
    body: JSON.stringify({ status: 'completed', reply: 'Here is the research summary.' }),
  })
  assert.equal(doneCb.status, 200)
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].toId, 'm1')
  assert.equal(deliveries[0].role, 'connector')
  assert.equal(deliveries[0].idempotencyKey, `grok-bot:cb:${reqId1}`)
  assert.match(deliveries[0].text, /Here is the research summary\./)

  // Duplicate callback with invalidated token returns 401 (token wiped on completion)
  const dupTokenCb = await fetch(lastTriggerPayload.callback.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-DSBot-Callback-Token': lastTriggerPayload.callback.reply_token,
    },
    body: JSON.stringify({ status: 'completed', reply: 'second try' }),
  })
  assert.equal(dupTokenCb.status, 401)
  assert.equal(deliveries.length, 1)

  // Reveal & rotate callback secret, then enforce HMAC signature mode
  const revealed = await call(ctx, 'connector-connect', { id: 'grok-bot', action: 'reveal-callback-secret' })
  assert.equal(revealed.ok, true)
  assert.match(revealed.value.callbackSecret, /^whsec_/)

  const rotated = await call(ctx, 'connector-connect', { id: 'grok-bot', action: 'rotate-callback-secret' })
  assert.equal(rotated.ok, true)
  const cbSecret = rotated.value.callbackSecret
  assert.notEqual(cbSecret, revealed.value.callbackSecret)

  const setHmac = await call(ctx, 'connector-set', { id: 'grok-bot', callback: { requireSignature: true } })
  assert.equal(setHmac.ok, true)

  // 3) Synchronous wait mode (wait: true) with Standard Webhooks HMAC callback
  const syncPromise = tools.get('grok_bot_send').execute({
    target: 'researcher',
    message: 'Quick sync check',
    wait: true,
    timeout_seconds: 10,
  }, execM1)

  // Wait until mockGrok receives the outbound trigger
  await new Promise((resolve) => {
    const poll = () => {
      if (lastTriggerPayload?.message === 'Quick sync check') return resolve()
      setTimeout(poll, 10)
    }
    poll()
  })
  const reqId2 = lastTriggerPayload.request_id
  assert.equal(lastTriggerPayload.callback.reply_token, undefined, 'reply_token omitted when requireSignature=true')

  const syncBody = JSON.stringify({ request_id: reqId2, status: 'completed', reply: 'Sync answer 42' })
  const signedCb = signStandardWebhook({ secret: cbSecret, rawBody: syncBody })
  const syncCbRes = await fetch(lastTriggerPayload.callback.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...signedCb.headers },
    body: syncBody,
  })
  assert.equal(syncCbRes.status, 200)

  // Replaying exact same webhook-id is rejected 409
  const replayRes = await fetch(lastTriggerPayload.callback.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...signedCb.headers },
    body: syncBody,
  })
  assert.equal(replayRes.status, 409)

  const syncToolOutput = await syncPromise
  assert.match(syncToolOutput, /Status: completed/)
  assert.match(syncToolOutput, /Sync answer 42/)
  // Synchronous waiter received the reply directly, so no duplicate rt.deliver
  assert.equal(deliveries.length, 1)

  // 4) Cancel ignores late HMAC callback
  await tools.get('grok_bot_send').execute({ message: 'Will cancel' }, execM1)
  const reqId3 = lastTriggerPayload.request_id
  const cancelOut = await tools.get('grok_bot_cancel').execute({ request_id: reqId3 }, execM1)
  assert.match(cancelOut, /Canceled Grok Bot request/)
  const lateBody = JSON.stringify({ request_id: reqId3, status: 'completed', reply: 'Too late' })
  const lateSig = signStandardWebhook({ secret: cbSecret, rawBody: lateBody })
  const lateRes = await fetch(lastTriggerPayload.callback.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...lateSig.headers },
    body: lateBody,
  })
  assert.equal(lateRes.status, 200)
  assert.equal((await lateRes.json()).ignored, true)
  assert.equal(deliveries.length, 1)

  // 5) Per-bot offFor blocks b2 while keeping m1 working
  await call(ctx, 'connector-set', { id: 'grok-bot', offFor: ['b2'] })
  assert.deepEqual(rt.connectorOffFor('b2'), ['grok_bot_list', 'grok_bot_send', 'grok_bot_status', 'grok_bot_cancel'])
  const blocked = await tools.get('grok_bot_list').execute({}, { agent: { id: 'b2' } })
  assert.match(blocked, /turned off for you/)

  // 6) Disconnect wipes secrets, stops callback server, and unmounts tools
  const disc = await call(ctx, 'connector-disconnect', { id: 'grok-bot' })
  assert.equal(disc.ok, true)
  const rowAfter = disc.value.connectors.find(c => c.id === 'grok-bot')
  assert.equal(rowAfter.state, 'off')
  assert.equal(rowAfter.tools, 0)
  assert.equal(rowAfter.grokBot.callback.running, false)
  const secretsAfter = (await call(ctx, 'state', {})).value.secrets
  assert.equal(secretsAfter.some(s => s.name.startsWith('CONNECTOR_GROK_BOT_')), false)
})

test('pending Grok Bot requests persist across host restarts without storing plaintext reply tokens', async (t) => {
  const home = teamHome()
  const targetSecret = generateWebhookSecret()
  let lastTriggerPayload = null
  const mockGrok = await startMockGrokServer(async (req, res) => {
    lastTriggerPayload = req.json
    res.writeHead(202, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })

  const openRuntime = () => {
    const deliveries = []
    const ctx = fakeContext()
    capture(ctx)
    const rt = createRuntime(ctx, {
      home,
      github: false,
      grokBotConnector: { callbackPort: 0 },
    })
    rt.deliver = async (msg) => {
      deliveries.push(msg)
      return { ok: true }
    }
    return { ctx, rt, deliveries }
  }

  let first = openRuntime()
  let second = null
  t.after(async () => {
    await mockGrok.close()
    if (first) await first.ctx.dispose()
    if (second) await second.ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  await first.rt.load()
  const conn = await call(first.ctx, 'connector-connect', {
    id: 'grok-bot',
    name: 'Ops',
    webhookUrl: mockGrok.url,
    secret: targetSecret,
  })
  assert.equal(conn.ok, true)

  const sendTool = first.rt.connectorsInternals.grokBotApi._internals.tools.find(tool => tool.name === 'grok_bot_send')
  await sendTool.execute({ message: 'Restart resilience check' }, { agent: { id: 'm1' } })
  const reqId = lastTriggerPayload.request_id
  const replyToken = lastTriggerPayload.callback.reply_token
  assert.ok(reqId && replyToken)

  await first.ctx.dispose()
  first = null

  // Persisted requests.json must never contain the raw reply_token
  const rawRequests = readFileSync(join(home, 'connectors', 'grok-bot', 'requests.json'), 'utf8')
  assert.ok(rawRequests.includes(reqId))
  assert.ok(!rawRequests.includes(replyToken), 'raw reply_token must never be written to disk')

  // Boot a second runtime on the same home and verify callback arrives cleanly
  second = openRuntime()
  await second.rt.load()
  await second.rt.connectorsInternals.grokBotApi.sync()
  const state2 = await call(second.ctx, 'state', {})
  const grokRow2 = state2.value.connectors.connectors.find(c => c.id === 'grok-bot')
  assert.equal(grokRow2.grokBot.callback.running, true)

  const cbUrl2 = `${grokRow2.grokBot.callback.callbackUrl}/${reqId}`
  const cbRes = await fetch(cbUrl2, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-DSBot-Callback-Token': replyToken,
    },
    body: JSON.stringify({ status: 'completed', reply: 'Delivered after restart!' }),
  })
  assert.equal(cbRes.status, 200)
  assert.equal(second.deliveries.length, 1)
  assert.equal(second.deliveries[0].toId, 'm1')
  assert.match(second.deliveries[0].text, /Delivered after restart!/)
})

test('hardening: bot ownership isolation, distinct secret keys for a-b vs a_b, fast callback before POST returns, delivery retry, concurrent adds, and read-only fencing', async (t) => {
  // 1) Distinct secret names for a-b and a_b
  assert.notEqual(targetSecretName('a-b'), targetSecretName('a_b'))

  const { ctx, home, rt, deliveries } = setupHost()
  const secretAB = generateWebhookSecret()
  const secretA_B = generateWebhookSecret()
  let fastCallbackMode = false
  let failOutbound = false
  let lastPayload = null

  const mockGrok = await startMockGrokServer(async (req, res) => {
    lastPayload = req.json
    if (failOutbound) {
      res.writeHead(502, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'bad gateway' }))
      return
    }
    if (fastCallbackMode && req.json?.callback?.url) {
      // Push callback BEFORE responding to the outbound POST to exercise the wait=true race.
      const cbRes = await fetch(req.json.callback.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-DSBot-Callback-Token': req.json.callback.reply_token,
        },
        body: JSON.stringify({ status: 'completed', reply: 'Ultra-fast reply' }),
      })
      assert.equal(cbRes.status, 200)
    }
    res.writeHead(202, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })

  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)

  t.after(async () => {
    process.off('unhandledRejection', onUnhandled)
    await mockGrok.close()
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  await rt.load()

  // 2) Invalid callback port fails before writing any target secret
  const badAdd = await call(ctx, 'connector-connect', {
    id: 'grok-bot',
    name: 'Orphan',
    webhookUrl: mockGrok.url,
    secret: secretAB,
    callback: { listenPort: 99999 },
  })
  assert.equal(badAdd.ok, false)
  const secretsAfterBad = (await call(ctx, 'state', {})).value.secrets
  assert.equal(secretsAfterBad.some(s => s.name === targetSecretName('orphan')), false)

  // 3) Concurrent target adds for a-b and a_b both persist without clobbering or colliding secrets
  const [r1, r2] = await Promise.all([
    call(ctx, 'connector-connect', { id: 'grok-bot', targetId: 'a-b', name: 'Alpha Dash', webhookUrl: mockGrok.url, secret: secretAB }),
    call(ctx, 'connector-connect', { id: 'grok-bot', targetId: 'a_b', name: 'Alpha Under', webhookUrl: mockGrok.url, secret: secretA_B }),
  ])
  assert.equal(r1.ok, true)
  assert.equal(r2.ok, true)
  const stateNow = await call(ctx, 'state', {})
  const targetsNow = stateNow.value.connectors.connectors.find(c => c.id === 'grok-bot').grokBot.targets
  assert.equal(targetsNow.length, 2)
  assert.equal(rt.secretValue(targetSecretName('a-b')), secretAB)
  assert.equal(rt.secretValue(targetSecretName('a_b')), secretA_B)

  // Removing a-b leaves a_b's secret intact
  await call(ctx, 'connector-set', { id: 'grok-bot', removeTargetId: 'a-b' })
  assert.equal(rt.secretValue(targetSecretName('a-b')), undefined)
  assert.equal(rt.secretValue(targetSecretName('a_b')), secretA_B)

  const tools = new Map(rt.connectorsInternals.grokBotApi._internals.tools.map(tool => [tool.name, tool]))

  // 4) Outbound failure produces zero unhandledRejection
  failOutbound = true
  await assert.rejects(
    tools.get('grok_bot_send').execute({ target: 'a_b', message: 'fail me' }, { agent: { id: 'm1' } }),
    /HTTP 502/,
  )
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(unhandled.length, 0, 'outbound failure must not trigger unhandledRejection')
  failOutbound = false

  // 5) wait=true with callback arriving BEFORE POST response never double-delivers
  fastCallbackMode = true
  const fastOut = await tools.get('grok_bot_send').execute({
    target: 'a_b',
    message: 'fast race',
    wait: true,
    timeout_seconds: 5,
  }, { agent: { id: 'm1' } })
  assert.match(fastOut, /Ultra-fast reply/)
  assert.equal(deliveries.length, 0, 'wait=true fast callback must not also fire rt.deliver')
  fastCallbackMode = false

  // 6) Bot ownership isolation: b2 cannot view or cancel m1's request
  await tools.get('grok_bot_send').execute({ target: 'a_b', message: 'm1 private task' }, { agent: { id: 'm1' } })
  const m1ReqId = lastPayload.request_id
  const m1Token = lastPayload.callback.reply_token
  const m1CbUrl = lastPayload.callback.url

  assert.match(await tools.get('grok_bot_status').execute({ request_id: m1ReqId }, { agent: { id: 'b2' } }), /No Grok Bot request found/)
  assert.match(await tools.get('grok_bot_status').execute({}, { agent: { id: 'b2' } }), /No Grok Bot requests have been sent yet/)
  assert.match(await tools.get('grok_bot_cancel').execute({ request_id: m1ReqId }, { agent: { id: 'b2' } }), /No Grok Bot request found/)

  // 7) Read-only fencing: callback rejected 503 while host is read-only
  const origReadOnly = rt.readOnly
  rt.readOnly = () => 'Read-only test window'
  const roRes = await fetch(m1CbUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-DSBot-Callback-Token': m1Token },
    body: JSON.stringify({ status: 'completed', reply: 'should wait' }),
  })
  assert.equal(roRes.status, 503)
  rt.readOnly = origReadOnly

  // 8) Async delivery failure persists deliveryState='pending' and succeeds on retry
  let failDeliveryOnce = true
  const prevDeliver = rt.deliver
  rt.deliver = async (msg) => {
    if (failDeliveryOnce) {
      failDeliveryOnce = false
      throw new Error('transient delivery failure')
    }
    return prevDeliver(msg)
  }
  const cbFailOnce = await fetch(m1CbUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-DSBot-Callback-Token': m1Token },
    body: JSON.stringify({ status: 'completed', reply: 'Retryable reply' }),
  })
  assert.equal(cbFailOnce.status, 200)
  assert.equal(deliveries.length, 0)
  const recAfterFail = rt.connectorsInternals.grokBotApi._internals.requests.get(m1ReqId)
  assert.equal(recAfterFail.deliveryState, 'pending')

  // Sync flushes pending deliveries cleanly with the same idempotencyKey
  await rt.connectorsInternals.grokBotApi.sync()
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].idempotencyKey, `grok-bot:cb:${m1ReqId}`)
  assert.equal(recAfterFail.deliveryState, 'delivered')
})
