import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { isDetailLessRequestError, isUnsupportedContentMessage, normalizeFailureCode } from '../src/host/overload.js'
import { fakeContext } from './fake-ctx.js'

// #4016: a gateway can turn the whole request down with a 400 that names nothing —
// `400: {"message":"openai_error","type":"bad_response_status_code"}`. Nothing in it says what
// to repair, so the part stays unusable and the same retry fails forever. The host now starts a
// fresh part on the second such refusal in a row, once, and then pauses with a code the client
// can explain instead of switching parts in a loop.

const GATEWAY_400 = '400: {"message":"openai_error","type":"bad_response_status_code","param":"","code":"bad_response_status_code"}'
const DETAIL_LESS = { code: 'INVALID_REQUEST', status: 400, message: GATEWAY_400 }
const textBlock = text => [{ type: 'text', text }]
const assistantText = text => ({ message: { content: textBlock(text) } })

const settle = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms))

// A part switch is registered synchronously by the error handler and only then runs in the
// background, so a fixed wall-clock wait races the first switch on a busy machine. Poll the
// observable outcome instead, with a bound.
async function waitFor(check, ms = 5000, label = 'condition') {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error(`waitFor timed out: ${label}`)
    await settle(15)
  }
}

// Real bad requests: a fresh part hits exactly the same refusal, so they keep their own error.
const DETAILED = [
  ['content moderation', { code: 'INVALID_REQUEST', status: 400, message: '400: content_policy_violation' }],
  ['image url', { code: 'INVALID_REQUEST', status: 400, message: "400: 'url' field must be a base64-encoded image" }],
  ['output config limit', { code: 'INVALID_REQUEST', status: 400, message: '400: max_tokens is too large for this model' }],
  ['unsupported content', { code: 'INVALID_REQUEST', status: 400, message: '400: this model does not support images' }],
  ['named parameter', { code: 'INVALID_REQUEST', status: 400, message: '400: {"message":"invalid tool schema: functions[0].parameters.properties is not an object"}' }],
]

function team() {
  return {
    version: 1,
    mainBotIds: ['a'],
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
      b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
    },
    rooms: {}, agents: {}, exchanges: [], exchangeTurns: {}, questions: {}, prefs: {}, revision: 0,
  }
}

async function setup(t) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-4016-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(team()))
  const ctx = fakeContext()
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      const messages = []
      const events = []
      agents.set(sessionId, {
        session: {
          id: sessionId,
          requestHeader: () => undefined,
          deriveMessages: () => messages,
          // What a note request would carry, so the fake can tell whether one was made.
          toolHistory: () => [],
          // The host reads the last turn end off the session's events, so the fake keeps them.
          events,
          get seq() { return events.length },
          eventAt: index => events[index],
        },
        id: sessionId,
        calls,
        status: 'idle',
        followup(message) { calls.push(['followup', message]) },
        steer(message) { calls.push(['steer', message]) },
        inject(message) { calls.push(['inject', message]) },
        cancel(cause) { calls.push(['cancel', cause]) },
        async whenIdle() {},
        async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
        inbox: { nextStep: [], nextTurn: [], remove() { return false } },
      })
    }
    return agents.get(sessionId)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => undefined,
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: 's1' }),
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {}, messageProjections: [] },
  })
  let seq = 0
  const emit = (id, type, data, extra) => {
    if (type === 'turn/start') agentOf(id).status = 'running'
    if (type === 'turn/end') agentOf(id).status = 'idle'
    if (type === 'user/message') agentOf(id).session.deriveMessages().push({ role: 'user', content: data.content, source: data.source })
    if (type === 'assistant/message') agentOf(id).session.deriveMessages().push({ ...data.message, role: 'assistant' })
    const event = { type, seq: ++seq, data, ...extra }
    agentOf(id).session.events.push(event)
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id }, event)
    }
  }
  const fire = (name, payload) => Promise.all(
    (ctx.listeners.get(name) ?? []).map(listener => listener(payload, () => Promise.resolve(undefined))),
  )
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.teamTools.find(entry => entry.name === 'list_bots').execute({}, { agent: { id: 'a' } })

  let made = 0
  ctx.sessionController.create = async () => ({ sessionId: `s${++made}` })
  const get = ctx.get
  ctx.get = name => (name === 'tokenMeter' ? { measure: () => ({ totalTokens: 10_000 }) } : get(name))
  ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 100_000 } })

  const agent = agentOf('b')
  agent.session.requestHeader = () => ({ config: { provider: 'custom', model: 'model' } })
  emit('b', 'assistant/message', assistantText('Earlier work'))

  // One failing turn on `sessionId`; returns the error the request hook rejected with, if any.
  // The turn ends with that error, exactly as the host ends it when the hook turns the
  // request down (a pause shows up as the turn's failure, not the service's refusal).
  const failTurn = async (sessionId, turn, failure) => {
    const target = agentOf(sessionId)
    target.session.requestHeader = () => ({ config: { provider: 'custom', model: 'model' } })
    emit(sessionId, 'turn/start', { turn })
    let error
    try {
      await fire('agent/request-error', { agent: target, failure, signal: AbortSignal.timeout(60_000) })
    } catch (thrown) {
      error = thrown
    }
    emit(sessionId, 'turn/end', { turn, reason: { kind: 'error', error: error ?? failure } })
    await delay(30)
    return error
  }

  return { rt, ctx, emit, fire, agentOf, failTurn, made: () => made }
}

test('a detail-less refusal switches the part on its second failure', async (t) => {
  const { rt, failTurn, made } = await setup(t)

  const first = await failTurn('b', 1, DETAIL_LESS)
  assert.equal(first, undefined, 'the first refusal keeps the old behaviour')
  assert.equal(made(), 0, 'one refusal does not switch the part')
  assert.equal(rt.botOf('b').failures?.b?.consecutive, 1)

  const second = await failTurn('b', 2, DETAIL_LESS)
  assert.equal(second, undefined, 'the second refusal is handled by the switch')
  await waitFor(() => made() === 1 && rt.isBotSession('s1'), 5000, 'the fresh part becomes the conversation')
  assert.equal(made(), 1, 'the second refusal starts exactly one fresh part')
  assert.equal(rt.isBotSession('s1'), true, 'the conversation moved to the fresh part')
  assert.equal(rt.isBotSession('b'), false, 'the refused part is no longer the bot conversation')
})

test('a second automatic switch is refused and the bot pauses', async (t) => {
  const { rt, failTurn, made } = await setup(t)

  await failTurn('b', 1, DETAIL_LESS)
  await failTurn('b', 2, DETAIL_LESS)
  await waitFor(() => made() === 1 && rt.isBotSession('s1'), 5000, 'the fresh part becomes the conversation')
  assert.equal(made(), 1)

  // The resumed turn on the fresh part fails the same way: the user still sees the error once.
  const resumed = await failTurn('s1', 3, DETAIL_LESS)
  assert.equal(resumed, undefined)
  assert.equal(made(), 1, 'a fresh part gets its own first failure before any second switch')

  // A second refusal on that part would switch again; the guard pauses instead.
  const paused = await failTurn('s1', 4, DETAIL_LESS)
  assert.equal(paused?.code, 'TURN_PAUSED_UNRECOVERABLE')
  assert.equal(made(), 1, 'no further part is created')
  assert.equal(rt.isBotSession('s1'), true, 'the bot stays on the part it was paused in')
})

// A prefix-shape switch cannot write a note over the prefix the service just refused, so it
// moves on with the messages carried over and records why instead of asking again.
test('a prefix-shape switch skips the handoff note and records the reason', async (t) => {
  const { rt, agentOf, failTurn, made } = await setup(t)
  const handoff = []
  const assemble = rt.assembleLlm
  rt.assembleLlm = async options => {
    if (options?.purpose === 'handoff') {
      handoff.push(options)
      throw Object.assign(new Error(GATEWAY_400), { code: 'INVALID_REQUEST', status: 400 })
    }
    return assemble(options)
  }
  // The switching record is deleted once the move commits, so keep what every save saw.
  const saves = []
  const save = rt.save
  rt.save = async (...args) => {
    const done = await save(...args)
    saves.push(JSON.parse(JSON.stringify(rt.state.switching ?? {})))
    return done
  }

  await failTurn('b', 1, DETAIL_LESS)
  await failTurn('b', 2, DETAIL_LESS)
  await waitFor(() => made() === 1 && rt.isBotSession('s1'), 5000, 'the fresh part becomes the conversation')

  assert.equal(handoff.length, 0, 'no note request goes over the prefix the service refused')
  assert.equal(rt.botOf('b').segments.at(-1).fallback, 'prefix-shape', 'the closed part records why it has no note')
  assert.ok(saves.some(seen => seen.b?.prefixShape === true), 'the crash-recovery record says why the part is switching')
  assert.ok(saves.some(seen => seen.b?.handoffMeta?.prefixShape === true), 'the handoff metadata says why too')
  const delivered = agentOf('s1').calls
    .map(([, message]) => (message?.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n'))
    .join('\n')
  assert.match(delivered, /kept refusing the previous part's request prefix without saying why/, 'the fresh part is told what happened')
  assert.match(delivered, /kept refusing the part's request prefix without saying why/, 'and why the note is missing')
})

// The pause card's own action calls recoverNewPart without manual/clean. The failure record
// it used to lean on can be evicted, and the paused turn never made a second failure.
test('the pause card starts a fresh part after the failure record is gone', async (t) => {
  const { rt, failTurn, made } = await setup(t)

  await failTurn('b', 1, DETAIL_LESS)
  await failTurn('b', 2, DETAIL_LESS)
  await waitFor(() => made() === 1 && rt.isBotSession('s1'), 5000, 'the fresh part becomes the conversation')
  await failTurn('s1', 3, DETAIL_LESS)
  const paused = await failTurn('s1', 4, DETAIL_LESS)
  assert.equal(paused?.code, 'TURN_PAUSED_UNRECOVERABLE')

  // Six newer failures in other parts push this one out of the saved record.
  delete rt.botOf('b').failures.s1
  const moved = await rt.recoverNewPart('b', 's1')
  assert.equal(moved.sessionId, 's2')
  await waitFor(() => rt.isBotSession('s2'), 5000, 'the fresh part becomes the conversation')
  assert.equal(made(), 2, 'the card starts exactly one fresh part')

  // The fresh part has no pause to recover, so a second click is a plain refusal.
  await assert.rejects(rt.recoverNewPart('b', 's2'), /does not need a recovery switch/)
  assert.equal(made(), 2, 'a second click starts nothing')

  // A manual part does not turn the automatic limit into endless switching: one more
  // automatic switch is allowed, and the next refusal pauses again.
  await failTurn('s2', 5, DETAIL_LESS)
  await failTurn('s2', 6, DETAIL_LESS)
  await waitFor(() => made() === 3 && rt.isBotSession('s3'), 5000, 'one more automatic switch')
  const firstOnS3 = await failTurn('s3', 7, DETAIL_LESS)
  assert.equal(firstOnS3, undefined, 'the part after a manual switch gets its own first refusal')
  const pausedAgain = await failTurn('s3', 8, DETAIL_LESS)
  assert.equal(pausedAgain?.code, 'TURN_PAUSED_UNRECOVERABLE')
  assert.equal(made(), 3, 'the automatic switch limit still holds after a manual part')
})

for (const [name, failure] of DETAILED) {
  test(`a real bad request does not switch the part: ${name}`, async (t) => {
    const { rt, failTurn, made } = await setup(t)

    const first = await failTurn('b', 1, failure)
    assert.equal(first, undefined)
    const second = await failTurn('b', 2, failure)
    assert.equal(second, undefined, 'the refusal keeps its own error instead of pausing')
    // The handler starts a switch synchronously, so this tells at once whether one began at all,
    // whatever the machine's load; a started switch also shows up as a new part below.
    assert.equal(rt.isSwitchingPart('b'), false, 'a real bad request never starts a switch')
    await settle(60)
    assert.equal(made(), 0, 'a fresh part would hit the same refusal, so none is started')
  })
}

test('a detailed refusal after a detail-less one keeps its own error', async (t) => {
  const { rt, failTurn, made } = await setup(t)

  await failTurn('b', 1, DETAIL_LESS)
  const second = await failTurn('b', 2, DETAILED[4][1])
  assert.equal(second, undefined)
  assert.equal(rt.isSwitchingPart('b'), false, 'only a refusal that names nothing starts a switch')
  await settle(60)
  assert.equal(made(), 0, 'the part is only switched when the refusal names nothing')
})

test('detail-less detection and code normalisation', () => {
  assert.equal(normalizeFailureCode(DETAIL_LESS), 'INVALID_REQUEST')
  assert.equal(isDetailLessRequestError(DETAIL_LESS), true)
  assert.equal(isDetailLessRequestError({ code: 'INVALID_REQUEST', status: 400, message: '400 Bad Request' }), true)
  assert.equal(isDetailLessRequestError({ code: 'INVALID_REQUEST', status: 400, message: '400: status code (no body)' }), true)
  assert.equal(isDetailLessRequestError({ code: 'INVALID_REQUEST', status: 400, message: '400: {"error":{"message":"","type":"invalid_request_error"}}' }), true)
  assert.equal(isDetailLessRequestError(DETAILED[4][1]), false, 'a named parameter is a detail')
  assert.equal(isDetailLessRequestError({ code: 'INVALID_REQUEST', status: 400, message: '400: messages[2].content: expected a string' }), false)
  assert.equal(isUnsupportedContentMessage('400: this model does not support images'), true)
})
