import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import * as PiAiPlugin from '@deepseek-ai/dsh-llm-pi-ai'
import { install as installContextRuntime, isTokenContextOverflow, parseContextWindowLimit } from '../src/host/context-runtime.js'
import { isContextOverflowMessage, normalizeFailureCode } from '../src/host/overload.js'
import { install as installParts } from '../src/host/parts.js'
import { fakeContext } from './fake-ctx.js'

const RATE_LIMIT_BODY = JSON.stringify({
  error: {
    type: 'rate_limit_error',
    code: 'rate_limit_exceeded',
    message: 'Too many tokens',
  },
})

test('HTTP 429 and rate_limit_error/rate_limit_exceeded failures never match isTokenContextOverflow or learnWindowCeiling', () => {
  const cases = [
    { code: 'CONTEXT_WINDOW_EXCEEDED', status: 429, message: RATE_LIMIT_BODY },
    { code: 'CONTEXT_WINDOW_EXCEEDED', message: `429: {"type":"rate_limit_error","code":"rate_limit_exceeded","message":"Too many tokens"}` },
    { code: 'CONTEXT_WINDOW_EXCEEDED', message: `429 ${RATE_LIMIT_BODY}` },
    // Missing status field, only JSON body rate-limit error codes (trailing \b previously missed _error / _exceeded).
    { code: 'CONTEXT_WINDOW_EXCEEDED', message: RATE_LIMIT_BODY },
    // Nested cause / failure carrying statusCode 429.
    { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'Too many tokens', cause: { statusCode: 429 } },
    { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'Too many tokens', failure: { status: 429, message: 'Too many requests' } },
    // 429 carrying numbers that look like a token/context limit must still be rejected.
    { code: 'CONTEXT_WINDOW_EXCEEDED', status: 429, message: 'Input exceeds token limit of 30000 tokens' },
    { code: 'CONTEXT_WINDOW_EXCEEDED', message: '429 {"error":{"type":"rate_limit_error","message":"This model\'s maximum context length is 30000 tokens"}}' },
    { code: 'INVALID_REQUEST', status: 429, message: 'HTTP 429 Too Many Requests: token limit is 30000' },
  ]

  const ctx = fakeContext()
  ctx.llm = {
    resolveModelInfo: async () => ({ context: { contextWindow: 1_050_000 }, defaultMaxTokens: 8_192 }),
  }
  const cr = installContextRuntime({ ctx, config: {}, state: {} })
  const route = { provider: 'gateway', model: 'shared-1m' }

  for (const failure of cases) {
    assert.equal(isTokenContextOverflow(failure), false, `isTokenContextOverflow must reject 429/rate-limit: ${JSON.stringify(failure)}`)
    const learned = cr.learnWindowCeiling(route, {
      error: failure,
      code: failure.code,
      status: failure.status ?? failure.statusCode,
      message: failure.message,
      lastInputTokens: 200_000,
    })
    assert.equal(learned, undefined, `learnWindowCeiling must ignore 429/rate-limit: ${JSON.stringify(failure)}`)
  }
  assert.equal(cr.learnedCeilingOf('gateway', 'shared-1m'), undefined)
  assert.equal(parseContextWindowLimit('429 {"error":{"type":"rate_limit_error","message":"maximum context length is 30000 tokens"}}'), undefined)
  assert.equal(parseContextWindowLimit('{"error":{"type":"rate_limit_error","code":"rate_limit_exceeded","message":"input token limit is 30000"}}'), undefined)
})

test('overload.js excludes rate_limit_error/rate_limit_exceeded from context overflow and normalizes misclassified 429 CONTEXT_WINDOW_EXCEEDED', () => {
  assert.equal(isContextOverflowMessage(`{"error":{"type":"rate_limit_error","code":"rate_limit_exceeded","message":"prompt is too long"}}`), false)
  assert.equal(isContextOverflowMessage('429 Too Many Requests: input token limit exceeded'), false)
  assert.equal(
    normalizeFailureCode({
      code: 'CONTEXT_WINDOW_EXCEEDED',
      message: `429: {"type":"rate_limit_error","code":"rate_limit_exceeded","message":"Too many tokens"}`,
    }),
    'RATE_LIMIT',
  )
  assert.equal(
    normalizeFailureCode({
      code: 'CONTEXT_WINDOW_EXCEEDED',
      status: 429,
      message: RATE_LIMIT_BODY,
    }),
    'RATE_LIMIT',
  )
  assert.equal(
    normalizeFailureCode({
      code: 'CONTEXT_WINDOW_EXCEEDED',
      message: RATE_LIMIT_BODY,
    }),
    'RATE_LIMIT',
  )
  assert.equal(
    normalizeFailureCode({
      code: 'CONTEXT_WINDOW_EXCEEDED',
      status: 429,
      message: '429 insufficient_quota: billing hard limit reached',
    }),
    'QUOTA',
  )
  // Genuine context overflow keeps CONTEXT_WINDOW_EXCEEDED.
  assert.equal(
    normalizeFailureCode({
      code: 'CONTEXT_WINDOW_EXCEEDED',
      status: 400,
      message: "This model's maximum context length is 32768 tokens.",
    }),
    'CONTEXT_WINDOW_EXCEEDED',
  )
})

test('HTTP 429 on one Bot preserves shared route 1,050,000 window for sibling Bots, while genuine overflows still learn', async () => {
  const ctx = fakeContext()
  ctx.llm = {
    resolveModelInfo: async () => ({ context: { contextWindow: 1_050_000 }, defaultMaxTokens: 8_192 }),
  }
  const cr = installContextRuntime({ ctx, config: {}, state: {} })
  const route = { provider: 'gateway', model: 'shared-1m' }
  const botASession = { id: 'bot-a', requestHeader: () => ({ config: route }) }
  const botBSession = { id: 'bot-b', requestHeader: () => ({ config: route }) }

  assert.equal((await cr.resolveWindow(botBSession)).window, 1_050_000)

  // Bot A hits HTTP 429 misclassified as CONTEXT_WINDOW_EXCEEDED at 200k input tokens.
  const ignored = cr.learnWindowCeiling(route, {
    error: { code: 'CONTEXT_WINDOW_EXCEEDED', status: 429, message: RATE_LIMIT_BODY },
    code: 'CONTEXT_WINDOW_EXCEEDED',
    status: 429,
    message: RATE_LIMIT_BODY,
    lastInputTokens: 200_000,
    currentHard: 990_000,
    currentWindowSource: 'model-declared',
  })
  assert.equal(ignored, undefined)
  assert.equal(cr.learnedCeilingOf('gateway', 'shared-1m'), undefined)

  // Bot B on the same route must keep the full 1,050,000 window.
  const botBWindow = await cr.resolveWindow(botBSession)
  assert.equal(botBWindow.window, 1_050_000)
  assert.equal(botBWindow.source, 'model-declared')

  // Genuine unnumbered CONTEXT_WINDOW_EXCEEDED still learns floor(200_000 * 0.9) = 180_000.
  const learnedEst = cr.learnWindowCeiling(route, {
    error: { code: 'CONTEXT_WINDOW_EXCEEDED', status: 400, message: 'context length exceeded' },
    code: 'CONTEXT_WINDOW_EXCEEDED',
    status: 400,
    message: 'context length exceeded',
    lastInputTokens: 200_000,
    currentHard: 990_000,
    currentWindowSource: 'model-declared',
  })
  assert.equal(learnedEst, 180_000)
  assert.equal((await cr.resolveWindow(botASession)).window, 180_000)

  // Genuine explicit limit (including a message containing 429000 tokens, not HTTP 429) still learns cleanly.
  assert.equal(
    isTokenContextOverflow({ code: 'CONTEXT_WINDOW_EXCEEDED', status: 400, message: 'prompt is too long: 429000 tokens > 128000 maximum' }),
    true,
  )
  const learnedExplicit = cr.learnWindowCeiling(route, {
    error: { code: 'CONTEXT_WINDOW_EXCEEDED', status: 400, message: 'prompt is too long: 429000 tokens > 128000 maximum' },
    code: 'CONTEXT_WINDOW_EXCEEDED',
    status: 400,
    message: 'prompt is too long: 429000 tokens > 128000 maximum',
    lastInputTokens: 429_000,
  })
  assert.equal(learnedExplicit, 128_000)
  assert.equal((await cr.resolveWindow(botBSession)).window, 128_000)
})

test('real dsh-llm-pi-ai HTTP 429 misclassified as CONTEXT_WINDOW_EXCEEDED never triggers parts.js overflow switch loop or poisons shared ceiling', async (t) => {
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(429, { 'content-type': 'application/json' })
      res.end(RATE_LIMIT_BODY)
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  const root = new Context()
  root.provide('credentials', { resolve: async () => ({ value: 'sk-loopback-429' }) })
  await root.plugin(LlmRuntime)
  await root.plugin(PiAiPlugin, {
    providers: {
      'gw-oai': {
        api: 'openai-completions',
        apiKeyEnv: 'GW_OAI_KEY',
        baseURL: `http://127.0.0.1:${port}/v1`,
        models: [{ id: 'shared-1m', contextWindow: 1_050_000 }],
      },
      'gw-anth': {
        api: 'anthropic-messages',
        apiKeyEnv: 'GW_ANTH_KEY',
        baseURL: `http://127.0.0.1:${port}`,
        models: [{ id: 'shared-1m', contextWindow: 1_050_000 }],
      },
    },
  })
  await new Promise(resolve => root.inject(['llm'], resolve))
  t.after(async () => {
    await root.fiber.dispose()
    await new Promise(resolve => server.close(resolve))
  })

  for (const provider of ['gw-oai', 'gw-anth']) {
    let finish
    for await (const chunk of root.llm.stream({
      provider,
      model: 'shared-1m',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    })) {
      if (chunk.type === 'finish') finish = chunk.reason
    }
    const failure = finish?.failure
    assert.equal(failure?.code, 'CONTEXT_WINDOW_EXCEEDED', `real dsh-llm-pi-ai (${provider}) maps 429 Too many tokens to CONTEXT_WINDOW_EXCEEDED`)
    assert.equal(isTokenContextOverflow(failure), false, `isTokenContextOverflow must reject real ${provider} 429 failure`)
    assert.equal(normalizeFailureCode(failure), 'RATE_LIMIT', `normalizeFailureCode must recover RATE_LIMIT for ${provider}`)

    const ctx = fakeContext({
      services: {
        tokenMeter: {
          measure: () => ({ totalTokens: 200_000 }),
          estimateMessage: msg => Math.ceil((msg.content ?? []).map(b => b.text ?? '').join('').length / 4),
        },
      },
    })
    ctx.sessions = { flush: async () => {} }
    ctx.workspaceRegistry = { archiveSession: async () => {} }
    ctx.llm = root.llm

    const botA = { id: 'b1', name: 'BotA', sessionId: 's1', model: `${provider}/shared-1m`, segments: [] }
    const botB = { id: 'b2', name: 'BotB', sessionId: 's2', model: `${provider}/shared-1m`, segments: [] }
    const sessionA = {
      id: 's1',
      header: { cwd: '/srv/docker/tmp/dsbot-lab' },
      requestHeader: () => ({ config: { provider, model: 'shared-1m' } }),
      deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }],
      toolHistory: () => [],
    }
    const sessionB = {
      id: 's2',
      header: { cwd: '/srv/docker/tmp/dsbot-lab' },
      requestHeader: () => ({ config: { provider, model: 'shared-1m' } }),
      deriveMessages: () => [],
      toolHistory: () => [],
    }
    const agentA = {
      id: 's1',
      session: sessionA,
      status: 'idle',
      whenIdle: async () => {},
      runMaintenance: async job => job(AbortSignal.timeout(5_000)),
      inbox: { nextStep: [], nextTurn: [] },
      followup: () => {},
      send: async () => {},
    }
    const live = new Map()
    const rt = {
      ctx,
      home: '/unused',
      config: {},
      state: { bots: { b1: botA, b2: botB }, rooms: {}, prefs: {}, exchanges: [], capabilities: { items: {} }, switching: {}, questions: {}, views: {} },
      warn: () => {},
      load: async () => {},
      save: async () => {},
      readOnly: () => undefined,
      botOf: id => rt.state.bots[id],
      roomOf: () => undefined,
      selfOf: id => (id === 's2' ? 'b2' : 'b1'),
      chatOf: id => rt.state.bots[id]?.sessionId,
      sessionOfRoom: () => undefined,
      isBotSession: id => ['s1', 's2'].includes(id),
      isLocalAgentRef: () => false,
      isLocalAgentRoute: () => false,
      chatOwners: new Map([['s1', 'b1'], ['s2', 'b2']]),
      groupOwners: new Map(),
      pastOwners: new Map(),
      roomOwners: new Map(),
      live,
      liveOf: id => (live.has(id) ? live.get(id) : (live.set(id, { joined: [] }), live.get(id))),
      teamTools: [],
      groupSessionsOf: () => [],
      unreadOf: () => [],
      eventsBackwards: async function* (_sid, _sig, _pages, scan) {
        yield { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } } }
        if (scan) scan.complete = true
      },
      resolveAgent: async () => agentA,
      createSession: async () => { throw new Error('429 rate-limit must never trigger part switch') },
      desiredModel: async subject => subject.model,
      desiredEffort: async () => undefined,
      selectSessionModel: async () => {},
      applyPermission: async () => {},
      ensureCapabilities: async () => {},
      renewMemory: () => {},
      moveSchedules: async () => {},
      deliver: async () => {},
      teamFolder: () => '/srv/docker/tmp/dsbot-lab',
      workDirOf: () => '/srv/docker/tmp/dsbot-lab',
      isFolder: async () => true,
      roomProgress: new Map(),
    }
    installParts(rt)

    const reqErrListeners = ctx.listeners.get('agent/request-error') ?? []
    let reachedTail = 0
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const payload = { agent: agentA, failure }
      const dispatch = i => (i < reqErrListeners.length
        ? reqErrListeners[i](payload, () => dispatch(i + 1))
        : (reachedTail += 1, Promise.resolve('passed-to-retry')))
      const decision = await dispatch(0)
      assert.equal(decision, 'passed-to-retry', `${provider} attempt ${attempt + 1} must pass through to next() instead of switching parts`)
    }

    assert.equal(reachedTail, 4)
    assert.equal(live.get('s1')?.switched, undefined, `${provider} 429 must never set switched=true`)
    assert.equal(rt.contextRuntime.learnedCeilingOf(provider, 'shared-1m'), undefined, `${provider} 429 must never poison learnedCeilings`)
    const siblingWindow = await rt.contextRuntime.resolveWindow(sessionB)
    assert.equal(siblingWindow.window, 1_050_000, `sibling Bot on ${provider}/shared-1m keeps full 1,050,000 window`)
    assert.equal(siblingWindow.source, 'model-declared')
  }
})
