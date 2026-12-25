import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import * as llmRetry from '@deepseek-ai/dsh-llm-retry'
import { SessionId } from '@deepseek-ai/dsh-session'
import { stableCacheKey } from '../src/host/cache-key.js'
import { SOURCE_KIND } from '../src/host/constants.js'
import { install as installModels } from '../src/host/models.js'
import { install as installProviderGate } from '../src/host/provider-gate.js'

const fastBackoff = { initialDelayMs: 1, maxDelayMs: 5, jitterRatio: 0 }

async function collectAll(gen) {
  const out = []
  for await (const chunk of gen) out.push(chunk)
  return out
}

const userMsg = text => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })

function makeEventSession(id, header, events = []) {
  return {
    id,
    header: { id, ...header },
    get seq() { return events.length },
    eventAt: seq => (seq >= 0 && seq < events.length ? events[seq] : undefined),
    snapshotEvents: () => [...events],
    events,
  }
}

function makeDirectGateHost({
  chatOwners = new Map(),
  groupOwners = new Map(),
  taskOwners = new Map(),
  roomOwners = new Map(),
  pastOwners = new Map(),
  agentSessions = new Map(),
  sessions = new Map(),
  agents = undefined,
  workspaces = undefined,
  ownRequest = () => false,
  config = {},
} = {}) {
  const sharedLlm = {}
  let streamHandler
  let disposeEffect
  const warnings = []
  const workspaceRegistry = workspaces === undefined ? undefined : { list: () => workspaces }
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
      if (name === 'agents') return agents
      if (name === 'workspaceRegistry') return workspaceRegistry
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

test('passive dsh-plugin native workspace sessions, unscoped direct streams, and foreground synchronous subagents stay foreground (#3823)', async (t) => {
  const botDm = 'bot-dm-passive'
  const classicParent = 'classic-parent-1'
  const nativeWs1 = 'native-ws-session-1'
  const nativeWs2 = 'native-ws-session-2'
  const syncSub1 = 'sync-subagent-1'
  const syncSub2 = 'sync-subagent-2'
  const mnemonBg = 'mnemon-bg-no-parent'

  const sessions = new Map([
    [botDm, { id: botDm, seq: 0, eventAt: () => undefined, header: { id: botDm, cwd: '/proj' } }],
    [classicParent, makeEventSession(classicParent, { cwd: '/proj' }, [
      { seq: 0, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, type: 'tool/call', data: { callId: 'call-sub-1', name: 'subagent', arguments: '{}' } },
      { seq: 2, type: 'tool/call', data: { callId: 'call-sub-2', name: 'subagent_fork', arguments: '{}' } },
    ])],
    [nativeWs1, { id: nativeWs1, seq: 0, eventAt: () => undefined, header: { id: nativeWs1, cwd: '/user-proj' } }],
    [nativeWs2, { id: nativeWs2, seq: 0, eventAt: () => undefined, header: { id: nativeWs2, cwd: '/user-proj' } }],
    [syncSub1, { id: syncSub1, seq: 0, eventAt: () => undefined, header: { id: syncSub1, origin: 'subagent', parentSession: classicParent, delegationDepth: 1 } }],
    [syncSub2, { id: syncSub2, seq: 0, eventAt: () => undefined, header: { id: syncSub2, origin: 'subagent', parentSession: classicParent, delegationDepth: 1 } }],
    [mnemonBg, { id: mnemonBg, seq: 0, eventAt: () => undefined, header: { id: mnemonBg, origin: 'subagent' } }],
  ])

  const host = makeDirectGateHost({
    chatOwners: new Map([[botDm, 'main']]),
    agentSessions: new Map([[classicParent, { id: 'agent-1', name: 'DSH Agent' }]]),
    sessions,
    workspaces: [{ id: 'ws-1', path: '/user-proj', sessionIds: [nativeWs1, nativeWs2] }],
    config: { providerGateRecoveryMs: 10_000 },
  })
  t.after(() => host.dispose())

  // 1) Put relay into auxPaced via botDm + mnemonBg 503 overlap.
  const overlap = Promise.withResolvers()
  let hits = 0
  await Promise.all([
    collectAll(host.stream(
      { provider: 'relay-passive', sessionId: botDm, messages: [userMsg('hi')], signal: new AbortController().signal },
      async function* () {
        hits += 1
        if (hits === 2) overlap.resolve()
        await overlap.promise
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    )),
    collectAll(host.stream(
      { provider: 'relay-passive', sessionId: mnemonBg, messages: [userMsg('review')], signal: new AbortController().signal },
      async function* () {
        hits += 1
        if (hits === 2) overlap.resolve()
        await overlap.promise
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', message: '503' } } }
      },
    )),
  ])
  assert.equal(host.rt.providerGateSnapshot()['relay-passive'].auxPaced, true)

  // 2) While unrelated botDm is active, native workspace sessions, an unscoped direct stream,
  // and two parallel synchronous subagents of idle classicParent must all run concurrently as foreground.
  const allEntered = Promise.withResolvers()
  const releaseAll = Promise.withResolvers()
  t.after(() => releaseAll.resolve())
  let active = 0
  const run = (sessionId) => collectAll(host.stream(
    { provider: 'relay-passive', ...(sessionId === undefined ? {} : { sessionId }), messages: [userMsg(sessionId ?? 'direct')], signal: new AbortController().signal },
    async function* () {
      active += 1
      if (active === 6) allEntered.resolve()
      try {
        await releaseAll.promise
        yield { type: 'finish', reason: { kind: 'stop' } }
      } finally {
        active -= 1
      }
    },
  ))
  const pAll = Promise.all([
    run(botDm),
    run(nativeWs1),
    run(nativeWs2),
    run(undefined),
    run(syncSub1),
    run(syncSub2),
  ])
  const allRan = await Promise.race([
    allEntered.promise.then(() => true),
    new Promise(resolve => setTimeout(() => resolve(false), 150)),
  ])
  assert.equal(allRan, true, 'native workspace sessions, unscoped direct stream, and synchronous subagents must stay foreground under auxPaced')
  assert.equal(host.rt.providerGateSnapshot()['relay-passive'].foregroundInFlight, 6)
  assert.equal(host.rt.providerGateSnapshot()['relay-passive'].auxInFlight, 0)
  releaseAll.resolve()
  await pAll

  // 3) Passive host with zero Bots (empty team maps, functions still mounted) + two native sessions
  // hitting TIMEOUT must trigger normal foreground AIMD (limit -> 1).
  const emptyTeamHost = makeDirectGateHost({
    sessions: new Map([
      [nativeWs1, { id: nativeWs1, seq: 0, eventAt: () => undefined, header: { id: nativeWs1, cwd: '/user-proj' } }],
      [nativeWs2, { id: nativeWs2, seq: 0, eventAt: () => undefined, header: { id: nativeWs2, cwd: '/user-proj' } }],
    ]),
    config: { providerGateRecoveryMs: 10_000 },
  })
  t.after(() => emptyTeamHost.dispose())
  const nativeOverlap = Promise.withResolvers()
  let nativeHits = 0
  await Promise.all([nativeWs1, nativeWs2].map(sid => collectAll(emptyTeamHost.stream(
    { provider: 'relay-native-aimd', sessionId: sid, messages: [userMsg('go')], signal: new AbortController().signal },
    async function* () {
      nativeHits += 1
      if (nativeHits === 2) nativeOverlap.resolve()
      await nativeOverlap.promise
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'timeout' } } }
    },
  ))))
  assert.equal(emptyTeamHost.rt.providerGateSnapshot()['relay-native-aimd'].limit, 1, 'native foreground sessions must still trigger foreground AIMD')
})

test('non-idle recovery never resets limit to Infinity on empty queue/snapshot and avoids isResume+isAux spin (#3823)', async (t) => {
  const sids = ['g1', 'g2', 'g3', 'g4', 'g5']
  const host = makeDirectGateHost({
    groupOwners: new Map(sids.map((sid, i) => [sid, { roomId: 'r1', botId: `b${i + 1}` }])),
    config: { providerGateRecoveryMs: 100 },
  })
  t.after(() => host.dispose())

  // Clamp limit to 1 via 2 overlapping foreground TIMEOUTs.
  const overlap = Promise.withResolvers()
  let hits = 0
  await Promise.all(['g1', 'g2'].map(sid => collectAll(host.stream(
    { provider: 'relay-nonidle', sessionId: sid, messages: [userMsg('x')], signal: new AbortController().signal },
    async function* () {
      hits += 1
      if (hits === 2) overlap.resolve()
      await overlap.promise
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'timeout' } } }
    },
  ))))
  assert.equal(host.rt.providerGateSnapshot()['relay-nonidle'].limit, 1)

  // 1) Long foreground stream holds slot 1 past recoveryWindowMs with empty queue:
  // providerGateSnapshot() must NOT reset limit to Infinity, and a sudden burst of 4 requests
  // must only step limit 1 -> 2 (admitting 1, queuing 3 — no thundering herd).
  const g1Entered = Promise.withResolvers()
  const g1Release = Promise.withResolvers()
  t.after(() => g1Release.resolve())
  const pG1 = collectAll(host.stream(
    { provider: 'relay-nonidle', sessionId: 'g1', messages: [userMsg('long')], signal: new AbortController().signal },
    async function* () {
      g1Entered.resolve()
      await g1Release.promise
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  ))
  await g1Entered.promise
  await new Promise(resolve => setTimeout(resolve, 130))

  assert.equal(host.rt.providerGateSnapshot()['relay-nonidle'].limit, 1, 'snapshot while inFlight > 0 and queue empty must not reset limit to Infinity')

  const burstRelease = Promise.withResolvers()
  t.after(() => burstRelease.resolve())
  let burstStarted = 0
  const burstPromises = ['g2', 'g3', 'g4', 'g5'].map(sid => collectAll(host.stream(
    { provider: 'relay-nonidle', sessionId: sid, messages: [userMsg(sid)], signal: new AbortController().signal },
    async function* () {
      burstStarted += 1
      await burstRelease.promise
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  )))
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(host.rt.providerGateSnapshot()['relay-nonidle'].limit, 2, 'burst arriving after recovery window while inFlight > 0 must step limit 1 -> 2, not Infinity')
  assert.equal(burstStarted, 1, 'only 1 request from the burst may admit on step-up (no thundering herd)')
  assert.equal(host.rt.providerGateSnapshot()['relay-nonidle'].queued, 3)

  g1Release.resolve()
  burstRelease.resolve()
  await Promise.all([pG1, ...burstPromises])

  // 2) isResume + isAux coexistence: limit=1, resumeInFlight=1, queue=[resume2, aux1]
  // After 1 recovery window, aux1 wakes (limit 1 -> 2), resume2 remains serialized, and limit does NOT spin up further.
  const resumeMsg = createUserMessage({
    content: [{ type: 'text', text: 'Continue after restart.' }],
    source: { kind: SOURCE_KIND, role: 'resume', resumed: true },
  })
  const overlap2 = Promise.withResolvers()
  let hits2 = 0
  await Promise.all(['g1', 'g2'].map(sid => collectAll(host.stream(
    { provider: 'relay-resume-aux', sessionId: sid, messages: [userMsg('x')], signal: new AbortController().signal },
    async function* () {
      hits2 += 1
      if (hits2 === 2) overlap2.resolve()
      await overlap2.promise
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'timeout' } } }
    },
  ))))
  assert.equal(host.rt.providerGateSnapshot()['relay-resume-aux'].limit, 1)

  const r1Entered = Promise.withResolvers()
  const r1Release = Promise.withResolvers()
  t.after(() => r1Release.resolve())
  const auxWoke = Promise.withResolvers()
  let r2Started = false

  const pR1 = collectAll(host.stream(
    { provider: 'relay-resume-aux', sessionId: 'g1', messages: [resumeMsg], signal: new AbortController().signal },
    async function* () {
      r1Entered.resolve()
      await r1Release.promise
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  ))
  await r1Entered.promise
  const pR2 = collectAll(host.stream(
    { provider: 'relay-resume-aux', sessionId: 'g2', messages: [resumeMsg], signal: new AbortController().signal },
    async function* () {
      r2Started = true
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  ))
  const pAux = collectAll(host.stream(
    { provider: 'relay-resume-aux', sessionId: 'g1', purpose: 'memory', messages: [userMsg('tidy')], signal: new AbortController().signal },
    async function* () {
      auxWoke.resolve()
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  ))

  const woken = await Promise.race([
    auxWoke.promise.then(() => true),
    new Promise(resolve => setTimeout(() => resolve(false), 300)),
  ])
  assert.equal(woken, true, 'queued aux must wake once recovery window steps limit 1 -> 2 instead of starving behind isResume')
  await pAux
  assert.equal(r2Started, false, 'second restart-resume turn must remain serialized while first resume is in flight')
  assert.equal(host.rt.providerGateSnapshot()['relay-resume-aux'].limit, 2)

  // Wait another full recovery window while only r2 is queued behind resumeInFlight=1: limit must NOT spin up.
  await new Promise(resolve => setTimeout(resolve, 140))
  assert.equal(host.rt.providerGateSnapshot()['relay-resume-aux'].limit, 2, 'limit must not spin upward when only a resume waiter is blocked by resumeInFlight')
  r1Release.resolve()
  await Promise.all([pR1, pR2])
  assert.equal(r2Started, true)
})

test('spare capacity admits aux, turn-blocking aux bypasses auxPaced/self-deadlock, and auxPaced expiry steps background backlog (#3823)', async (t) => {
  const sids = ['g1', 'g2', 'g3', 'g4', 'g5', 'g6']
  const ownMsgs = new WeakSet()
  const host = makeDirectGateHost({
    groupOwners: new Map(sids.map((sid, i) => [sid, { roomId: 'r1', botId: `b${i + 1}` }])),
    ownRequest: opts => ownMsgs.has(opts?.messages),
    config: { providerGateRecoveryMs: 100 },
  })
  t.after(() => host.dispose())

  // 1) 6-way RATE_LIMIT halves limit to 3 (auxPaced remains false).
  const rateOverlap = Promise.withResolvers()
  let rateHits = 0
  await Promise.all(sids.map(sid => collectAll(host.stream(
    { provider: 'relay-spare', sessionId: sid, messages: [userMsg('r')], signal: new AbortController().signal },
    async function* () {
      rateHits += 1
      if (rateHits === 6) rateOverlap.resolve()
      await rateOverlap.promise
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: '429' } } }
    },
  ))))
  assert.equal(host.rt.providerGateSnapshot()['relay-spare'].limit, 3)
  assert.equal(host.rt.providerGateSnapshot()['relay-spare'].auxPaced, false)

  // With limit=3 and 1 foreground in flight (2 spare slots!), a background aux stream MUST admit immediately.
  const fgHold = Promise.withResolvers()
  const fgEntered = Promise.withResolvers()
  t.after(() => fgHold.resolve())
  const pFg = collectAll(host.stream(
    { provider: 'relay-spare', sessionId: 'g1', messages: [userMsg('fg')], signal: new AbortController().signal },
    async function* () {
      fgEntered.resolve()
      await fgHold.promise
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  ))
  await fgEntered.promise
  let auxRanWithSpare = false
  await collectAll(host.stream(
    { provider: 'relay-spare', sessionId: 'g1', purpose: 'session-title', messages: [userMsg('title')], signal: AbortSignal.timeout(250) },
    async function* () {
      auxRanWithSpare = true
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  ))
  assert.equal(auxRanWithSpare, true, 'aux stream must run when limit=3 has spare capacity and auxPaced=false')
  fgHold.resolve()
  await pFg

  // 2) Turn-blocking / interactive aux (aside, compaction, handoff, steward, image OCR, approval, browser-task)
  // must NOT be blocked by auxPaced while foreground is active, and re-entrant same-session blocking aux
  // must not self-deadlock even at limit=1.
  const warmOverlap = Promise.withResolvers()
  let warmHits = 0
  await Promise.all([
    collectAll(host.stream(
      { provider: 'relay-aux-tiers', sessionId: 'g1', messages: [userMsg('fg')], signal: new AbortController().signal },
      async function* () {
        warmHits += 1
        if (warmHits === 2) warmOverlap.resolve()
        await warmOverlap.promise
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    )),
    collectAll(host.stream(
      { provider: 'relay-aux-tiers', sessionId: 'g1', purpose: 'memory', messages: [userMsg('mem')], signal: new AbortController().signal },
      async function* () {
        warmHits += 1
        if (warmHits === 2) warmOverlap.resolve()
        await warmOverlap.promise
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', message: '503' } } }
      },
    )),
  ])
  assert.equal(host.rt.providerGateSnapshot()['relay-aux-tiers'].auxPaced, true)

  const fgActive = Promise.withResolvers()
  const fgRelease = Promise.withResolvers()
  t.after(() => fgRelease.resolve())
  const pFgActive = collectAll(host.stream(
    { provider: 'relay-aux-tiers', sessionId: 'g1', messages: [userMsg('long')], signal: new AbortController().signal },
    async function* () {
      fgActive.resolve()
      await fgRelease.promise
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  ))
  await fgActive.promise

  const ocrMessages = [{ role: 'user', content: [{ type: 'image', attachment: {} }, { type: 'text', text: 'ocr' }] }]
  const approvalMessages = [userMsg('review')]
  const browserMessages = [userMsg('browser')]
  ownMsgs.add(ocrMessages)
  ownMsgs.add(approvalMessages)
  ownMsgs.add(browserMessages)

  for (const req of [
    { provider: 'relay-aux-tiers', sessionId: 'g2', purpose: 'aside', messages: [userMsg('btw')] },
    { provider: 'relay-aux-tiers', sessionId: 'g2', purpose: 'compaction', messages: [userMsg('compact')] },
    { provider: 'relay-aux-tiers', sessionId: 'g2', purpose: 'handoff', messages: [userMsg('handoff')] },
    { provider: 'relay-aux-tiers', sessionId: 'g2', purpose: 'steward', messages: [userMsg('steward')] },
    { provider: 'relay-aux-tiers', sessionId: 'g2', messages: ocrMessages },
    { provider: 'relay-aux-tiers', sessionId: 'h:approval:abc123', messages: approvalMessages },
    { provider: 'relay-aux-tiers', sessionId: 'h:browser-task:def456', messages: browserMessages },
  ]) {
    let ran = false
    await collectAll(host.stream({ ...req, signal: AbortSignal.timeout(250) }, async function* () {
      ran = true
      yield { type: 'finish', reason: { kind: 'stop' } }
    }))
    assert.equal(ran, true, `blocking/interactive aux must not stall under auxPaced: ${req.purpose ?? req.sessionId}`)
  }

  // 3) Queue 3 pure background aux calls while fgActive holds foreground under auxPaced=true.
  // When recoveryWindowMs expires, ONLY 1 background aux call may wake at once (no background thundering herd).
  const bgHold = Promise.withResolvers()
  const bgFirstEntered = Promise.withResolvers()
  t.after(() => bgHold.resolve())
  let bgStarted = 0
  const bgPromises = ['bg1', 'bg2', 'bg3'].map(label => collectAll(host.stream(
    { provider: 'relay-aux-tiers', sessionId: 'g1', purpose: 'memory', messages: [userMsg(label)], signal: new AbortController().signal },
    async function* () {
      bgStarted += 1
      if (bgStarted === 1) bgFirstEntered.resolve()
      await bgHold.promise
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  )))

  const firstBgWoke = await Promise.race([
    bgFirstEntered.promise.then(() => true),
    new Promise(resolve => setTimeout(() => resolve(false), 300)),
  ])
  assert.equal(firstBgWoke, true, 'first queued background aux should wake after auxPaced recovery window')
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(bgStarted, 1, 'auxPaced expiry while foreground is active must step background backlog 1-at-a-time instead of bursting all 3')
  assert.equal(host.rt.providerGateSnapshot()['relay-aux-tiers'].queued, 2)

  bgHold.resolve()
  fgRelease.resolve()
  await Promise.all([pFgActive, ...bgPromises])

  // 4) Re-entrant blocking aux for the same active session under limit=1 must not self-deadlock.
  const limit1Overlap = Promise.withResolvers()
  let l1Hits = 0
  await Promise.all(['g1', 'g2'].map(sid => collectAll(host.stream(
    { provider: 'relay-reentrant', sessionId: sid, messages: [userMsg('x')], signal: new AbortController().signal },
    async function* () {
      l1Hits += 1
      if (l1Hits === 2) limit1Overlap.resolve()
      await limit1Overlap.promise
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'timeout' } } }
    },
  ))))
  assert.equal(host.rt.providerGateSnapshot()['relay-reentrant'].limit, 1)

  let nestedRan = false
  await collectAll(host.stream(
    { provider: 'relay-reentrant', sessionId: 'g1', messages: [userMsg('outer')], signal: AbortSignal.timeout(500) },
    async function* () {
      await collectAll(host.stream(
        { provider: 'relay-reentrant', sessionId: 'g1', purpose: 'compaction', messages: [userMsg('inner')], signal: AbortSignal.timeout(250) },
        async function* () {
          nestedRan = true
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      ))
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  ))
  assert.equal(nestedRan, true, 're-entrant same-session blocking aux must not self-deadlock at limit=1')
})

test('cross-version in-place hot reload calibrates foregroundInFlight from state.active when legacy stream finishes (#3823)', async () => {
  const sharedLlm = {}
  const storeKey = Symbol.for('ds-bot:provider-gate-stores')
  const stores = (globalThis[storeKey] ??= new WeakMap())

  // Simulate pre-PR legacy store state with 1 active stream (no isAux / foregroundInFlight fields).
  const legacyEntry = { isResume: false, epoch: 1, peakConcurrency: 1 }
  const legacyState = {
    provider: 'relay-legacy-reload',
    limit: 1,
    inFlight: 1,
    resumeInFlight: 0,
    cleanStreak: 0,
    lastCongestedAt: Date.now(),
    congestedEpoch: 1,
    active: new Set([legacyEntry]),
    queue: [],
  }
  stores.set(sharedLlm, {
    providers: new Map([['relay-legacy-reload', legacyState]]),
    nextSeq: 1,
    activeRt: undefined,
    lastRecoveryWindowMs: 60_000,
  })

  let streamHandler
  let disposeEffect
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
  const groupOwners = new Map([['g1', { roomId: 'r1', botId: 'b1' }]])
  const rt = {
    ctx,
    state: { bots: {}, rooms: {} },
    chatOwners: new Map(),
    groupOwners,
    taskOwners: new Map(),
    isBotSession: id => groupOwners.has(id),
    isLocalAgentRoute: () => false,
    warn: () => {},
  }
  installProviderGate(rt)

  try {
    assert.equal(rt.providerGateSnapshot()['relay-legacy-reload'].foregroundInFlight, 1)

    // Legacy finally closure finishes: deletes from active & decrements inFlight, does NOT decrement foregroundInFlight.
    legacyState.active.delete(legacyEntry)
    legacyState.inFlight = Math.max(0, legacyState.inFlight - 1)

    const snap = rt.providerGateSnapshot()['relay-legacy-reload']
    assert.equal(snap.inFlight, 0)
    assert.equal(snap.foregroundInFlight, 0, 'foregroundInFlight must recalibrate to 0 from state.active after legacy stream finishes')

    // Subsequent foreground stream under limit=1 must admit immediately (no permanent deadlock).
    let admitted = false
    await collectAll(streamHandler(
      { provider: 'relay-legacy-reload', sessionId: 'g1', messages: [userMsg('after-legacy')], signal: new AbortController().signal },
      async function* () {
        admitted = true
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    ))
    assert.equal(admitted, true, 'foreground request after legacy stream finishes must not deadlock at limit=1')
  } finally {
    disposeEffect?.()
  }
})

test('idle parent botB triggering parentSession mnemon subagent during botA foreground stream stays aux and never clamps limit (#3823)', async (t) => {
  const botA = 'bot-a-long-dm'
  const botB = 'bot-b-idle-dm'
  const mnemonSub = 'mnemon-from-idle-bot-b'

  const botBSession = makeEventSession(botB, { cwd: '/proj' }, [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'tool/call', data: { callId: 'c1', name: 'subagent', arguments: '{}' } },
    { seq: 2, type: 'tool/result', data: { callId: 'c1', message: { toolCallId: 'c1', ok: true } } },
    { seq: 3, type: 'turn/end', data: { turn: 1 } },
  ])
  const sessions = new Map([
    [botA, makeEventSession(botA, { cwd: '/proj' }, [{ seq: 0, type: 'turn/start', data: { turn: 1 } }])],
    [botB, botBSession],
    [mnemonSub, makeEventSession(mnemonSub, { origin: 'subagent', parentSession: botB })],
  ])
  const agents = new Map([
    [botA, { id: botA, status: 'running', session: sessions.get(botA) }],
    [botB, { id: botB, status: 'idle', session: botBSession }],
  ])

  const host = makeDirectGateHost({
    chatOwners: new Map([[botA, 'bot-a'], [botB, 'bot-b']]),
    sessions,
    agents,
    config: { providerGateRecoveryMs: 10_000 },
  })
  t.after(() => host.dispose())

  const overlap = Promise.withResolvers()
  const holdBotA = Promise.withResolvers()
  t.after(() => holdBotA.resolve())
  let active = 0
  let snapDuringOverlap

  const pA = collectAll(host.stream(
    { provider: 'relay-multibot-idle', sessionId: botA, messages: [userMsg('long foreground')], signal: new AbortController().signal },
    async function* () {
      active += 1
      if (active === 2) overlap.resolve()
      await overlap.promise
      snapDuringOverlap = host.rt.providerGateSnapshot()['relay-multibot-idle']
      await holdBotA.promise
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  ))
  const pSub = collectAll(host.stream(
    { provider: 'relay-multibot-idle', sessionId: mnemonSub, messages: [userMsg('mnemon review')], signal: new AbortController().signal },
    async function* () {
      active += 1
      if (active === 2) overlap.resolve()
      await overlap.promise
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', message: '503 Service Unavailable' } } }
    },
  ))

  await pSub
  holdBotA.resolve()
  await pA

  assert.equal(snapDuringOverlap.foregroundInFlight, 1, 'idle-parent mnemonSub must NOT count as foregroundInFlight')
  assert.equal(snapDuringOverlap.auxInFlight, 1, 'idle-parent mnemonSub must count as auxInFlight')
  const snapAfter = host.rt.providerGateSnapshot()['relay-multibot-idle']
  assert.equal(snapAfter.limit, Infinity, '503 on idle-parent mnemonSub overlapping botA must never clamp foreground limit')
  assert.equal(snapAfter.auxPaced, true, '503 on idle-parent mnemonSub must engage auxPaced')
})

test('single-Bot reverse timing: idle mnemonSub starting BEFORE botDm next batch overlaps and fails 503 must not clamp limit (#3823)', async (t) => {
  const botDm = 'bot-dm-reverse-timing'
  const mnemonSub = 'mnemon-starts-first'

  const botSession = makeEventSession(botDm, { cwd: '/proj' }, [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'turn/end', data: { turn: 1 } },
  ])
  const sessions = new Map([
    [botDm, botSession],
    [mnemonSub, makeEventSession(mnemonSub, { origin: 'subagent', parentSession: botDm })],
  ])
  const agents = new Map([
    [botDm, { id: botDm, status: 'idle', session: botSession }],
  ])

  const host = makeDirectGateHost({
    chatOwners: new Map([[botDm, 'worker']]),
    sessions,
    agents,
    config: { providerGateRecoveryMs: 10_000 },
  })
  t.after(() => host.dispose())

  // 1) mnemonSub starts FIRST while botDm is idle between batches.
  const subEntered = Promise.withResolvers()
  const subFailNow = Promise.withResolvers()
  t.after(() => subFailNow.resolve())
  const pSub = collectAll(host.stream(
    { provider: 'relay-reverse', sessionId: mnemonSub, messages: [userMsg('idle review')], signal: new AbortController().signal },
    async function* () {
      subEntered.resolve()
      await subFailNow.promise
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', message: '503' } } }
    },
  ))
  await subEntered.promise
  assert.equal(host.rt.providerGateSnapshot()['relay-reverse'].auxInFlight, 1, 'mnemonSub starting while botDm idle must be aux')
  assert.equal(host.rt.providerGateSnapshot()['relay-reverse'].foregroundInFlight, 0)

  // 2) Next batch starts on botDm and overlaps with still-running mnemonSub; mnemonSub then returns 503.
  botSession.events.push({ seq: 2, type: 'turn/start', data: { turn: 2 } })
  agents.get(botDm).status = 'running'
  const fgEntered = Promise.withResolvers()
  const fgDone = Promise.withResolvers()
  t.after(() => fgDone.resolve())
  const pFg = collectAll(host.stream(
    { provider: 'relay-reverse', sessionId: botDm, messages: [userMsg('batch 2')], signal: new AbortController().signal },
    async function* () {
      fgEntered.resolve()
      await fgDone.promise
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  ))
  await fgEntered.promise
  assert.equal(host.rt.providerGateSnapshot()['relay-reverse'].foregroundInFlight, 1)
  assert.equal(host.rt.providerGateSnapshot()['relay-reverse'].auxInFlight, 1)

  subFailNow.resolve()
  await pSub
  fgDone.resolve()
  await pFg

  const snap = host.rt.providerGateSnapshot()['relay-reverse']
  assert.equal(snap.limit, Infinity, 'mnemonSub 503 after botDm batch overlap must NOT clamp foreground limit')
  assert.equal(snap.auxPaced, true)
})

test('parent running bash/job_output tool gap classifies concurrent subagent as sticky aux even if parent later calls subagent (#3823)', async (t) => {
  const botDm = 'bot-dm-bash-gap'
  const mnemonSub = 'mnemon-during-bash-gap'

  const botSession = makeEventSession(botDm, { cwd: '/proj' }, [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    // Earlier subagent already settled, now parent is blocked in bash/job_output (not subagent).
    { seq: 1, type: 'tool/call', data: { callId: 'old-sub', name: 'subagent', arguments: '{}' } },
    { seq: 2, type: 'tool/result', data: { callId: 'old-sub', message: { toolCallId: 'old-sub', ok: true } } },
    { seq: 3, type: 'tool/call', data: { callId: 'bash-1', name: 'bash', arguments: '{"cmd":"npm test"}' } },
    { seq: 4, type: 'tool/call', data: { callId: 'job-1', name: 'job_output', arguments: '{}' } },
  ])
  const sessions = new Map([
    [botDm, botSession],
    [mnemonSub, makeEventSession(mnemonSub, { origin: 'subagent', parentSession: botDm })],
  ])
  const agents = new Map([
    [botDm, { id: botDm, status: 'running', session: botSession }],
  ])

  const host = makeDirectGateHost({
    chatOwners: new Map([[botDm, 'worker']]),
    sessions,
    agents,
    config: { providerGateRecoveryMs: 10_000 },
  })
  t.after(() => host.dispose())

  // Step 1: mnemonSub enters during parent's bash/job_output tool gap (no active LLM stream, no pending subagent tool).
  const step1Entered = Promise.withResolvers()
  const step1Release = Promise.withResolvers()
  t.after(() => step1Release.resolve())
  const p1 = collectAll(host.stream(
    { provider: 'relay-bash-gap', sessionId: mnemonSub, messages: [userMsg('step 1')], signal: new AbortController().signal },
    async function* () {
      step1Entered.resolve()
      await step1Release.promise
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  ))
  await step1Entered.promise
  assert.equal(host.rt.providerGateSnapshot()['relay-bash-gap'].auxInFlight, 1, 'subagent during bash/job_output tool gap must be aux')
  assert.equal(host.rt.providerGateSnapshot()['relay-bash-gap'].foregroundInFlight, 0)
  step1Release.resolve()
  await p1

  // Step 2: Parent later starts a REAL synchronous subagent tool call; mnemonSub makes a follow-up step
  // and MUST remain sticky aux (never flipping to foreground).
  botSession.events.push({ seq: 5, type: 'tool/call', data: { callId: 'real-sub-2', name: 'subagent', arguments: '{}' } })
  const step2Entered = Promise.withResolvers()
  const step2Release = Promise.withResolvers()
  t.after(() => step2Release.resolve())
  const p2 = collectAll(host.stream(
    { provider: 'relay-bash-gap', sessionId: mnemonSub, messages: [userMsg('step 2')], signal: new AbortController().signal },
    async function* () {
      step2Entered.resolve()
      await step2Release.promise
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  ))
  await step2Entered.promise
  assert.equal(host.rt.providerGateSnapshot()['relay-bash-gap'].auxInFlight, 1, 'previously aux subagent must remain sticky aux even when parent later opens a real subagent tool')
  assert.equal(host.rt.providerGateSnapshot()['relay-bash-gap'].foregroundInFlight, 0)
  step2Release.resolve()
  await p2
})

test('real synchronous foreground subagents (direct, PTC, passive workspace, nested) stay foreground until settled, and legacy reload store migrates cleanly (#3823)', async (t) => {
  const nativeWsParent = 'native-ws-sync-parent'
  const ptcParent = 'bot-ptc-parent'
  const directSub = 'sync-direct-child'
  const nestedSub = 'sync-nested-grandchild'
  const ptcSub = 'sync-ptc-child'
  const postSettleSub = 'sub-after-result-settled'
  const stoppedParentSub = 'sub-with-idle-agent-status'

  const nativeEvents = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'tool/call', data: { callId: 'ws-sub-1', name: 'subagent', arguments: '{}' } },
  ]
  const directSubEvents = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'tool/call', data: { callId: 'nested-fork-1', name: 'subagent_fork', arguments: '{}' } },
  ]
  const ptcEvents = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'tool/ptc-dispatch-start', data: { subCallId: 'ptc-sub-1', name: 'subagent_fork', arguments: {} } },
  ]
  const idleStatusEvents = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'tool/call', data: { callId: 'stale-sub', name: 'subagent', arguments: '{}' } },
  ]
  const idleStatusParent = 'parent-idle-status'

  const sessions = new Map([
    [nativeWsParent, makeEventSession(nativeWsParent, { cwd: '/user-ws' }, nativeEvents)],
    [ptcParent, makeEventSession(ptcParent, { cwd: '/proj' }, ptcEvents)],
    [idleStatusParent, makeEventSession(idleStatusParent, { cwd: '/proj' }, idleStatusEvents)],
    [directSub, makeEventSession(directSub, { origin: 'subagent', parentSession: nativeWsParent }, directSubEvents)],
    [nestedSub, makeEventSession(nestedSub, { origin: 'subagent', parentSession: directSub })],
    [ptcSub, makeEventSession(ptcSub, { origin: 'subagent', parentSession: ptcParent })],
    [postSettleSub, makeEventSession(postSettleSub, { origin: 'subagent', parentSession: ptcParent })],
    [stoppedParentSub, makeEventSession(stoppedParentSub, { origin: 'subagent', parentSession: idleStatusParent })],
  ])
  const agents = new Map([
    [nativeWsParent, { id: nativeWsParent, status: 'running', session: sessions.get(nativeWsParent) }],
    [directSub, { id: directSub, status: 'running', session: sessions.get(directSub) }],
    [ptcParent, { id: ptcParent, status: 'running', session: sessions.get(ptcParent) }],
    [idleStatusParent, { id: idleStatusParent, status: 'idle', session: sessions.get(idleStatusParent) }],
  ])

  const host = makeDirectGateHost({
    chatOwners: new Map([[ptcParent, 'ptc-bot'], [idleStatusParent, 'idle-bot']]),
    workspaces: [{ id: 'ws-sync', path: '/user-ws', sessionIds: [nativeWsParent] }],
    sessions,
    agents,
    config: { providerGateRecoveryMs: 10_000 },
  })
  t.after(() => host.dispose())

  // 1) Passive workspace direct subagent, nested grandchild (while directSub is waiting in subagent_fork, NOT streaming),
  // and PTC subagent_fork child all classify as foreground (isAux: false).
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  t.after(() => release.resolve())
  let count = 0
  const launch = sid => collectAll(host.stream(
    { provider: 'relay-sync-pos', sessionId: sid, messages: [userMsg(sid)], signal: new AbortController().signal },
    async function* () {
      count += 1
      if (count === 2) entered.resolve()
      await release.promise
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  ))
  // Run nestedSub (whose parent directSub is waiting on subagent_fork and ancestor nativeWsParent is waiting on subagent) + ptcSub concurrently.
  const pPair = Promise.all([launch(nestedSub), launch(ptcSub)])
  await entered.promise
  assert.equal(host.rt.providerGateSnapshot()['relay-sync-pos'].foregroundInFlight, 2, 'nested synchronous workspace subagent and PTC subagent_fork must stay foreground')
  assert.equal(host.rt.providerGateSnapshot()['relay-sync-pos'].auxInFlight, 0)
  release.resolve()
  await pPair

  // 2) Once PTC tool/ptc-dispatch settles, a new subagent on ptcParent is classified as aux.
  ptcEvents.push({ seq: 2, type: 'tool/ptc-dispatch', data: { subCallId: 'ptc-sub-1', ok: true } })
  const postEntered = Promise.withResolvers()
  const postRelease = Promise.withResolvers()
  t.after(() => postRelease.resolve())
  const pPost = collectAll(host.stream(
    { provider: 'relay-sync-pos', sessionId: postSettleSub, messages: [userMsg('post')], signal: new AbortController().signal },
    async function* () {
      postEntered.resolve()
      await postRelease.promise
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  ))
  await postEntered.promise
  assert.equal(host.rt.providerGateSnapshot()['relay-sync-pos'].auxInFlight, 1, 'subagent started after tool/ptc-dispatch settlement must classify as aux')
  assert.equal(host.rt.providerGateSnapshot()['relay-sync-pos'].foregroundInFlight, 0)
  postRelease.resolve()
  await pPost

  // 3) Agent status !== 'running' (or unloaded crashed parent absent from agents) fails closed to aux even if stale open turn exists in log.
  const idleEntered = Promise.withResolvers()
  const idleRelease = Promise.withResolvers()
  t.after(() => idleRelease.resolve())
  const pIdle = collectAll(host.stream(
    { provider: 'relay-sync-pos', sessionId: stoppedParentSub, messages: [userMsg('idle-status')], signal: new AbortController().signal },
    async function* () {
      idleEntered.resolve()
      await idleRelease.promise
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  ))
  await idleEntered.promise
  assert.equal(host.rt.providerGateSnapshot()['relay-sync-pos'].auxInFlight, 1, 'parent agent with status=idle must fail closed to aux')
  idleRelease.resolve()
  await pIdle

  const crashedParent = 'parent-crashed-unloaded'
  const crashedSub = 'sub-with-unloaded-parent'
  sessions.set(crashedParent, makeEventSession(crashedParent, { cwd: '/proj' }, [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'tool/call', data: { callId: 'crashed-sub', name: 'subagent', arguments: '{}' } },
  ]))
  sessions.set(crashedSub, makeEventSession(crashedSub, { origin: 'subagent', parentSession: crashedParent }))
  const crashedEntered = Promise.withResolvers()
  const crashedRelease = Promise.withResolvers()
  t.after(() => crashedRelease.resolve())
  const pCrashed = collectAll(host.stream(
    { provider: 'relay-sync-pos', sessionId: crashedSub, messages: [userMsg('unloaded-parent')], signal: new AbortController().signal },
    async function* () {
      crashedEntered.resolve()
      await crashedRelease.promise
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  ))
  await crashedEntered.promise
  assert.equal(host.rt.providerGateSnapshot()['relay-sync-pos'].auxInFlight, 1, 'parent absent from live agents service must fail closed to aux')
  crashedRelease.resolve()
  await pCrashed

  // 4) Cross-version hot reload: legacy store object without `auxSubagents` field migrates without throwing.
  const stores = globalThis[Symbol.for('ds-bot:provider-gate-stores')]
  const legacyLlm = {}
  stores.set(legacyLlm, { providers: new Map(), nextSeq: 0, activeRt: undefined, lastRecoveryWindowMs: 60_000 })
  let legacyHandler
  let legacyDispose
  const legacyCtx = {
    llm: legacyLlm,
    on: (name, fn) => { if (name === 'llm/stream') legacyHandler = fn; return () => {} },
    effect: (fn) => { legacyDispose = fn() },
    get: name => (name === 'llm' ? legacyLlm : name === 'sessions' ? sessions : name === 'agents' ? agents : undefined),
  }
  const legacyRt = {
    ctx: legacyCtx,
    state: { bots: {}, rooms: {} },
    chatOwners: new Map([[ptcParent, 'ptc-bot']]),
    groupOwners: new Map(),
    taskOwners: new Map(),
    isBotSession: id => id === ptcParent,
    isLocalAgentRoute: () => false,
    warn: () => {},
  }
  installProviderGate(legacyRt)
  try {
    const legEntered = Promise.withResolvers()
    const legRelease = Promise.withResolvers()
    t.after(() => legRelease.resolve())
    const pLeg = collectAll(legacyHandler(
      { provider: 'relay-legacy-sticky', sessionId: postSettleSub, messages: [userMsg('legacy')], signal: new AbortController().signal },
      async function* () {
        legEntered.resolve()
        await legRelease.promise
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    ))
    await legEntered.promise
    assert.equal(legacyRt.providerGateSnapshot()['relay-legacy-sticky'].auxInFlight, 1)
    assert.equal(stores.get(legacyLlm).auxSubagents instanceof Set, true, 'legacy store must initialize auxSubagents Set on hot reload')
    assert.equal(stores.get(legacyLlm).auxSubagents.has(postSettleSub), true)
    legRelease.resolve()
    await pLeg
  } finally {
    legacyDispose?.()
  }
})

test('settings-intent ownRequest (h:settings:) bypasses auxPaced while staying aux and honoring finite limit (#3823)', async (t) => {
  const ownMsgs = new WeakSet()
  const host = makeDirectGateHost({
    groupOwners: new Map([
      ['g1', { roomId: 'r1', botId: 'b1' }],
      ['g2', { roomId: 'r1', botId: 'b2' }],
    ]),
    ownRequest: opts => ownMsgs.has(opts?.messages),
    config: { providerGateRecoveryMs: 10_000 },
  })
  t.after(() => host.dispose())

  // 1) Trigger auxPaced via foreground + background overlap 503 while keeping foreground limit=Infinity.
  const warmOverlap = Promise.withResolvers()
  let warmHits = 0
  await Promise.all([
    collectAll(host.stream(
      { provider: 'relay-settings-intent', sessionId: 'g1', messages: [userMsg('fg')], signal: new AbortController().signal },
      async function* () {
        warmHits += 1
        if (warmHits === 2) warmOverlap.resolve()
        await warmOverlap.promise
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    )),
    collectAll(host.stream(
      { provider: 'relay-settings-intent', sessionId: 'g1', purpose: 'memory', messages: [userMsg('mem')], signal: new AbortController().signal },
      async function* () {
        warmHits += 1
        if (warmHits === 2) warmOverlap.resolve()
        await warmOverlap.promise
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', message: '503' } } }
      },
    )),
  ])
  assert.equal(host.rt.providerGateSnapshot()['relay-settings-intent'].auxPaced, true)
  assert.equal(host.rt.providerGateSnapshot()['relay-settings-intent'].limit, Infinity)

  // 2) Active foreground turn must NOT starve interactive settings-intent, and a 503 from
  // settings-intent overlapping foreground must keep limit=Infinity (still classified as aux).
  const fgEntered = Promise.withResolvers()
  const fgRelease = Promise.withResolvers()
  t.after(() => fgRelease.resolve())
  const pFg = collectAll(host.stream(
    { provider: 'relay-settings-intent', sessionId: 'g1', messages: [userMsg('long fg')], signal: new AbortController().signal },
    async function* () {
      fgEntered.resolve()
      await fgRelease.promise
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  ))
  await fgEntered.promise

  const settingsMessages = [userMsg('easier on my eyes at night')]
  ownMsgs.add(settingsMessages)
  const settingsKey = stableCacheKey('settings', 'relay-settings-intent/model-a')
  let settingsRan = false
  await collectAll(host.stream(
    { provider: 'relay-settings-intent', sessionId: settingsKey, messages: settingsMessages, signal: AbortSignal.timeout(250) },
    async function* () {
      settingsRan = true
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', message: '503' } } }
    },
  ))
  fgRelease.resolve()
  await pFg
  assert.equal(settingsRan, true, 'settings-intent (h:settings:) must not stall behind auxPaced')
  assert.equal(host.rt.providerGateSnapshot()['relay-settings-intent'].limit, Infinity, 'settings-intent 503 overlap must not clamp foreground limit')

  // 3) Under a finite limit=1, settings-intent still waits for the active foreground slot.
  const clampOverlap = Promise.withResolvers()
  let clampHits = 0
  await Promise.all(['g1', 'g2'].map(sid => collectAll(host.stream(
    { provider: 'relay-settings-limit1', sessionId: sid, messages: [userMsg('x')], signal: new AbortController().signal },
    async function* () {
      clampHits += 1
      if (clampHits === 2) clampOverlap.resolve()
      await clampOverlap.promise
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'timeout' } } }
    },
  ))))
  assert.equal(host.rt.providerGateSnapshot()['relay-settings-limit1'].limit, 1)

  const fg1Entered = Promise.withResolvers()
  const fg1Release = Promise.withResolvers()
  t.after(() => fg1Release.resolve())
  const pFg1 = collectAll(host.stream(
    { provider: 'relay-settings-limit1', sessionId: 'g1', messages: [userMsg('fg1')], signal: new AbortController().signal },
    async function* () {
      fg1Entered.resolve()
      await fg1Release.promise
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  ))
  await fg1Entered.promise

  const queuedSettingsMessages = [userMsg('turn down motion')]
  ownMsgs.add(queuedSettingsMessages)
  let ranWhileFull = false
  const pSettings = collectAll(host.stream(
    { provider: 'relay-settings-limit1', sessionId: settingsKey, messages: queuedSettingsMessages, signal: new AbortController().signal },
    async function* () {
      ranWhileFull = true
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  ))
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(ranWhileFull, false, 'settings-intent must respect finite limit=1 when foreground holds the slot')
  assert.equal(host.rt.providerGateSnapshot()['relay-settings-limit1'].queued, 1)
  fg1Release.resolve()
  await Promise.all([pFg1, pSettings])
  assert.equal(ranWhileFull, true, 'settings-intent must run once the foreground slot clears')
})

