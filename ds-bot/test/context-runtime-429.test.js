import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, LlmError, LlmRuntime, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import * as PiAiPlugin from '@deepseek-ai/dsh-llm-pi-ai'
import * as llmRetry from '@deepseek-ai/dsh-llm-retry'
import { SessionId } from '@deepseek-ai/dsh-session'
import { install as installContextRuntime, isTokenContextOverflow, parseContextWindowLimit } from '../src/host/context-runtime.js'
import { isPermanentTurnFailure, isTransientTurnFailure } from '../src/host/coordination-db.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { assembleLlmStream, install as installModels } from '../src/host/models.js'
import * as overload from '../src/host/overload.js'
import { install as installParts } from '../src/host/parts.js'
import { fakeContext } from './fake-ctx.js'

const { INPUT_CONTENT_BLOCKED, httpStatusOfError, isContextOverflowMessage, isRateLimitFailure, normalizeFailureCode } = overload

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

test('real dsh-llm-retry retries misclassified 429 CONTEXT_WINDOW_EXCEEDED on non-group DM normal policy, assembleLlmStream, and coordination-db transient checks', async (t) => {
  const fastBackoff = { initialDelayMs: 1, maxDelayMs: 5, jitterRatio: 0 }
  const dmId = SessionId('dm-429-retry-1')
  let attempts = 0

  class Misclassified429Adapter extends LlmAdapter {
    providerRetryPolicy = () => resolveRetryPolicy({ mode: 'normal', maxRetries: 3, backoff: fastBackoff }, 'gw-429')
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 1_050_000 } }
    }
    async *stream() {
      attempts += 1
      if (attempts <= 2) {
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: RATE_LIMIT_BODY },
          },
        }
        return
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'recovered after 429 backoff' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'recovered after 429 backoff' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  ctx.llm.registerAdapter(['gw-429'], new Misclassified429Adapter())
  await ctx.plugin(llmRetry).await()

  const rt = {
    ctx,
    state: { bots: { b1: { id: 'b1', name: 'DM', sessionId: dmId, model: 'gw-429/shared-1m', segments: [] } }, rooms: {}, questions: {}, views: {}, exchangeTurns: {} },
    chatOwners: new Map([[dmId, 'b1']]),
    groupOwners: new Map(),
    taskOwners: new Map(),
    isBotSession: id => id === dmId,
    isLocalAgentRoute: () => false,
    warn: () => {},
    config: { llmRetryBackoff: fastBackoff },
  }
  installModels(rt)
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create(dmId, { provider: 'gw-429', model: 'shared-1m' })

  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }))
  await agent.whenIdle()

  assert.equal(attempts, 3, 'real dsh-llm-retry must retry misclassified 429 CONTEXT_WINDOW_EXCEEDED under normal mode on DM session')
  const events = agent.session.snapshotEvents()
  const retries = events.filter(e => e.type === 'llm/retry')
  assert.equal(retries.length, 2, 'session log must record 2 real dsh-llm-retry backoff events')
  assert.equal(retries[0].data.failure.code, 'RATE_LIMIT')
  assert.deepEqual(events.filter(e => e.type === 'turn/end').map(e => e.data.reason.kind), ['completed'])

  // assembleLlmStream must retry misclassified 429 RATE_LIMIT and recover; QUOTA must not retry and returns normalized code.
  let auxAttempts = 0
  const auxPolicy = resolveRetryPolicy({ mode: 'normal', maxRetries: 2, backoff: fastBackoff }, 'gw-aux')
  const auxCtx = {
    llm: {
      providerRetryPolicy: () => auxPolicy,
      async *stream() {
        auxAttempts += 1
        if (auxAttempts === 1) {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: RATE_LIMIT_BODY } } }
          return
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'aux ok' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'aux ok' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
  const auxRes = await assembleLlmStream(auxCtx, { provider: 'gw-aux', model: 'm', messages: [] }, { backoff: fastBackoff, random: () => 0.5 })
  assert.equal(auxAttempts, 2, 'assembleLlmStream must retry misclassified 429 RATE_LIMIT')
  assert.equal(auxRes.finish.kind, 'stop')

  let quotaAttempts = 0
  const quotaCtx = {
    llm: {
      providerRetryPolicy: () => auxPolicy,
      async *stream() {
        quotaAttempts += 1
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: '{"error":{"code":"insufficient_quota","message":"Too many tokens"}}' },
          },
        }
      },
    },
  }
  const quotaRes = await assembleLlmStream(quotaCtx, { provider: 'gw-aux', model: 'm', messages: [] }, { backoff: fastBackoff, random: () => 0.5 })
  assert.equal(quotaAttempts, 1, 'assembleLlmStream must not retry QUOTA exhaustion')
  assert.equal(quotaRes.finish.failure.code, 'QUOTA')

  // coordination-db / dsh-adapter isTransientTurnFailure must recognize status-less misclassified 429 as transient,
  // while rejecting QUOTA and genuine 400 context overflow.
  assert.equal(isTransientTurnFailure({ code: 'CONTEXT_WINDOW_EXCEEDED', message: RATE_LIMIT_BODY }), true)
  assert.equal(isTransientTurnFailure({ code: 'CONTEXT_WINDOW_EXCEEDED', message: 'ThrottlingException: Too many tokens' }), true)
  assert.equal(isTransientTurnFailure({ code: 'CONTEXT_WINDOW_EXCEEDED', message: '{"error":{"code":"insufficient_quota","message":"Too many tokens"}}' }), false)
  assert.equal(isTransientTurnFailure({ code: 'CONTEXT_WINDOW_EXCEEDED', status: 400, message: "This model's maximum context length is 128000 tokens" }), false)
})

test('overload.js covers camelCase/cloud rate-limit/quota codes, API error (429), JSON code:429, and LlmFailure details containers', () => {
  const rateLimitCases = [
    { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'RateLimitError: Too many tokens' },
    { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'RateLimitExceeded: Too many tokens' },
    { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'TooManyRequests: Too many tokens' },
    { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'TooManyRequestsException: Too many tokens' },
    { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'ThrottlingException: Too many tokens' },
    { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'RESOURCE_EXHAUSTED: Too many tokens' },
    { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'tpm_limit_exceeded: Too many tokens' },
    { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'too_many_requests: Too many tokens' },
    { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'openai-completions API error (429): Too many tokens' },
    { code: 'CONTEXT_WINDOW_EXCEEDED', message: '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"Too many tokens"}}' },
    { code: 'CONTEXT_WINDOW_EXCEEDED', message: '{"status":429,"message":"Too many tokens"}' },
    { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'Too many tokens', details: { status: 429 } },
    { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'Too many tokens', details: { error: { code: 429, status: 'RESOURCE_EXHAUSTED' } } },
  ]
  for (const failure of rateLimitCases) {
    assert.equal(isRateLimitFailure(failure), true, `isRateLimitFailure must match: ${JSON.stringify(failure)}`)
    assert.equal(isTokenContextOverflow(failure), false, `isTokenContextOverflow must reject: ${JSON.stringify(failure)}`)
    assert.equal(normalizeFailureCode(failure), 'RATE_LIMIT', `normalizeFailureCode must yield RATE_LIMIT: ${JSON.stringify(failure)}`)
  }
  assert.equal(httpStatusOfError(undefined, 'openai-completions API error (429): Too many tokens'), 429)
  assert.equal(httpStatusOfError(undefined, '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"Too many tokens"}}'), 429)

  // Status-less quota exhaustion with "Too many tokens" must normalize to QUOTA and not context overflow.
  for (const msg of [
    '{"error":{"code":"insufficient_quota","message":"Too many tokens"}}',
    '{"error":{"code":"quota_exceeded","message":"Too many tokens"}}',
  ]) {
    const failure = { code: 'CONTEXT_WINDOW_EXCEEDED', message: msg }
    assert.equal(isRateLimitFailure(failure), true, `isRateLimitFailure must match quota payload: ${msg}`)
    assert.equal(isTokenContextOverflow(failure), false, `isTokenContextOverflow must reject quota payload: ${msg}`)
    assert.equal(normalizeFailureCode(failure), 'QUOTA', `normalizeFailureCode must yield QUOTA: ${msg}`)
  }
})

test('HTTP 400/413 genuine context overflow carrying sidecar rate_limit metadata or unrelated clauses is never misclassified as RATE_LIMIT', () => {
  const ctx = fakeContext()
  ctx.llm = {
    resolveModelInfo: async () => ({ context: { contextWindow: 1_050_000 }, defaultMaxTokens: 8_192 }),
  }
  const cr = installContextRuntime({ ctx, config: {}, state: {} })

  const jsonMetaMsg = '400 {"error":{"code":"context_length_exceeded","message":"This model\'s maximum context length is 128000 tokens"},"rate_limit":{"tpm":800000}}'
  const jsonMetaFailure = { code: 'CONTEXT_WINDOW_EXCEEDED', status: 400, message: jsonMetaMsg }
  assert.equal(isRateLimitFailure(jsonMetaFailure), false)
  assert.equal(isRateLimitFailure(jsonMetaMsg), false)
  assert.equal(normalizeFailureCode(jsonMetaFailure), 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(parseContextWindowLimit(jsonMetaMsg), 128_000)
  assert.equal(isContextOverflowMessage(jsonMetaMsg), true)
  assert.equal(isTokenContextOverflow(jsonMetaFailure), true)
  assert.equal(
    cr.learnWindowCeiling({ provider: 'gw', model: 'meta-1' }, { error: jsonMetaFailure, code: jsonMetaFailure.code, status: 400, message: jsonMetaMsg, lastInputTokens: 200_000 }),
    128_000,
  )

  const multiClauseMsg = "This model's maximum context length is 128000 tokens. Account rate limit is 800000 TPM."
  const multiClauseFailure = { code: 'CONTEXT_WINDOW_EXCEEDED', status: 400, message: multiClauseMsg }
  assert.equal(isRateLimitFailure(multiClauseFailure), false)
  assert.equal(normalizeFailureCode(multiClauseFailure), 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(parseContextWindowLimit(multiClauseMsg), 128_000)
  assert.equal(isTokenContextOverflow(multiClauseFailure), true)
  assert.equal(
    cr.learnWindowCeiling({ provider: 'gw', model: 'meta-2' }, { error: multiClauseFailure, code: multiClauseFailure.code, status: 400, message: multiClauseMsg, lastInputTokens: 200_000 }),
    128_000,
  )

  const unnumberedJsonMetaMsg = '{"error":{"code":"context_length_exceeded","message":"prompt is too long"},"rate_limit":{"tpm":800000}}'
  const unnumberedFailure = { code: 'CONTEXT_WINDOW_EXCEEDED', status: 400, message: unnumberedJsonMetaMsg }
  assert.equal(isRateLimitFailure(unnumberedFailure), false)
  assert.equal(isContextOverflowMessage(unnumberedJsonMetaMsg), true)
  assert.equal(isTokenContextOverflow(unnumberedFailure), true)
  assert.equal(
    cr.learnWindowCeiling({ provider: 'gw', model: 'meta-3' }, { error: unnumberedFailure, code: unnumberedFailure.code, status: 400, message: unnumberedJsonMetaMsg, lastInputTokens: 200_000 }),
    180_000,
  )

  const status413Msg = 'Request body too large: prompt is 200000 tokens, maximum context length is 128000 tokens. Current RPM: 60'
  const status413Failure = { code: 'CONTEXT_WINDOW_EXCEEDED', status: 413, message: status413Msg }
  assert.equal(isRateLimitFailure(status413Failure), false)
  assert.equal(parseContextWindowLimit(status413Msg), 128_000)
  assert.equal(isTokenContextOverflow(status413Failure), true)
})

function localErrorHarness() {
  const collect = async (gen) => {
    const out = []
    for await (const chunk of gen) out.push(chunk)
    return out
  }
  const makeAdapter = (promptError) => {
    const done = Promise.withResolvers()
    const engine = {
      route: 'local-acp-fake',
      bin: 'fake-cli',
      start: async () => {},
      stop: async () => { done.resolve({ type: 'done' }) },
      open: async () => ({ id: 'ext-1', models: [{ id: 'm1', name: 'm1' }], next: () => done.promise }),
      prompt: async () => { throw promptError },
      close: async () => { done.resolve({ type: 'done' }) },
    }
    const records = {}
    return new LocalAgentAdapter({
      rt: { warn: () => {} },
      customAgents: () => [{ id: 'fake', name: 'Fake', command: 'fake-cli', args: [] }],
      findExecutable: path => path,
      spawnEngine: () => engine,
      record: sid => records[sid],
      saveRecord: (sid, rec) => { records[sid] = rec },
      presetFor: () => 'workspace-write',
      cwdFor: () => '/srv/docker/tmp/dsbot-lab',
      toolsFor: () => [],
    })
  }
  const opts = {
    provider: 'local-acp-fake',
    model: 'm1',
    sessionId: 's-local-1',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }],
  }
  return { collect, makeAdapter, opts }
}

test('local CLI context overflow tolerates quota metadata and billing hints', async (t) => {
  const { collect, makeAdapter, opts } = localErrorHarness()
  for (const message of [
    '400 ' + JSON.stringify({ error: { code: 'context_length_exceeded', message: overflowText }, quota: 10000 }),
    overflowText + ' Upgrade your billing tier for 1M context.',
    overflowText + ' See your quota dashboard.',
    overflowText + ' Rate limit: 60 requests per minute.',
  ]) {
    const adapter = makeAdapter(Object.assign(new Error(message), { status: 400, code: 'context_length_exceeded' }))
    t.after(() => adapter.dispose())
    await assert.rejects(collect(adapter.stream(opts)), { code: 'CONTEXT_WINDOW_EXCEEDED' })
  }
})

test('local-agents adapter toLlmError classifies status-less rate_limit_error/insufficient_quota as LOCAL_AGENT_QUOTA without breaking 400 overflow', async (t) => {
  const { collect, makeAdapter, opts } = localErrorHarness()
  for (const msg of [
    RATE_LIMIT_BODY,
    '{"error":{"code":"insufficient_quota","message":"Too many tokens"}}',
    '{"error":{"code":"quota_exceeded","message":"Too many tokens"}}',
    'ThrottlingException: Too many tokens',
  ]) {
    const adapter = makeAdapter(new Error(msg))
    t.after(() => adapter.dispose())
    await assert.rejects(collect(adapter.stream(opts)), (err) => {
      assert.equal(err.code, 'LOCAL_AGENT_QUOTA', `local CLI error should map to LOCAL_AGENT_QUOTA: ${msg}`)
      return true
    })
  }

  for (const fields of [
    { errorCode: 'ThrottlingException' },
    { providerCode: 'rate_limit_exceeded' },
    { type: 'rate_limit_error' },
    { data: { error: { code: 'context_length_exceeded' } }, details: { code: 'rate_limit_exceeded' } },
    { code: 'CONTEXT_WINDOW_EXCEEDED', type: 'rate_limit_error' },
    { data: { error: { code: 'context_length_exceeded' } }, providerCode: 'ThrottlingException' },
  ]) {
    const adapter = makeAdapter(Object.assign(new Error('Request rejected'), fields))
    t.after(() => adapter.dispose())
    await assert.rejects(collect(adapter.stream(opts)), { code: 'LOCAL_AGENT_QUOTA' })
  }

  // Genuine HTTP 400 context overflow with sidecar rate_limit metadata must still map to CONTEXT_WINDOW_EXCEEDED.
  const overflowErr = Object.assign(
    new Error('400 {"error":{"code":"context_length_exceeded","message":"This model\'s maximum context length is 128000 tokens"},"rate_limit":{"tpm":800000}}'),
    { status: 400 },
  )
  const overflowAdapter = makeAdapter(overflowErr)
  t.after(() => overflowAdapter.dispose())
  await assert.rejects(collect(overflowAdapter.stream(opts)), (err) => {
    assert.equal(err.code, 'CONTEXT_WINDOW_EXCEEDED')
    return true
  })
})

test('periodic and quota ceilings in another sentence cannot lower the shared model window', () => {
  const cr = installContextRuntime({ ctx: fakeContext(), config: {}, state: {} })
  const route = { provider: 'gateway', model: 'shared' }
  for (const message of [
    'Daily usage limit exceeded. Maximum input tokens allowed is 30000.',
    'Quota: maximum input tokens allowed is 128000',
    'Monthly quota for the entire organization including active and inactive workspaces: maximum input tokens allowed is 30000.',
    'Exceeded 30000 tokens/min for your tier. Input token limit is 30000.',
    'Your account quota is exhausted. Input token limit is 50000.',
    'Maximum input tokens allowed is 30000. Daily quota reached.',
    'Usage limit reached. Maximum input tokens allowed is 30000.',
    'Rate limit reached. Maximum input tokens allowed is 30000.',
  ]) {
    const error = { code: 'CONTEXT_WINDOW_EXCEEDED', message }
    assert.equal(cr.learnWindowCeiling(route, { error, lastInputTokens: 200_000 }), undefined, message)
    assert.equal(cr.learnedCeilingOf(route.provider, route.model), undefined)
    assert.equal(parseContextWindowLimit(message), undefined)
    assert.equal(isTokenContextOverflow(error), false)
    assert.equal(isContextOverflowMessage(message), false)
  }
})

test('a distinct prompt overflow clause wins over RPM metadata without a status', () => {
  const text = 'prompt is too long: 210500 tokens > 200000 maximum. Rate limit: 60 RPM.'
  for (const message of [text, JSON.stringify({ error: { message: text } })]) {
    const failure = { code: 'CONTEXT_WINDOW_EXCEEDED', message }
    assert.equal(isContextOverflowMessage(message), true)
    assert.equal(parseContextWindowLimit(message), 200_000)
    assert.equal(isRateLimitFailure(failure), false)
    assert.equal(isRateLimitFailure(message), false)
    assert.equal(isTokenContextOverflow(failure), true)
    assert.equal(isRateLimitFailure({ ...failure, status: 429 }), true)
  }
})

test('JSON and plain 400/413 errors learn the same context limit despite a separate TPM hint', () => {
  const text = "This model's maximum context length is 128000 tokens. Account rate limit is 800000 TPM."
  for (const status of [400, 413]) {
    for (const message of [status + ' ' + JSON.stringify({ error: { code: 'context_length_exceeded', message: text } }), text]) {
      const error = { code: 'CONTEXT_WINDOW_EXCEEDED', status, message }
      const cr = installContextRuntime({ ctx: fakeContext(), config: {}, state: {} })
      assert.equal(parseContextWindowLimit(message), 128_000)
      assert.equal(isContextOverflowMessage(message), true)
      assert.equal(isTokenContextOverflow(error), true)
      assert.equal(cr.learnWindowCeiling({ provider: 'gw', model: 'm' }, { error, lastInputTokens: 210_500 }), 128_000)
    }
  }
})

test('429 help text, quota metadata and per-minute exhaustion do not block a Bot', () => {
  for (const message of [
    'Too many tokens per minute. See billing to upgrade your quota.',
    'Quota exceeded for tokens per minute. Retry in 2 seconds.',
    '{"error":{"code":"quota_exceeded","message":"Quota exceeded for requests per minute"}}',
    '{"error":{"type":"rate_limit_error","code":"quota_exceeded","message":"Too many tokens"}}',
    '{"error":{"code":"rate_limit_exceeded","message":"Too many tokens"},"quota":10000}',
    '{"error":{"status":"RESOURCE_EXHAUSTED","message":"You exceeded your current quota, please check your plan and billing details."}}',
  ]) {
    const failure = { code: 'CONTEXT_WINDOW_EXCEEDED', status: 429, message }
    assert.equal(normalizeFailureCode(failure), 'RATE_LIMIT', message)
    assert.equal(isTransientTurnFailure(failure), true, message)
  }
})

test('quota exhaustion on a nested cause outranks a generic 429', () => {
  const cause = { code: 'insufficient_quota', message: 'insufficient_quota: billing hard limit reached' }
  for (const nested of [{ cause }, { failure: { cause } }, { details: { cause } }]) {
    const failure = { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'Too many tokens', ...nested }
    assert.equal(normalizeFailureCode(failure), 'QUOTA')
    assert.equal(normalizeFailureCode({ ...failure, status: 429 }), 'QUOTA')
    assert.equal(isTransientTurnFailure(failure), false)
  }
})

test('transient recovery does not reinterpret unrelated local or pi-ai 503 errors', () => {
  for (const code of ['LOCAL_AGENT_ERROR', 'PI_AI_ERROR']) {
    assert.equal(isTransientTurnFailure({ code, message: '503 Service Unavailable' }), false)
  }
})

test('request-finish exposes the corrected code to retry middleware and restores the input', async () => {
  const ctx = fakeContext()
  const retryPolicy = resolveRetryPolicy({ mode: 'normal', maxRetries: 1 }, 'gw')
  installModels({ ctx, config: {}, state: { bots: {} }, groupOwners: new Map(), isBotSession: () => true })
  for (const mode of ['normal', 'always']) {
    const failure = { code: 'CONTEXT_WINDOW_EXCEEDED', message: RATE_LIMIT_BODY }
    const reason = { kind: 'error', failure }
    const payload = { agent: { id: 'dm', session: {} }, turn: 1, step: 1, reason, config: { provider: 'gw' }, retryPolicy: { ...retryPolicy, mode } }
    const handler = ctx.listeners.get('agent/request-finish').at(-1)
    const decision = await handler(payload, async () => {
      assert.equal(payload.reason.failure.code, 'RATE_LIMIT')
      return { kind: 'retry' }
    })
    assert.equal(decision?.kind, 'retry')
    assert.equal(payload.reason, reason)
    assert.equal(payload.failure, undefined)
  }
})

for (const code of ['CONTEXT_WINDOW_EXCEEDED', 'RATE_LIMIT']) {
  test('assembleLlmStream preserves thrown status and Retry-After for ' + code, async () => {
    const backoff = { initialDelayMs: 1, maxDelayMs: 5, jitterRatio: 0 }
    let attempts = 0
    const thrown = Object.assign(new Error('Too many tokens'), { code, status: 429 })
    const ctx = { llm: {
      providerRetryPolicy: () => resolveRetryPolicy({ mode: 'normal', maxRetries: 1, backoff }, 'gw'),
      async *stream() {
        if (++attempts === 1) throw thrown
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    } }
    const run = () => assembleLlmStream(ctx, { provider: 'gw', model: 'm', messages: [] }, { backoff })
    assert.equal((await run()).finish.kind, 'stop')
    assert.equal(attempts, 2)
    attempts = 0
    thrown.providerRetryAfterMs = 60_000
    await assert.rejects(run(), err => err === thrown)
    assert.equal(attempts, 1)
  })
}

for (const message of [
  'Rate limit reached for gpt-4o on tokens per min (TPM): Limit 30000, Requested 35000. Please reduce the length of the messages.',
  'Rate limit exceeded. Please reduce the length of the messages.',
  '30,000 tokens/min. Please reduce the length of the messages.',
  'TPM limit exceeded. Prompt is too long: 30000 tokens',
  'RateLimitError: {"message":"Too many input tokens"}',
  'RateLimit: {"message":"maximum context length is 30000 tokens"}',
  'ThrottlingException: {"message":"Prompt is too long"}',
  'Too many requests. This model has a maximum context length of 30000 tokens.',
]) {
  test('explicit throttling never lowers the shared ceiling: ' + message, () => {
    const cr = installContextRuntime({ ctx: fakeContext(), config: {}, state: {} })
    const route = { provider: 'gateway', model: 'shared' }
    const error = { code: 'CONTEXT_WINDOW_EXCEEDED', message }
    assert.equal(cr.learnWindowCeiling(route, { error, lastInputTokens: 35_000 }), undefined)
    assert.equal(cr.learnedCeilingOf(route.provider, route.model), undefined)
    assert.equal(normalizeFailureCode(error), 'RATE_LIMIT')
    assert.equal(isContextOverflowMessage(message), false)
    assert.equal(isTokenContextOverflow(error), false)
    assert.equal(parseContextWindowLimit(message), undefined)
  })
}

test('nested quota_exceeded uses the outer refill period and keeps hard exhaustion blocking', () => {
  const code = 'CONTEXT_WINDOW_EXCEEDED'
  for (const message of ['Quota exceeded: 30000 tokens per minute', 'Quota exceeded: 30000 tokens/min', 'Quota exceeded per 20 seconds']) {
    for (const error of [
      { code, message, details: { status: 429, providerCode: 'quota_exceeded' } },
      { code, message, details: { code: 'quota_exceeded', message: 'Quota exceeded' } },
      { code, failure: { message, details: { error: { code: 'quota_exceeded' } } } },
      { code, message: '429 ' + JSON.stringify({ message, details: { code: 'quota_exceeded' } }) },
    ]) {
      assert.equal(normalizeFailureCode(error), 'RATE_LIMIT', JSON.stringify(error))
      assert.equal(isTransientTurnFailure(error), true)
    }
  }
  for (const providerCode of ['insufficient_quota', 'billing_hard_limit_reached']) {
    assert.equal(normalizeFailureCode({ code, message: 'Too many requests', details: { providerCode } }), 'QUOTA')
  }
  assert.equal(normalizeFailureCode({ code, status: 429, message: 'Quota exceeded', details: { code: 'quota_exceeded' } }), 'QUOTA')
})

test('429 billing help links stay retryable before and after normalization', () => {
  for (const code of ['RATE_LIMIT', 'CONTEXT_WINDOW_EXCEEDED']) {
    const failure = { code, status: 429, message: 'Rate limit exceeded. See https://example.com/billing for higher limits' }
    assert.equal(isPermanentTurnFailure(failure), false)
    assert.equal(isTransientTurnFailure(failure), true)
    for (const message of ['invalid_api_key', 'invalid model', 'billing hard limit reached', 'insufficient_quota']) {
      assert.equal(isTransientTurnFailure({ ...failure, message }), false, message)
    }
    assert.equal(isTransientTurnFailure({ ...failure, details: { code: 'insufficient_quota' } }), false)
    assert.equal(isTransientTurnFailure({ ...failure, status: 401 }), false)
  }
})

for (const expected of ['RATE_LIMIT', 'QUOTA']) {
  test('assembleLlmStream exposes ' + expected + ' on terminal throws with frozen failure facts', async () => {
    const backoff = { initialDelayMs: 1, maxDelayMs: 5, jitterRatio: 0 }
    const thrown = new LlmError(expected === 'QUOTA' ? 'insufficient_quota' : 'Too many tokens',
      'CONTEXT_WINDOW_EXCEEDED', { status: 429, requestId: 'req' })
    let calls = 0
    const ctx = { llm: {
      providerRetryPolicy: () => resolveRetryPolicy({ mode: 'normal', maxRetries: 1, backoff }, 'gw'),
      stream() { calls++; throw thrown },
    } }
    const run = signal => assembleLlmStream(ctx, { provider: 'gw', model: 'm', messages: [], signal }, { backoff })
    for (const signal of [undefined, AbortSignal.abort()]) {
      calls = 0
      await assert.rejects(run(signal), err => {
        assert.equal(err.failure.code, expected)
        assert.equal(err.code, expected)
        assert.equal(err.failure.status, 429)
        assert.equal(err.failure.requestId, 'req')
        assert.ok(err instanceof LlmError)
        return true
      })
      assert.equal(calls, signal || expected === 'QUOTA' ? 1 : 2)
      assert.equal(thrown.failure.code, 'CONTEXT_WINDOW_EXCEEDED')
    }
  })
}

test('embedded errors retain independent overflow details and surrounding text without reading metadata', () => {
  // A bare input count describes the rejected prompt, not the model's maximum.
  const inputOnly = JSON.stringify({ error: { message: 'Request rejected', detail: 'prompt is too long: 128000 tokens' } })
  assert.equal(isContextOverflowMessage(inputOnly), true)
  assert.equal(parseContextWindowLimit(inputOnly), undefined)
  const detail = 'prompt is too long: 210500 tokens > 128000 maximum'
  const body = { error: { message: 'Request rejected' }, rate_limit: { tpm: 800000 } }
  for (const message of [
    JSON.stringify({ error: { message: 'Request rejected', detail } }),
    JSON.stringify({ ...body, details: { message: 'maximum context length is 128000 tokens' } }),
    detail + ' ' + JSON.stringify(body),
    JSON.stringify(body) + ' ' + detail,
  ]) {
    const cr = installContextRuntime({ ctx: fakeContext(), config: {}, state: {} })
    assert.equal(parseContextWindowLimit(message), 128_000, message)
    assert.equal(isContextOverflowMessage(message), true)
    assert.equal(cr.learnWindowCeiling({ provider: 'gw', model: 'm' }, { error: { message }, lastInputTokens: 200_000 }), 128_000)
  }
  assert.equal(parseContextWindowLimit(JSON.stringify({ ...body, metadata: { message: detail } })), undefined)
})

test('auxiliary throws preserve plain provider facts when retry is disabled', async () => {
  const failure = Object.freeze({
    code: 'CONTEXT_WINDOW_EXCEEDED', message: 'Quota exceeded: 30000 tokens per minute',
    details: { providerCode: 'quota_exceeded' }, status: 429, providerRetryAfterMs: 3000,
  })
  const thrown = Object.assign(new Error('Provider rejected request'), { failure })
  const ctx = { llm: { providerRetryPolicy: () => ({ mode: 'off' }), stream() { throw thrown } } }
  await assert.rejects(assembleLlmStream(ctx, { provider: 'gw', model: 'm', messages: [] }), err => {
    assert.deepEqual(err.failure, { ...failure, code: 'RATE_LIMIT' })
    assert.equal(err.cause, thrown)
    return true
  })
})

const overflowText = "This model's maximum context length is 32768 tokens. Your messages resulted in 40000 tokens."
for (const [shape, message] of [
  ['string error', '400 ' + JSON.stringify({ error: overflowText })],
  ['nested error', JSON.stringify({ details: { error: overflowText } })],
  ['msg', JSON.stringify({ msg: overflowText })],
  ['error list', JSON.stringify({ errors: [{ message: overflowText }] })],
  ['between JSON objects', '{"quota":10000} ' + overflowText + ' {"rpm":60}'],
  ['second JSON object', '{"trace":"}"} ' + JSON.stringify({ error: { message: overflowText } })],
]) {
  test('provider overflow survives ' + shape, () => {
    assert.equal(parseContextWindowLimit(message), 32_768)
    assert.equal(isContextOverflowMessage(message), true)
    assert.equal(normalizeFailureCode({ code: 'INVALID_REQUEST', status: 400, message }), 'CONTEXT_WINDOW_EXCEEDED')
  })
}

test('string and subsequent JSON errors retain throttle and hard quota codes', () => {
  for (const [message, expected] of [
    ['API error: {"error":"rate_limit_exceeded: 30000 tokens per minute"}', 'RATE_LIMIT'],
    ['{"error":"quota_exceeded"}', 'QUOTA'],
    ['{"status":429} retry failed: {"error":{"code":"insufficient_quota"}}', 'QUOTA'],
  ]) {
    assert.equal(normalizeFailureCode({ code: 'CONTEXT_WINDOW_EXCEEDED', message }), expected)
    assert.equal(isTokenContextOverflow({ code: 'CONTEXT_WINDOW_EXCEEDED', message }), false)
  }
})

test('a wrapper on the same object cannot downgrade non-refillable quota_exceeded', () => {
  for (const fields of [
    { code: 'RATE_LIMIT', providerCode: 'quota_exceeded' },
    { code: 'HTTP_429', type: 'quota_exceeded' },
    { code: 'RATE_LIMIT', errorCode: 'quota_exceeded' },
    { code: 'HTTP_429', details: { status: 'RESOURCE_EXHAUSTED', code: 'quota_exceeded' } },
  ]) {
    const failure = { ...fields, status: 429, message: 'Quota exceeded. Check your plan and billing details.' }
    assert.equal(normalizeFailureCode(failure), 'QUOTA')
    assert.equal(isTransientTurnFailure(failure), false)
    assert.equal(normalizeFailureCode({ ...failure, message: 'Quota exceeded per minute' }), 'RATE_LIMIT')
  }
})

test('plain OpenAI quota exhaustion blocks without blocking periodic limits', () => {
  const failure = { code: 'RATE_LIMIT', status: 429, message: '429 You exceeded your current quota, please check your plan and billing details.' }
  assert.equal(isPermanentTurnFailure(failure), true)
  assert.equal(isTransientTurnFailure(failure), false)
  assert.equal(normalizeFailureCode(failure), 'QUOTA')
  assert.equal(normalizeFailureCode({ ...failure, message: 'You exceeded your current quota of 30000 tokens per minute' }), 'RATE_LIMIT')
})

for (const [status, message, expected] of [
  [413, '413 Request entity too large. Rate limit: 60 rpm.', 'REQUEST_TOO_LARGE'],
  [400, "400 'url' field must be a base64-encoded image. Rate limit remaining: 50 rpm.", 'INVALID_REQUEST'],
]) {
  test('incidental RPM does not mask ' + expected, () => {
    const failure = { code: 'CONTEXT_WINDOW_EXCEEDED', status, message }
    assert.equal(normalizeFailureCode(failure), expected)
    assert.equal(isRateLimitFailure(failure), false)
    assert.equal(isPermanentTurnFailure(failure), true)
    assert.equal(isTransientTurnFailure(failure), false)
    assert.equal(normalizeFailureCode({ ...failure, status: 429 }), 'RATE_LIMIT')
  })
}

test('a 429 billing link is retryable across wrappers unless the provider reports exhaustion', () => {
  for (const code of ['HTTP_429', 'UNKNOWN', 'PI_AI_ERROR']) {
    const failure = { code, status: 429, message: 'Rate limit exceeded. See https://example.com/billing for higher limits' }
    assert.equal(isPermanentTurnFailure(failure), false)
    assert.equal(isTransientTurnFailure(failure), true)
    for (const key of ['details', 'cause']) {
      const exhausted = { ...failure, message: 'Too many tokens', [key]: { code: 'insufficient_quota' } }
      assert.equal(isPermanentTurnFailure(exhausted), true)
      assert.equal(isTransientTurnFailure(exhausted), false)
    }
  }
})

for (const mode of ['normal', 'always']) {
  test(mode + ' retry middleware cannot retry wrapped hard quota', async () => {
    const ctx = fakeContext()
    installModels({ ctx, config: {}, state: { bots: {} }, groupOwners: new Map(), isBotSession: () => true })
    const retryPolicy = resolveRetryPolicy({ mode, maxRetries: 2 }, 'gw')
    const handler = ctx.listeners.get('agent/request-finish').at(-1)
    for (const code of ['HTTP_429', 'RATE_LIMIT']) {
      const failure = Object.freeze({ code, status: 429, message: 'Too many tokens', details: { code: 'insufficient_quota' } })
      const reason = { kind: 'error', failure }
      const payload = { agent: { id: 'dm', session: {} }, turn: 1, step: 1, reason, config: { provider: 'gw' }, retryPolicy }
      const decision = await handler(payload, async () => {
        assert.equal(payload.reason.failure.code, 'QUOTA')
        if (mode === 'always') return { kind: 'retry' }
      })
      assert.equal(decision, undefined)
      assert.equal(payload.reason, reason)
    }
  })
}

test('combined overflow retains the input ceiling alongside an RPM hint', async () => {
  const message = "This model's maximum context length is 1048576 tokens. However, you requested 1188619 tokens (804619 in the messages, 384000 in the completion). Rate limit: 60 RPM."
  for (const contextWindow of [1_000_000, 1_050_000]) {
    const ctx = fakeContext()
    ctx.llm = { resolveModelInfo: async () => ({ context: { contextWindow } }) }
    const cr = installContextRuntime({ ctx, config: { checkRatio: 0.86 }, state: {} })
    const route = { provider: 'gw', model: 'm' }
    const session = { id: 's', requestHeader: () => ({ config: route }) }
    cr.learnWindowCeiling(route, { code: 'INVALID_REQUEST', status: 400, message, lastInputTokens: 804_619 })
    assert.equal((await cr.linesForSession(session)).usable, 664_576)
  }
  assert.equal(overload.parseRequestInputTokens(message), 804_619)
  assert.equal(overload.parseCombinedOutputReserve(message), 384_000)
  assert.equal(overload.isCombinedOverflowMessage(message), true)
})

test('an impossible output reserve with JSON rate metadata never teaches a context cap', () => {
  const message = '400 ' + JSON.stringify({
    error: { message: "This model's maximum context length is 128000 tokens. (100000 in the messages, 128000 in the completion)" },
    meta: { rpm: 60 },
  })
  const cr = installContextRuntime({ ctx: fakeContext(), config: {}, state: {} })
  assert.equal(cr.learnWindowCeiling({ provider: 'gw', model: 'm' }, { status: 400, message, lastInputTokens: 100_000 }), undefined)
  assert.equal(overload.isOutputConfigLimitMessage(message), true)
  assert.equal(isContextOverflowMessage(message), false)
})

for (const code of ['CONTEXT_WINDOW_EXCEEDED', 'RATE_LIMIT', 'HTTP_429']) {
  test('auxiliary finish and bare throw expose hard quota under ' + code, async () => {
    const failure = Object.freeze(Object.assign(new Error('Too many tokens'), { code, status: 429, details: { code: 'insufficient_quota' } }))
    const options = { provider: 'gw', model: 'm', messages: [] }
    let calls = 0
    const llm = {
      providerRetryPolicy: () => ({ mode: 'always' }),
      stream() { calls++; if (calls > 1) throw new Error('unexpected retry'); throw failure },
    }
    await assert.rejects(assembleLlmStream({ llm }, options), err => {
      assert.equal(err.code, 'QUOTA')
      assert.equal(err.failure.code, 'QUOTA')
      assert.equal(err.failure.message, failure.message)
      assert.equal(err.cause, failure)
      return true
    })
    assert.equal(calls, 1)
    llm.stream = async function* () {
      yield { type: 'finish', reason: { kind: 'error', failure } }
    }
    assert.equal((await assembleLlmStream({ llm }, options)).finish.failure.code, 'QUOTA')
    assert.equal(failure.code, code)
  })
}

test('a 429 status does not override explicit account or CLI blocking codes', () => {
  for (const code of ['ACCOUNT_QUOTA', 'LOCAL_AGENT_QUOTA', 'QUOTA', 'LOCAL_AGENT_SIGNIN', 'LOCAL_AGENT_ERROR', 'AUTH']) {
    const failure = { code, status: 429, message: 'Too many tokens' }
    assert.equal(normalizeFailureCode(failure), code)
    assert.equal(isTransientTurnFailure(failure), false)
  }
})

test('bare rate-limit throws expose the corrected code after exhausting retries', async () => {
  const backoff = { initialDelayMs: 1, maxDelayMs: 5, jitterRatio: 0 }
  const errors = []
  const llm = {
    providerRetryPolicy: () => resolveRetryPolicy({ mode: 'normal', maxRetries: 1, backoff }, 'gw'),
    stream() {
      const err = Object.assign(new Error('429 Too many requests'), { code: 'CONTEXT_WINDOW_EXCEEDED', status: 429 })
      errors.push(err)
      throw err
    },
  }
  await assert.rejects(assembleLlmStream({ llm }, { provider: 'gw', model: 'm', messages: [] }, { backoff }), { code: 'RATE_LIMIT' })
  assert.equal(errors.length, 2)
  assert.equal(errors[0].code, 'CONTEXT_WINDOW_EXCEEDED')
})

test('embedded errors keep nested metadata.raw, error.details, error.error and data.error diagnostics', () => {
  const outputMsg = '400 ' + JSON.stringify({
    error: {
      message: 'Provider returned error',
      code: 400,
      metadata: { raw: 'max_tokens: 65536 > 8192, maximum allowed output tokens' },
    },
  })
  const cr = installContextRuntime({ ctx: fakeContext(), config: {}, state: {} })
  const outputFailure = { code: 'CONTEXT_WINDOW_EXCEEDED', status: 400, message: outputMsg }
  assert.equal(overload.isOutputConfigLimitMessage(outputMsg), true)
  assert.equal(isContextOverflowMessage(outputMsg), false)
  assert.equal(isTokenContextOverflow(outputFailure), false)
  assert.equal(cr.learnWindowCeiling({ provider: 'openrouter', model: 'm' }, { error: outputFailure, lastInputTokens: 50_000 }), undefined)

  const overflowDetail = "This model's maximum context length is 32768 tokens. Your messages resulted in 40000 tokens."
  const nestedOverflowJson = JSON.stringify({ error: { code: 'context_length_exceeded', message: overflowDetail } })
  for (const [label, message] of [
    ['error.metadata.raw text', '400 ' + JSON.stringify({ error: { message: 'Provider returned error', code: 400, metadata: { raw: overflowDetail } } })],
    ['error.metadata.raw JSON', '400 ' + JSON.stringify({ error: { message: 'Provider returned error', code: 400, metadata: { raw: nestedOverflowJson } } })],
    ['error.details array', '400 ' + JSON.stringify({ error: { message: 'Bad request', details: [{ description: overflowDetail }] } })],
    ['error.error.error_message', '400 ' + JSON.stringify({ error: { error: { error_message: overflowDetail } } })],
    ['data.error', '400 ' + JSON.stringify({ data: { error: { message: overflowDetail } } })],
  ]) {
    assert.equal(parseContextWindowLimit(message), 32_768, label)
    assert.equal(isContextOverflowMessage(message), true, label)
    assert.equal(normalizeFailureCode({ code: 'PI_AI_ERROR', status: 400, message }), 'CONTEXT_WINDOW_EXCEEDED', label)
  }

  const rawQuota = '429 ' + JSON.stringify({
    error: {
      message: 'Provider returned error',
      code: 429,
      metadata: { raw: JSON.stringify({ error: { code: 'insufficient_quota', message: 'You exceeded your current quota' } }) },
    },
  })
  assert.equal(normalizeFailureCode({ code: 'CONTEXT_WINDOW_EXCEEDED', status: 429, message: rawQuota }), 'QUOTA')
  assert.equal(isTransientTurnFailure({ code: 'CONTEXT_WINDOW_EXCEEDED', status: 429, message: rawQuota }), false)
})

test('weekly, monthly, yearly and annual quota exhaustion stays non-retryable QUOTA', () => {
  for (const code of ['CONTEXT_WINDOW_EXCEEDED', 'RATE_LIMIT', 'HTTP_429']) {
    for (const message of [
      '429 ' + JSON.stringify({ error: { code: 'quota_exceeded', message: 'Monthly quota exceeded. Check billing details.' } }),
      '429 ' + JSON.stringify({ error: { code: 'quota_exceeded', message: 'Weekly quota exceeded. Upgrade your billing plan.' } }),
      '429 ' + JSON.stringify({ error: { code: 'quota_exceeded', message: 'Annual quota exceeded.' } }),
      '429 ' + JSON.stringify({ error: { code: 'quota_exceeded', message: 'Limit reached: 1000000 tokens per month.' } }),
      '429 You exceeded your current monthly quota',
      '429 You exceeded your current weekly quota. Check billing details.',
      '429 You exceeded your current quota of 1000000 tokens per month.',
      '429 Yearly quota exceeded. Check billing details.',
    ]) {
      const failure = { code, status: 429, message }
      assert.equal(normalizeFailureCode(failure), 'QUOTA', `${code} :: ${message}`)
      assert.equal(isPermanentTurnFailure(failure), true, `${code} :: ${message}`)
      assert.equal(isTransientTurnFailure(failure), false, `${code} :: ${message}`)
    }
  }
  const perMinute = {
    code: 'CONTEXT_WINDOW_EXCEEDED',
    status: 429,
    message: '429 ' + JSON.stringify({ error: { code: 'quota_exceeded', message: 'Quota exceeded: 30000 tokens per minute' } }),
  }
  assert.equal(normalizeFailureCode(perMinute), 'RATE_LIMIT')
  assert.equal(isTransientTurnFailure(perMinute), true)
  const monthlyCap = 'Monthly quota for the entire organization: maximum input tokens allowed is 30000.'
  assert.equal(parseContextWindowLimit(monthlyCap), undefined)
  assert.equal(isContextOverflowMessage(monthlyCap), false)
})

test('FastAPI/vLLM detail arrays/objects and non-whitelisted JSON error envelopes keep overflow, output-config, and rate-limit diagnostics', () => {
  const overflowMsg = "This model's maximum context length is 32768 tokens."
  const envelopes = [
    ['FastAPI detail array', '400 ' + JSON.stringify({ detail: [{ type: 'value_error', loc: ['body'], msg: overflowMsg }] })],
    ['detail object', '400 ' + JSON.stringify({ detail: { message: overflowMsg } })],
    ['error_msg', '400 ' + JSON.stringify({ error_msg: overflowMsg })],
    ['base_resp.status_msg', '400 ' + JSON.stringify({ base_resp: { status_msg: overflowMsg } })],
    ['data.message', '400 ' + JSON.stringify({ data: { message: overflowMsg } })],
    ['err_msg', '400 ' + JSON.stringify({ err_msg: overflowMsg })],
    ['non-whitelisted fault.text', '400 ' + JSON.stringify({ fault: { text: overflowMsg } })],
    ['non-whitelisted with status 400', '400 ' + JSON.stringify({ status: 400, fault: { text: overflowMsg } })],
  ]
  for (const [label, message] of envelopes) {
    assert.equal(parseContextWindowLimit(message), 32_768, label)
    assert.equal(isContextOverflowMessage(message), true, label)
    assert.equal(normalizeFailureCode({ code: 'INVALID_REQUEST', status: 400, message }), 'CONTEXT_WINDOW_EXCEEDED', label)
  }

  const outputCfg = '400 ' + JSON.stringify({ detail: [{ msg: 'max_tokens must be <= 4096' }] })
  const cr = installContextRuntime({ ctx: fakeContext(), config: {}, state: {} })
  assert.equal(overload.isOutputConfigLimitMessage(outputCfg), true)
  assert.equal(isContextOverflowMessage(outputCfg), false)
  assert.equal(cr.learnWindowCeiling({ provider: 'vllm', model: 'm' }, { error: { code: 'CONTEXT_WINDOW_EXCEEDED', status: 400, message: outputCfg }, lastInputTokens: 20_000 }), undefined)

  const rateLimitDetail = JSON.stringify({ detail: [{ msg: 'Too many requests per minute' }] })
  assert.equal(isRateLimitFailure({ code: 'CONTEXT_WINDOW_EXCEEDED', message: rateLimitDetail }), true)
  assert.equal(normalizeFailureCode({ code: 'CONTEXT_WINDOW_EXCEEDED', message: rateLimitDetail }), 'RATE_LIMIT')

  assert.equal(parseContextWindowLimit(JSON.stringify({ metadata: { message: overflowMsg } })), undefined)
})

test('RFC 6585 Too Many Requests prefix does not downgrade permanent or plain quota exhaustion to RATE_LIMIT', () => {
  const hardCases = [
    { code: 'RATE_LIMIT', status: 429, message: '429 Too Many Requests: ' + JSON.stringify({ error: { code: 'quota_exceeded', message: 'Monthly quota exceeded. Please upgrade your plan.' } }) },
    { code: 'RATE_LIMIT', status: 429, message: '429 Too Many Requests: ' + JSON.stringify({ error: { code: 'quota_exceeded', message: 'Quota exceeded. Please upgrade your plan.' } }) },
    { code: 'RATE_LIMIT', status: 429, message: '429 Too Many Requests: You exceeded your current quota, please check your plan and billing details.' },
    { code: 'RATE_LIMIT', status: 429, message: '429 Too Many Requests: ' + JSON.stringify({ error: { message: 'You exceeded your current quota, please check your plan and billing details.' } }) },
    { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'Too many requests', details: { status: 429, providerCode: 'quota_exceeded' } },
  ]
  for (const failure of hardCases) {
    assert.equal(normalizeFailureCode(failure), 'QUOTA', JSON.stringify(failure))
    assert.equal(isPermanentTurnFailure(failure), true, JSON.stringify(failure))
    assert.equal(isTransientTurnFailure(failure), false, JSON.stringify(failure))
  }
  const refillable = {
    code: 'RATE_LIMIT',
    status: 429,
    message: '429 Too Many Requests: ' + JSON.stringify({ error: { code: 'quota_exceeded', message: 'Quota exceeded: 30000 tokens per minute' } }),
  }
  assert.equal(normalizeFailureCode(refillable), 'RATE_LIMIT')
  assert.equal(isTransientTurnFailure(refillable), true)
})

test('billing-period usage limits and quota_exceeded/rate_limit_exceeded behind outer Rate limit wording stay non-retryable QUOTA', () => {
  const hardCases = [
    { code: 'HTTP_429', status: 429, message: 'Weekly usage limit reached. Resets next week.' },
    { code: 'CONTEXT_WINDOW_EXCEEDED', status: 400, message: 'Monthly usage limit reached.' },
    { code: 'HTTP_429', status: 429, message: '429 Rate limit exceeded: You exceeded your monthly quota.' },
    { code: 'HTTP_429', status: 429, message: '429 ' + JSON.stringify({ error: { code: 'rate_limit_exceeded', message: 'You exceeded your monthly quota.' } }) },
    { code: 'HTTP_429', status: 429, message: '429 Rate limit exceeded ' + JSON.stringify({ error: { code: 'quota_exceeded', message: 'You exceeded your monthly quota.' } }) },
    { code: 'HTTP_429', status: 429, message: '429 Rate limit exceeded ' + JSON.stringify({ error: { code: 'quota_exceeded', message: 'You exceeded your current quota.' } }) },
  ]
  for (const failure of hardCases) {
    assert.equal(normalizeFailureCode(failure), 'QUOTA', JSON.stringify(failure))
    assert.equal(isPermanentTurnFailure(failure), true, JSON.stringify(failure))
    assert.equal(isTransientTurnFailure(failure), false, JSON.stringify(failure))
  }
  const refillable = {
    code: 'HTTP_429',
    status: 429,
    message: '429 Rate limit exceeded ' + JSON.stringify({ error: { code: 'quota_exceeded', message: 'Quota exceeded: 30000 tokens per minute' } }),
  }
  assert.equal(normalizeFailureCode(refillable), 'RATE_LIMIT')
  assert.equal(isTransientTurnFailure(refillable), true)
})

test('429 permanent billing-account and credit exhaustion stays non-retryable QUOTA', () => {
  const hardCases = [
    { code: 'RATE_LIMIT', status: 429, message: 'Your billing account has been suspended. Please update billing.' },
    { code: 'RATE_LIMIT', status: 429, message: 'Your billing account is past due. Please update billing.' },
    { code: 'RATE_LIMIT', status: 429, message: 'Your billing plan is inactive.' },
    { code: 'RATE_LIMIT', status: 429, message: 'Your billing account has been closed.' },
    { code: 'RATE_LIMIT', status: 429, message: 'Your credit balance is exhausted.' },
    { code: 'RATE_LIMIT', status: 429, message: 'Your credit balance is depleted.' },
    { code: 'RATE_LIMIT', status: 429, error: { type: 'billing_error', message: 'Your credit balance is exhausted.' } },
    { code: 'RATE_LIMIT', status: 429, error: { code: 'billing_not_active', message: 'Billing is not active.' } },
  ]
  for (const failure of hardCases) {
    assert.equal(normalizeFailureCode(failure), 'QUOTA', JSON.stringify(failure))
    assert.equal(isPermanentTurnFailure(failure), true, JSON.stringify(failure))
    assert.equal(isTransientTurnFailure(failure), false, JSON.stringify(failure))
  }
  // Billing help text without an exhaustion signal stays retryable.
  for (const message of [
    'Rate limit exceeded. See https://example.com/billing for higher limits',
    '429 Rate limit exceeded. Check your billing settings for higher limits.',
  ]) {
    const failure = { code: 'RATE_LIMIT', status: 429, message }
    assert.equal(normalizeFailureCode(failure), 'RATE_LIMIT', message)
    assert.equal(isTransientTurnFailure(failure), true, message)
  }
})

test('throttle wording before or after the noun still outranks a context-length sentence', () => {
  const messages = [
    "This request would exceed your organization's rate limit of 30,000 input tokens per minute. Maximum context length is 128000 tokens.",
    'Rate limit: 30000 tokens per minute exceeded. Maximum context length is 128000 tokens.',
    'Your request exceeds the TPM limit of 30000 tokens per minute. Maximum context length is 128000 tokens.',
  ]
  for (const message of messages) {
    const failure = { code: 'CONTEXT_WINDOW_EXCEEDED', status: 400, message }
    assert.equal(isRateLimitFailure(failure), true, message)
    assert.equal(normalizeFailureCode(failure), 'RATE_LIMIT', message)
    assert.equal(isContextOverflowMessage(message), false, message)
    assert.equal(parseContextWindowLimit(message), undefined, message)
    const cr = installContextRuntime({ ctx: fakeContext(), config: {}, state: {} })
    assert.equal(cr.learnWindowCeiling({ provider: 'gateway', model: 'shared' }, { error: failure, lastInputTokens: 210_500 }), undefined, message)
    assert.equal(cr.learnedCeilingOf('gateway', 'shared'), undefined, message)
  }
})

test('a single-sentence context overflow with a parenthetical throttle note stays an overflow', () => {
  for (const message of [
    'prompt is too long: 210000 tokens > 200000 maximum (rate limit is 500000 TPM)',
  ]) {
    const failure = { code: 'CONTEXT_WINDOW_EXCEEDED', status: 400, message }
    assert.equal(isContextOverflowMessage(message), true, message)
    assert.equal(parseContextWindowLimit(message), 200_000, message)
    assert.equal(isRateLimitFailure(failure), false, message)
    assert.equal(normalizeFailureCode(failure), 'CONTEXT_WINDOW_EXCEEDED', message)
    assert.equal(isTokenContextOverflow(failure), true, message)
    const cr = installContextRuntime({ ctx: fakeContext(), config: {}, state: {} })
    assert.equal(cr.learnWindowCeiling({ provider: 'gateway', model: 'shared' }, { error: failure, lastInputTokens: 210_000 }), 200_000, message)
  }
})

test('HTTP 400 context_length_exceeded with period words stays a context overflow', () => {
  const messages = [
    '400 ' + JSON.stringify({ error: { code: 'context_length_exceeded', message: 'Prompt is too long. Please shorten the input (up to 128k tokens on your monthly plan).' } }),
    '400 ' + JSON.stringify({ error: { code: 'context_length_exceeded', message: 'The request exceeds the maximum context length of 128000 tokens on your daily tier.' } }),
  ]
  for (const message of messages) {
    const failure = { code: 'CONTEXT_WINDOW_EXCEEDED', status: 400, message }
    assert.equal(isRateLimitFailure(failure), false, message)
    assert.equal(normalizeFailureCode(failure), 'CONTEXT_WINDOW_EXCEEDED', message)
    assert.equal(isContextOverflowMessage(message), true, message)
    assert.equal(isTokenContextOverflow(failure), true, message)
  }
  assert.equal(parseContextWindowLimit(messages[1]), 128_000)
})

test('bare time-period words, paths and speed units never turn HTTP 400 overflow into limits', async () => {
  const messages = [
    'Input is too long for model acme/daily-chat',
    'Prompt is too long (450 tokens/s)',
    'Context window limit exceeded while reading monthly-report.md',
  ]
  for (const message of messages) {
    const failure = { code: 'CONTEXT_WINDOW_EXCEEDED', status: 400, message }
    assert.equal(isRateLimitFailure(failure), false, message)
    assert.equal(normalizeFailureCode(failure), 'CONTEXT_WINDOW_EXCEEDED', message)
    assert.equal(isContextOverflowMessage(message), true, message)
    assert.equal(isTokenContextOverflow(failure), true, message)
    const cr = installContextRuntime({ ctx: fakeContext(), config: {}, state: {} })
    assert.equal(
      cr.learnWindowCeiling({ provider: 'gateway', model: 'shared' }, { error: failure, code: failure.code, status: 400, message, lastInputTokens: 200_000 }),
      180_000,
      message,
    )
  }
  for (const [message, expected] of [
    ['CLI exited with code 1: ENOENT docs/daily-notes/index.md', 'LOCAL_AGENT_EXIT'],
    ['CLI exited with code 1: ENOENT /var/log/min', 'LOCAL_AGENT_EXIT'],
    ['503 Service unavailable during daily maintenance', 'LOCAL_AGENT_BUSY'],
    ['rejected by safety policy on monthly-report.pdf', 'INPUT_CONTENT_BLOCKED'],
  ]) {
    const { collect, makeAdapter, opts } = localErrorHarness()
    const adapter = makeAdapter(new Error(message))
    try {
      await assert.rejects(collect(adapter.stream(opts)), { code: expected }, message)
    } finally {
      adapter.dispose()
    }
  }
})

test('billing-period words in plan or quota prose do not override 429 rate limits or 400 overflow', () => {
  const rateLimited = {
    code: 'rate_limit_exceeded',
    type: 'rate_limit_error',
    status: 429,
    message: 'Rate limit reached. Upgrade your monthly plan for higher quota.',
  }
  assert.equal(isRateLimitFailure(rateLimited), true)
  assert.equal(normalizeFailureCode(rateLimited), 'RATE_LIMIT')
  assert.equal(isPermanentTurnFailure(rateLimited), false)
  assert.equal(isTransientTurnFailure(rateLimited), true)

  const overflowMessage = "This model's maximum context length is 128000 tokens. Manage your quota on the monthly billing page."
  const overflow = { code: 'CONTEXT_WINDOW_EXCEEDED', status: 400, message: overflowMessage }
  assert.equal(isRateLimitFailure(overflow), false)
  assert.equal(normalizeFailureCode(overflow), 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(isContextOverflowMessage(overflowMessage), true)
  assert.equal(parseContextWindowLimit(overflowMessage), 128_000)
  assert.equal(isTokenContextOverflow(overflow), true)
  const cr = installContextRuntime({ ctx: fakeContext(), config: {}, state: {} })
  assert.equal(
    cr.learnWindowCeiling({ provider: 'gateway', model: 'shared' }, { error: overflow, code: overflow.code, status: 400, message: overflowMessage, lastInputTokens: 200_000 }),
    128_000,
  )
})

test('structured provider RESOURCE_EXHAUSTED rate limits stay retryable RATE_LIMIT', () => {
  const geminiMessage = 'You exceeded your current quota, please check your plan and billing details.'
  for (const failure of [
    { code: 'RATE_LIMIT', status: 429, details: { error: { status: 'RESOURCE_EXHAUSTED', message: geminiMessage } } },
    { code: 'RATE_LIMIT', status: 429, error: { status: 'RESOURCE_EXHAUSTED', message: geminiMessage } },
    { code: 'RATE_LIMIT', status: 429, message: geminiMessage, details: { status: 'RESOURCE_EXHAUSTED' } },
  ]) {
    assert.equal(isRateLimitFailure(failure), true, JSON.stringify(failure))
    assert.equal(normalizeFailureCode(failure), 'RATE_LIMIT', JSON.stringify(failure))
    assert.equal(isPermanentTurnFailure(failure), false, JSON.stringify(failure))
    assert.equal(isTransientTurnFailure(failure), true, JSON.stringify(failure))
  }
})

test('local-agent HTTP_429 and missing rate-limit or overflow codes map to LOCAL_AGENT_QUOTA', async (t) => {
  const { collect, makeAdapter, opts } = localErrorHarness()
  const errors = [
    Object.assign(new Error('Too many requests'), { code: 'HTTP_429', status: 429 }),
    Object.assign(new Error('Too many requests'), { status: 429, data: { error: { code: 'HTTP_429', message: 'Too many requests' } } }),
    ...['rate_limit_exception', 'rate_limit_reached', 'tpm_limit_exceeded', 'rpm_limit_exceeded',
      'throttling_exception', 'too_many_requests_exception', 'resourceExhausted', 'invalid_request_error',
      'prompt_too_long'].map(code => Object.assign(new Error('Rate limit exceeded'), {
      status: 429,
      data: { error: { code, message: 'Rate limit exceeded' } },
    })),
    Object.assign(new Error('Too many requests'), { data: { error: { code: 'HTTP_429', message: 'Too many requests' } } }),
    ...['rate_limit_exception', 'rate_limit_reached', 'tpm_limit_exceeded', 'rpm_limit_exceeded',
      'throttling_exception', 'too_many_requests_exception', 'resourceExhausted', 'prompt_too_long'].map(code => Object.assign(new Error('Rate limit exceeded'), {
      data: { error: { code, message: 'Rate limit exceeded' } },
    })),
  ]
  for (const error of errors) {
    const adapter = makeAdapter(error)
    t.after(() => adapter.dispose())
    await assert.rejects(collect(adapter.stream(opts)), { code: 'LOCAL_AGENT_QUOTA' }, JSON.stringify({ code: error.code, dataCode: error.data?.error?.code }))
  }
  const overflowAdapter = makeAdapter(Object.assign(
    new Error('400 {"error":{"code":"context_length_exceeded","message":"This model\'s maximum context length is 128000 tokens"},"quota":10000}'),
    { status: 400, code: 'context_length_exceeded' },
  ))
  t.after(() => overflowAdapter.dispose())
  await assert.rejects(collect(overflowAdapter.stream(opts)), { code: 'CONTEXT_WINDOW_EXCEEDED' })
})

test('billing exhaustion wording stays permanent QUOTA while billing help links remain retryable', () => {
  for (const failure of [
    { code: 'RATE_LIMIT', status: 429, message: 'Your billing is inactive (rate limit tier 0 rpm)' },
    { code: 'HTTP_429', message: 'Organization billing spend limit exceeded (60 rpm)' },
    { code: 'RATE_LIMIT', status: 429, message: 'Your credit balance has been exhausted.' },
  ]) {
    assert.equal(normalizeFailureCode(failure), 'QUOTA', failure.message)
    assert.equal(isPermanentTurnFailure(failure), true, failure.message)
    assert.equal(isTransientTurnFailure(failure), false, failure.message)
  }
  for (const message of [
    'Rate limit exceeded. See https://example.com/billing for higher limits',
    '429 Rate limit exceeded. Check your billing settings for higher limits.',
  ]) {
    const failure = { code: 'RATE_LIMIT', status: 429, message }
    assert.equal(normalizeFailureCode(failure), 'RATE_LIMIT', message)
    assert.equal(isTransientTurnFailure(failure), true, message)
  }
})

test('API Error 400 prefix outranks nested JSON 429 and preserves overflow and moderation', () => {
  const message = 'API Error: 400 {"error":{"type":"invalid_request_error","message":"context length exceeded","upstream":{"status":429}}}'
  const failure = { code: 'INVALID_REQUEST', message }
  assert.equal(httpStatusOfError(failure, message), 400)
  assert.equal(isRateLimitFailure(failure), false)
  assert.equal(isContextOverflowMessage(message), true)
  assert.equal(normalizeFailureCode(failure), 'CONTEXT_WINDOW_EXCEEDED')
  const moderation = 'API Error: 400 {"error":{"type":"content_filter","message":"blocked"}}'
  assert.equal(normalizeFailureCode({ code: 'INVALID_REQUEST', message: moderation }), INPUT_CONTENT_BLOCKED)
})

test('assembleLlmStream preserves instance-level providerRetryAfterMs and secretsStaleRetry', async () => {
  const backoff = { initialDelayMs: 1, maxDelayMs: 5, jitterRatio: 0 }
  const policy = resolveRetryPolicy({ mode: 'normal', maxRetries: 2, backoff }, 'gw')
  let llmCalls = 0
  const thrownLlm = new LlmError('Too many tokens', 'CONTEXT_WINDOW_EXCEEDED', { status: 429 })
  thrownLlm.providerRetryAfterMs = 60_000
  thrownLlm.secretsStaleRetry = true
  const llmCtx = {
    llm: {
      providerRetryPolicy: () => policy,
      stream() {
        llmCalls += 1
        throw thrownLlm
      },
    },
  }
  await assert.rejects(
    assembleLlmStream(llmCtx, { provider: 'gw', model: 'm', messages: [] }, { backoff }),
    (error) => {
      assert.equal(error.failure.code, 'RATE_LIMIT')
      assert.equal(error.providerRetryAfterMs, 60_000)
      assert.equal(error.secretsStaleRetry, true)
      return true
    },
  )
  assert.equal(llmCalls, 1)

  let plainCalls = 0
  const thrownPlain = Object.assign(new Error('Provider rejected request'), {
    failure: Object.freeze({ code: 'CONTEXT_WINDOW_EXCEEDED', message: 'Too many tokens', status: 429 }),
    providerRetryAfterMs: 60_000,
    secretsStaleRetry: true,
  })
  const plainCtx = {
    llm: {
      providerRetryPolicy: () => ({ mode: 'off' }),
      stream() {
        plainCalls += 1
        throw thrownPlain
      },
    },
  }
  await assert.rejects(
    assembleLlmStream(plainCtx, { provider: 'gw', model: 'm', messages: [] }, { backoff }),
    (error) => {
      assert.equal(error.code, 'RATE_LIMIT')
      assert.equal(error.failure.code, 'RATE_LIMIT')
      assert.equal(error.cause, thrownPlain)
      assert.equal(error.providerRetryAfterMs, 60_000)
      assert.equal(error.secretsStaleRetry, true)
      return true
    },
  )
  assert.equal(plainCalls, 1)
})
