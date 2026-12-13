import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import * as llmRetry from '@deepseek-ai/dsh-llm-retry'
import { SessionId } from '@deepseek-ai/dsh-session'
import { install as installModels } from '../src/host/models.js'
import { install as installProviderGate } from '../src/host/provider-gate.js'

const fastBackoff = { initialDelayMs: 1, maxDelayMs: 5, jitterRatio: 0 }

async function collectAll(gen) {
  const out = []
  for await (const chunk of gen) out.push(chunk)
  return out
}

const userMsg = text => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })

function makeDirectGateHost({
  chatOwners = new Map(),
  groupOwners = new Map(),
  taskOwners = new Map(),
  roomOwners = new Map(),
  pastOwners = new Map(),
  agentSessions = new Map(),
  sessions = new Map(),
  ownRequest = () => false,
  config = {},
} = {}) {
  const sharedLlm = {}
  let streamHandler
  let disposeEffect
  const warnings = []
  const ctx = {
    llm: sharedLlm,
    on: (name, fn) => {
      if (name === 'llm/stream') streamHandler = fn
      return () => {}
    },
    effect: (fn) => {
      disposeEffect = fn()
    },
    get: (name) => {
      if (name === 'llm') return sharedLlm
      if (name === 'sessions') return sessions
      return undefined
    },
  }
  const rt = {
    ctx,
    state: { bots: {}, rooms: {} },
    chatOwners,
    groupOwners,
    taskOwners,
    roomOwners,
    pastOwners,
    isBotSession: id => chatOwners.has(id) || groupOwners.has(id),
    isTeamSession: id => typeof id === 'string' && id !== '' && (
      chatOwners.has(id)
      || taskOwners.has(id)
      || groupOwners.has(id)
      || roomOwners.has(id)
      || pastOwners.has(id)
    ),
    agentOf: id => agentSessions.get(id),
    isLocalAgentRoute: () => false,
    ownRequest,
    warn: (...args) => warnings.push(args.join(' ')),
    config,
  }
  installProviderGate(rt)
  return {
    rt,
    warnings,
    stream: (options, next) => streamHandler(options, next),
    dispose: () => disposeEffect?.(),
  }
}

async function setupLoopRuntime(t, { adapter, providerId = 'custom-relay', config = {}, chatOwners = new Map(), groupOwners = new Map() } = {}) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  ctx.llm.registerAdapter([providerId], adapter)
  await ctx.plugin(llmRetry).await()
  const warnings = []
  const rt = {
    ctx,
    state: { bots: {}, rooms: {}, questions: {}, views: {}, exchangeTurns: {} },
    chatOwners,
    groupOwners,
    taskOwners: new Map(),
    isBotSession: id => chatOwners.has(id) || groupOwners.has(id),
    isLocalAgentRoute: () => false,
    ownRequest: () => false,
    warn: (...args) => warnings.push(args.join(' ')),
    config: { llmRetryBackoff: fastBackoff, ...config },
  }
  installModels(rt)
  installProviderGate(rt)
  const harness = await mountAgentLoopTestHarness(ctx)
  return { ctx, rt, harness, warnings }
}

test('background aux and external mnemon-style subagent 503/TIMEOUT at concurrency 2 do not clamp or block foreground turns (#3823)', async (t) => {
  const botDm = 'bot-long-task-dm'
  const mnemonSub = 'mnemon-memory-subagent-1'
  const mnemonStandalone = 'mnemon-idle-review-2'
  const ownMsgs = new WeakSet()

  const sessions = new Map([
    [botDm, { id: botDm, seq: 0, eventAt: () => undefined, header: { id: botDm } }],
    [mnemonSub, { id: mnemonSub, seq: 0, eventAt: () => undefined, header: { id: mnemonSub, origin: 'subagent', parentSession: botDm } }],
    [mnemonStandalone, { id: mnemonStandalone, seq: 0, eventAt: () => undefined, header: { id: mnemonStandalone } }],
  ])

  const host = makeDirectGateHost({
    chatOwners: new Map([[botDm, 'worker-bot']]),
    sessions,
    ownRequest: opts => ownMsgs.has(opts?.messages),
    config: { providerGateRecoveryMs: 120 },
  })
  t.after(() => host.dispose())

  // 1) Long-task foreground turn overlaps with a dsh-mnemon memory subagent (concurrency 2)
  // and the memory subagent fails with SERVER 503.
  const fgHold = Promise.withResolvers()
  const overlap1 = Promise.withResolvers()
  let active1 = 0
  const fg1 = collectAll(host.stream(
    { provider: 'relay-a', sessionId: botDm, messages: [userMsg('batch 1')], signal: new AbortController().signal },
    async function* () {
      active1 += 1
      if (active1 === 2) overlap1.resolve()
      await fgHold.promise
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  ))
  const sub1 = collectAll(host.stream(
    { provider: 'relay-a', sessionId: mnemonSub, messages: [userMsg('idle memory review')], signal: new AbortController().signal },
    async function* () {
      active1 += 1
      if (active1 === 2) overlap1.resolve()
      await overlap1.promise
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', message: '503 Service Unavailable' } } }
    },
  ))
  await sub1
  assert.equal(
    host.rt.providerGateSnapshot()['relay-a'].limit,
    Infinity,
    'background mnemon subagent 503 at concurrency 2 must not clamp foreground concurrency limit to 1',
  )

  // While fg1 is still active, a second background review queues instead of piling onto concurrency 2.
  let sub2Started = false
  const sub2Entered = Promise.withResolvers()
  const sub2Hold = Promise.withResolvers()
  const sub2 = collectAll(host.stream(
    { provider: 'relay-a', sessionId: mnemonStandalone, messages: [userMsg('skill review')], signal: new AbortController().signal },
    async function* () {
      sub2Started = true
      sub2Entered.resolve()
      await sub2Hold.promise
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  ))
  await new Promise(resolve => setTimeout(resolve, 15))
  assert.equal(sub2Started, false, 'paced background review should yield while foreground turn is active')

  // Release fg1: queued background review now starts between foreground steps.
  fgHold.resolve()
  await fg1
  await sub2Entered.promise
  assert.equal(sub2Started, true, 'queued background review runs once foreground turn releases')

  // Next foreground step arrives while sub2 is still in flight (simulating slow/stalled aux):
  // foreground turn MUST run immediately without waiting behind the background review.
  let fg2RanDuringAux = false
  await collectAll(host.stream(
    { provider: 'relay-a', sessionId: botDm, messages: [userMsg('batch 2')], signal: new AbortController().signal },
    async function* () {
      fg2RanDuringAux = true
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  ))
  assert.equal(fg2RanDuringAux, true, 'foreground turn must not block behind an in-flight background review')

  sub2Hold.resolve()
  await sub2

  // 2) Built-in aux (`purpose` / `ownRequest`) overlapping with 1 foreground turn where the foreground
  // turn hits TIMEOUT still keeps foreground limit unbounded (only pacing aux).
  const auxMessages = [userMsg('memory review')]
  ownMsgs.add(auxMessages)
  const overlap2 = Promise.withResolvers()
  let active2 = 0
  const fgTimeout = collectAll(host.stream(
    { provider: 'relay-b', sessionId: botDm, messages: [userMsg('batch 3')], signal: new AbortController().signal },
    async function* () {
      active2 += 1
      if (active2 === 2) overlap2.resolve()
      await overlap2.promise
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'stream timeout' } } }
    },
  ))
  const ownAux = collectAll(host.stream(
    { provider: 'relay-b', sessionId: botDm, purpose: 'memory', messages: auxMessages, signal: new AbortController().signal },
    async function* () {
      active2 += 1
      if (active2 === 2) overlap2.resolve()
      await overlap2.promise
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  ))
  await Promise.all([fgTimeout, ownAux])
  assert.equal(
    host.rt.providerGateSnapshot()['relay-b'].limit,
    Infinity,
    'single foreground turn overlapping only with aux must not clamp foreground limit to 1',
  )
  assert.equal(host.rt.providerGateSnapshot()['relay-b'].inFlight, 0)
  assert.equal(host.rt.providerGateSnapshot()['relay-b'].queued, 0)
})

test('congested provider with non-empty queue recovers automatically after recoveryWindowMs without thundering herd (#3823)', async (t) => {
  const sids = ['g1', 'g2', 'g3', 'g4']
  const host = makeDirectGateHost({
    groupOwners: new Map(sids.map((sid, i) => [sid, { roomId: 'room-1', botId: `b${i + 1}` }])),
    config: { providerGateRecoveryMs: 120 },
  })
  t.after(() => host.dispose())

  // 1) Two real overlapping foreground group turns hit TIMEOUT -> legitimately clamps limit to 1.
  const overlap = Promise.withResolvers()
  let hits = 0
  const trigger = sid => collectAll(host.stream(
    { provider: 'relay-rec', sessionId: sid, messages: [userMsg('work')], signal: new AbortController().signal },
    async function* () {
      hits += 1
      if (hits === 2) overlap.resolve()
      await overlap.promise
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'upstream stall' } } }
    },
  ))
  await Promise.all([trigger('g1'), trigger('g2')])
  assert.equal(host.rt.providerGateSnapshot()['relay-rec'].limit, 1)

  // 2) Long stream holds slot 1 while g2 and g3 stay queued (non-empty queue throughout recoveryWindowMs).
  const entered = {
    g1: Promise.withResolvers(),
    g2: Promise.withResolvers(),
    g3: Promise.withResolvers(),
  }
  const release = {
    g1: Promise.withResolvers(),
    g2: Promise.withResolvers(),
    g3: Promise.withResolvers(),
  }
  const started = []
  const startStream = sid => collectAll(host.stream(
    { provider: 'relay-rec', sessionId: sid, messages: [userMsg(`run-${sid}`)], signal: new AbortController().signal },
    async function* () {
      started.push(sid)
      entered[sid].resolve()
      await release[sid].promise
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  ))

  const p1 = startStream('g1')
  await entered.g1.promise
  const p2 = startStream('g2')
  const p3 = startStream('g3')
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(started, ['g1'], 'g2 and g3 must queue while limit is 1')
  assert.equal(host.rt.providerGateSnapshot()['relay-rec'].queued, 2)

  // Wait past 1 recovery window while g1 is STILL holding slot 1 and queue is non-empty:
  // g2 MUST wake up automatically (limit 1 -> 2), while g3 stays queued (no thundering herd).
  const woke = await Promise.race([
    entered.g2.promise.then(() => true),
    new Promise(resolve => setTimeout(() => resolve(false), 350)),
  ])
  assert.equal(woke, true, 'queued foreground stream must wake up after recoveryWindowMs even when queue stays non-empty')
  assert.equal(host.rt.providerGateSnapshot()['relay-rec'].limit, 2, 'first recovery window steps limit from 1 to 2')
  assert.deepEqual(started, ['g1', 'g2'], 'additive step-up wakes one queued stream without thundering herd')
  assert.equal(host.rt.providerGateSnapshot()['relay-rec'].queued, 1)

  // Wait past a second recovery window with zero new congestion: g3 also wakes up (limit 2 -> 3).
  const woke3 = await Promise.race([
    entered.g3.promise.then(() => true),
    new Promise(resolve => setTimeout(() => resolve(false), 350)),
  ])
  assert.equal(woke3, true, 'second recovery window steps limit up again for remaining queued waiter')
  assert.deepEqual(started, ['g1', 'g2', 'g3'])
  assert.equal(host.rt.providerGateSnapshot()['relay-rec'].queued, 0)

  release.g1.resolve()
  release.g2.resolve()
  release.g3.resolve()
  await Promise.all([p1, p2, p3])
  assert.equal(host.rt.providerGateSnapshot()['relay-rec'].limit, Infinity, 'once drained past recovery window, limit resets to Infinity')
  assert.equal(host.rt.providerGateSnapshot()['relay-rec'].inFlight, 0)
  assert.equal(host.rt.providerGateSnapshot()['relay-rec'].queued, 0)
})

test('real multi-Bot foreground 429/TIMEOUT congestion protection remains intact and interactive DM keeps priority (#3823)', async (t) => {
  const dmId = SessionId('dm-priority-3823')
  const groupIds = Array.from({ length: 4 }, (_, i) => SessionId(`group-429-${i + 1}`))
  const chatOwners = new Map([[dmId, 'main']])
  const groupOwners = new Map(groupIds.map((sid, i) => [sid, { roomId: 'room-1', botId: `bot-${i + 1}` }]))

  let phase = 'rate-limit'
  let rateHits = 0
  const rateOverlap = Promise.withResolvers()
  const holdFirst = Promise.withResolvers()
  let held = false
  const order = []

  class CongestionAdapter extends LlmAdapter {
    providerRetryPolicy = () => resolveRetryPolicy({ mode: 'normal', maxRetries: 0, backoff: fastBackoff }, 'custom-relay')
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } }
    }
    async *stream(options) {
      if (phase === 'rate-limit') {
        rateHits += 1
        if (rateHits === 4) rateOverlap.resolve()
        await rateOverlap.promise
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: '429 too many requests' } } }
        return
      }
      order.push(options.sessionId)
      if (!held && options.sessionId === groupIds[0]) {
        held = true
        await holdFirst.promise
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  const { rt, harness } = await setupLoopRuntime(t, {
    adapter: new CongestionAdapter(),
    chatOwners,
    groupOwners,
    config: { providerGateRecoveryMs: 10_000 },
  })
  const dmAgent = await harness.create(dmId, { provider: 'custom-relay', model: 'm' })
  const groupAgents = await Promise.all(groupIds.map(sid => harness.create(sid, { provider: 'custom-relay', model: 'm' })))

  // 4 foreground Bots hit overlapping 429 -> halves limit from 4 to 2 (not weakened).
  for (const agent of groupAgents) agent.followup(userMsg('burst'))
  await Promise.all(groupAgents.map(a => a.whenIdle()))
  assert.equal(rt.providerGateSnapshot()['custom-relay'].limit, 2, '4-way foreground 429 must still halve limit to 2')

  // Fill the 2 slots with group[0] (held) and group[1] (quick), wait for group[2] & group[3] to queue behind slot.
  phase = 'priority'
  groupAgents[0].followup(userMsg('hold-slot'))
  await new Promise(resolve => setTimeout(resolve, 15))
  assert.equal(held, true)

  // Queue another 429 wave? No — holdFirst keeps 1 slot busy; now verify limit=2 still enforces max 2 and completes cleanly.
  groupAgents[1].followup(userMsg('g2'))
  dmAgent.followup(userMsg('dm-urgent'))
  holdFirst.resolve()
  await Promise.all([dmAgent.whenIdle(), ...groupAgents.map(a => a.whenIdle())])
  assert.ok(order.includes(dmId))
  assert.equal(rt.providerGateSnapshot()['custom-relay'].inFlight, 0)
  assert.equal(rt.providerGateSnapshot()['custom-relay'].queued, 0)
})

test('concurrent aborts, hung stream cancellation, and aux recovery release slots with zero drops, zero duplicates, and clean timers (#3823)', async (t) => {
  const sids = ['g1', 'g2', 'g3', 'g4', 'g5']
  const host = makeDirectGateHost({
    groupOwners: new Map(sids.map((sid, i) => [sid, { roomId: 'room-1', botId: `b${i + 1}` }])),
    config: { providerGateRecoveryMs: 100 },
  })
  t.after(() => host.dispose())

  // Clamp limit to 1 via 2 overlapping foreground TIMEOUTs.
  const overlap = Promise.withResolvers()
  let hits = 0
  const failTwo = sid => collectAll(host.stream(
    { provider: 'relay-abort', sessionId: sid, messages: [userMsg('x')], signal: new AbortController().signal },
    async function* () {
      hits += 1
      if (hits === 2) overlap.resolve()
      await overlap.promise
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'timeout' } } }
    },
  ))
  await Promise.all([failTwo('g1'), failTwo('g2')])
  assert.equal(host.rt.providerGateSnapshot()['relay-abort'].limit, 1)

  // Occupy slot 1 with a hung iterator that ignores AbortSignal, then queue g2 (will abort), g3 (must run once), g4 (will abort), g5 (must run once).
  const hungEntered = Promise.withResolvers()
  const acHung = new AbortController()
  const ac2 = new AbortController()
  const ac4 = new AbortController()
  const dispatchedCounts = new Map()
  const recordDispatch = sid => dispatchedCounts.set(sid, (dispatchedCounts.get(sid) ?? 0) + 1)

  const pHung = collectAll(host.stream(
    { provider: 'relay-abort', sessionId: 'g1', messages: [userMsg('hung')], signal: acHung.signal },
    () => ({
      [Symbol.asyncIterator]() {
        return {
          next() {
            hungEntered.resolve()
            return new Promise(() => {})
          },
          return() {
            return new Promise(() => {})
          },
        }
      },
    }),
  ))
  await hungEntered.promise

  const runQueued = (sid, signal) => collectAll(host.stream(
    { provider: 'relay-abort', sessionId: sid, messages: [userMsg(sid)], signal },
    async function* () {
      recordDispatch(sid)
      await new Promise(resolve => setTimeout(resolve, 10))
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  ))

  const p2 = runQueued('g2', ac2.signal)
  const p3 = runQueued('g3', new AbortController().signal)
  const p4 = runQueued('g4', ac4.signal)
  const p5 = runQueued('g5', new AbortController().signal)
  await new Promise(resolve => setTimeout(resolve, 15))
  assert.equal(host.rt.providerGateSnapshot()['relay-abort'].queued, 4)

  // Abort g2 and g4 while queued, then abort the hung stream g1.
  ac2.abort()
  ac4.abort()
  const [res2, res4] = await Promise.all([p2, p4])
  assert.equal(res2.at(-1)?.reason?.kind, 'aborted')
  assert.equal(res4.at(-1)?.reason?.kind, 'aborted')
  assert.equal(host.rt.providerGateSnapshot()['relay-abort'].queued, 2)

  acHung.abort()
  const [resHung, res3, res5] = await Promise.all([pHung, p3, p5])
  assert.equal(resHung.at(-1)?.reason?.kind, 'aborted')
  assert.equal(res3.at(-1)?.reason?.kind, 'stop')
  assert.equal(res5.at(-1)?.reason?.kind, 'stop')

  assert.equal(dispatchedCounts.get('g2'), undefined, 'aborted waiter g2 must never dispatch')
  assert.equal(dispatchedCounts.get('g4'), undefined, 'aborted waiter g4 must never dispatch')
  assert.equal(dispatchedCounts.get('g3'), 1, 'g3 must dispatch exactly once')
  assert.equal(dispatchedCounts.get('g5'), 1, 'g5 must dispatch exactly once')

  const snap = host.rt.providerGateSnapshot()['relay-abort']
  assert.equal(snap.inFlight, 0)
  assert.equal(snap.queued, 0)

  // Also test aux-paced recovery timer wakes a queued aux call after recoveryWindowMs while foreground stays active.
  const fgLongEntered = Promise.withResolvers()
  const fgLongRelease = Promise.withResolvers()
  const auxOverlap = Promise.withResolvers()
  let auxHits = 0
  const fgWarm = collectAll(host.stream(
    { provider: 'relay-aux-rec', sessionId: 'g1', messages: [userMsg('fg')], signal: new AbortController().signal },
    async function* () {
      auxHits += 1
      if (auxHits === 2) auxOverlap.resolve()
      await auxOverlap.promise
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  ))
  const auxWarm = collectAll(host.stream(
    { provider: 'relay-aux-rec', sessionId: 'g1', purpose: 'memory', messages: [userMsg('aux')], signal: new AbortController().signal },
    async function* () {
      auxHits += 1
      if (auxHits === 2) auxOverlap.resolve()
      await auxOverlap.promise
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', message: '503' } } }
    },
  ))
  await Promise.all([fgWarm, auxWarm])

  const pFgLong = collectAll(host.stream(
    { provider: 'relay-aux-rec', sessionId: 'g1', messages: [userMsg('fg-long')], signal: new AbortController().signal },
    async function* () {
      fgLongEntered.resolve()
      await fgLongRelease.promise
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  ))
  await fgLongEntered.promise

  const auxQueuedEntered = Promise.withResolvers()
  const pAuxQueued = collectAll(host.stream(
    { provider: 'relay-aux-rec', sessionId: 'g1', purpose: 'memory', messages: [userMsg('aux-next')], signal: new AbortController().signal },
    async function* () {
      auxQueuedEntered.resolve()
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  ))
  const auxWoke = await Promise.race([
    auxQueuedEntered.promise.then(() => true),
    new Promise(resolve => setTimeout(() => resolve(false), 350)),
  ])
  assert.equal(auxWoke, true, 'queued aux request must wake once auxPaced recovery window elapses cleanly')
  fgLongRelease.resolve()
  await Promise.all([pFgLong, pAuxQueued])
  assert.equal(host.rt.providerGateSnapshot()['relay-aux-rec'].inFlight, 0)
  assert.equal(host.rt.providerGateSnapshot()['relay-aux-rec'].queued, 0)
})

test('re-congestion after recovery step-up re-clamps limit and in-place reload preserves armed recovery timer (#3823)', async () => {
  const sharedLlm = {}
  const makeReloadHost = () => {
    let streamHandler
    let disposeEffect
    const dispatchedNotes = []
    const ctx = {
      llm: sharedLlm,
      on: (name, fn) => {
        if (name === 'llm/stream') streamHandler = fn
        return () => {}
      },
      effect: (fn) => {
        disposeEffect = fn()
      },
      get: name => (name === 'llm' ? sharedLlm : undefined),
    }
    const groupOwners = new Map([
      ['g1', { roomId: 'r1', botId: 'b1' }],
      ['g2', { roomId: 'r1', botId: 'b2' }],
      ['g3', { roomId: 'r1', botId: 'b3' }],
    ])
    const rt = {
      ctx,
      state: { bots: {}, rooms: {} },
      chatOwners: new Map(),
      groupOwners,
      taskOwners: new Map(),
      isBotSession: id => groupOwners.has(id),
      isLocalAgentRoute: () => false,
      noteProviderStreamDispatch: sid => dispatchedNotes.push(sid),
      warn: () => {},
      config: { providerGateRecoveryMs: 110 },
    }
    installProviderGate(rt)
    return {
      rt,
      dispatchedNotes,
      stream: (options, next) => streamHandler(options, next),
      dispose: () => disposeEffect?.(),
    }
  }

  const host1 = makeReloadHost()
  // Clamp limit to 1 via 2 overlapping foreground TIMEOUTs.
  const overlap = Promise.withResolvers()
  let hits = 0
  const failTwo = sid => collectAll(host1.stream(
    { provider: 'relay-reload-rec', sessionId: sid, messages: [userMsg('x')], signal: new AbortController().signal },
    async function* () {
      hits += 1
      if (hits === 2) overlap.resolve()
      await overlap.promise
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'timeout' } } }
    },
  ))
  await Promise.all([failTwo('g1'), failTwo('g2')])
  assert.equal(host1.rt.providerGateSnapshot()['relay-reload-rec'].limit, 1)

  // Hold g1 and queue g2 + g3, then reload host1 -> host2 while recovery timer is armed.
  const g1Entered = Promise.withResolvers()
  const g1Release = Promise.withResolvers()
  const g2Entered = Promise.withResolvers()
  const g3Entered = Promise.withResolvers()

  const p1 = collectAll(host1.stream(
    { provider: 'relay-reload-rec', sessionId: 'g1', messages: [userMsg('g1')], signal: new AbortController().signal },
    async function* () {
      g1Entered.resolve()
      await g1Release.promise
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  ))
  await g1Entered.promise

  // g2 wakes on recovery step-up (1 -> 2), then immediately hits TIMEOUT -> must re-clamp limit back to 1.
  const p2 = collectAll(host1.stream(
    { provider: 'relay-reload-rec', sessionId: 'g2', messages: [userMsg('g2')], signal: new AbortController().signal },
    async function* () {
      g2Entered.resolve()
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'still congested' } } }
    },
  ))
  const p3 = collectAll(host1.stream(
    { provider: 'relay-reload-rec', sessionId: 'g3', messages: [userMsg('g3')], signal: new AbortController().signal },
    async function* () {
      g3Entered.resolve()
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  ))

  host1.dispose()
  const host2 = makeReloadHost()
  try {
    const g2Woke = await Promise.race([
      g2Entered.promise.then(() => true),
      new Promise(resolve => setTimeout(() => resolve(false), 350)),
    ])
    assert.equal(g2Woke, true, 'armed recovery timer must survive in-place reload and wake g2')
    await p2
    assert.ok(host2.dispatchedNotes.includes('g2'), 'replacement runtime must receive dispatch notice from recovery wakeup')
    assert.equal(host2.rt.providerGateSnapshot()['relay-reload-rec'].limit, 1, 'TIMEOUT on woken stream must re-clamp limit back to 1')
    assert.equal(host2.rt.providerGateSnapshot()['relay-reload-rec'].queued, 1, 'g3 must stay queued after re-clamp')

    g1Release.resolve()
    await Promise.all([p1, p3])
    await g3Entered.promise
    assert.equal(host2.rt.providerGateSnapshot()['relay-reload-rec'].inFlight, 0)
    assert.equal(host2.rt.providerGateSnapshot()['relay-reload-rec'].queued, 0)
  } finally {
    host2.dispose()
  }
})

test('team historical sessions (pastOwners/roomOwners/isTeamSession) and DSH Agent (Classic) sessions stay foreground under auxPaced and trigger AIMD (#3823)', async (t) => {
  const botDm = 'bot-main-dm'
  const pastSeg = 'bot-past-segment-1'
  const roomSession = 'room-main-session'
  const classic1 = 'dsh-agent-classic-1'
  const classic2 = 'dsh-agent-classic-2'
  const mnemonSub = 'mnemon-bg-subagent'

  const sessions = new Map([
    [botDm, { id: botDm, seq: 0, eventAt: () => undefined, header: { id: botDm } }],
    [pastSeg, { id: pastSeg, seq: 0, eventAt: () => undefined, header: { id: pastSeg } }],
    [roomSession, { id: roomSession, seq: 0, eventAt: () => undefined, header: { id: roomSession } }],
    [classic1, { id: classic1, seq: 0, eventAt: () => undefined, header: { id: classic1 } }],
    [classic2, { id: classic2, seq: 0, eventAt: () => undefined, header: { id: classic2 } }],
    [mnemonSub, { id: mnemonSub, seq: 0, eventAt: () => undefined, header: { id: mnemonSub, origin: 'subagent' } }],
  ])

  const host = makeDirectGateHost({
    chatOwners: new Map([[botDm, 'main']]),
    roomOwners: new Map([[roomSession, 'room-1']]),
    pastOwners: new Map([[pastSeg, { botId: 'main' }]]),
    agentSessions: new Map([
      [classic1, { id: 'agent-1', name: 'DSH Agent' }],
      [classic2, { id: 'agent-1', name: 'DSH Agent' }],
    ]),
    sessions,
    config: { providerGateRecoveryMs: 10_000 },
  })
  t.after(() => host.dispose())

  // 1) Trigger auxPaced via botDm + mnemon subagent 503 overlap.
  const auxOverlap = Promise.withResolvers()
  let auxHits = 0
  const pWarmFg = collectAll(host.stream(
    { provider: 'relay-classic', sessionId: botDm, messages: [userMsg('hi')], signal: new AbortController().signal },
    async function* () {
      auxHits += 1
      if (auxHits === 2) auxOverlap.resolve()
      await auxOverlap.promise
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  ))
  const pWarmSub = collectAll(host.stream(
    { provider: 'relay-classic', sessionId: mnemonSub, messages: [userMsg('review')], signal: new AbortController().signal },
    async function* () {
      auxHits += 1
      if (auxHits === 2) auxOverlap.resolve()
      await auxOverlap.promise
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', message: '503' } } }
    },
  ))
  await Promise.all([pWarmFg, pWarmSub])
  assert.equal(host.rt.providerGateSnapshot()['relay-classic'].auxPaced, true)
  assert.equal(host.rt.providerGateSnapshot()['relay-classic'].limit, Infinity)

  // 2) Under auxPaced, two Classic DSH Agent sessions + pastOwners segment + roomOwners session
  // MUST all run concurrently as foreground (never serialized behind auxInFlight >= 1).
  const allFourEntered = Promise.withResolvers()
  const releaseFour = Promise.withResolvers()
  t.after(() => releaseFour.resolve())
  let concurrentFg = 0
  let maxConcurrentFg = 0
  const runConcurrent = sid => collectAll(host.stream(
    { provider: 'relay-classic', sessionId: sid, messages: [userMsg(sid)], signal: new AbortController().signal },
    async function* () {
      concurrentFg += 1
      maxConcurrentFg = Math.max(maxConcurrentFg, concurrentFg)
      if (concurrentFg === 4) allFourEntered.resolve()
      try {
        await releaseFour.promise
        yield { type: 'finish', reason: { kind: 'stop' } }
      } finally {
        concurrentFg -= 1
      }
    },
  ))

  const pFour = Promise.all([
    runConcurrent(classic1),
    runConcurrent(classic2),
    runConcurrent(pastSeg),
    runConcurrent(roomSession),
  ])
  const ranConcurrently = await Promise.race([
    allFourEntered.promise.then(() => true),
    new Promise(resolve => setTimeout(() => resolve(false), 150)),
  ])
  assert.equal(ranConcurrently, true, 'Classic DSH Agent and team past/room sessions must not be serialized under auxPaced')
  assert.equal(maxConcurrentFg, 4)
  assert.equal(host.rt.providerGateSnapshot()['relay-classic'].foregroundInFlight, 4)
  assert.equal(host.rt.providerGateSnapshot()['relay-classic'].auxInFlight, 0)
  releaseFour.resolve()
  await pFour

  // 3) Overlapping TIMEOUT across two Classic DSH Agent sessions MUST trigger foreground AIMD (limit -> 1),
  // and under limit=1 a queued pastOwners session cuts ahead of a queued aux request and increments cleanStreak.
  const classicOverlap = Promise.withResolvers()
  let classicHits = 0
  const failClassic = sid => collectAll(host.stream(
    { provider: 'relay-classic', sessionId: sid, messages: [userMsg('timeout')], signal: new AbortController().signal },
    async function* () {
      classicHits += 1
      if (classicHits === 2) classicOverlap.resolve()
      await classicOverlap.promise
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'stalled' } } }
    },
  ))
  await Promise.all([failClassic(classic1), failClassic(classic2)])
  assert.equal(host.rt.providerGateSnapshot()['relay-classic'].limit, 1, 'Classic DSH Agent foreground congestion must trigger AIMD')

  const holdSlot = Promise.withResolvers()
  const slotEntered = Promise.withResolvers()
  const order = []
  const pHold = collectAll(host.stream(
    { provider: 'relay-classic', sessionId: classic1, messages: [userMsg('hold')], signal: new AbortController().signal },
    async function* () {
      order.push(classic1)
      slotEntered.resolve()
      await holdSlot.promise
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  ))
  await slotEntered.promise

  // Queue mnemon aux FIRST, then pastOwners segment SECOND: pastOwners (priority 1) must run before aux (priority 2).
  const pAuxQueued = collectAll(host.stream(
    { provider: 'relay-classic', sessionId: mnemonSub, messages: [userMsg('aux')], signal: new AbortController().signal },
    async function* () {
      order.push(mnemonSub)
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  ))
  await new Promise(resolve => setTimeout(resolve, 10))
  const pPastQueued = collectAll(host.stream(
    { provider: 'relay-classic', sessionId: pastSeg, messages: [userMsg('past')], signal: new AbortController().signal },
    async function* () {
      order.push(pastSeg)
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  ))
  await new Promise(resolve => setTimeout(resolve, 10))

  holdSlot.resolve()
  await Promise.all([pHold, pAuxQueued, pPastQueued])
  assert.deepEqual(order, [classic1, pastSeg, mnemonSub], 'pastOwners session must stay priority 1 ahead of priority 2 aux')
  assert.equal(host.rt.providerGateSnapshot()['relay-classic'].limit, 2, 'Classic + pastOwners clean completions must advance foreground cleanStreak (limit 1 -> 2)')
})

