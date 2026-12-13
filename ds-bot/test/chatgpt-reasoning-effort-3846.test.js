import assert from 'node:assert/strict'
import { createCipheriv, createDecipheriv, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { EventEmitter } from 'node:events'
import * as fs from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as dshLlm from '@deepseek-ai/dsh-llm'
import * as dshPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { createChatGPTRelay } from '../../app/src/chatgpt-relay.mjs'
import { createChatGPTSignIn } from '../../app/src/chatgpt-signin.mjs'
import { install as installChatGPT } from '../src/host/chatgpt.js'
import { install as installModels } from '../src/host/models.js'
import { install as installProviders } from '../src/host/providers.js'

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key-3846', use: 'sig', alg: 'RS256' }
const SCOPE = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct'
const encryptionKey = randomBytes(32)
const safeStorage = {
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => 'gnome_libsecret',
  encryptString(text) {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', encryptionKey, iv)
    const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted])
  },
  decryptString(buffer) {
    const cipher = createDecipheriv('aes-256-gcm', encryptionKey, buffer.subarray(0, 12))
    cipher.setAuthTag(buffer.subarray(12, 28))
    return Buffer.concat([cipher.update(buffer.subarray(28)), cipher.final()]).toString('utf8')
  },
}

const UNSUPPORTED_NONE_ERROR = {
  error: {
    code: 'unsupported_value',
    message: "Unsupported value: 'none' is not supported with the 'gpt-6.3-astra' model. Supported values are: 'low', 'medium', 'high', 'xhigh', and 'max'.",
    param: 'reasoning.effort',
    type: 'invalid_request_error',
  },
}

async function createChatGPTStack(t, { catalogModels, onResponsesRequest }) {
  const userData = await fs.mkdtemp(join(tmpdir(), 'ds-bot-3846-'))
  let authorization
  const nowMs = Date.now()
  const upstreamRequests = []

  const upstream = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const rawBody = Buffer.concat(chunks).toString('utf8')
    const sendJson = (value, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(value))
    }
    if (req.url === '/discovery') {
      return sendJson({
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        jwks_uri: `${base}/jwks`,
        revocation_endpoint: `${base}/revoke`,
      })
    }
    if (req.url === '/jwks') return sendJson({ keys: [jwk] })
    if (req.url === '/token') {
      const seconds = nowMs / 1000
      const claims = {
        iss: base,
        aud: 'issued-client',
        sub: 'synthetic-account-3846',
        email: 'person@example.test',
        name: 'Test Person',
        exp: seconds + 3600,
        iat: seconds,
        nonce: authorization?.searchParams.get('nonce'),
      }
      const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'test-key-3846' })).toString('base64url')
      const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
      const signature = sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey).toString('base64url')
      return sendJson({
        access_token: 'synthetic-access-3846',
        refresh_token: 'synthetic-refresh-3846',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: SCOPE,
        id_token: `${header}.${payload}.${signature}`,
      })
    }
    if (req.url === '/v1/models') {
      return sendJson({ models: catalogModels })
    }
    if (req.url === '/v1/responses') {
      const parsed = JSON.parse(rawBody)
      upstreamRequests.push({ headers: req.headers, body: parsed })
      return onResponsesRequest(parsed, res)
    }
    sendJson({}, 404)
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${upstream.address().port}`
  t.after(async () => {
    upstream.closeAllConnections()
    await new Promise(resolve => upstream.close(resolve))
    await fs.rm(userData, { recursive: true, force: true })
  })

  const ipc = new EventEmitter()
  const signIn = await createChatGPTSignIn({
    userData,
    safeStorage,
    platform: 'darwin',
    discoveryUrl: `${base}/discovery`,
    endpoints: { models_endpoint: `${base}/v1/models` },
    now: () => nowMs,
    onChange: status => ipc.emit('message', { type: 'chatgpt:changed', status }),
  })
  await signIn.signIn({
    consent: true,
    openExternal: async (url) => {
      authorization = new URL(url)
      const callback = new URL(authorization.searchParams.get('redirect_uri'))
      callback.search = new URLSearchParams({
        code: 'synthetic-code-3846',
        state: authorization.searchParams.get('state'),
        client_id: 'issued-client',
      }).toString()
      await fetch(callback)
    },
  })

  const relay = await createChatGPTRelay({
    signIn,
    responsesUrl: `${base}/v1/responses`,
  })
  t.after(() => relay.close())
  const { baseURL, secret } = relay.route()

  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.plugin(dshLlm.LlmRuntime)
  const keys = { OPENAI_CHATGPT_API_KEY: secret }
  const routes = {
    'openai-chatgpt': {
      displayName: 'ChatGPT Plan',
      api: 'openai-responses',
      baseURL,
      apiKeyEnv: 'OPENAI_CHATGPT_API_KEY',
      models: [{ id: 'gpt-5.4', name: 'GPT-5.4' }],
      compat: { supportsDeveloperRole: true },
    },
  }
  let revision = 0
  const piAiFiber = ctx.plugin(dshPiAi, { providers: structuredClone(routes) })
  ctx.provide('credentials', {
    resolve: async ref => (ref in keys ? { value: keys[ref] } : undefined),
    set: async (ref, value) => { keys[ref] = value },
    unset: async ref => { delete keys[ref] },
    describe: async ref => ({ configured: !!keys[ref], writable: true }),
  })
  ctx.provide('settings', {
    configure: () => () => {},
    describe: () => [{ ns: 'llm-pi-ai', revision, value: { providers: structuredClone(routes) }, user: { providers: structuredClone(routes) } }],
    mutate: async (ns, ops, expected) => {
      assert.equal(ns, 'llm-pi-ai')
      assert.equal(expected, revision)
      const candidate = structuredClone(routes)
      for (const op of ops) {
        if (op.path.length === 2) candidate[op.path[1]] = structuredClone(op.value)
        else candidate[op.path[1]][op.path[2]] = structuredClone(op.value)
      }
      dshPiAi.Config({ providers: structuredClone(candidate) })
      await piAiFiber.update({ providers: structuredClone(candidate) })
      for (const key of Object.keys(routes)) delete routes[key]
      Object.assign(routes, candidate)
      revision += 1
    },
  })
  ctx.provide('connection', { fetch: { register: () => () => {} } })
  await new Promise(resolve => setImmediate(resolve))

  const rt = {
    ctx,
    state: { bots: { b1: { id: 'b1', name: 'Chief', sessionId: 'b1', model: 'openai-chatgpt/gpt-6.3-astra' } }, rooms: {}, prefs: {} },
    refresh: async () => {},
    load: async () => {},
    save: async () => {},
    readOnly: () => undefined,
    groupSessionsOf: () => [],
    phoneServe() {},
    warn() {},
  }
  installModels(rt)
  installProviders(rt)
  const request = async (method) => {
    if (method === 'chatgpt:status') return signIn.status()
    if (method === 'chatgpt:route') return relay.route()
    if (method === 'chatgpt:models') return signIn.listModels()
    throw new Error(`Unexpected ChatGPT IPC method: ${method}`)
  }
  installChatGPT(rt, { env: { DS_BOT_APP: '1' }, ipc, request })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))

  const runTurn = async (model, reasoningEffort) => {
    const chunks = []
    for await (const chunk of ctx.llm.stream({
      provider: 'openai-chatgpt',
      model,
      system: 'Be brief.',
      sessionId: 'session-3846-main',
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      messages: [dshLlm.createUserMessage({ content: [{ type: 'text', text: 'test' }], source: { kind: 'user' } })],
    })) chunks.push(chunk)
    const finish = chunks.find(chunk => chunk.type === 'finish')
    assert.ok(finish, `expected a terminal finish chunk for ${model}`)
    return { chunks, finish }
  }

  return { ctx, rt, routes, signIn, relay, upstreamRequests, runTurn }
}

test('Issue #3846: ChatGPT gpt-6.3-astra succeeds on Default without 400 unsupported_value and does not expose off, while gpt-5.4 preserves off', async (t) => {
  const stack = await createChatGPTStack(t, {
    catalogModels: [
      {
        slug: 'gpt-6.3-astra',
        display_name: 'GPT-6.3 Astra',
        visibility: 'list',
        context_window: 272000,
        input_modalities: ['text', 'image'],
        default_reasoning_level: 'none',
        supported_reasoning_levels: [
          { effort: 'none' },
          { effort: 'low' },
          { effort: 'medium' },
          { effort: 'high' },
          { effort: 'xhigh' },
          { effort: 'max' },
        ],
      },
      {
        slug: 'gpt-5.4',
        display_name: 'GPT-5.4',
        visibility: 'list',
        context_window: 272000,
        input_modalities: ['text', 'image'],
        default_reasoning_level: 'none',
        supported_reasoning_levels: [
          { effort: 'none' },
          { effort: 'low' },
          { effort: 'medium' },
          { effort: 'high' },
          { effort: 'xhigh' },
        ],
      },
    ],
    onResponsesRequest: (body, res) => {
      if (body.model === 'gpt-6.3-astra' && body.reasoning?.effort === 'none') {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify(UNSUPPORTED_NONE_ERROR))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const msgItem = {
        type: 'message',
        id: 'msg_3846_ok',
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'ok', annotations: [] }],
      }
      const events = [
        { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_3846_ok', status: 'in_progress', role: 'assistant', content: [] } },
        { type: 'response.content_part.added', item_id: 'msg_3846_ok', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
        { type: 'response.output_text.delta', item_id: 'msg_3846_ok', output_index: 0, content_index: 0, delta: 'ok' },
        { type: 'response.content_part.done', item_id: 'msg_3846_ok', output_index: 0, content_index: 0, part: { type: 'output_text', text: 'ok', annotations: [] } },
        { type: 'response.output_item.done', output_index: 0, item: msgItem },
        {
          type: 'response.completed',
          response: {
            id: 'resp_3846_ok',
            status: 'completed',
            output: [msgItem],
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          },
        },
      ]
      res.end(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''))
    },
  })

  await stack.rt.chatgptModels()

  // 1) Default effort (reasoningEffort: undefined) on gpt-6.3-astra must complete
  //    cleanly instead of failing with HTTP 400 unsupported_value for reasoning.effort='none'.
  const defaultTurn = await stack.runTurn('gpt-6.3-astra', undefined)
  assert.equal(
    defaultTurn.finish.reason.kind,
    'stop',
    `expected Default turn on gpt-6.3-astra to succeed, got: ${JSON.stringify(defaultTurn.finish.reason)}`,
  )

  // 2) gpt-6.3-astra must no longer offer 'off' in selectable reasoning efforts,
  //    keeping only the levels upstream actually accepts.
  const astraReasoning = await stack.rt.reasoningOf('openai-chatgpt/gpt-6.3-astra')
  assert.deepEqual(
    astraReasoning?.efforts?.map(e => e.id),
    ['low', 'medium', 'high', 'xhigh', 'max'],
  )

  // 3) A bot with historical effort='off' resolves to Default and completes without 400.
  const resolved = await stack.rt.desiredEffort({ effort: 'off' }, 'openai-chatgpt/gpt-6.3-astra')
  assert.equal(resolved, undefined)
  const followupTurn = await stack.runTurn('gpt-6.3-astra', resolved)
  assert.equal(followupTurn.finish.reason.kind, 'stop')

  // 4) Positive control: gpt-5.4 genuinely accepts reasoning.effort='none', so it keeps 'off'
  //    and explicit 'off' sends { effort: 'none' } cleanly.
  const gpt54Reasoning = await stack.rt.reasoningOf('openai-chatgpt/gpt-5.4')
  assert.deepEqual(
    gpt54Reasoning?.efforts?.map(e => e.id),
    ['off', 'low', 'medium', 'high', 'xhigh'],
  )
  const gpt54OffTurn = await stack.runTurn('gpt-5.4', 'off')
  assert.equal(gpt54OffTurn.finish.reason.kind, 'stop')
  const lastGpt54Req = stack.upstreamRequests.filter(req => req.body.model === 'gpt-5.4').at(-1)
  assert.deepEqual(lastGpt54Req?.body?.reasoning, { effort: 'none' })
})

test('Issue #3846: non-local openai-chatgpt session clears stale incompatible reasoningEffort=off on capability drop or model switch', async (t) => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.plugin(dshLlm.LlmRuntime)
  const keys = { OPENAI_CHATGPT_API_KEY: 'synthetic-key' }
  const routes = {
    'openai-chatgpt': {
      displayName: 'ChatGPT Plan',
      api: 'openai-responses',
      baseURL: 'http://127.0.0.1:1/v1',
      apiKeyEnv: 'OPENAI_CHATGPT_API_KEY',
      models: [
        {
          id: 'gpt-5.4',
          name: 'GPT-5.4',
          reasoningEfforts: { off: 'none', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' },
        },
        {
          id: 'gpt-6.3-astra',
          name: 'GPT-6.3 Astra',
          reasoningEfforts: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
        },
      ],
      compat: { supportsDeveloperRole: true },
    },
  }
  ctx.plugin(dshPiAi, { providers: structuredClone(routes) })
  ctx.provide('credentials', {
    resolve: async ref => (ref in keys ? { value: keys[ref] } : undefined),
    set: async (ref, value) => { keys[ref] = value },
    unset: async ref => { delete keys[ref] },
    describe: async ref => ({ configured: !!keys[ref], writable: true }),
  })
  ctx.provide('connection', { fetch: { register: () => () => {} } })

  // Live sessions holding model selections directly on agent.model.
  const selections = new Map([
    // s1: bot already applied openai-chatgpt/gpt-6.3-astra, but the live session still carries
    // stale reasoningEffort: 'off' from before 'off' was removed from model capabilities.
    ['s1', { provider: 'openai-chatgpt', model: 'gpt-6.3-astra', reasoningEffort: 'off' }],
    // s2: bot starts on gpt-5.4 with reasoningEffort: 'off', then switches to gpt-6.3-astra.
    ['s2', { provider: 'openai-chatgpt', model: 'gpt-5.4', reasoningEffort: 'off' }],
  ])
  const makeAgent = (id) => ({
    id,
    session: { id, header: { id } },
    model: {
      current: () => selections.get(id),
      select: (next) => { selections.set(id, { ...next }) },
    },
  })
  const agents = new Map([['s1', makeAgent('s1')], ['s2', makeAgent('s2')]])
  ctx.provide('agents', { get: id => agents.get(id) })
  ctx.provide('sessions', { get: id => agents.get(id)?.session, flush: async () => {} })
  ctx.provide('sessionController', {
    selectModel: async ({ sessionId, provider, model, reasoningEffort }) => {
      const next = { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
      selections.set(sessionId, next)
      return { selected: next }
    },
  })
  await new Promise(resolve => setImmediate(resolve))

  const b1 = {
    id: 'b1',
    name: 'Chief',
    sessionId: 's1',
    model: 'openai-chatgpt/gpt-6.3-astra',
    appliedModel: 'openai-chatgpt/gpt-6.3-astra',
  }
  const b2 = {
    id: 'b2',
    name: 'Writer',
    sessionId: 's2',
    model: 'openai-chatgpt/gpt-5.4',
    effort: 'off',
  }
  const rt = {
    ctx,
    state: { bots: { b1, b2 }, rooms: {}, prefs: {} },
    resolveAgent: async id => agents.get(id),
    refresh: async () => {},
    load: async () => {},
    save: async () => {},
    readOnly: () => undefined,
    groupSessionsOf: () => [],
    phoneServe() {},
    warn() {},
  }
  installModels(rt)

  // 1) Re-syncing b1 after gpt-6.3-astra drops 'off' must clear stale reasoningEffort='off'
  //    on the live non-local openai-chatgpt session instead of leaving it stuck on 'off'.
  await rt.applyModel(b1)
  assert.deepEqual(selections.get('s1'), { provider: 'openai-chatgpt', model: 'gpt-6.3-astra' })
  assert.equal(selections.get('s1')?.reasoningEffort, undefined)

  // 2) Switching b2 from gpt-5.4 (effort='off') to gpt-6.3-astra must drop incompatible 'off'.
  await rt.applyModel(b2)
  assert.deepEqual(selections.get('s2'), { provider: 'openai-chatgpt', model: 'gpt-5.4', reasoningEffort: 'off' })
  b2.model = 'openai-chatgpt/gpt-6.3-astra'
  await rt.applyModel(b2)
  assert.deepEqual(selections.get('s2'), { provider: 'openai-chatgpt', model: 'gpt-6.3-astra' })
  assert.equal(selections.get('s2')?.reasoningEffort, undefined)
})
