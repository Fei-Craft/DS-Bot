import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { HANDOFF_ACK, SOURCE_KIND, STEER_CUT } from '../src/host/constants.js'
import { isDetailLessRequestError, isUnsupportedContentMessage, normalizeFailureCode } from '../src/host/overload.js'
import { turnFailure } from '../src/host/turns.js'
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
    // An empty room the group retry case can join: the bot's part is a direct one, so the room
    // holds no session until that case points it at the paused part.
    rooms: { r1: { id: 'r1', name: 'Room', members: ['a', 'b'], sessions: {}, createdAt: 3 } },
    agents: {}, exchanges: [], exchangeTurns: {}, questions: {}, prefs: {}, revision: 0,
  }
}

async function setup(t, { home: existingHome } = {}) {
  const home = existingHome ?? mkdtempSync(join(tmpdir(), 'ds-bot-4016-'))
  if (existingHome === undefined) writeFileSync(join(home, 'state.json'), JSON.stringify(team()))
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
        inbox: {
          nextStep: [],
          nextTurn: [],
          remove(id) {
            for (const list of [this.nextStep, this.nextTurn]) {
              const at = list.findIndex(message => message.id === id)
              if (at >= 0) {
                list.splice(at, 1)
                return true
              }
            }
            return false
          },
        },
        // The host wakes queued input by re-sending it; the fake records that instead.
        send(message, target, wake) { calls.push(['send', message, target, wake]) },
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
    if (existingHome === undefined) rmSync(home, { recursive: true, force: true, maxRetries: 5 })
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

  return { rt, ctx, emit, fire, agentOf, failTurn, made: () => made, home }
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
  assert.doesNotMatch(delivered, /context window/, 'a prefix-shape switch does not claim the part overflowed')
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

// The pause is the last step: a queued message, a group turn, a scheduled run or a retry
// must not start the whole switch → pause → switch cycle again on the same part.
test('a paused part does not switch again on a later turn', async (t) => {
  const { rt, failTurn, made } = await setup(t)

  await failTurn('b', 1, DETAIL_LESS)
  await failTurn('b', 2, DETAIL_LESS)
  await waitFor(() => made() === 1 && rt.isBotSession('s1'), 5000, 'the fresh part becomes the conversation')
  await failTurn('s1', 3, DETAIL_LESS)
  const paused = await failTurn('s1', 4, DETAIL_LESS)
  assert.equal(paused?.code, 'TURN_PAUSED_UNRECOVERABLE')

  // A later turn on the same part meets the same refusal twice: the recorded pause is not a
  // refusal the switch looks at, and the refusal after it finds the count still saturated,
  // so it pauses again instead of spending another automatic switch.
  const later = await failTurn('s1', 5, DETAIL_LESS)
  assert.equal(later, undefined, 'the turn after the pause keeps its own error')
  assert.equal(made(), 1, 'no part is started right after the pause')
  const again = await failTurn('s1', 6, DETAIL_LESS)
  assert.equal(again?.code, 'TURN_PAUSED_UNRECOVERABLE', 'the count survives the pause')
  assert.equal(made(), 1, 'no part is started on a later refusal either')
  await settle(60)
  assert.equal(made(), 1, 'and none is started late')
})

// The pause and its saturated count live in memory; after a restart the persisted failure
// record still says the part is paused, so the next refusals must keep the pause gate.
test('a prefix-shape pause survives a runtime restart', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-4016-restart-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  writeFileSync(join(home, 'state.json'), JSON.stringify(team()))

  const first = await setup(t, { home })
  await first.failTurn('b', 1, DETAIL_LESS)
  await first.failTurn('b', 2, DETAIL_LESS)
  await waitFor(() => first.made() === 1 && first.rt.isBotSession('s1'), 5000, 'the fresh part becomes the conversation')
  await first.failTurn('s1', 3, DETAIL_LESS)
  const paused = await first.failTurn('s1', 4, DETAIL_LESS)
  assert.equal(paused?.code, 'TURN_PAUSED_UNRECOVERABLE')
  await first.rt.save()
  assert.equal(first.rt.botOf('b').failures.s1.code, 'TURN_PAUSED_UNRECOVERABLE', 'the pause is persisted')
  await first.ctx.dispose()

  const second = await setup(t, { home })
  const later = await second.failTurn('s1', 5, DETAIL_LESS)
  assert.equal(later, undefined, 'the first refusal after restart keeps its own error')
  assert.equal(second.made(), 0, 'the first refusal after restart does not switch')
  const again = await second.failTurn('s1', 6, DETAIL_LESS)
  assert.equal(again?.code, 'TURN_PAUSED_UNRECOVERABLE', 'the restored pause gate refuses another switch')
  assert.equal(second.made(), 0, 'no part is started after the restart')
  await settle(60)
  assert.equal(second.made(), 0)
})

// A pause is not a failure the user fixed: the queued message behind it must not be woken.
test('a pause does not wake queued inbox input behind it', async (t) => {
  const { rt, agentOf, failTurn, fire, made } = await setup(t)

  await failTurn('b', 1, DETAIL_LESS)
  await failTurn('b', 2, DETAIL_LESS)
  await waitFor(() => made() === 1 && rt.isBotSession('s1'), 5000, 'the fresh part becomes the conversation')
  await failTurn('s1', 3, DETAIL_LESS)
  const paused = await failTurn('s1', 4, DETAIL_LESS)
  assert.equal(paused?.code, 'TURN_PAUSED_UNRECOVERABLE')

  const target = agentOf('s1')
  target.inbox.nextTurn.push({ id: 'queued-1', content: textBlock('next request') })
  target.calls.length = 0
  await fire('agent/status', { agent: target, status: 'idle' })
  await settle(60)
  assert.deepEqual(target.calls, [], 'the paused turn leaves the queued message where it was')
  assert.equal(target.inbox.nextTurn.length, 1, 'and does not move it either')
})

// The card's own action must not replay the history and tools the service just refused.
test('the pause card starts a bare part and records why', async (t) => {
  const { rt, ctx, agentOf, failTurn, made } = await setup(t)

  await failTurn('b', 1, DETAIL_LESS)
  await failTurn('b', 2, DETAIL_LESS)
  await waitFor(() => made() === 1 && rt.isBotSession('s1'), 5000, 'the fresh part becomes the conversation')
  await failTurn('s1', 3, DETAIL_LESS)
  const paused = await failTurn('s1', 4, DETAIL_LESS)
  assert.equal(paused?.code, 'TURN_PAUSED_UNRECOVERABLE')

  const handoff = []
  const assemble = rt.assembleLlm
  rt.assembleLlm = async options => {
    if (options?.purpose === 'handoff') {
      handoff.push(options)
      throw Object.assign(new Error(GATEWAY_400), { code: 'INVALID_REQUEST', status: 400 })
    }
    return assemble(options)
  }
  // The switch job carries the decision the part switch reads when it builds the handoff.
  const jobs = []
  const resolve = ctx.sessionController.resolveAgent
  ctx.sessionController.resolveAgent = async sessionId => {
    jobs.push([...rt.switchJobs()].map(job => ({ bare: job.bare === true, prefixShape: job.prefixShape === true })))
    return resolve(sessionId)
  }

  const moved = await rt.recoverNewPart('b', 's1')
  assert.equal(moved.sessionId, 's2')
  await waitFor(() => rt.isBotSession('s2'), 5000, 'the fresh part becomes the conversation')
  assert.equal(handoff.length, 0, 'no note request goes over the refused prefix')
  assert.ok(jobs.some(seen => seen.some(job => job.bare && job.prefixShape)), 'the paused recovery starts a bare prefix-shape part')
  assert.equal(rt.botOf('b').segments.at(-1).fallback, 'prefix-shape', 'the closed part records why it has no note')
  const delivered = agentOf('s2').calls
    .map(([, message]) => (message?.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n'))
    .join('\n')
  assert.match(delivered, /starts without the latest messages from the previous part because the model service kept refusing/, 'the pause-card handoff names the prefix refusal')
  assert.doesNotMatch(delivered, /context window/, 'the pause-card handoff does not blame the context window')
})

// A prefix-shape switch is not an overflow / mid-turn switch: it must not spend the
// AUTO_SWITCH_RESUME_LIMIT budget, or the next overflow pause comes one switch early.
test('a prefix-shape switch does not consume the overflow switch budget', async (t) => {
  const { rt, failTurn, made } = await setup(t)
  const OVERFLOW = { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'Prompt is too long for the model' }

  await failTurn('b', 1, DETAIL_LESS)
  await failTurn('b', 2, DETAIL_LESS)
  await waitFor(() => made() === 1 && rt.isBotSession('s1'), 5000, 'the prefix-shape switch')
  for (let i = 0; i < 3; i += 1) {
    const from = `s${i + 1}`
    const next = await failTurn(from, 3 + i, OVERFLOW)
    assert.equal(next, undefined, `overflow ${i + 1} switches instead of pausing early`)
    await waitFor(() => made() === 2 + i && rt.isBotSession(`s${i + 2}`), 5000, `overflow ${i + 1} starts a fresh part`)
  }
  const paused = await failTurn('s4', 6, OVERFLOW)
  assert.equal(paused?.code, 'TURN_PAUSED_SWITCH_LIMIT', 'the fourth overflow hits the same limit as without a prefix-shape switch')
  assert.equal(made(), 4)
})

// A gateway names the status in its own code: `HTTP_400` and `BAD_REQUEST` normalise to
// INVALID_REQUEST, while `PI_AI_ERROR` keeps its code, and all three are the same refusal.
for (const [name, raw, normalized] of [
  ['HTTP_400', { code: 'HTTP_400', status: 400, message: GATEWAY_400 }, 'INVALID_REQUEST'],
  ['BAD_REQUEST', { code: 'BAD_REQUEST', status: 400, message: GATEWAY_400 }, 'INVALID_REQUEST'],
  ['PI_AI_ERROR', { code: 'PI_AI_ERROR', status: 400, message: GATEWAY_400 }, 'PI_AI_ERROR'],
]) {
  test(`a raw 400 code still switches the part: ${name}`, async (t) => {
    const { rt, failTurn, made } = await setup(t)
    assert.equal(normalizeFailureCode(raw), normalized)

    const first = await failTurn('b', 1, raw)
    assert.equal(first, undefined)
    assert.equal(made(), 0, 'one refusal does not switch the part')
    const second = await failTurn('b', 2, raw)
    assert.equal(second, undefined)
    await waitFor(() => made() === 1 && rt.isBotSession('s1'), 5000, 'the fresh part becomes the conversation')
    assert.equal(made(), 1, 'the normalised code reaches the same decision as INVALID_REQUEST')
  })
}

// The pause is not permanent: once a turn on that part completes, the service takes the
// conversation again, so a later refusal may start one more fresh part.
test('a completed turn clears the pause', async (t) => {
  const { rt, emit, fire, agentOf, failTurn, made } = await setup(t)

  await failTurn('b', 1, DETAIL_LESS)
  await failTurn('b', 2, DETAIL_LESS)
  await waitFor(() => made() === 1 && rt.isBotSession('s1'), 5000, 'the fresh part becomes the conversation')
  await failTurn('s1', 3, DETAIL_LESS)
  const paused = await failTurn('s1', 4, DETAIL_LESS)
  assert.equal(paused?.code, 'TURN_PAUSED_UNRECOVERABLE')

  // The user sends a message the service accepts, and the turn completes.
  emit('s1', 'turn/start', { turn: 5 })
  emit('s1', 'turn/end', { turn: 5, reason: { kind: 'completed' } })
  await fire('agent/status', { agent: agentOf('s1'), status: 'idle' })

  const first = await failTurn('s1', 6, DETAIL_LESS)
  assert.equal(first, undefined)
  const second = await failTurn('s1', 7, DETAIL_LESS)
  assert.equal(second, undefined, 'the refusal after a completed turn may switch again')
  await waitFor(() => made() === 2 && rt.isBotSession('s2'), 5000, 'one more fresh part')
  assert.equal(made(), 2)
})

// The host reads the last turn end off the session's events, and an adapter may not keep
// them. A turn end it cannot read says nothing about the service taking the conversation
// again, so the pause and its saturated count must survive the idle check (#4016).
test('a pause survives an idle check with no readable turn end', async (t) => {
  const { rt, fire, agentOf, failTurn, made } = await setup(t)

  await failTurn('b', 1, DETAIL_LESS)
  await failTurn('b', 2, DETAIL_LESS)
  await waitFor(() => made() === 1 && rt.isBotSession('s1'), 5000, 'the fresh part becomes the conversation')
  await failTurn('s1', 3, DETAIL_LESS)
  const paused = await failTurn('s1', 4, DETAIL_LESS)
  assert.equal(paused?.code, 'TURN_PAUSED_UNRECOVERABLE')

  // The refusal that ended the paused turn is what the host recorded, so one more refusal
  // is needed to put the refused request back in front of the decision.
  const rearmed = await failTurn('s1', 5, DETAIL_LESS)
  assert.equal(rearmed, undefined, 'the refusal after the pause keeps its own error')

  // The session cannot hand back its last turn end (an adapter without `eventAt`).
  delete agentOf('s1').session.eventAt
  await fire('agent/status', { agent: agentOf('s1'), status: 'idle' })

  const later = await failTurn('s1', 6, DETAIL_LESS)
  assert.equal(later?.code, 'TURN_PAUSED_UNRECOVERABLE', 'the pause stands when no turn end can be read')
  assert.equal(made(), 1, 'no part is started while the pause stands')
})

// The event window is bounded: a busy session can push the turn end past the last 200
// events the host reads back, which must read the same as no turn end at all.
test('a pause survives an idle check whose turn end left the event window', async (t) => {
  const { rt, emit, fire, agentOf, failTurn, made } = await setup(t)

  await failTurn('b', 1, DETAIL_LESS)
  await failTurn('b', 2, DETAIL_LESS)
  await waitFor(() => made() === 1 && rt.isBotSession('s1'), 5000, 'the fresh part becomes the conversation')
  await failTurn('s1', 3, DETAIL_LESS)
  const paused = await failTurn('s1', 4, DETAIL_LESS)
  assert.equal(paused?.code, 'TURN_PAUSED_UNRECOVERABLE')

  const rearmed = await failTurn('s1', 5, DETAIL_LESS)
  assert.equal(rearmed, undefined, 'the refusal after the pause keeps its own error')

  for (let i = 0; i < 210; i += 1) emit('s1', 'assistant/message', assistantText(`noise ${i}`))
  await fire('agent/status', { agent: agentOf('s1'), status: 'idle' })

  const later = await failTurn('s1', 6, DETAIL_LESS)
  assert.equal(later?.code, 'TURN_PAUSED_UNRECOVERABLE', 'the pause stands when the turn end is out of reach')
  assert.equal(made(), 1, 'no part is started while the pause stands')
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

// A gateway may spell the status out instead of starting with the number. The wording after
// it is the body, so a bare `Bad Request` is still detail-less and a named part is not.
test('a status named in the head leaves the body to read', () => {
  for (const message of ['HTTP 400 Bad Request', 'HTTP/1.1 400 Bad Request', 'Status code: 400', '400: ']) {
    assert.equal(isDetailLessRequestError({ code: 'INVALID_REQUEST', status: 400, message }), true, message)
  }
  assert.equal(
    isDetailLessRequestError({ code: 'INVALID_REQUEST', status: 400, message: 'HTTP 400 invalid parameter: messages[2].content' }),
    false,
    'the body after the status still counts',
  )
})

// An adapter may keep the provider JSON as a structured field instead of in the message.
test('a structured refusal body is read too', () => {
  const message = '400 Bad Request'
  assert.equal(isDetailLessRequestError({ code: 'INVALID_REQUEST', status: 400, message }), true)
  assert.equal(
    isDetailLessRequestError({
      code: 'INVALID_REQUEST',
      status: 400,
      message,
      error: { type: 'bad_response_status_code', message: 'openai_error' },
    }),
    true,
    'the structured body says the same nothing',
  )
  assert.equal(
    isDetailLessRequestError({
      code: 'INVALID_REQUEST',
      status: 400,
      message,
      error: { message: 'invalid parameter: messages[2].content' },
    }),
    false,
    'a structured body that names a part is a detail',
  )
})

// Reading no wording is not the same as reading wording that says nothing: a body of numbers
// only, or one whose wording sits past the depth limit, cannot prove the refusal is detail-less.
test('a body with nothing to read is not detail-less', () => {
  assert.equal(isDetailLessRequestError({ code: 'INVALID_REQUEST', status: 400, message: '400: {"status":400,"retry":false}' }), false)
  // An object that parsed and holds nothing is not proof that the refusal named nothing.
  assert.equal(isDetailLessRequestError({ code: 'INVALID_REQUEST', status: 400, message: '400: {}' }), false)
  assert.equal(
    isDetailLessRequestError({
      code: 'INVALID_REQUEST',
      status: 400,
      message: '400: {"a":{"b":{"c":{"d":{"e":{"message":"bad request"}}}}}}',
    }),
    false,
    'wording past the depth limit is not proof of a detail-less refusal',
  )
})

// --- #4016, review follow-up 3 ---------------------------------------------------------------

// Drive a bot to the pause, then leave one detail-less refusal on the record: the next one
// would start a switch if the pause had been dropped, so every case below reads the same way.
async function pausedAndRearmed(t) {
  const h = await setup(t)
  await h.failTurn('b', 1, DETAIL_LESS)
  await h.failTurn('b', 2, DETAIL_LESS)
  await waitFor(() => h.made() === 1 && h.rt.isBotSession('s1'), 5000, 'the fresh part becomes the conversation')
  await h.failTurn('s1', 3, DETAIL_LESS)
  const paused = await h.failTurn('s1', 4, DETAIL_LESS)
  assert.equal(paused?.code, 'TURN_PAUSED_UNRECOVERABLE', 'the second automatic switch is refused and the bot pauses')
  const rearmed = await h.failTurn('s1', 5, DETAIL_LESS)
  assert.equal(rearmed, undefined, 'the refusal after the pause keeps its own error')
  return h
}

// Each pre-step listener hands a decision to the next one, so the fake step has to answer the
// way a real one does instead of leaving the decision undefined.
const preStep = (h, payload) => Promise.all(
  (h.ctx.listeners.get('agent/pre-step') ?? []).map(listener =>
    listener({ step: 1, signal: AbortSignal.timeout(60_000), ...payload }, async () => ({ kind: 'enter', messages: [] }))),
)

// The fresh part's first real step drops the "just made" marker the idle check uses to skip a
// part it has not measured yet, so the check that follows runs on a part that is still paused.
test('a pause survives a real step and the idle check behind it', async (t) => {
  const h = await pausedAndRearmed(t)
  const target = h.agentOf('s1')

  await preStep(h, { agent: target, messages: target.session.deriveMessages() })
  assert.equal(h.made(), 1, 'the step starts no part')

  // No readable turn end: nothing says the service took the conversation again.
  delete target.session.eventAt
  await h.fire('agent/status', { agent: target, status: 'idle' })
  await settle(120)

  const later = await h.failTurn('s1', 6, DETAIL_LESS)
  assert.equal(later?.code, 'TURN_PAUSED_UNRECOVERABLE', 'the pause stands after a real step and its idle check')
  assert.equal(h.made(), 1, 'no part is started while the pause stands')
})

// A local part never reaches the prefix-shape handler itself (a local part returns early,
// parts.js:6729), so the only way one holds a pause is a switch that carried it there
// (parts.js:5940). Below the check line the idle check must leave that pause alone: dropping it
// would lose the saturated count for the part the conversation moves back to.
test('a pause carried to a local part survives its below-the-line idle check', async (t) => {
  const h = await pausedAndRearmed(t)

  // The bot's next part runs on a local CLI route, and the CLI reports a context far below the
  // check line, so the idle check takes the branch that resets the chain.
  h.rt.isLocalAgentRoute = provider => provider === 'local-cli'
  h.rt.localAgentContext = id => (id === 's2' ? { used: 10, compactions: 0 } : undefined)

  // A request the endpoint turned down for its size: an automatic switch that is not the pause's
  // own card, so it carries the pause to the fresh part instead of releasing it.
  const tooLarge = { code: 'REQUEST_TOO_LARGE', status: 413, message: '413: request too large' }
  h.emit('s1', 'turn/start', { turn: 7 })
  await h.fire('agent/request-error', { agent: h.agentOf('s1'), failure: tooLarge, signal: AbortSignal.timeout(60_000) })
  h.emit('s1', 'turn/end', { turn: 7, reason: { kind: 'error', error: tooLarge } })
  await waitFor(() => h.made() === 2 && h.rt.isBotSession('s2'), 5000, 'the size refusal opens a fresh part')

  // The fresh part is the one the local CLI runs: its session route is what says so.
  const local = h.agentOf('s2')
  local.session.requestHeader = () => ({ config: { provider: 'local-cli', model: 'cli' } })
  await preStep(h, { agent: local, messages: [] })
  assert.equal(h.made(), 2, 'the step starts no part')

  await h.fire('agent/status', { agent: local, status: 'idle' })
  await settle(120)

  // Back on a model route, the refusal handler reads the chain of this same part. The pause was
  // saturated before the local part got it, so the refusal after a recorded one pauses again
  // instead of switching a third time.
  assert.equal(await h.failTurn('s2', 8, DETAIL_LESS), undefined, 'the first refusal on the part records itself')
  const pausedAgain = await h.failTurn('s2', 9, DETAIL_LESS)
  assert.equal(pausedAgain?.code, 'TURN_PAUSED_UNRECOVERABLE', 'the pause stands after the local part below-the-line check')
  assert.equal(h.made(), 2, 'no third part is started while the pause stands')
})
// Only a readable, non-error turn end says the service takes the conversation again, and the
// turn-end handler is where that decision is made: it is the `released` the chain keeps its
// pause without. The failure record goes with the clean end, so the pause shows on the refusal
// after the next one: released, that refusal starts a switch instead of pausing.
test('a clean turn end releases the pause without any idle event', async (t) => {
  const h = await pausedAndRearmed(t)

  h.emit('s1', 'turn/start', { turn: 6 })
  h.emit('s1', 'assistant/message', assistantText('all good'))
  h.emit('s1', 'turn/end', { turn: 6, reason: { kind: 'completed' } })
  await settle(30)

  assert.equal(await h.failTurn('s1', 7, DETAIL_LESS), undefined, 'the refusal after a clean end keeps its own error')
  assert.equal(h.made(), 1, 'one refusal after a clean end does not switch the part')
  assert.equal(await h.failTurn('s1', 8, DETAIL_LESS), undefined, 'a released chain switches instead of pausing')
  await waitFor(() => h.made() === 2, 5000, 'the released chain switches the part again')
})

// A turn end the host only has on the session, because the turn-end listener was not there to
// see it: the idle check reads the last turn end and releases through `releasePrefixShapePause`,
// the one path that can. Without it the pause stays and the very next refusal pauses again.
test('an idle check reads a turn end the turn listener never saw and releases the pause', async (t) => {
  const h = await pausedAndRearmed(t)
  const target = h.agentOf('s1')
  target.session.events.push({ type: 'turn/end', seq: 100, data: { turn: 6, reason: { kind: 'completed' } } })

  await h.fire('agent/status', { agent: target, status: 'idle' })
  await settle(120)

  assert.equal(await h.failTurn('s1', 7, DETAIL_LESS), undefined, 'the refusal after the idle release keeps its own error')
  await waitFor(() => h.made() === 2, 5000, 'the released chain switches the part again')
})
// Four ways the user comes back: two retry buttons, a new human message in a group and a
// follow-up in a direct chat. Each clears the chain because a human asking again deserves a
// fresh attempt; none of them may drop a pause, which is about the part, not the chain.
// The two retry cases go through the handlers the client and the group card really call, so
// the clear inside them is the one under test, not a copy of it in the fixture.
const COMEBACKS = [
  // The Continue/Retry button in a direct chat calls `resumeBot` for the bot's session. The
  // Continue it delivers afterwards is the proof the handler ran past the clear instead of
  // returning early, which would leave the pause standing for the wrong reason.
  ['a client card retry', async (h) => {
    const sent = []
    const deliver = h.rt.deliver
    h.rt.deliver = async message => {
      sent.push(message)
      return deliver(message)
    }
    try {
      await h.rt.resumeBot(h.rt.botOf('b'), { sessionId: 's1' })
    } finally {
      h.rt.deliver = deliver
    }
    assert.equal(sent.length, 1, 'the direct-chat retry delivers its Continue')
    assert.equal(sent[0].role, 'continue')
  }],
  // The group card's Retry calls `retryRoomMember` for that member's room session, and its
  // room turn is the same proof.
  ['a group inbox retry', async (h) => {
    const room = h.rt.roomOf('r1')
    room.sessions.b = 's1'
    const sent = []
    const deliver = h.rt.deliver
    h.rt.deliver = async message => {
      sent.push(message)
      return deliver(message)
    }
    try {
      await h.rt.retryRoomMember(room, h.rt.botOf('b'), 's1')
    } finally {
      h.rt.deliver = deliver
    }
    assert.equal(sent.length, 1, 'the group retry delivers its room turn')
    assert.equal(sent[0].role, 'room')
  }],
  ['a new human message in a group', async (h) => {
    await preStep(h, {
      agent: h.agentOf('s1'),
      messages: [{
        id: 'm-room-1',
        content: textBlock('still there?'),
        source: { kind: SOURCE_KIND, role: 'room', userOriginated: true },
      }],
    })
  }],
  ['a follow-up in a direct chat', async (h) => {
    h.emit('s1', 'turn/start', { turn: 9 })
    h.emit('s1', 'user/message', { content: textBlock('try again'), source: { kind: 'user' } })
    await settle(20)
    // The turn the follow-up arrived in ends with a refusal, not cleanly: a clean end is the
    // one thing that may release the pause, so the shared check below needs this turn closed.
    h.emit('s1', 'turn/end', { turn: 9, reason: { kind: 'error', error: DETAIL_LESS } })
  }],
]

for (const [name, comeBack] of COMEBACKS) {
  test(`a pause survives ${name}`, async (t) => {
    const h = await pausedAndRearmed(t)
    await comeBack(h)
    assert.equal(h.made(), 1, 'the comeback starts no part on its own')

    const later = await h.failTurn('s1', 10, DETAIL_LESS)
    assert.equal(later?.code, 'TURN_PAUSED_UNRECOVERABLE', `the pause stands after ${name}`)
    assert.equal(h.made(), 1, 'no part is started while the pause stands')
  })
}

// A refusal that names a part of the request is a detail wherever the gateway put it. Reading
// only the message, or only the shallow fields, takes a detail for a detail-less refusal and
// moves the conversation away from a request that could have been repaired.
test('a named detail is found wherever the gateway put it', () => {
  // The message was dropped and the body kept as a structured field.
  assert.equal(
    isDetailLessRequestError({
      code: 'INVALID_REQUEST',
      status: 400,
      message: '',
      error: { message: 'invalid parameter: messages[2].content' },
    }),
    false,
    'a structured body that names a part is a detail',
  )
  // The wording sits around the provider's own object rather than inside it.
  assert.equal(
    isDetailLessRequestError({
      code: 'INVALID_REQUEST',
      status: 400,
      message: '400: invalid tool schema for fn: {"type":"invalid_request_error"}',
    }),
    false,
    'the words before the object are the detail',
  )
  // A generic shallow field must not hide a detail nested below it.
  assert.equal(
    isDetailLessRequestError({
      code: 'INVALID_REQUEST',
      status: 400,
      message: '400: {"type":"invalid_request_error","detail":{"a":{"b":{"c":{"message":"invalid parameter: tools[0].name"}}}}}',
    }),
    false,
    'a detail below the shallow fields still counts',
  )
  // An object that does not parse is not proof of anything either way.
  assert.equal(
    isDetailLessRequestError({ code: 'INVALID_REQUEST', status: 400, message: '400: {"type":"invalid_request_error"' }),
    false,
    'an unreadable body is not a detail-less refusal',
  )
})

// The saved failure keeps only the message, so a structured body that named a part of the
// request is gone by the time the next refusal reads the record: the decision has to be made
// while the body is still there and carried with the saved failure.
test('a refusal keeps its detail after it is saved', () => {
  const detailed = turnFailure({
    code: 'INVALID_REQUEST',
    status: 400,
    message: '400 Bad Request',
    error: { message: 'invalid parameter: messages[2].content' },
  })
  assert.equal(detailed.detailLessRefusal, false, 'the decision is made with the body in hand')
  assert.equal(isDetailLessRequestError(detailed), true, 'the saved copy alone cannot tell any more')
  assert.equal(turnFailure(DETAIL_LESS).detailLessRefusal, true)
  assert.equal(
    turnFailure({ code: 'AUTH', status: 401, message: '401 Unauthorized' }).detailLessRefusal,
    undefined,
    'a failure that is not a refusal carries no such decision',
  )
})

// The first refusal named a part of the request in a structured body the saved failure drops.
// Read back from the saved copy it looks detail-less, and one detail-less refusal would then
// switch the part on a request that only needed one field repaired.
test('a detailed refusal before a detail-less one does not switch the part', async (t) => {
  const { rt, failTurn, made } = await setup(t)

  const first = await failTurn('b', 1, {
    code: 'INVALID_REQUEST',
    status: 400,
    message: '400 Bad Request',
    error: { message: 'invalid parameter: messages[2].content' },
  })
  assert.equal(first, undefined)
  assert.equal(rt.isSwitchingPart('b'), false, 'a detailed refusal never starts a switch')

  const second = await failTurn('b', 2, DETAIL_LESS)
  assert.equal(second, undefined, 'one detail-less refusal is not a second one in a row')
  assert.equal(rt.isSwitchingPart('b'), false, 'the refusal before it named a part')
  await settle(60)
  assert.equal(made(), 0, 'a fresh part would hit the same refusal')
})
// #4016, review follow-up 4 ----------------------------------------------------------------
// A pause must survive every turn end that did not really get a model response, and lift on
// the one that did. These run the real turn/end and agent/status (idle) handlers.

const NOT_A_RESPONSE = [
  ['an aborted turn', { kind: 'aborted' }],
  ['a steer cut', { kind: 'aborted', reason: { kind: 'hook', reason: STEER_CUT } }],
  ['a blocked turn', { kind: 'blocked' }],
  ['an interrupted turn', { kind: 'interrupted' }],
  ['a forked turn', { kind: 'forked' }],
]

for (const [name, reason] of NOT_A_RESPONSE) {
  test(`the prefix-shape pause survives ${name}`, async (t) => {
    const h = await pausedAndRearmed(t)

    h.emit('s1', 'turn/start', { turn: 6 })
    h.emit('s1', 'turn/end', { turn: 6, reason })
    await h.fire('agent/status', { agent: h.agentOf('s1'), status: 'idle' })
    await settle(120)

    const next = await h.failTurn('s1', 7, DETAIL_LESS)
    assert.equal(next?.code, 'TURN_PAUSED_UNRECOVERABLE', 'the part stays paused')
    assert.equal(h.made(), 1, 'and no fresh part was started')
  })
}

test('the prefix-shape pause survives a max-tokens turn that wrote nothing', async (t) => {
  const h = await pausedAndRearmed(t)

  h.emit('s1', 'turn/start', { turn: 6 })
  h.emit('s1', 'turn/end', { turn: 6, reason: { kind: 'max-tokens' } })
  await h.fire('agent/status', { agent: h.agentOf('s1'), status: 'idle' })
  await settle(120)

  const next = await h.failTurn('s1', 7, DETAIL_LESS)
  assert.equal(next?.code, 'TURN_PAUSED_UNRECOVERABLE', 'no response came back, so the pause stays')
  assert.equal(h.made(), 1, 'and no fresh part was started')
})

test('the prefix-shape pause lifts after a max-tokens turn that wrote a partial answer', async (t) => {
  const h = await pausedAndRearmed(t)

  h.emit('s1', 'turn/start', { turn: 6 })
  h.emit('s1', 'assistant/message', { turn: 6, message: { content: textBlock('partial answer') } })
  h.emit('s1', 'turn/end', { turn: 6, reason: { kind: 'max-tokens' } })
  await h.fire('agent/status', { agent: h.agentOf('s1'), status: 'idle' })
  await settle(120)

  const first = await h.failTurn('s1', 7, DETAIL_LESS)
  assert.equal(first, undefined, 'the paused part gets its one automatic switch again')
  await waitFor(() => h.made() === 2 && h.rt.isBotSession('s2'), 5000, 'the refusal starts a fresh part')
  const second = await h.failTurn('s2', 8, DETAIL_LESS)
  assert.equal(second, undefined, 'the fresh part gets its first refusal')
  const third = await h.failTurn('s2', 9, DETAIL_LESS)
  assert.equal(third?.code, 'TURN_PAUSED_UNRECOVERABLE', 'and pauses on the next one, as before')
  assert.equal(h.made(), 2)
})

// Walk the real llm/stream listener chain for a session that only holds a handoff, the way a
// turn does, and return the text the host answered with. Reaching the model is a failure.
async function handoffReply(h, sessionId) {
  const options = { sessionId, provider: 'custom', model: 'model', messages: h.agentOf(sessionId).session.deriveMessages() }
  const listeners = h.ctx.listeners.get('llm/stream') ?? []
  const reachedModel = new Error('the model was called for a request that is only a handoff acknowledgement')
  const invoke = (index, opts) => {
    if (index >= listeners.length) throw reachedModel
    return listeners[index](opts, () => invoke(index + 1, opts))
  }
  let text = ''
  for await (const chunk of invoke(0, options)) if (chunk?.type === 'text-delta') text += chunk.text
  return text
}

// A fresh part opened by a folder move is handed the old part's note, and the host answers that
// handoff itself with a fixed acknowledgement when the model is only asked to read it. That
// synthetic acknowledgement is not a model response, so the pause carried onto the fresh part
// must survive it and only lift after a turn that really wrote something.
test('a synthetic handoff acknowledgement does not lift the prefix-shape pause', async (t) => {
  const h = await pausedAndRearmed(t)
  h.rt.botOf('b').workDir = process.cwd()
  h.agentOf('s1').session.header = { cwd: join(process.cwd(), 'previous-folder') }
  h.rt.assembleLlm = async () => {
    throw Object.assign(new Error(GATEWAY_400), { code: 'INVALID_REQUEST', status: 400 })
  }

  await h.rt.followFolder({ botId: 'b' })
  await waitFor(() => h.made() === 2 && h.rt.isBotSession('s2'), 5000, 'the folder move opens a fresh part')
  const handoff = h.agentOf('s2').calls.find(call => call[0] === 'followup')?.[1]
  assert.ok(handoff, 'the fresh part was handed the old part\'s note')

  h.emit('s2', 'turn/start', { turn: 1 })
  h.emit('s2', 'user/message', { content: handoff.content, source: handoff.source })
  const reply = await handoffReply(h, 's2')
  assert.equal(reply, HANDOFF_ACK, 'the host answered the bare handoff itself')
  h.emit('s2', 'assistant/message', { turn: 1, message: { content: textBlock(HANDOFF_ACK) } })
  h.emit('s2', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await h.fire('agent/status', { agent: h.agentOf('s2'), status: 'idle' })
  await settle(120)

  const second = await h.failTurn('s2', 2, DETAIL_LESS)
  assert.equal(second, undefined, 'the fresh part gets its first refusal')
  const third = await h.failTurn('s2', 3, DETAIL_LESS)
  assert.equal(third?.code, 'TURN_PAUSED_UNRECOVERABLE', 'the pause is still on, one refusal in')
  assert.equal(h.made(), 2)

  h.emit('s2', 'turn/start', { turn: 4 })
  h.emit('s2', 'assistant/message', { turn: 4, message: { content: textBlock('here is the answer') } })
  h.emit('s2', 'turn/end', { turn: 4, reason: { kind: 'completed' } })
  await h.fire('agent/status', { agent: h.agentOf('s2'), status: 'idle' })
  await settle(120)

  const fourth = await h.failTurn('s2', 5, DETAIL_LESS)
  assert.equal(fourth, undefined, 'after a real answer the pause is lifted')
  const fifth = await h.failTurn('s2', 6, DETAIL_LESS)
  assert.equal(fifth, undefined, 'and the next refusal switches again')
  await waitFor(() => h.made() === 3, 5000, 'a fresh part starts after the real answer')
})

// The card's own switch starts a bare part and drops the automatic switch chain. Every branch
// of recoverNewPart that the card can take must say so, or the pause and the switch budget are
// carried onto a fresh part the user just asked for.
function captureJobs(h) {
  const seen = []
  const resolve = h.ctx.sessionController.resolveAgent
  h.ctx.sessionController.resolveAgent = async sessionId => {
    seen.push(...[...h.rt.switchJobs()].map(job => ({
      bare: job.bare === true,
      prefixShape: job.prefixShape === true,
      manualClean: job.manualClean === true,
      contentBlocked: job.contentBlocked === true,
      overflow: job.overflow === true,
      toolHistoryRepair: job.toolHistoryRepair === true,
      userInitiated: job.userInitiated === true,
    })))
    return resolve(sessionId)
  }
  return seen
}

async function cardSwitch(h, run, expected) {
  const seen = captureJobs(h)
  const moved = await run()
  assert.equal(moved?.sessionId, 's2', 'the card opens a fresh part')
  await waitFor(() => h.rt.isBotSession('s2'), 5000, 'the fresh part is live')
  const job = seen.find(entry => entry.userInitiated === true)
  assert.ok(job, 'the card asked for the switch')
  for (const [key, value] of Object.entries(expected)) assert.equal(job[key], value, `${key} on the switch job`)
  return job
}

// After the card's fresh part the pause and the switch budget are gone: one refusal records,
// the next one switches to yet another part instead of pausing.
async function switchesAgain(h) {
  const first = await h.failTurn('s2', 5, DETAIL_LESS)
  assert.equal(first, undefined, 'the fresh part gets its first refusal')
  const second = await h.failTurn('s2', 6, DETAIL_LESS)
  assert.equal(second, undefined, 'the next refusal switches again instead of pausing')
  await waitFor(() => h.made() === 3 && h.rt.isBotSession('s3'), 5000, 'a third part starts')
}

test('the pause card starts a bare part even when old tool calls also need repair', async (t) => {
  const h = await pausedAndRearmed(t)
  const pausedAgain = await h.failTurn('s1', 6, DETAIL_LESS)
  assert.equal(pausedAgain?.code, 'TURN_PAUSED_UNRECOVERABLE', 'the pause is the last turn end the card sees')
  h.agentOf('s1').session.deriveMessages().push({ role: 'assistant', content: [{ type: 'tool-call', id: 'call-1', name: 'read', arguments: {} }] })

  await cardSwitch(h, () => h.rt.recoverNewPart('b', 's1'), { prefixShape: true, toolHistoryRepair: false, bare: true })
  assert.equal(h.rt.botOf('b').segments.at(-1).fallback, 'prefix-shape')
  await switchesAgain(h)
})

test('the clean-new-part card starts a bare part without the pause', async (t) => {
  const h = await pausedAndRearmed(t)

  await cardSwitch(h, () => h.rt.recoverNewPart('b', 's1', { manual: true, clean: true }), { manualClean: true, bare: true })
  await switchesAgain(h)
})

test('the repeated-failure card starts a bare part without the pause', async (t) => {
  const h = await pausedAndRearmed(t)
  await h.failTurn('s1', 6, { code: 'PI_AI_ERROR', status: 500, message: 'something odd' })
  assert.equal(h.made(), 1, 'a plain server error does not switch by itself')

  await cardSwitch(h, () => h.rt.recoverNewPart('b', 's1'), { manualClean: true, bare: true })
  await switchesAgain(h)
})

test('the content-block card starts a bare part without the pause', async (t) => {
  const h = await pausedAndRearmed(t)
  await h.failTurn('s1', 6, { code: 'INVALID_REQUEST', status: 400, message: '400: {"error":{"code":"content_policy_violation","type":"invalid_request_error"}}' })
  assert.equal(h.made(), 1)

  await cardSwitch(h, () => h.rt.recoverNewPart('b', 's1'), { contentBlocked: true, bare: true })
  await switchesAgain(h)
})

test('the overflow card starts a bare part without the pause', async (t) => {
  const h = await pausedAndRearmed(t)
  await h.failTurn('s1', 6, { code: 'REQUEST_TOO_LARGE', status: 400, message: 'max_tokens is too large: 200000' })
  assert.equal(h.made(), 1)

  await cardSwitch(h, () => h.rt.recoverNewPart('b', 's1'), { overflow: true, bare: true })
  await switchesAgain(h)
})

test('the tool-history card starts a part without carrying the pause over', async (t) => {
  const h = await pausedAndRearmed(t)
  h.rt.assembleLlm = async () => {
    throw Object.assign(new Error(GATEWAY_400), { code: 'INVALID_REQUEST', status: 400 })
  }
  await h.failTurn('s1', 6, { code: 'TOOL_HISTORY_INVALID', status: 400, message: 'messages[2]: tool_use ids were found without tool_result blocks' })
  assert.equal(h.made(), 1)

  await cardSwitch(h, () => h.rt.recoverNewPart('b', 's1'), { toolHistoryRepair: true, bare: false })
  await switchesAgain(h)
})

// #4016, review follow-up 4: a status head in the middle of a message must not hide a named
// part before it, and the punctuation that closes the status head belongs to the head, not to
// the body. Otherwise a refusal that names a parameter reads as detail-less and switches parts.
test('a status head only hides a generic wrapper, never a named detail', () => {
  const refusal = message => ({ code: 'INVALID_REQUEST', status: 400, message })
  const detailLess = [
    'HTTP 400: Bad Request',
    'HTTP 400: {"message":"openai_error","type":"bad_response_status_code"}',
    'API error (400): {"message":"openai_error","type":"bad_response_status_code"}',
    'Error: HTTP 400 Bad Request',
    'Request failed with status code 400',
    '400: {"message":"openai_error","type":"bad_response_status_code"}',
  ]
  for (const message of detailLess) assert.equal(isDetailLessRequestError(refusal(message)), true, message)
  const detailed = [
    "Invalid parameter 'temperature': HTTP 400 Bad Request",
    'messages[2].content: expected string, status code: 400',
    'Invalid parameter tools[0].name: HTTP 400 {"type":"invalid_request_error"}',
  ]
  for (const message of detailed) assert.equal(isDetailLessRequestError(refusal(message)), false, message)
})

for (const [name, message, switches] of [
  ['a named parameter before the status', "Invalid parameter 'temperature': HTTP 400 Bad Request", false],
  ['a status with its own colon', 'HTTP 400: Bad Request', true],
  ['an API error wrapper around the status', 'API error (400): {"message":"openai_error","type":"bad_response_status_code"}', true],
]) {
  test(`a gateway 400 in the middle of the message: ${name}`, async (t) => {
    const { rt, failTurn, made } = await setup(t)
    const failure = { code: 'INVALID_REQUEST', status: 400, message }
    assert.equal(await failTurn('b', 1, failure), undefined)
    assert.equal(await failTurn('b', 2, failure), undefined)
    if (switches) {
      await waitFor(() => made() === 1 && rt.isBotSession('s1'), 5000, 'the detail-less refusal switches the part')
    } else {
      await settle(80)
      assert.equal(made(), 0, 'a refusal that names a parameter keeps its own error')
      assert.equal(rt.isSwitchingPart('b'), false, 'and starts no switch')
    }
  })
}
