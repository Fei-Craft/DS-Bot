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

async function createChatGPTStack(t, { catalogModels, onResponsesRequest, initialModels, liveSelections, holdModels, holdRoute, extraRoutes, extraBots, userData: sharedUserData, skipSignIn = false } = {}) {
  const ownUserData = sharedUserData === undefined
  const userData = sharedUserData ?? await fs.mkdtemp(join(tmpdir(), 'ds-bot-3846-'))
  let authorization
  const nowMs = Date.now()
  const upstreamRequests = []
  let modelsRequestCount = 0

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
      modelsRequestCount += 1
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
  // The relay can finish before the learned effort reaches disk. Store writes are
  // serialized, from mkdir through unlink of the temporary file in finally.
  let pendingWrite
  const storeFs = {
    ...fs,
    mkdir(...args) {
      pendingWrite = Promise.withResolvers()
      return fs.mkdir(...args)
    },
    async unlink(...args) {
      try { return await fs.unlink(...args) } finally { pendingWrite?.resolve() }
    },
  }
  t.after(async () => {
    upstream.closeAllConnections()
    await new Promise(resolve => upstream.close(resolve))
    await pendingWrite?.promise
    if (ownUserData) await fs.rm(userData, { recursive: true, force: true })
  })

  const ipc = new EventEmitter()
  const signIn = await createChatGPTSignIn({
    fs: storeFs,
    userData,
    safeStorage,
    platform: 'darwin',
    discoveryUrl: `${base}/discovery`,
    endpoints: { models_endpoint: `${base}/v1/models` },
    now: () => nowMs,
    onChange: status => ipc.emit('message', { type: 'chatgpt:changed', status }),
  })
  if (!skipSignIn) {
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
  }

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
      models: initialModels ? structuredClone(initialModels) : [{ id: 'gpt-5.4', name: 'GPT-5.4' }],
      compat: { supportsDeveloperRole: true },
    },
    ...(extraRoutes ? structuredClone(extraRoutes) : {}),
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
  const selections = liveSelections ? new Map(liveSelections) : undefined
  const agents = selections ? new Map() : undefined
  if (selections && agents) {
    for (const id of selections.keys()) {
      agents.set(id, {
        id,
        session: { id, header: { id } },
        model: {
          current: () => selections.get(id),
          select: (next) => { selections.set(id, { ...next }) },
        },
      })
    }
    ctx.provide('agents', { get: id => agents.get(id) })
    ctx.provide('sessions', { get: id => agents.get(id)?.session, flush: async () => {} })
    ctx.provide('sessionController', {
      selectModel: async ({ sessionId, provider, model, reasoningEffort }) => {
        const next = { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
        selections.set(sessionId, next)
        return { selected: next }
      },
    })
  }
  await new Promise(resolve => setImmediate(resolve))

  const rt = {
    ctx,
    state: {
      bots: {
        b1: {
          id: 'b1',
          name: 'Chief',
          sessionId: 'b1',
          model: 'openai-chatgpt/gpt-6.3-astra',
          ...(selections ? { appliedModel: 'openai-chatgpt/gpt-6.3-astra' } : {}),
        },
        ...(extraBots ? structuredClone(extraBots) : {}),
      },
      rooms: {},
      prefs: {},
    },
    ...(agents ? { resolveAgent: async id => agents.get(id) } : {}),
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
    if (method === 'chatgpt:route') {
      if (holdRoute?.next !== undefined) await holdRoute.next
      return relay.route()
    }
    if (method === 'chatgpt:models') {
      if (holdModels?.next !== undefined) await holdModels.next
      return signIn.listModels()
    }
    if (method === 'chatgpt:sign-in') return signIn.signIn()
    if (method === 'chatgpt:sign-out') return signIn.signOut()
    throw new Error(`Unexpected ChatGPT IPC method: ${method}`)
  }
  installChatGPT(rt, { env: { DS_BOT_APP: '1' }, ipc, request })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))

  const runTurn = async (model, reasoningEffort, { freeze = false, extra = {} } = {}) => {
    const chunks = []
    const req = {
      provider: 'openai-chatgpt',
      model,
      system: 'Be brief.',
      sessionId: 'session-3846-main',
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      messages: [dshLlm.createUserMessage({ content: [{ type: 'text', text: 'test' }], source: { kind: 'user' } })],
      ...extra,
    }
    for await (const chunk of ctx.llm.stream(freeze ? Object.freeze(req) : req)) chunks.push(chunk)
    const finish = chunks.find(chunk => chunk.type === 'finish')
    assert.ok(finish, `expected a terminal finish chunk for ${model}`)
    return { chunks, finish }
  }

  return { ctx, rt, routes, signIn, relay, ipc, selections, upstreamRequests, get modelsRequestCount() { return modelsRequestCount }, runTurn }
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
  const agents = new Map([['s1', makeAgent('s1')], ['s2', makeAgent('s2')], ['group', makeAgent('group')]])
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
    groupSessionsOf: id => id === 'b1' ? ['group'] : [],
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

  // After the initial sync, a composer selection belongs to its own route.
  const direct = { provider: 'openai-chatgpt', model: 'gpt-5.4', reasoningEffort: 'off' }
  const group = { provider: 'other', model: 'gpt-6.3-astra', reasoningEffort: 'off' }
  selections.set('s1', direct)
  selections.set('group', group)
  await rt.applyModel(b1)
  assert.deepEqual([selections.get('s1'), selections.get('group')], [direct, group])
})

test('PR #3861 R1: multi-step tool turn self-heals locally with zero /v1/models call, clears session off despite pre-populated syncedKey, and survives late-IPC frozen step 2', async (t) => {
  let step1Completed = false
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
    ],
    liveSelections: [['b1', { provider: 'openai-chatgpt', model: 'gpt-6.3-astra', reasoningEffort: 'off' }]],
    onResponsesRequest: (body, res) => {
      if (body.model === 'gpt-6.3-astra' && body.reasoning?.effort === 'none') {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify(UNSUPPORTED_NONE_ERROR))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (!step1Completed) {
        step1Completed = true
        const callItem = {
          type: 'function_call',
          id: 'fc_3861_step1',
          call_id: 'call_3861_1',
          name: 'get_weather',
          namespace: 'ds_bot',
          arguments: '{"city":"Tokyo"}',
        }
        const events = [
          { type: 'response.output_item.added', output_index: 0, item: { ...callItem, arguments: '' } },
          { type: 'response.function_call_arguments.done', item_id: 'fc_3861_step1', arguments: callItem.arguments },
          { type: 'response.output_item.done', output_index: 0, item: callItem },
          {
            type: 'response.completed',
            response: {
              id: 'resp_3861_step1',
              status: 'completed',
              output: [callItem],
              usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
            },
          },
        ]
        res.end(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''))
        return
      }
      const msgItem = {
        type: 'message',
        id: 'msg_3861_step2',
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'sunny', annotations: [] }],
      }
      const events = [
        { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_3861_step2', status: 'in_progress', role: 'assistant', content: [] } },
        { type: 'response.content_part.added', item_id: 'msg_3861_step2', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
        { type: 'response.output_text.delta', item_id: 'msg_3861_step2', output_index: 0, content_index: 0, delta: 'sunny' },
        { type: 'response.content_part.done', item_id: 'msg_3861_step2', output_index: 0, content_index: 0, part: { type: 'output_text', text: 'sunny', annotations: [] } },
        { type: 'response.output_item.done', output_index: 0, item: msgItem },
        {
          type: 'response.completed',
          response: {
            id: 'resp_3861_step2',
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
  // Pre-populate catalogCache and syncedKey with the same model ref list before step 1.
  await stack.rt.catalog({ fresh: true })
  await stack.rt.syncModels()
  const modelsCallsBefore = stack.modelsRequestCount
  assert.deepEqual(stack.selections.get('b1'), { provider: 'openai-chatgpt', model: 'gpt-6.3-astra', reasoningEffort: 'off' })

  // Step 1: carries reasoningEffort='off', hits 400 once, self-heals locally and returns tool-calls.
  const toolDef = {
    name: 'get_weather',
    description: 'Look up weather',
    parameters: { type: 'object', properties: { city: { type: 'string' } } },
  }
  const step1 = await stack.runTurn('gpt-6.3-astra', 'off', { freeze: true, extra: { tools: [toolDef] } })
  assert.equal(step1.finish.reason.kind, 'tool-calls')

  // (a) Zero external GET /v1/models request during self-healing.
  assert.equal(stack.modelsRequestCount, modelsCallsBefore, 'local self-healing must not re-fetch /v1/models')

  // (b) Catalog and live session reasoningEffort='off' are BOTH already converged before step 1 returns.
  assert.deepEqual(
    (await stack.rt.reasoningOf('openai-chatgpt/gpt-6.3-astra'))?.efforts?.map(e => e.id),
    ['low', 'medium', 'high', 'xhigh', 'max'],
  )
  assert.deepEqual(
    stack.selections.get('b1'),
    { provider: 'openai-chatgpt', model: 'gpt-6.3-astra' },
    'live session reasoningEffort=off must be cleared before step 1 finishes even when syncedKey was pre-populated',
  )

  // (c) Immediate step 2 succeeds with the cleaned session effort.
  const step2 = await stack.runTurn('gpt-6.3-astra', stack.selections.get('b1')?.reasoningEffort, { freeze: true })
  assert.equal(step2.finish.reason.kind, 'stop')

  // (d) Even if an in-flight multi-step turn still submits frozen reasoningEffort='off' (late IPC race),
  //     chatgpt.js strips reasoningEffort='off' via official llm/stream re-entry instead of failing with UNSUPPORTED_REASONING_EFFORT.
  const lateStep = await stack.runTurn('gpt-6.3-astra', 'off', { freeze: true })
  assert.equal(lateStep.finish.reason.kind, 'stop')
})

test('PR #3861 R1: persisted off=none is stripped and never resurrected when /v1/models omits supported_reasoning_levels', async (t) => {
  const stack = await createChatGPTStack(t, {
    initialModels: [
      {
        id: 'gpt-6.3-astra',
        name: 'GPT-6.3 Astra',
        reasoningEfforts: { off: 'none', low: 'low', high: 'high' },
      },
    ],
    catalogModels: [
      {
        slug: 'gpt-6.3-astra',
        display_name: 'GPT-6.3 Astra',
        visibility: 'list',
      },
    ],
    liveSelections: [['b1', { provider: 'openai-chatgpt', model: 'gpt-6.3-astra', reasoningEffort: 'off' }]],
    onResponsesRequest: (body, res) => {
      if (body.model === 'gpt-6.3-astra' && body.reasoning?.effort === 'none') {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify(UNSUPPORTED_NONE_ERROR))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const msgItem = {
        type: 'message',
        id: 'msg_3861_persisted',
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'ok', annotations: [] }],
      }
      const events = [
        { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_3861_persisted', status: 'in_progress', role: 'assistant', content: [] } },
        { type: 'response.content_part.added', item_id: 'msg_3861_persisted', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
        { type: 'response.output_text.delta', item_id: 'msg_3861_persisted', output_index: 0, content_index: 0, delta: 'ok' },
        { type: 'response.content_part.done', item_id: 'msg_3861_persisted', output_index: 0, content_index: 0, part: { type: 'output_text', text: 'ok', annotations: [] } },
        { type: 'response.output_item.done', output_index: 0, item: msgItem },
        {
          type: 'response.completed',
          response: {
            id: 'resp_3861_persisted',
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
  await stack.rt.catalog({ fresh: true })
  await stack.rt.syncModels()
  assert.deepEqual(
    (await stack.rt.reasoningOf('openai-chatgpt/gpt-6.3-astra'))?.efforts?.map(e => e.id),
    ['off', 'low', 'high'],
  )

  const turn = await stack.runTurn('gpt-6.3-astra', undefined)
  assert.equal(turn.finish.reason.kind, 'stop')

  assert.deepEqual(
    (await stack.rt.reasoningOf('openai-chatgpt/gpt-6.3-astra'))?.efforts?.map(e => e.id),
    ['low', 'high'],
    'persisted off=none must be removed even when /v1/models omits supported_reasoning_levels',
  )
  assert.deepEqual(stack.selections.get('b1'), { provider: 'openai-chatgpt', model: 'gpt-6.3-astra' })

  // A subsequent explicit /v1/models refresh (still omitting supported_reasoning_levels) must not resurrect off.
  await stack.rt.chatgptModels()
  assert.deepEqual(
    (await stack.rt.reasoningOf('openai-chatgpt/gpt-6.3-astra'))?.efforts?.map(e => e.id),
    ['low', 'high'],
  )
})

// ---------------------------------------------------------------------------
// R2: a slow catalog refresh never holds a finished stream; learned effort data
// survives a restart.
// ---------------------------------------------------------------------------

const astraCatalog = [{
  slug: 'gpt-6.3-astra',
  display_name: 'GPT-6.3 Astra',
  visibility: 'list',
  default_reasoning_level: 'none',
  supported_reasoning_levels: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
}]

const astraSuccess = (res, id) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const msgItem = {
    type: 'message',
    id,
    status: 'completed',
    role: 'assistant',
    content: [{ type: 'output_text', text: 'ok', annotations: [] }],
  }
  const events = [
    { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id, status: 'in_progress', role: 'assistant', content: [] } },
    { type: 'response.content_part.added', item_id: id, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
    { type: 'response.output_text.delta', item_id: id, output_index: 0, content_index: 0, delta: 'ok' },
    { type: 'response.content_part.done', item_id: id, output_index: 0, content_index: 0, part: { type: 'output_text', text: 'ok', annotations: [] } },
    { type: 'response.output_item.done', output_index: 0, item: msgItem },
    {
      type: 'response.completed',
      response: { id: `resp_${id}`, status: 'completed', output: [msgItem], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
    },
  ]
  res.end(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''))
}

test('PR #3861 R2: a slow models refresh never holds a finished stream, while a 400-triggered effort drop still converges before it ends', async (t) => {
  const holdModels = {}
  let releaseModels
  const stack = await createChatGPTStack(t, {
    catalogModels: astraCatalog,
    initialModels: [{ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', reasoningEfforts: { off: 'none', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' } }],
    holdModels,
    onResponsesRequest: (body, res) => {
      if (body.model === 'gpt-6.3-astra' && body.reasoning?.effort === 'none') {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify(UNSUPPORTED_NONE_ERROR))
        return
      }
      astraSuccess(res, 'msg_3861_r2_slow')
    },
  })
  await stack.rt.chatgptModels()

  // An unrelated "Refresh models" is held in its chatgpt:models IPC indefinitely.
  holdModels.next = new Promise(resolve => { releaseModels = resolve })
  const refresh = stack.rt.chatgptModels()
  await new Promise(resolve => setImmediate(resolve))

  const outcome = await Promise.race([
    stack.runTurn('gpt-6.3-astra', 'off'),
    new Promise(resolve => setTimeout(() => resolve('timeout'), 2_000)),
  ])
  assert.notEqual(outcome, 'timeout', 'the finished stream must not wait for the unrelated /v1/models refresh')
  assert.equal(outcome.finish.reason.kind, 'stop')

  // The 400-triggered local convergence still ran before the wrapped stream ended.
  assert.deepEqual(
    (await stack.rt.reasoningOf('openai-chatgpt/gpt-6.3-astra'))?.efforts?.map(e => e.id),
    ['low', 'medium', 'high', 'xhigh', 'max'],
    'dropOffLocally must converge before the stream finishes',
  )
  const stored = stack.routes['openai-chatgpt'].models.find(model => model.id === 'gpt-6.3-astra')
  assert.equal(stored?.reasoningEfforts?.off, undefined, 'the persisted provider model no longer offers off')

  holdModels.next = undefined
  releaseModels()
  await refresh
})

test('PR #3861 R2: a restarted host keeps the learned unsupported effort and never re-exposes off', async (t) => {
  const userData = await fs.mkdtemp(join(tmpdir(), 'ds-bot-3861-restart-'))
  t.after(() => fs.rm(userData, { recursive: true, force: true }))

  const stack1 = await createChatGPTStack(t, {
    userData,
    catalogModels: astraCatalog,
    onResponsesRequest: (body, res) => {
      if (body.model === 'gpt-6.3-astra' && body.reasoning?.effort === 'none') {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify(UNSUPPORTED_NONE_ERROR))
        return
      }
      astraSuccess(res, 'msg_3861_r2_first')
    },
  })
  await stack1.rt.chatgptModels()
  const firstTurn = await stack1.runTurn('gpt-6.3-astra', 'off')
  assert.equal(firstTurn.finish.reason.kind, 'stop')
  assert.equal(stack1.signIn.isEffortUnsupported('gpt-6.3-astra', 'none'), true)

  // The learned capability is written beside the encrypted credentials asynchronously.
  const persisted = async () => {
    try {
      const raw = await fs.readFile(join(userData, 'chatgpt-signin.enc'))
      return JSON.parse(safeStorage.decryptString(raw)).unsupportedEfforts?.['gpt-6.3-astra'] ?? []
    } catch { return [] }
  }
  const until = Date.now() + 5_000
  while (!(await persisted()).includes('none') && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok((await persisted()).includes('none'), 'the learned effort is persisted in the encrypted store')

  // Restart: fresh sign-in and host instances over the same encrypted store and state.
  let secondNoneRequests = 0
  const stack2 = await createChatGPTStack(t, {
    userData,
    skipSignIn: true,
    catalogModels: astraCatalog,
    onResponsesRequest: (body, res) => {
      if (body.model === 'gpt-6.3-astra' && body.reasoning?.effort === 'none') {
        secondNoneRequests += 1
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify(UNSUPPORTED_NONE_ERROR))
        return
      }
      astraSuccess(res, 'msg_3861_r2_second')
    },
  })
  assert.equal(stack2.signIn.isEffortUnsupported('gpt-6.3-astra', 'none'), true, 'the learned effort loads from the store on restart')
  const listed = await stack2.signIn.listModels()
  assert.equal(listed[0]?.reasoningEfforts?.off, undefined, 'a restarted listModels omits off immediately')
  await stack2.rt.chatgptModels()
  assert.deepEqual(
    (await stack2.rt.reasoningOf('openai-chatgpt/gpt-6.3-astra'))?.efforts?.map(e => e.id),
    ['low', 'medium', 'high', 'xhigh', 'max'],
    'the restarted synchronize never writes off back into the provider models',
  )
  const secondTurn = await stack2.runTurn('gpt-6.3-astra', undefined)
  assert.equal(secondTurn.finish.reason.kind, 'stop')
  assert.equal(secondNoneRequests, 0, 'a restarted process sends no reasoning.effort=none request')
})

test('PR #3861 R3-1: concurrent synchronize paused on chatgpt:route does not write stale off back after dropOffLocally', async (t) => {
  const holdRoute = {}
  const holdModels = {}
  let releaseRoute
  let releaseModels
  const stack = await createChatGPTStack(t, {
    catalogModels: astraCatalog,
    initialModels: [{ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', reasoningEfforts: { off: 'none', low: 'low', high: 'high' } }],
    holdRoute,
    holdModels,
    onResponsesRequest: (body, res) => {
      if (body.model === 'gpt-6.3-astra' && body.reasoning?.effort === 'none') {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify(UNSUPPORTED_NONE_ERROR))
        return
      }
      astraSuccess(res, 'msg_3861_r3_stale_sync')
    },
  })
  await stack.rt.chatgptModels()

  // Hold both chatgpt:route and chatgpt:models so the initial synchronize write is exposed.
  holdRoute.next = new Promise(resolve => { releaseRoute = resolve })
  holdModels.next = new Promise(resolve => { releaseModels = resolve })
  const refresh = stack.rt.chatgptModels()
  await new Promise(resolve => setImmediate(resolve))

  // While synchronize is paused before write(), a 400 drops off from settings.
  const turn = await stack.runTurn('gpt-6.3-astra', 'off')
  assert.equal(turn.finish.reason.kind, 'stop')
  assert.equal(stack.routes['openai-chatgpt'].models.find(m => m.id === 'gpt-6.3-astra')?.reasoningEfforts?.off, undefined)

  // Release chatgpt:route while chatgpt:models is STILL paused; stale snapshot must not restore off.
  holdRoute.next = undefined
  releaseRoute()
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(
    stack.routes['openai-chatgpt'].models.find(m => m.id === 'gpt-6.3-astra')?.reasoningEfforts?.off,
    undefined,
    'initial synchronize write must re-read latest models and not write back dropped off',
  )

  holdModels.next = undefined
  releaseModels()
  await refresh
  assert.equal(stack.routes['openai-chatgpt'].models.find(m => m.id === 'gpt-6.3-astra')?.reasoningEfforts?.off, undefined)
})

test('PR #3861 R3-2: restarted host strips stored off when /v1/models omits supported_reasoning_levels and clears live session effort', async (t) => {
  const userData = await fs.mkdtemp(join(tmpdir(), 'ds-bot-3861-restart-omit-'))
  t.after(() => fs.rm(userData, { recursive: true, force: true }))

  const stack1 = await createChatGPTStack(t, {
    userData,
    catalogModels: astraCatalog,
    onResponsesRequest: (body, res) => {
      if (body.model === 'gpt-6.3-astra' && body.reasoning?.effort === 'none') {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify(UNSUPPORTED_NONE_ERROR))
        return
      }
      astraSuccess(res, 'msg_3861_r3_omit_1')
    },
  })
  await stack1.rt.chatgptModels()
  await stack1.runTurn('gpt-6.3-astra', 'off')

  const persisted = async () => {
    try {
      const raw = await fs.readFile(join(userData, 'chatgpt-signin.enc'))
      return JSON.parse(safeStorage.decryptString(raw)).unsupportedEfforts?.['gpt-6.3-astra'] ?? []
    } catch { return [] }
  }
  const until = Date.now() + 5_000
  while (!(await persisted()).includes('none') && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok((await persisted()).includes('none'))

  // Restart with settings still containing off='none', live session stuck on 'off', and /v1/models omitting levels.
  const stack2 = await createChatGPTStack(t, {
    userData,
    skipSignIn: true,
    initialModels: [{ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', reasoningEfforts: { off: 'none', low: 'low', high: 'high' } }],
    catalogModels: [{ slug: 'gpt-6.3-astra', display_name: 'GPT-6.3 Astra', visibility: 'list' }],
    liveSelections: [['b1', { provider: 'openai-chatgpt', model: 'gpt-6.3-astra', reasoningEffort: 'off' }]],
    onResponsesRequest: (_body, res) => astraSuccess(res, 'msg_3861_r3_omit_2'),
  })
  await stack2.rt.chatgptModels()
  const stored = stack2.routes['openai-chatgpt'].models.find(m => m.id === 'gpt-6.3-astra')
  assert.equal(stored?.reasoningEfforts?.off, undefined, 'restarted host must strip stale off=none even when catalog omits levels')
  assert.equal(Object.hasOwn(stored ?? {}, 'unsupportedOff'), false, 'transient unsupportedOff marker must not leak into saved provider models')
  assert.deepEqual(
    (await stack2.rt.reasoningOf('openai-chatgpt/gpt-6.3-astra'))?.efforts?.map(e => e.id),
    ['low', 'high'],
  )
  assert.deepEqual(
    stack2.selections.get('b1'),
    { provider: 'openai-chatgpt', model: 'gpt-6.3-astra' },
    'restarted sync must clear stale live session reasoningEffort=off',
  )
})

test('PR #3861 R3-3: non-local HTTP routes keep user reasoningEffort when resolveModelInfo fails or omits reasoning during team syncModels', async (t) => {
  const stack = await createChatGPTStack(t, {
    catalogModels: astraCatalog,
    initialModels: [{ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', reasoningEfforts: { off: 'none', low: 'low', high: 'high' } }],
    extraRoutes: {
      deepseek: {
        displayName: 'DeepSeek',
        api: 'openai-responses',
        baseURL: 'http://127.0.0.1:1/v1',
        apiKeyEnv: 'OPENAI_CHATGPT_API_KEY',
        models: [{ id: 'v4-pro', name: 'V4 Pro' }],
      },
    },
    extraBots: {
      bDeep: {
        id: 'bDeep',
        name: 'Deep',
        sessionId: 'bDeep',
        model: 'deepseek/v4-pro',
        appliedModel: 'deepseek/v4-pro',
      },
    },
    liveSelections: [
      ['b1', { provider: 'openai-chatgpt', model: 'gpt-6.3-astra', reasoningEffort: 'off' }],
      ['bDeep', { provider: 'deepseek', model: 'v4-pro', reasoningEffort: 'high' }],
    ],
    onResponsesRequest: (body, res) => {
      if (body.model === 'gpt-6.3-astra' && body.reasoning?.effort === 'none') {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify(UNSUPPORTED_NONE_ERROR))
        return
      }
      astraSuccess(res, 'msg_3861_r3_deepseek')
    },
  })
  const origResolve = stack.ctx.llm.resolveModelInfo.bind(stack.ctx.llm)
  stack.ctx.llm.resolveModelInfo = async (provider, model) => {
    if (provider === 'deepseek') throw new Error('transient model metadata failure')
    return origResolve(provider, model)
  }

  await stack.rt.chatgptModels()
  const turn = await stack.runTurn('gpt-6.3-astra', 'off')
  assert.equal(turn.finish.reason.kind, 'stop')

  assert.deepEqual(
    stack.selections.get('b1'),
    { provider: 'openai-chatgpt', model: 'gpt-6.3-astra' },
    'ChatGPT session still drops unsupported off',
  )
  assert.deepEqual(
    stack.selections.get('bDeep'),
    { provider: 'deepseek', model: 'v4-pro', reasoningEffort: 'high' },
    'unrelated non-local provider session must keep user-selected reasoningEffort=high when resolveModelInfo fails',
  )
})

test('PR #3861 R3-4: concurrent ChatGPT stream on another model is not blocked by pending 400 syncModels while affected stream still waits', async (t) => {
  let releaseSync
  let syncStarted
  const syncStartedPromise = new Promise(resolve => { syncStarted = resolve })
  const holdSync = new Promise(resolve => { releaseSync = resolve })
  let holdOnce = true
  const stack = await createChatGPTStack(t, {
    catalogModels: [
      ...astraCatalog,
      {
        slug: 'gpt-5.4',
        display_name: 'GPT-5.4',
        visibility: 'list',
        default_reasoning_level: 'none',
        supported_reasoning_levels: ['none', 'low', 'medium', 'high'],
      },
    ],
    onResponsesRequest: (body, res) => {
      if (body.model === 'gpt-6.3-astra' && body.reasoning?.effort === 'none') {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify(UNSUPPORTED_NONE_ERROR))
        return
      }
      astraSuccess(res, `msg_${body.model.replace(/[^a-z0-9]/gi, '_')}`)
    },
  })
  await stack.rt.chatgptModels()

  const origSyncModels = stack.rt.syncModels
  stack.rt.syncModels = async () => {
    if (holdOnce) {
      holdOnce = false
      syncStarted()
      await holdSync
    }
    return origSyncModels?.()
  }

  let turnAFinished = false
  const turnA = stack.runTurn('gpt-6.3-astra', 'off').then((res) => {
    turnAFinished = true
    return res
  })
  await syncStartedPromise

  // While Bot A's 400-triggered syncModels is stalled, Bot B on gpt-5.4 finishes immediately.
  const turnBOutcome = await Promise.race([
    stack.runTurn('gpt-5.4', 'off'),
    new Promise(resolve => setTimeout(() => resolve('timeout'), 1_000)),
  ])
  assert.notEqual(turnBOutcome, 'timeout', 'concurrent stream on gpt-5.4 must not wait for gpt-6.3-astra convergence')
  assert.equal(turnBOutcome.finish.reason.kind, 'stop')
  assert.equal(turnAFinished, false, 'affected gpt-6.3-astra stream must still wait for its own convergence')

  releaseSync()
  const turnAOutcome = await turnA
  assert.equal(turnAOutcome.finish.reason.kind, 'stop')
})

test('PR #3861 R4-1: non-connected sync without chatgpt:models fetch must not overwrite dropped off via stale snapshot', async (t) => {
  let routeEntered
  const routeEnteredPromise = new Promise(resolve => { routeEntered = resolve })
  let releaseRoute
  const holdRoute = { next: undefined }
  const stack = await createChatGPTStack(t, {
    catalogModels: astraCatalog,
    holdRoute,
    onResponsesRequest: (body, res) => {
      if (body.model === 'gpt-6.3-astra' && body.reasoning?.effort === 'none') {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify(UNSUPPORTED_NONE_ERROR))
        return
      }
      astraSuccess(res, 'msg_r4_1')
    },
  })
  // Seed initial models containing off: 'none' before pausing chatgpt:route.
  await stack.rt.chatgptModels()
  assert.equal(stack.routes['openai-chatgpt'].models[0].reasoningEfforts.off, 'none')

  // Trigger a non-connected synchronize (refreshModels=false, status.state='plan-usage-off')
  // while leaving live tokens intact so the concurrent 400 still hits the relay.
  const origSignIn = stack.signIn.signIn
  stack.signIn.signIn = async () => ({
    state: 'plan-usage-off',
    account: { email: 'person@example.test', name: 'Test Person' },
    planUsage: false,
  })
  holdRoute.next = new Promise((resolve) => {
    releaseRoute = resolve
  })
  // Wait for synchronize to reach chatgpt:route by wrapping the promise via request order.
  const origRoute = stack.relay.route
  stack.relay.route = (...args) => {
    routeEntered()
    return origRoute(...args)
  }
  let saveProviderModelsCalls = 0
  const origSaveProviderModels = stack.rt.saveProviderModels
  stack.rt.saveProviderModels = (...args) => {
    saveProviderModelsCalls += 1
    return origSaveProviderModels(...args)
  }
  const syncPromise = stack.rt.chatgptSignIn({ consent: false })
  await new Promise(resolve => setTimeout(resolve, 20))
  stack.signIn.signIn = origSignIn

  // While synchronize is paused inside chatgpt:route with a stale previous.models snapshot
  // containing off: 'none', a concurrent 400 strips off from settings.
  await stack.runTurn('gpt-6.3-astra', 'off')
  assert.equal(stack.routes['openai-chatgpt'].models[0].reasoningEfforts?.off, undefined, 'concurrent 400 must strip off')
  const savesAfter400 = saveProviderModelsCalls

  // Releasing chatgpt:route completes synchronize with refreshModels=false & state='plan-usage-off'
  // (chatgpt:models is skipped). It must NOT call saveProviderModels with the pre-lock snapshot.
  holdRoute.next = undefined
  releaseRoute()
  await syncPromise
  await routeEnteredPromise
  assert.equal(saveProviderModelsCalls, savesAfter400,
    'non-connected sync without chatgpt:models fetch must not invoke saveProviderModels with stale pre-lock snapshot')
  assert.equal(stack.routes['openai-chatgpt'].models[0].reasoningEfforts?.off, undefined,
    'non-connected sync without chatgpt:models fetch must not restore stale off from pre-lock snapshot')
})

test('PR #3861 R4-3: signing out or switching account clears learned reasoningEfforts in shared provider settings', async (t) => {
  const stack = await createChatGPTStack(t, {
    catalogModels: astraCatalog,
    onResponsesRequest: (body, res) => {
      if (body.model === 'gpt-6.3-astra' && body.reasoning?.effort === 'none') {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify(UNSUPPORTED_NONE_ERROR))
        return
      }
      astraSuccess(res, 'msg_r4_3')
    },
  })
  await stack.rt.chatgptModels()
  await stack.runTurn('gpt-6.3-astra', 'off')
  assert.equal(stack.routes['openai-chatgpt'].models[0].reasoningEfforts?.off, undefined)
  assert.equal(stack.routes['openai-chatgpt'].models[0].reasoningEfforts?.low, 'low')

  // Simulate signing out while keeping account metadata (or switching to another account):
  // shared llm-pi-ai settings must not keep the previous account's learned stripped reasoningEfforts.
  stack.ipc.emit('message', {
    type: 'chatgpt:changed',
    status: { state: 'signed-out', account: { email: 'person@example.test', name: 'Test Person' } },
  })
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(stack.routes['openai-chatgpt'].models[0].reasoningEfforts, undefined,
    'signing out must clear learned reasoningEfforts from shared provider settings')
})

test('PR #3861 R4-4: concurrent Default stream on same model is not blocked by an already-running 400 syncModels', async (t) => {
  let releaseSync
  let syncStarted
  const syncStartedPromise = new Promise(resolve => { syncStarted = resolve })
  const holdSync = new Promise(resolve => { releaseSync = resolve })
  let holdOnce = true
  const stack = await createChatGPTStack(t, {
    catalogModels: astraCatalog,
    onResponsesRequest: (body, res) => {
      if (body.model === 'gpt-6.3-astra' && body.reasoning?.effort === 'none') {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify(UNSUPPORTED_NONE_ERROR))
        return
      }
      astraSuccess(res, 'msg_r4_4')
    },
  })
  await stack.rt.chatgptModels()
  const origSyncModels = stack.rt.syncModels
  stack.rt.syncModels = async () => {
    if (holdOnce) {
      holdOnce = false
      syncStarted()
      await holdSync
    }
    return origSyncModels?.()
  }

  let turnAFinished = false
  const turnA = stack.runTurn('gpt-6.3-astra', 'off').then((res) => {
    turnAFinished = true
    return res
  })
  await syncStartedPromise

  // While Bot A's 400-triggered syncModels is stalled, Bot B starts a Default stream on the SAME model.
  const turnBOutcome = await Promise.race([
    stack.runTurn('gpt-6.3-astra', undefined),
    new Promise(resolve => setTimeout(() => resolve('timeout'), 1_000)),
  ])
  assert.notEqual(turnBOutcome, 'timeout', 'Default stream on same model must not wait for an already-running 400 syncModels')
  assert.equal(turnBOutcome.finish.reason.kind, 'stop')
  assert.equal(turnAFinished, false, 'affected off stream must still wait for its own convergence')

  releaseSync()
  const turnAOutcome = await turnA
  assert.equal(turnAOutcome.finish.reason.kind, 'stop')
})
