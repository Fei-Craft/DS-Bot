import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { format } from 'node:util'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { installAutoReviewNormalizer } from '../src/host/auto-review-json.js'
import { stableCacheKey } from '../src/host/cache-key.js'
import { install as installChatgpt } from '../src/host/chatgpt.js'
import { install as installParts } from '../src/host/parts.js'
import { install, isProviderGateRewritten } from '../src/host/provider-gate.js'
import { install as installSecrets } from '../src/host/secrets.js'
import { install as installTelemetry } from '../src/host/telemetry.js'
import { install as installUsage } from '../src/host/usage.js'
import { fakePiAiImageRequestTarget } from './fake-ctx.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const signal = () => new AbortController().signal

// Minimal host double for the gate listener itself: no session log / models / llm
// retry runtime is involved, so this exercises acquire/drain/idle-lease directly.
function createGate({ config = {}, chatOwners = new Map() } = {}) {
  const warnings = []
  let handler
  const ctx = {
    on(name, listener) {
      if (name === 'llm/stream') handler = listener
      return () => {}
    },
    effect: () => {},
    get: () => undefined,
  }
  const rt = {
    ctx,
    config: { providerGateRecoveryMs: 60_000, ...config },
    chatOwners,
    groupOwners: new Map(),
    taskOwners: new Map(),
    isLocalAgentRoute: () => false,
    warn: (...args) => warnings.push(format(...args)),
  }
  install(rt)
  return {
    rt,
    warnings,
    stream: (options, next) => {
      const req = { provider: 'relay', sessionId: 's', signal: signal(), ...options }
      return handler(req, () => next(req))
    },
  }
}

const collect = async (iterator) => {
  const chunks = []
  for await (const chunk of iterator) chunks.push(chunk)
  return chunks
}

const stopStream = (text = 'ok') => (async function* () {
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'finish', reason: { kind: 'stop' } }
})()

// Two overlapping streams fail with TIMEOUT, the concrete congestion path that tightens
// the provider window to 1 (the state from #4827).
async function tightenToLimitOne(stream) {
  const both = Promise.withResolvers()
  let seen = 0
  const timedOut = () => (async function* () {
    seen += 1
    if (seen === 2) both.resolve()
    await both.promise
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'overload' } } }
  })()
  await Promise.all([
    collect(stream({ sessionId: 'congest-1' }, timedOut)),
    collect(stream({ sessionId: 'congest-2' }, timedOut)),
  ])
  await both.promise
}

test('a hung stream is reclaimed after the idle lease: WARN, slot release, queued healthy probe succeeds, no double-release', async () => {
  const { rt, warnings, stream } = createGate({ config: { providerGateIdleTimeoutMs: 60 } })
  await tightenToLimitOne(stream)
  assert.equal(rt.providerGateSnapshot().relay.limit, 1)
  warnings.length = 0

  const entered = Promise.withResolvers()
  const lateNext = Promise.withResolvers()
  let returns = 0
  const hung = stream({ sessionId: 'hung' }, () => ({
    [Symbol.asyncIterator]() {
      return {
        next() {
          entered.resolve()
          return lateNext.promise
        },
        return() {
          returns += 1
          return Promise.resolve({ done: true })
        },
      }
    },
  }))
  const hungNext = hung.next()
  await entered.promise
  assert.equal(rt.providerGateSnapshot().relay.inFlight, 1)

  const healthyStarted = Promise.withResolvers()
  let healthyGate = Promise.withResolvers()
  let healthyRuns = 0
  const healthy = stream({ sessionId: 'healthy' }, async function* () {
    healthyRuns += 1
    healthyStarted.resolve()
    await healthyGate.promise
    yield { type: 'text-delta', index: 0, text: 'healthy' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const healthyCollected = collect(healthy)
  await sleep(10)
  assert.equal(rt.providerGateSnapshot().relay.inFlight, 1)
  assert.equal(rt.providerGateSnapshot().relay.queued, 1)
  assert.equal(healthyRuns, 0, 'the healthy request waits behind the hung slot')

  const timeoutResult = await Promise.race([
    hungNext,
    sleep(500).then(() => { throw new Error('hung stream was not reclaimed within the idle lease') }),
  ])
  const timeoutChunk = timeoutResult.value
  assert.equal(timeoutChunk.type, 'finish')
  assert.equal(timeoutChunk.reason?.kind, 'error')
  assert.equal(timeoutChunk.reason?.failure?.code, 'TIMEOUT')
  assert.match(timeoutChunk.reason?.failure?.message ?? '', /idle timeout/i)
  assert.equal(returns, 1, 'the timed-out iterator is abandoned through non-blocking return()')
  assert.ok(warnings.some(line => /provider relay stream was idle for 60ms without chunks; reclaiming its concurrency slot/.test(line)), warnings.join(' | '))

  await healthyStarted.promise
  assert.equal(healthyRuns, 1, 'the queued healthy request becomes the natural half-open probe')
  assert.equal(rt.providerGateSnapshot().relay.queued, 0)
  assert.equal(rt.providerGateSnapshot().relay.inFlight, 1)

  // The transport resolves late after the lease was reclaimed: its old next() result
  // must not release the healthy probe's slot or subtract inFlight a second time.
  lateNext.resolve({ done: true })
  await sleep(10)
  assert.equal(rt.providerGateSnapshot().relay.inFlight, 1, 'late completion must not double-release')

  const end = await hung.next()
  assert.equal(end.done, true, 'the timed-out generator exits cleanly after yielding its timeout chunk')
  await sleep(5)
  assert.equal(rt.providerGateSnapshot().relay.inFlight, 1)

  healthyGate.resolve()
  const chunks = await healthyCollected
  assert.equal(chunks.at(-1)?.reason?.kind, 'stop')
  assert.equal(rt.providerGateSnapshot().relay.inFlight, 0)
  assert.equal(rt.providerGateSnapshot().relay.queued, 0)
})

test('chunks reset the idle lease: a slow but active stream is not reclaimed', async () => {
  const { rt, warnings, stream } = createGate({ config: { providerGateIdleTimeoutMs: 400 } })
  const started = Date.now()
  const streamed = stream({ sessionId: 'slow' }, async function* () {
    for (let i = 0; i < 6; i += 1) {
      await sleep(80)
      yield { type: 'text-delta', index: 0, text: `chunk-${i}` }
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const chunks = await collect(streamed)
  assert.ok(Date.now() - started > 400, 'this stream lives longer than one idle interval')
  assert.equal(chunks.filter(chunk => chunk.type === 'text-delta').length, 6)
  assert.equal(chunks.at(-1)?.reason?.kind, 'stop')
  assert.equal(warnings.filter(line => /stream was idle/.test(line)).length, 0)
  assert.equal(rt.providerGateSnapshot().relay.inFlight, 0)
})

test('a stream abandoned between chunks (consumer stopped pulling) also loses its idle lease', async () => {
  const { rt, warnings, stream } = createGate({ config: { providerGateIdleTimeoutMs: 40 } })
  let returns = 0
  let produced = 0
  const abandoned = stream({ sessionId: 'abandoned' }, () => ({
    [Symbol.asyncIterator]() {
      return {
        async next() {
          produced += 1
          if (produced === 1) return { done: false, value: { type: 'text-delta', index: 0, text: 'first' } }
          return new Promise(() => {})
        },
        return() {
          returns += 1
          return Promise.resolve({ done: true })
        },
      }
    },
  }))
  const first = await abandoned.next()
  assert.equal(first.value?.type, 'text-delta')
  assert.equal(rt.providerGateSnapshot().relay.inFlight, 1)

  await sleep(80)
  assert.equal(rt.providerGateSnapshot().relay.inFlight, 0, 'the lease is released even with no consumer calling next()')
  assert.equal(returns, 1)
  assert.ok(warnings.some(line => /provider relay stream was idle for 40ms/.test(line)))

  const timeoutChunk = await abandoned.next()
  assert.equal(timeoutChunk.value?.reason?.failure?.code, 'TIMEOUT')
  assert.equal(rt.providerGateSnapshot().relay.inFlight, 0)
  assert.equal((await abandoned.next()).done, true)
})

test('after the idle eviction, healthy probes grow the AIMD window back from 1', async () => {
  const { rt, stream } = createGate({ config: { providerGateIdleTimeoutMs: 40, providerGateRecoveryMs: 60_000 } })
  await tightenToLimitOne(stream)
  assert.equal(rt.providerGateSnapshot().relay.limit, 1)

  const hung = stream({ sessionId: 'hung-recovery' }, () => ({
    [Symbol.asyncIterator]() {
      return {
        next: () => new Promise(() => {}),
        return: () => Promise.resolve({ done: true }),
      }
    },
  }))
  const hungNext = hung.next()
  const timeout = await Promise.race([
    hungNext,
    sleep(500).then(() => { throw new Error('hung stream was not reclaimed') }),
  ])
  assert.equal(timeout.value?.reason?.failure?.code, 'TIMEOUT')
  await hung.next()
  assert.equal(rt.providerGateSnapshot().relay.inFlight, 0)

  await collect(stream({ sessionId: 'probe-1' }, () => stopStream('one')))
  assert.equal(rt.providerGateSnapshot().relay.cleanStreak, 1)
  assert.equal(rt.providerGateSnapshot().relay.limit, 1, 'one success is not enough for the next AIMD step')
  await collect(stream({ sessionId: 'probe-2' }, () => stopStream('two')))
  assert.equal(rt.providerGateSnapshot().relay.limit, 2, 'healthy probes increase the window after the dead stream is gone')
})

test('a stream that already yielded finish is not given a second TIMEOUT finish if its consumer stops before done', async () => {
  const { rt, warnings, stream } = createGate({ config: { providerGateIdleTimeoutMs: 40 } })
  const finished = stream({ sessionId: 'finished' }, () => (async function* () {
    yield { type: 'finish', reason: { kind: 'stop' } }
  })())
  const first = await finished.next()
  assert.equal(first.value?.reason?.kind, 'stop')
  assert.equal(rt.providerGateSnapshot().relay.inFlight, 1)

  await sleep(80)
  assert.equal(rt.providerGateSnapshot().relay.inFlight, 0, 'the idle lease still releases a finished-but-unconsumed stream')
  assert.equal(warnings.filter(line => /stream was idle/.test(line)).length, 0, 'must not log misleading no-chunks idle WARN after a real finish')
  const end = await finished.next()
  assert.equal(end.done, true, 'no duplicate TIMEOUT finish chunk after a real finish')
})

test('production timeout ratio (idleTimeoutMs > recoveryMs): dead-lease eviction at limit=1 keeps limit=1 and resets cleanStreak instead of blowing open to Infinity', async () => {
  // Mirror the production 10:1 ratio (600s idle lease > 60s recovery window) using
  // scaled values (250ms idle > 100ms recovery) so eviction occurs well past recoveryMs.
  const { rt, stream } = createGate({
    config: { providerGateIdleTimeoutMs: 250, providerGateRecoveryMs: 100 },
  })
  await tightenToLimitOne(stream)
  assert.equal(rt.providerGateSnapshot().relay.limit, 1)

  // Seed cleanStreak = 1 before the dead lease hangs so we also verify eviction resets cleanStreak.
  await collect(stream({ sessionId: 'pre-hang-ok' }, () => stopStream('pre-ok')))
  assert.equal(rt.providerGateSnapshot().relay.cleanStreak, 1)
  assert.equal(rt.providerGateSnapshot().relay.limit, 1)

  const hung = stream({ sessionId: 'hung-prod-ratio' }, () => ({
    [Symbol.asyncIterator]() {
      return {
        next: () => new Promise(() => {}),
        return: () => Promise.resolve({ done: true }),
      }
    },
  }))
  const timeout = await Promise.race([
    hung.next(),
    sleep(1000).then(() => { throw new Error('hung stream was not reclaimed within idle lease') }),
  ])
  assert.equal(timeout.value?.reason?.failure?.code, 'TIMEOUT')
  await hung.next()

  // 1. Immediately after dead-lease eviction, limit must stay 1 (NOT reset to Infinity)
  //    and cleanStreak must be cleared back to 0.
  assert.equal(rt.providerGateSnapshot().relay.inFlight, 0)
  assert.equal(rt.providerGateSnapshot().relay.limit, 1, 'limit must remain 1 after eviction even when idleTimeoutMs > recoveryMs')
  assert.equal(rt.providerGateSnapshot().relay.cleanStreak, 0, 'eviction must reset cleanStreak to 0')

  // 2. A subsequent failing probe (peakConcurrency === 1) keeps limit at 1 and refreshes congestion.
  await collect(stream({ sessionId: 'probe-fail' }, () => (async function* () {
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'still busy' } } }
  })()))
  assert.equal(rt.providerGateSnapshot().relay.limit, 1, 'failing probe must keep limit at 1')
  assert.equal(rt.providerGateSnapshot().relay.cleanStreak, 0)

  // 3. Only 1 healthy probe is not enough; 2 consecutive healthy probes grow limit from 1 to 2.
  await collect(stream({ sessionId: 'probe-ok-1' }, () => stopStream('ok-1')))
  assert.equal(rt.providerGateSnapshot().relay.limit, 1, 'single healthy probe must keep limit at 1')
  assert.equal(rt.providerGateSnapshot().relay.cleanStreak, 1)

  await collect(stream({ sessionId: 'probe-ok-2' }, () => stopStream('ok-2')))
  assert.equal(rt.providerGateSnapshot().relay.limit, 2, 'two consecutive healthy probes grow limit to 2')
  assert.equal(rt.providerGateSnapshot().relay.cleanStreak, 0)
})

test('aborted stream releases slot before yielding abortedChunk and expireIdle skips WARN/recordFailure when signal is already aborted', async () => {
  // Subcase A: step.aborted releases slot & abandons iterator immediately before yielding abortedChunk.
  {
    const { rt, warnings, stream } = createGate({ config: { providerGateIdleTimeoutMs: 40 } })
    const holdB = Promise.withResolvers()
    const streamB = stream({ sessionId: 'peer-b' }, async function* () {
      yield { type: 'text-delta', index: 0, text: 'b' }
      await holdB.promise
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    const bFirst = await streamB.next()
    assert.equal(bFirst.value?.type, 'text-delta')

    const ac = new AbortController()
    const enteredA = Promise.withResolvers()
    let returnsA = 0
    const streamA = stream({ sessionId: 'abort-a', signal: ac.signal }, () => ({
      [Symbol.asyncIterator]() {
        return {
          next() {
            enteredA.resolve()
            return new Promise(() => {})
          },
          return() {
            returnsA += 1
            return Promise.resolve({ done: true })
          },
        }
      },
    }))
    const aNext = streamA.next()
    await enteredA.promise
    // Overlap records peakConcurrency === 2 on streamA; finish peer cleanly before idle sleep.
    assert.equal(rt.providerGateSnapshot().relay.inFlight, 2)
    holdB.resolve()
    await collect(streamB)
    assert.equal(rt.providerGateSnapshot().relay.inFlight, 1)

    ac.abort()
    const aRes = await aNext
    assert.equal(aRes.value?.reason?.kind, 'aborted')
    // Consumer stops pulling after abortedChunk: slot & timer MUST already be released.
    assert.equal(rt.providerGateSnapshot().relay.inFlight, 0, 'step.aborted must release slot before yielding abortedChunk')
    assert.equal(returnsA, 1, 'step.aborted must abandon underlying iterator before yielding abortedChunk')

    await sleep(80)
    assert.equal(warnings.filter(line => /stream was idle/.test(line)).length, 0)
    assert.equal(rt.providerGateSnapshot().relay.limit, Infinity, 'aborted stream must not clamp concurrent provider limit')
    await streamA.next()
  }

  // Subcase B: signal aborts while generator is suspended at yield value and consumer stops pulling until expireIdle fires.
  {
    const { rt, warnings, stream } = createGate({ config: { providerGateIdleTimeoutMs: 40 } })
    const holdB = Promise.withResolvers()
    const streamB = stream({ sessionId: 'peer-b2' }, async function* () {
      yield { type: 'text-delta', index: 0, text: 'b2' }
      await holdB.promise
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    await streamB.next()

    const ac = new AbortController()
    let returnsA = 0
    let stepCount = 0
    const streamA = stream({ sessionId: 'abort-paused', signal: ac.signal }, () => ({
      [Symbol.asyncIterator]() {
        return {
          async next() {
            stepCount += 1
            if (stepCount === 1) return { done: false, value: { type: 'text-delta', index: 0, text: 'first' } }
            return new Promise(() => {})
          },
          return() {
            returnsA += 1
            return Promise.resolve({ done: true })
          },
        }
      },
    }))
    const first = await streamA.next()
    assert.equal(first.value?.type, 'text-delta')
    assert.equal(rt.providerGateSnapshot().relay.inFlight, 2)
    holdB.resolve()
    await collect(streamB)
    assert.equal(rt.providerGateSnapshot().relay.inFlight, 1)

    ac.abort()
    await sleep(80)
    assert.equal(rt.providerGateSnapshot().relay.inFlight, 0, 'expireIdle must still release slot on aborted stream')
    assert.equal(returnsA, 1, 'expireIdle must abandon iterator on aborted stream')
    assert.equal(warnings.filter(line => /stream was idle/.test(line)).length, 0, 'expireIdle must not log idle WARN when signal.aborted')
    assert.equal(rt.providerGateSnapshot().relay.limit, Infinity, 'expireIdle must not recordFailure(TIMEOUT) when signal.aborted')

    const after = await streamA.next()
    assert.equal(after.value?.reason?.kind, 'aborted', 'resuming aborted stream after expireIdle must yield aborted, not TIMEOUT')
    await streamA.next()
  }
})

test('aborted finish chunk followed by paused consumer reclaims slot without idle WARN or false TIMEOUT congestion', async () => {
  const { rt, warnings, stream } = createGate({ config: { providerGateIdleTimeoutMs: 40 } })
  const holdB = Promise.withResolvers()
  const streamB = stream({ sessionId: 'peer-finish-b' }, async function* () {
    yield { type: 'text-delta', index: 0, text: 'b' }
    await holdB.promise
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  await streamB.next()

  let returnsA = 0
  let stepA = 0
  const streamA = stream({ sessionId: 'finish-aborted-a' }, () => ({
    [Symbol.asyncIterator]() {
      return {
        async next() {
          stepA += 1
          if (stepA === 1) {
            return {
              done: false,
              value: { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'cancelled' } } },
            }
          }
          return { done: true }
        },
        return() {
          returnsA += 1
          return Promise.resolve({ done: true })
        },
      }
    },
  }))
  const first = await streamA.next()
  assert.equal(first.value?.reason?.kind, 'aborted')
  assert.equal(rt.providerGateSnapshot().relay.inFlight, 2)
  holdB.resolve()
  await collect(streamB)
  assert.equal(rt.providerGateSnapshot().relay.inFlight, 1)

  // Consumer stops before pulling `{ done: true }` across the idle timeout.
  await sleep(80)
  assert.equal(rt.providerGateSnapshot().relay.inFlight, 0, 'slot must still be reclaimed when consumer stops after finish')
  assert.equal(returnsA, 1)
  assert.equal(warnings.filter(line => /stream was idle/.test(line)).length, 0, 'must not emit no-chunks idle WARN after sawFinish')
  assert.equal(rt.providerGateSnapshot().relay.limit, Infinity, 'aborted finish must not trigger TIMEOUT congestion under concurrency')
  assert.equal((await streamA.next()).done, true, 'no duplicate finish chunk after sawFinish')
})

test('nextWithAbort removes abort listeners cleanly when iterator.next() throws synchronously', async () => {
  const { rt, stream } = createGate({ config: { providerGateIdleTimeoutMs: 200 } })
  const ac = new AbortController()
  let added = 0
  let removed = 0
  const trackedSignal = {
    get aborted() { return ac.signal.aborted },
    addEventListener(type, fn, opts) {
      if (type === 'abort') added += 1
      return ac.signal.addEventListener(type, fn, opts)
    },
    removeEventListener(type, fn, opts) {
      if (type === 'abort') removed += 1
      return ac.signal.removeEventListener(type, fn, opts)
    },
  }

  const syncBoom = new Error('synchronous iterator.next failure')
  const failing = stream({ sessionId: 'sync-throw', signal: trackedSignal }, () => ({
    [Symbol.asyncIterator]() {
      return {
        next() { throw syncBoom },
        return() { return Promise.resolve({ done: true }) },
      }
    },
  }))

  await assert.rejects(() => failing.next(), err => err === syncBoom)
  assert.ok(added >= 1, 'must have attached abort listener before calling iterator.next()')
  assert.equal(removed, added, 'must remove all attached abort listeners even when iterator.next() throws synchronously')
  assert.equal(rt.providerGateSnapshot().relay.inFlight, 0, 'slot must be released after synchronous iterator.next() throw')
})

test('real DSH LlmRuntime + frozen options + usage meter: expireIdle aborts downstream transport and cleans up usage activeMeters while keeping turn signal intact', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-pg-abort-'))
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    rmSync(home, { recursive: true, force: true })
  })
  await mountAgentLoopTestDependencies(ctx)

  let transportEntered = Promise.withResolvers()
  let transportAborted = false
  let transportCleanedUp = Promise.withResolvers()
  let adapterStreamCalls = 0
  let downstreamSignalSeen
  let downstreamOptionsSeen

  class HungTransportAdapter extends LlmAdapter {
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } }
    }
    async *stream(options) {
      adapterStreamCalls += 1
      downstreamOptionsSeen = options
      downstreamSignalSeen = options.signal
      transportEntered.resolve()
      // Emit partial usage before hanging, simulating a real mid-stream socket stall
      // inside an auxiliary/tagged call metered by `usage.js`.
      yield {
        type: 'usage',
        usage: { inputTokens: 120, outputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }
      try {
        await new Promise((resolve, reject) => {
          if (options.signal?.aborted) {
            transportAborted = true
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
            return
          }
          options.signal?.addEventListener('abort', () => {
            transportAborted = true
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          }, { once: true })
        })
      } finally {
        transportCleanedUp.resolve()
      }
    }
  }

  ctx.llm.registerAdapter(['relay'], new HungTransportAdapter())

  // Track earlier hooks to prove provider-gate re-entry never double-runs them.
  let earlierHookCalls = 0
  let autoReviewOuterCalls = 0
  const warnings = []
  const rt = {
    ctx,
    home,
    dshHome: home,
    config: { providerGateIdleTimeoutMs: 60, providerGateRecoveryMs: 60_000 },
    state: { bots: {}, rooms: {}, prefs: {} },
    chatOwners: new Map(),
    groupOwners: new Map(),
    taskOwners: new Map(),
    isLocalAgentRoute: () => false,
    isBotSession: () => false,
    warn: (...args) => warnings.push(format(...args)),
    prefixTracker: { noteSentRequest: () => {} },
    load: async () => {},
  }
  ctx.on('llm/stream', (options, next) => {
    if (!isProviderGateRewritten(options) && !rt.isCacheAffinityRewritten?.(options)) earlierHookCalls += 1
    return next()
  })
  installAutoReviewNormalizer(ctx)
  ctx.on('llm/stream', (options, next) => {
    if (options.purpose === 'auto-review' && !isProviderGateRewritten(options)) autoReviewOuterCalls += 1
    return next()
  })
  installChatgpt(rt)
  install(rt)
  installUsage(rt)

  // Real DSH agent-loop requests arrive deeply frozen; tag messages so usage.js wraps
  // this stream in `meter()` and adds an entry to `activeMeters`.
  const turnAc = new AbortController()
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }]
  rt.tagUsage(messages, { kind: 'compaction', sessionId: 'sess-1' })
  const frozenOptions = Object.freeze({
    provider: 'relay',
    model: 'relay-model',
    sessionId: 'sess-1',
    purpose: 'handoff',
    messages,
    signal: turnAc.signal,
  })

  const stream = ctx.llm.stream(frozenOptions)
  const first = await stream.next()
  assert.equal(first.value?.type, 'usage', 'first usage chunk passes through')
  await transportEntered.promise
  assert.equal(adapterStreamCalls, 1, 'adapter stream invoked exactly once')
  assert.equal(earlierHookCalls, 1, 'earlier DS Bot llm/stream hook must not double-run on re-entry')
  assert.equal(isProviderGateRewritten(downstreamOptionsSeen), true, 'provider-gate re-entry marks rewritten request')
  assert.equal(rt.isCacheAffinityRewritten(downstreamOptionsSeen), false, 'non-pi-ai provider-gate re-entry must not falsely mark cacheAffinityRewritten')
  assert.equal(autoReviewOuterCalls, 0)
  assert.notEqual(downstreamSignalSeen, turnAc.signal, 'downstream adapter must receive a linked idle-abort signal')
  assert.equal(downstreamSignalSeen.aborted, false)

  // Wait for the idle lease to expire while awaiting the next chunk.
  const timedOutStep = await Promise.race([
    stream.next(),
    sleep(800).then(() => { throw new Error('frozen DSH stream did not time out within idle lease') }),
  ])
  assert.equal(timedOutStep.value?.type, 'finish')
  assert.equal(timedOutStep.value?.reason?.kind, 'error')
  assert.equal(timedOutStep.value?.reason?.failure?.code, 'TIMEOUT')
  assert.equal(turnAc.signal.aborted, false, 'caller turn AbortSignal must remain un-aborted so retries work')
  assert.equal(frozenOptions.signal, turnAc.signal, 'frozen options object remains untouched')

  // Downstream transport MUST have been actively aborted and exited its finally block immediately.
  await Promise.race([
    transportCleanedUp.promise,
    sleep(300).then(() => { throw new Error('hung downstream transport was never aborted on idle eviction') }),
  ])
  assert.equal(transportAborted, true, 'downstream HTTP/SSE transport must receive abort on expireIdle')
  assert.equal(downstreamSignalSeen.aborted, true)
  assert.equal(rt.providerGateSnapshot().relay.inFlight, 0)

  // Drain the timed-out stream and verify usage.js meter() ran its finally block (flushed & deleted activeMeter).
  assert.equal((await stream.next()).done, true)
  await sleep(20)
  // Flush active meters into a spy target: if activeMeters leaked, flush() would write a duplicate row.
  const spyAdds = []
  await rt.usageFlush?.({ add: row => spyAdds.push(row) })
  assert.equal(spyAdds.length, 0, 'usage.js activeMeters must be empty after downstream abort teardown')
})

test('abort landing right after acquire() admission releases slot before yielding abortedChunk (no permanent slot leak)', async () => {
  const { rt, stream } = createGate({ config: { providerGateIdleTimeoutMs: 200, providerGateRecoveryMs: 60_000 } })
  await tightenToLimitOne(stream)
  assert.equal(rt.providerGateSnapshot().relay.limit, 1)

  const releaseFirst = Promise.withResolvers()
  const firstEntered = Promise.withResolvers()
  const first = stream({ sessionId: 'hold-slot' }, async function* () {
    firstEntered.resolve()
    await releaseFirst.promise
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const firstDone = collect(first)
  await firstEntered.promise
  assert.equal(rt.providerGateSnapshot().relay.inFlight, 1)

  const waiterAc = new AbortController()
  let abortOnAdmit = false
  // Deterministic hook: acquire() removes its abort listener synchronously inside drain()
  // right as slot.entry is populated and before `await acquire(...)` resumes.
  const raceSignal = {
    get aborted() { return waiterAc.signal.aborted },
    get reason() { return waiterAc.signal.reason },
    addEventListener(type, fn, opts) { return waiterAc.signal.addEventListener(type, fn, opts) },
    removeEventListener(type, fn, opts) {
      const res = waiterAc.signal.removeEventListener(type, fn, opts)
      if (abortOnAdmit && type === 'abort' && !waiterAc.signal.aborted) {
        abortOnAdmit = false
        waiterAc.abort()
      }
      return res
    },
  }
  let waiterDispatched = false
  const waiter = stream({ sessionId: 'abort-after-admit', signal: raceSignal }, async function* () {
    waiterDispatched = true
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const waiterNext = waiter.next()
  await sleep(10)
  assert.equal(rt.providerGateSnapshot().relay.queued, 1)

  // Arm the deterministic post-admission abort and finish the first stream.
  abortOnAdmit = true
  releaseFirst.resolve()
  await firstDone

  const abortedStep = await waiterNext
  assert.equal(abortedStep.value?.reason?.kind, 'aborted')
  assert.equal(waiterDispatched, false)
  // Consumer stops pulling after receiving abortedChunk: slot MUST ALREADY be released!
  assert.equal(rt.providerGateSnapshot().relay.inFlight, 0, 'post-acquire abort must release slot before yielding abortedChunk')
  assert.equal(rt.providerGateSnapshot().relay.queued, 0)
})

test('unit-test mutable fallback aborts options.signal on expireIdle and restores caller signal cleanly', async () => {
  const { rt, stream } = createGate({ config: { providerGateIdleTimeoutMs: 50 } })
  const turnAc = new AbortController()
  let reqRef
  let observedSignal
  let abortedDownstream = false
  const iter = stream({ sessionId: 'mutable-fallback', signal: turnAc.signal }, (req) => {
    reqRef = req
    observedSignal = req.signal
    return {
      [Symbol.asyncIterator]() {
        return {
          next() {
            return new Promise((_resolve, reject) => {
              observedSignal.addEventListener('abort', () => {
                abortedDownstream = true
                reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
              }, { once: true })
            })
          },
          return() {
            return Promise.resolve({ done: true })
          },
        }
      },
    }
  })

  const res = await Promise.race([
    iter.next(),
    sleep(500).then(() => { throw new Error('mutable fallback stream did not time out') }),
  ])
  assert.equal(res.value?.reason?.failure?.code, 'TIMEOUT')
  assert.notEqual(observedSignal, turnAc.signal, 'downstream next() must observe a linked idle signal')
  assert.equal(abortedDownstream, true, 'downstream signal must abort on expireIdle')
  assert.equal(turnAc.signal.aborted, false, 'caller turn signal must remain un-aborted')
  assert.equal(reqRef.signal, turnAc.signal, 'mutable options.signal must be restored to original caller signal')
  assert.equal((await iter.next()).done, true)
  assert.equal(rt.providerGateSnapshot().relay.inFlight, 0)
})

test('provider-gate llm.stream re-entry preserves telemetry Private Bot guard, avoids secrets double-wrap, and keeps real sessionId in parts route tracking', async (t) => {
  const ctx = new Context()
  const home = mkdtempSync(join(tmpdir(), 'dsb-pg-reentry-'))
  t.after(async () => {
    await ctx.fiber.dispose()
    rmSync(home, { recursive: true, force: true })
  })

  await mountAgentLoopTestDependencies(ctx)

  const adapterSeen = []
  class PiAiStubAdapter extends LlmAdapter {
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } }
    }
    listProviders() {
      return [{ id: 'openai-chatgpt', name: 'ChatGPT Plan' }]
    }
    listModels() {
      return [{ id: 'gpt-5', provider: 'openai-chatgpt', name: 'gpt-5' }]
    }
    imageRequestTarget(provider, model, image) {
      return fakePiAiImageRequestTarget(['openai-chatgpt'])(provider, model, image)
    }
    async *stream(options) {
      adapterSeen.push({ sessionId: options.sessionId, purpose: options.purpose, provider: options.provider })
      groupSelfOfAtAdapterEntry = groupSelfOfCalls
      yield { type: 'text-delta', index: 0, text: 'Secret value raw-secret-token-xyz' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  class BlockedAdapter extends LlmAdapter {
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } }
    }
    async *stream(options) {
      adapterSeen.push({ sessionId: options.sessionId, purpose: options.purpose, provider: options.provider })
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.llm.registerAdapter(['openai-chatgpt'], new PiAiStubAdapter())
  ctx.llm.registerAdapter(['other-cloud'], new BlockedAdapter())
  ctx.llm.listConfigurableProviders = () => [{
    provider: 'openai-chatgpt',
    settingsNs: 'llm-pi-ai',
    settingsPath: ['providers', 'openai-chatgpt'],
    displayName: 'ChatGPT Plan',
  }]
  ctx.llm.listProviders = () => [
    { id: 'openai-chatgpt', name: 'ChatGPT Plan' },
    { id: 'other-cloud', name: 'Other Cloud' },
  ]
  ctx.llm.imageRequestTarget = fakePiAiImageRequestTarget(['openai-chatgpt'])

  // Provide minimal settings + sessions services so chatgpt.js treats openai-chatgpt as pi-ai
  // and telemetry.js resolves Private vs Public bot sessions.
  const origGet = ctx.get.bind(ctx)
  ctx.get = (name) => {
    if (name === 'settings') {
      return {
        describe: () => [{
          ns: 'llm-pi-ai',
          value: { providers: { 'openai-chatgpt': { displayName: 'ChatGPT Plan' } } },
        }],
      }
    }
    if (name === 'sessions') {
      return {
        get: (id) => {
          if (id === 'priv-s1') return { id, header: {}, requestHeader: () => ({ config: { provider: 'openai-chatgpt' } }) }
          if (id === 'pub-s1') return { id, header: {}, requestHeader: () => ({ config: { provider: 'openai-chatgpt' } }) }
          if (id === 'grp-s1') return { id, header: {}, requestHeader: () => ({ config: { provider: 'openai-chatgpt' } }) }
          return undefined
        },
      }
    }
    return origGet(name)
  }

  let groupSelfOfCalls = 0
  let groupSelfOfAtAdapterEntry = 0
  const capturedRouteEpochs = []
  const rt = {
    ctx,
    home,
    config: { providerGateIdleTimeoutMs: 5_000, providerGateRecoveryMs: 60_000, telemetry: false },
    state: {
      bots: {
        priv: { id: 'priv', name: 'Vault', private: true, sessionId: 'priv-s1', parts: ['priv-s1'], model: { provider: 'openai-chatgpt', model: 'gpt-5' } },
        pub: { id: 'pub', name: 'Public', private: false, sessionId: 'pub-s1', parts: ['pub-s1'], model: { provider: 'openai-chatgpt', model: 'gpt-5' } },
        grpBot: { id: 'grpBot', name: 'Member', private: false, sessionId: 'grp-home', parts: ['grp-home'], model: { provider: 'openai-chatgpt', model: 'gpt-5' } },
      },
      rooms: {
        r1: { id: 'r1', name: 'Room', members: ['grpBot'], sessionId: 'grp-room', sessions: { grpBot: 'grp-s1' } },
      },
      privateArchives: [],
    },
    chatOwners: new Map([['priv-s1', 'priv'], ['pub-s1', 'pub'], ['grp-home', 'grpBot']]),
    groupOwners: new Map([['grp-s1', { roomId: 'r1', botId: 'grpBot' }]]),
    roomOwners: new Map([['grp-room', 'r1']]),
    taskOwners: new Map(),
    live: new Map(),
    botOf: id => rt.state.bots[id],
    roomOf: id => (id === 'grp-room' ? rt.state.rooms.r1 : undefined),
    selfOf: (id) => {
      if (id === 'priv-s1') return 'priv'
      if (id === 'pub-s1') return 'pub'
      if (id === 'grp-s1') {
        groupSelfOfCalls += 1
        return 'grpBot'
      }
      return undefined
    },
    isBotSession: id => id === 'priv-s1' || id === 'pub-s1' || id === 'grp-s1',
    isLocalAgentRoute: () => false,
    readOnly: () => undefined,
    warn: () => {},
    load: async () => {},
    save: async () => {},
    onRefresh: () => () => {},
    onAdopted: () => () => {},
    bumpLive: () => {},
    prefixTracker: { noteSentRequest: () => {} },
    contextRuntime: {
      captureRouteEpoch: (route) => {
        capturedRouteEpochs.push(route.sessionId)
        return 1
      },
    },
    teamTools: [],
  }

  // Install in production order: parts -> secrets -> chatgpt -> provider-gate -> telemetry (prepend) -> usage.
  installParts(rt)
  installSecrets(rt)
  installChatgpt(rt)
  install(rt)
  installTelemetry(rt, { disabled: true })
  installUsage(rt)

  // 1. Mutable AND frozen auxiliary 'session-title' calls on pi-ai provider MUST NOT trigger
  //    PRIVATE_BOT_AUXILIARY_PROVIDER_BLOCKED when a Private Bot exists in the workspace.
  const mutablePubTitle = {
    provider: 'openai-chatgpt',
    model: 'gpt-5',
    sessionId: 'pub-s1',
    purpose: 'session-title',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'title please' }] }],
  }
  const pubChunks = await collect(ctx.llm.stream(mutablePubTitle))
  assert.equal(pubChunks.at(-1)?.type, 'finish')
  assert.equal(adapterSeen.at(-1)?.sessionId, stableCacheKey('title', 'pub-s1'))

  const mutablePrivTitle = {
    provider: 'openai-chatgpt',
    model: 'gpt-5',
    sessionId: 'priv-s1',
    purpose: 'session-title',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'private title' }] }],
  }
  const privChunks = await collect(ctx.llm.stream(mutablePrivTitle))
  assert.equal(privChunks.at(-1)?.type, 'finish')
  assert.equal(adapterSeen.at(-1)?.sessionId, stableCacheKey('title', 'priv-s1'))

  const frozenPrivTitle = Object.freeze({
    provider: 'openai-chatgpt',
    model: 'gpt-5',
    sessionId: 'priv-s1',
    purpose: 'session-title',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'frozen private title' }] }],
  })
  const frozenPrivChunks = await collect(ctx.llm.stream(frozenPrivTitle))
  assert.equal(frozenPrivChunks.at(-1)?.type, 'finish')

  // Unauthorized cloud provider for a Private Bot auxiliary call MUST still fail closed.
  await assert.rejects(async () => {
    await collect(ctx.llm.stream({
      provider: 'other-cloud',
      model: 'other-1',
      sessionId: 'priv-s1',
      purpose: 'session-title',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'cross-provider' }] }],
    }))
  }, err => err?.code === 'PRIVATE_BOT_AUXILIARY_PROVIDER_BLOCKED')

  // 2. Normal group-chat turn: secrets.js vaultStream wraps ONCE (no double-wrap on provider-gate re-entry)
  //    and parts.js rememberInFlightRoute only records the real sessionId (never the hashed cache key).
  groupSelfOfCalls = 0
  capturedRouteEpochs.length = 0
  const groupTurnChunks = await collect(ctx.llm.stream({
    provider: 'openai-chatgpt',
    model: 'gpt-5',
    sessionId: 'grp-s1',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello room' }] }],
  }))
  assert.equal(groupTurnChunks.at(-1)?.type, 'finish')
  assert.equal(adapterSeen.at(-1)?.sessionId, stableCacheKey('session', 'grp-s1'))
  assert.equal(
    groupSelfOfAtAdapterEntry,
    1,
    'vaultStream must allocate its stream wrapper once on Pass 1 and skip provider-gate Pass 2 re-entry',
  )
  assert.equal(
    groupSelfOfCalls,
    2,
    'vaultStream must evaluate groupVaultMask once (1 setup + 1 mask lookup, never 4 from double-wrapping)',
  )
  assert.deepEqual(
    capturedRouteEpochs,
    ['grp-s1'],
    'parts.js rememberInFlightRoute must only record the real logical sessionId, never the hashed cache-affinity key',
  )
})
