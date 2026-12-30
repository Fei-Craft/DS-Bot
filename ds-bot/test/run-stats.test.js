import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { MemorySessionDataService, createUnpublishedSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { runStatsOf } from '../src/client/bot-figures.js'
import { runStatsValues } from '../src/host/channel.js'
import {
  RUN_STATS_PROJECTION_KEY,
  recoverZeroContextPressure,
  registerRunStats,
  resolveRunStats,
  runStatsProjection,
  streamDecodeSample,
} from '../src/host/run-stats.js'

const texts = values => runStatsOf(values).map(entry => entry.text)

test('the figures read speed, cache hit and context without turns', () => {
  const values = {
    sessionStats: { turns: 12, decodeMs: 4000, decodeTokens: 150 },
    tokenUsage: { uncachedInputTokens: 50, cacheReadTokens: 900, cacheWriteTokens: 50, outputTokens: 400 },
    contextPressure: { pressureTokens: 41_000, contextWindow: 100_000 },
  }
  assert.deepEqual(texts(values), ['38 tok/s', 'Cache hit 90%', 'Context 41%'])
  assert.equal(runStatsOf(values).at(-1).title, '41.0K of 100.0K tokens of context in use')
})

test('a slow speed keeps a decimal, and a projected count wins over the last measure', () => {
  const values = {
    sessionStats: { turns: 1, decodeMs: 2000, decodeTokens: 9 },
    contextPressure: { pressureTokens: 10, projectedTokens: 30, contextWindow: 100 },
  }
  assert.deepEqual(texts(values), ['4.5 tok/s', 'Context 30%'])
})

test('a cache hit short of whole never reads 100%', () => {
  const hit = cacheReadTokens => texts({ tokenUsage: { uncachedInputTokens: 1000 - cacheReadTokens, cacheReadTokens } })
  assert.deepEqual(hit(996), ['Cache hit 99.6%'])
  assert.deepEqual(hit(1000), ['Cache hit 100%'])
  assert.deepEqual(hit(0), ['Cache hit 0%'])
})

test('nothing to count leaves the line empty', () => {
  assert.deepEqual(runStatsOf(null), [])
  assert.deepEqual(runStatsOf({ sessionStats: { turns: 43, decodeMs: 0, decodeTokens: 0 }, tokenUsage: { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } }), [])
  assert.deepEqual(texts({ contextPressure: { contextWindow: 100 } }), [])
})

test('runStatsValues replaces cumulative DSH contextPressure and strips unmeasurable CLI decode speed without mutating (#1896)', () => {
  const snapshot = {
    sessionStats: { turns: 43, steps: 264, decodeMs: 1000, decodeTokens: 500 },
    tokenUsage: { uncachedInputTokens: 7_360_496, cacheReadTokens: 22_889_381, cacheWriteTokens: 0, outputTokens: 261_283 },
    contextPressure: { pressureTokens: 6_000_000, projectedTokens: 6_000_000, contextWindow: 200_000, staleExtra: true },
  }
  const replaced = runStatsValues(snapshot, { used: 242_746, size: 1_048_576, compactions: 0 })
  assert.notEqual(replaced, snapshot)
  assert.equal(snapshot.contextPressure.contextWindow, 200_000)
  assert.equal(snapshot.sessionStats.decodeTokens, 500)
  assert.deepEqual(replaced.sessionStats, { turns: 43, steps: 264 })
  assert.deepEqual(replaced.contextPressure, {
    pressureTokens: 242_746,
    projectedTokens: 242_746,
    contextWindow: 1_048_576,
  })
  assert.deepEqual(texts(replaced), ['Cache hit 76%', 'Context 23%'])

  // When CLI reported used without size, fall back to the resolved/persisted snapshot contextWindow.
  const usedOnly = runStatsValues(
    { ...snapshot, contextPressure: { pressureTokens: 6_000_000, projectedTokens: 6_000_000, contextWindow: 1_048_576 } },
    { used: 104_858, compactions: 0 },
  )
  assert.deepEqual(usedOnly.contextPressure, {
    pressureTokens: 104_858,
    projectedTokens: 104_858,
    contextWindow: 1_048_576,
  })

  // When CLI has no fresh occupancy (stale after compaction or before first report), drop cumulative DSH pressure.
  assert.equal(runStatsValues(snapshot, { used: undefined, size: 1_048_576, compactions: 1 }).contextPressure, undefined)
  assert.equal(runStatsValues(snapshot, { used: 123, size: 1_048_576, stale: true }).contextPressure, undefined)
  assert.equal(runStatsValues(snapshot, undefined).contextPressure, undefined)
  assert.equal(runStatsValues(snapshot, { used: -10, size: 1_048_576 }).contextPressure, undefined)
  assert.equal(runStatsValues(snapshot, { used: 100.5, size: 1_048_576 }).contextPressure, undefined)
  assert.equal(runStatsValues(snapshot, { used: Number.MAX_SAFE_INTEGER + 1, size: 1_048_576 }).contextPressure, undefined)
  assert.deepEqual(runStatsValues(snapshot, { used: 0, size: 1_048_576 }).contextPressure, {
    pressureTokens: 0,
    projectedTokens: 0,
    contextWindow: 1_048_576,
  })
  assert.equal(runStatsValues(null, { used: 10, size: 1_048_576 }), null)
})

test('streamDecodeSample accepts streamed deltas and rejects buffered, hidden-reasoning, and multi-call bursts', () => {
  // Genuinely streamed text chunks: 10 chunks over 1000ms for 40 output tokens.
  const streamed = {
    type: 'assistant/message',
    time: 2050,
    data: {
      usage: { inputTokens: 100, outputTokens: 40 },
      stream: [
        {
          type: 'text-chunks',
          time0: 1000,
          index: 0,
          dt: [100, 100, 100, 100, 100, 100, 100, 100, 100],
          texts: ['Hello ', 'world, ', 'this ', 'is ', 'a ', 'genuinely ', 'streamed ', 'reply ', 'with ', 'tokens.'],
        },
      ],
    },
  }
  assert.deepEqual(streamDecodeSample(streamed), { streamed: true, decodeMs: 1050, decodeTokens: 40 })

  // Genuinely streamed tool-call chunks (with name + args deltas).
  const streamedTool = {
    type: 'assistant/message',
    time: 2600,
    data: {
      usage: { inputTokens: 100, outputTokens: 20 },
      stream: [
        {
          type: 'tool-call-chunks',
          time0: 2000,
          index: 0,
          dt: [150, 150, 150, 150],
          id: 'c1',
          name: 'read_file',
          args: ['{"pa', 'th":', '"/tmp', '/a.js', '"}'],
        },
      ],
    },
  }
  assert.deepEqual(streamDecodeSample(streamedTool), { streamed: true, decodeMs: 600, decodeTokens: 20 })

  // Buffered whole-response dump (2 giant chunks in 435ms for 5920 tokens).
  const buffered = {
    type: 'assistant/message',
    time: 37000,
    data: {
      usage: { inputTokens: 2481, outputTokens: 5920 },
      stream: [
        { type: 'text-chunks', time0: 36565, index: 0, dt: [], texts: ['x'.repeat(8000)] },
        { type: 'tool-call-chunks', time0: 36990, index: 1, dt: [], id: 'c2', name: 'run', args: ['{"a":1}'] },
      ],
    },
  }
  assert.deepEqual(streamDecodeSample(buffered), { streamed: false })

  // Hidden/unstreamed reasoning: 82 output tokens billed (78 hidden thinking) with only 4 visible tokens streamed.
  const hiddenReasoning = {
    type: 'assistant/message',
    time: 10060,
    data: {
      usage: { inputTokens: 9047, outputTokens: 82, reasoningTokens: 78 },
      stream: [
        { type: 'text-chunks', time0: 10000, index: 0, dt: [55], texts: ['[PA', 'SS]'] },
      ],
    },
  }
  // Subtracting 78 hidden reasoning tokens leaves 4 visible tokens over 60ms (streamed only the visible tail).
  assert.deepEqual(streamDecodeSample(hiddenReasoning), { streamed: true, decodeMs: 60, decodeTokens: 4 })

  // Moderate hidden reasoning alongside a genuinely streamed reply subtracts unstreamed reasoningTokens
  // instead of inflating tok/s by 2x.
  const moderateHiddenReasoning = {
    type: 'assistant/message',
    time: 2000,
    data: {
      usage: { inputTokens: 1000, outputTokens: 300, reasoningTokens: 150 },
      stream: [
        {
          type: 'text-chunks',
          time0: 1000,
          index: 0,
          dt: Array.from({ length: 29 }, () => 34),
          texts: Array.from({ length: 30 }, () => 'word '),
        },
      ],
    },
  }
  assert.deepEqual(streamDecodeSample(moderateHiddenReasoning), { streamed: true, decodeMs: 1000, decodeTokens: 150 })

  // When reasoning chunks ARE streamed, reasoningTokens remain part of decodeTokens.
  const streamedReasoning = {
    type: 'assistant/message',
    time: 2000,
    data: {
      usage: { inputTokens: 1000, outputTokens: 60, reasoningTokens: 30 },
      stream: [
        {
          type: 'reasoning-chunks',
          time0: 1000,
          index: 0,
          dt: [100, 100, 100, 100],
          texts: ['think ', 'about ', 'the ', 'answer ', 'now.'],
        },
        {
          type: 'text-chunks',
          time0: 1500,
          index: 1,
          dt: [100, 100, 100, 100],
          texts: ['Here ', 'is ', 'the ', 'final ', 'reply.'],
        },
      ],
    },
  }
  assert.deepEqual(streamDecodeSample(streamedReasoning), { streamed: true, decodeMs: 1000, decodeTokens: 60 })

  // Unreported hidden reasoning (no reasoningTokens field) is still rejected by char-to-token consistency.
  const unreportedHiddenReasoning = {
    type: 'assistant/message',
    time: 10060,
    data: {
      usage: { inputTokens: 9047, outputTokens: 82 },
      stream: [
        { type: 'text-chunks', time0: 10000, index: 0, dt: [55], texts: ['[PA', 'SS]'] },
      ],
    },
  }
  assert.deepEqual(streamDecodeSample(unreportedHiddenReasoning), { streamed: false })

  // Multi-call aggregated usage (e.g. a local CLI turn with calls > 1).
  const multiCall = {
    ...streamed,
    data: { ...streamed.data, usage: { inputTokens: 100, outputTokens: 40, calls: 5 } },
  }
  assert.deepEqual(streamDecodeSample(multiCall), { streamed: false })

  // Malformed record.time0: null must not coerce null + dt[0] into an epoch-near timestamp.
  const nullTime0 = {
    type: 'assistant/message',
    time: 1_798_000_000_000,
    data: {
      usage: { inputTokens: 100, outputTokens: 20 },
      stream: [{ type: 'text-chunks', time0: null, index: 0, dt: [100, 100], texts: ['hello ', 'world ', 'test'] }],
    },
  }
  assert.deepEqual(streamDecodeSample(nullTime0), { streamed: false })

  // Messages without output usage return null so they do not alter step counters.
  assert.equal(streamDecodeSample({ type: 'assistant/message', time: 1000, data: { stream: [] } }), null)
})

test('runStatsProjection folds streamed steps and resolveRunStats applies streamed speed + zero-pressure recovery', async () => {
  assert.equal(runStatsProjection.key, RUN_STATS_PROJECTION_KEY)
  let state = runStatsProjection.init()
  // Uninteresting events preserve reference identity.
  assert.equal(runStatsProjection.apply(state, { type: 'step/start', time: 100, data: { turn: 1, step: 1 } }), state)
  state = runStatsProjection.apply(state, {
    type: 'assistant/message',
    time: 2000,
    data: {
      usage: { inputTokens: 100, outputTokens: 50 },
      stream: [
        {
          type: 'text-chunks',
          time0: 1000,
          index: 0,
          dt: [200, 200, 200, 200, 200],
          texts: ['alpha ', 'beta ', 'gamma ', 'delta ', 'epsilon ', 'zeta'],
        },
      ],
    },
  })
  state = runStatsProjection.apply(state, {
    type: 'assistant/message',
    time: 5010,
    data: {
      usage: { inputTokens: 100, outputTokens: 500 },
      stream: [{ type: 'text-chunks', time0: 5000, index: 0, dt: [], texts: ['y'.repeat(1000)] }],
    },
  })
  assert.deepEqual(runStatsProjection.stateSchema.parse(state), {
    decodeMs: 1000,
    decodeTokens: 50,
    streamedSteps: 1,
    unstreamedSteps: 1,
  })
  assert.throws(() => runStatsProjection.stateSchema.parse({ decodeMs: -1, decodeTokens: 0, streamedSteps: 0, unstreamedSteps: 0 }))

  // API session with mixed streamed + buffered steps uses only the streamed decode speed,
  // and recovers contextPressure when a failed zero-usage attempt zeroed pressureTokens.
  const dshValues = {
    sessionStats: { turns: 5, decodeMs: 1010, decodeTokens: 550 },
    tokenUsage: { uncachedInputTokens: 10_000, cacheReadTokens: 90_000, cacheWriteTokens: 0, outputTokens: 550 },
    contextPressure: { pressureTokens: 0, projectedTokens: 400, contextWindow: 400_000 },
  }
  const resolved = resolveRunStats(dshValues, {
    isLocal: false,
    measuredTokens: 237_612,
    streamedStats: state,
  })
  assert.deepEqual(texts(resolved), ['50 tok/s', 'Cache hit 90%', 'Context 59%'])

  // API session where every step was buffered omits bogus tok/s cleanly.
  const bufferedOnly = resolveRunStats(dshValues, {
    isLocal: false,
    measuredTokens: 237_612,
    streamedStats: { decodeMs: 0, decodeTokens: 0, streamedSteps: 0, unstreamedSteps: 12 },
  })
  assert.deepEqual(texts(bufferedOnly), ['Cache hit 90%', 'Context 59%'])

  // Valid non-zero pressure is left untouched by recoverZeroContextPressure.
  const healthy = { pressureTokens: 50_000, projectedTokens: 51_000, contextWindow: 400_000 }
  assert.equal(recoverZeroContextPressure(healthy, 60_000), healthy)

  // registerRunStats absorbs both synchronous throws and async rejections from projections.register
  // while emitting a one-time diagnostic warning instead of failing silently.
  const syncWarnings = []
  assert.doesNotThrow(() => registerRunStats(
    { get: () => ({ register() { throw new Error('duplicate key') } }) },
    (...args) => syncWarnings.push(args),
  ))
  assert.equal(syncWarnings.length, 1)

  const asyncWarnings = []
  assert.doesNotThrow(() => registerRunStats(
    { inject: (_deps, fn) => fn({ sessionProjections: { register: () => Promise.reject(new Error('async fail')) } }) },
    (...args) => asyncWarnings.push(args),
  ))
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(asyncWarnings.length, 1)
})

test('registerRunStats integrates with pinned DSH SessionProjectionRegistry via handle.stateOf without deprecation warnings', async (t) => {
  const ctx = new Context()
  const warnings = []
  ctx.logger = {
    warn: (...args) => warnings.push(args.join(' ')),
    info() {},
    debug() {},
    error() {},
  }
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)

  const readRunStats = registerRunStats(ctx, (...args) => warnings.push(args.join(' ')))
  // Allow the async register() microtask to resolve and bind the projection handle.
  await new Promise(resolve => setTimeout(resolve, 10))

  const projections = ctx.get('sessionProjections')
  const session = await createUnpublishedSession(ctx, { id: SessionId('run-stats-real-dsh') })
  const base = Date.now() - 500
  const ev1 = session.append('assistant/message', {
    turn: 1,
    step: 1,
    message: { role: 'assistant', content: [{ type: 'text', text: 'streamed reply here' }], source: { kind: 'model', provider: 'mock', model: 'm1' } },
    usage: { inputTokens: 100, outputTokens: 20 },
    stream: [{
      type: 'text-chunks',
      time0: base,
      index: 0,
      dt: [100, 100, 100, 100],
      texts: ['str', 'eam', 'ed ', 'rep', 'ly here'],
    }],
  }, { surfaceOp: 'append' })
  session.append('assistant/message', {
    turn: 1,
    step: 2,
    message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(200) }], source: { kind: 'model', provider: 'mock', model: 'm1' } },
    usage: { inputTokens: 120, outputTokens: 200 },
    stream: [{ type: 'text-chunks', time0: Date.now() - 5, index: 0, dt: [], texts: ['x'.repeat(200)] }],
  }, { surfaceOp: 'append' })

  const state = readRunStats(session, projections)
  assert.deepEqual(state, {
    decodeMs: ev1.time - base,
    decodeTokens: 20,
    streamedSteps: 1,
    unstreamedSteps: 1,
  })
  // Using handle.stateOf(session) must NOT trigger DSH's deprecated stateOf(session, key) warning.
  assert.equal(warnings.some(msg => msg.includes('deprecated')), false, `unexpected deprecation warning: ${warnings.join('; ')}`)
  assert.deepEqual(warnings, [])
})
