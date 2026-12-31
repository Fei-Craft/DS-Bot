// Host-side accuracy guards for `run-stats` and `contextPressure`:
// 1. A host-only DSH session projection (`dsBotRunStats`) that accumulates
//    decode timing only from genuinely streamed, single-call `assistant/message`
//    steps — excluding buffered whole-response bursts, unstreamed hidden-reasoning
//    steps whose thinking time landed in TTFT, and multi-call aggregated usage.
// 2. Local CLI normalization that replaces cumulative DSH `contextPressure` with
//    per-step CLI occupancy and omits unmeasurable CLI decode speed.
// 3. Recovery when a failed zero-usage `assistant/attempt` zeroes out DSH's
//    `contextPressure.pressureTokens` on an API session that still has measured
//    context tokens.

export const RUN_STATS_PROJECTION_KEY = 'dsBotRunStats'

const MIN_STREAM_SPAN_MS = 50
const MAX_TOKENS_PER_CHUNK = 12
const MIN_CHARS_PER_TOKEN = 0.5

const positiveInt = value => (Number.isSafeInteger(value) && value > 0 ? value : undefined)
const nonNegativeInt = value => (Number.isSafeInteger(value) && value >= 0 ? value : undefined)
const nonNegativeNum = value => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null)

function usageOutputTokens(usage) {
  if (usage === null || typeof usage !== 'object') return null
  const value = usage.outputTokens
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

// Inspect one durable `assistant/message` event and decide whether its
// `event.time - firstTokenTime` genuinely measures streaming decode speed for
// `event.data.usage.outputTokens`. Returns `null` when the message carries no
// positive output-token usage.
export function streamDecodeSample(event) {
  if (event?.type !== 'assistant/message') return null
  const usage = event.data?.usage
  const outputTokens = usageOutputTokens(usage)
  if (outputTokens === null) return null

  // Usage aggregated across multiple internal model calls (e.g. a Local CLI turn)
  // never maps to a single streaming decode span.
  if (Number.isSafeInteger(usage.calls) && usage.calls > 1) return { streamed: false }

  const stream = event.data?.stream
  if (!Array.isArray(stream) || typeof event.time !== 'number' || !Number.isFinite(event.time)) {
    return { streamed: false }
  }

  let firstTokTime = null
  let lastTokTime = null
  let chunks = 0
  let streamedChars = 0
  let sawReasoningStream = false

  const note = (time, charLen) => {
    if (typeof time !== 'number' || !Number.isFinite(time)) return false
    if (firstTokTime === null || time < firstTokTime) firstTokTime = time
    if (lastTokTime === null || time > lastTokTime) lastTokTime = time
    chunks += 1
    streamedChars += charLen
    return true
  }

  for (const record of stream) {
    if (record === null || typeof record !== 'object') continue
    if (record.type === 'text-chunks' || record.type === 'reasoning-chunks') {
      if (typeof record.time0 !== 'number' || !Number.isFinite(record.time0)) continue
      const texts = Array.isArray(record.texts) ? record.texts : []
      const dt = Array.isArray(record.dt) ? record.dt : []
      let time = record.time0
      for (let i = 0; i < texts.length; i += 1) {
        if (i > 0) time += typeof dt[i - 1] === 'number' && Number.isFinite(dt[i - 1]) && dt[i - 1] > 0 ? dt[i - 1] : 0
        const fragment = texts[i]
        if (typeof fragment === 'string' && fragment.length > 0 && note(time, fragment.length) && record.type === 'reasoning-chunks') {
          sawReasoningStream = true
        }
      }
    } else if (record.type === 'tool-call-chunks') {
      if (typeof record.time0 !== 'number' || !Number.isFinite(record.time0)) continue
      const args = Array.isArray(record.args) ? record.args : []
      const dt = Array.isArray(record.dt) ? record.dt : []
      const hasName = typeof record.name === 'string' && record.name.length > 0
      const count = Math.max(args.length, hasName ? 1 : 0)
      let time = record.time0
      for (let i = 0; i < count; i += 1) {
        if (i > 0) time += typeof dt[i - 1] === 'number' && Number.isFinite(dt[i - 1]) && dt[i - 1] > 0 ? dt[i - 1] : 0
        const nameLen = i === 0 && hasName ? record.name.length : 0
        const argLen = typeof args[i] === 'string' ? args[i].length : 0
        if (nameLen + argLen > 0) note(time, nameLen + argLen)
      }
    } else if (record.type === 'chunk' && record.chunk !== null && typeof record.chunk === 'object') {
      const chunk = record.chunk
      if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
        if (typeof chunk.text === 'string' && chunk.text.length > 0 && note(record.time, chunk.text.length) && chunk.type === 'reasoning-delta') {
          sawReasoningStream = true
        }
      } else if (chunk.type === 'tool-call-delta') {
        const len = (typeof chunk.name === 'string' ? chunk.name.length : 0)
          + (typeof chunk.argumentsDelta === 'string' ? chunk.argumentsDelta.length : 0)
        if (len > 0) note(record.time, len)
      }
    }
  }

  // When reasoning tokens were billed without any streamed reasoning chunks,
  // their generation time elapsed during TTFT before `firstTokTime`, so only
  // the remaining visible output tokens belong to `decodeMs`.
  const reasoningTokens = nonNegativeNum(usage.reasoningTokens) ?? 0
  const decodeTokens = reasoningTokens > 0 && !sawReasoningStream
    ? outputTokens - reasoningTokens
    : outputTokens
  if (decodeTokens <= 0) return { streamed: false }

  if (firstTokTime === null || lastTokTime === null) return { streamed: false }
  const decodeMs = Math.max(0, event.time - firstTokTime)
  const spanMs = Math.max(0, lastTokTime - firstTokTime)
  if (decodeMs <= 0 || spanMs < MIN_STREAM_SPAN_MS) return { streamed: false }
  if (chunks < 2 || decodeTokens / chunks > MAX_TOKENS_PER_CHUNK) return { streamed: false }
  if (streamedChars < decodeTokens * MIN_CHARS_PER_TOKEN) return { streamed: false }

  return { streamed: true, decodeMs, decodeTokens }
}

const runStatsStateSchema = {
  parse(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('ds-bot run-stats projection state is not an object')
    }
    const decodeMs = nonNegativeNum(value.decodeMs)
    const decodeTokens = nonNegativeNum(value.decodeTokens)
    const streamedSteps = nonNegativeInt(value.streamedSteps)
    const unstreamedSteps = nonNegativeInt(value.unstreamedSteps)
    if (decodeMs === null || decodeTokens === null || streamedSteps === undefined || unstreamedSteps === undefined) {
      throw new Error('ds-bot run-stats projection state has invalid counters')
    }
    return { decodeMs, decodeTokens, streamedSteps, unstreamedSteps }
  },
}

export const runStatsProjection = {
  key: RUN_STATS_PROJECTION_KEY,
  stateVersion: 1,
  stateSchema: runStatsStateSchema,
  init() {
    return { decodeMs: 0, decodeTokens: 0, streamedSteps: 0, unstreamedSteps: 0 }
  },
  apply(state, event) {
    if (event?.type !== 'assistant/message') return state
    const sample = streamDecodeSample(event)
    if (sample === null) return state
    if (!sample.streamed) return { ...state, unstreamedSteps: state.unstreamedSteps + 1 }
    return {
      decodeMs: state.decodeMs + sample.decodeMs,
      decodeTokens: state.decodeTokens + sample.decodeTokens,
      streamedSteps: state.streamedSteps + 1,
      unstreamedSteps: state.unstreamedSteps,
    }
  },
}

export function registerRunStats(ctx, warn) {
  let handle
  let warned = false
  const report = (error) => {
    if (warned) return
    warned = true
    warn?.('ds-bot: failed to register %s projection: %s', RUN_STATS_PROJECTION_KEY, error?.message ?? error)
  }
  const register = (projections, scopeCtx) => {
    if (typeof projections?.register !== 'function') return
    let active = true
    let localHandle
    scopeCtx?.effect?.(() => () => {
      active = false
      if (localHandle !== undefined && handle === localHandle) handle = undefined
    })
    try {
      void Promise.resolve(projections.register(runStatsProjection)).then(
        (resolved) => {
          if (!active || typeof resolved?.stateOf !== 'function') return
          localHandle = resolved
          handle = resolved
        },
        report,
      )
    } catch (error) {
      report(error)
    }
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['sessionProjections'], (projectionCtx) => { register(projectionCtx.sessionProjections, projectionCtx) })
  } else {
    register(ctx.get?.('sessionProjections'), ctx)
  }
  return (session, projections) => {
    if (session == null) return undefined
    if (typeof handle?.stateOf === 'function') {
      try {
        return handle.stateOf(session)
      } catch {
        return undefined
      }
    }
    if (typeof projections?.stateOf === 'function') {
      try {
        return projections.stateOf(session, RUN_STATS_PROJECTION_KEY)
      } catch {
        return undefined
      }
    }
    return undefined
  }
}

export function stripDecodeSpeed(stats) {
  if (stats === null || stats === undefined || typeof stats !== 'object') return stats
  if (!Object.hasOwn(stats, 'decodeMs') && !Object.hasOwn(stats, 'decodeTokens')) return stats
  const { decodeMs: _decodeMs, decodeTokens: _decodeTokens, ...rest } = stats
  return rest
}

// A failed or aborted `assistant/attempt` can emit an all-zero usage chunk, which
// overwrites DSH's `contextPressure.pressureTokens` to 0 even though the session
// still carries measured context. Recover from `tokenMeter`'s anchor/surface count.
export function recoverZeroContextPressure(pressure, measuredTokens) {
  if (pressure === null || pressure === undefined || typeof pressure !== 'object') return pressure
  if (pressure.pressureTokens !== 0) return pressure
  const recovered = positiveInt(measuredTokens)
  const contextWindow = positiveInt(pressure.contextWindow)
  if (recovered === undefined || contextWindow === undefined) return pressure
  return {
    ...pressure,
    pressureTokens: recovered,
    projectedTokens: recovered,
  }
}

// Local CLI agents run many internal tool steps inside one DSH turn, so their
// `assistant/message.usage` carries cumulative billed tokens and intermediate
// bridged tool steps carry no usage at all. Replace DSH's cumulative
// `contextPressure` with the CLI's per-step occupancy (or omit when stale/missing),
// and omit unmeasurable DSH decode speed.
export function runStatsValues(values, localContext) {
  if (values === null || values === undefined || typeof values !== 'object') return values
  const used = localContext?.stale === true ? undefined : nonNegativeInt(localContext?.used)
  const contextWindow = positiveInt(localContext?.size) ?? positiveInt(values.contextPressure?.contextWindow)
  const sessionStats = stripDecodeSpeed(values.sessionStats)
  return {
    ...values,
    ...(values.sessionStats !== undefined ? { sessionStats } : {}),
    contextPressure: used !== undefined && contextWindow !== undefined
      ? { pressureTokens: used, projectedTokens: used, contextWindow }
      : undefined,
  }
}

export function resolveRunStats(values, { isLocal = false, localContext, measuredTokens, streamedStats } = {}) {
  if (values === null || values === undefined || typeof values !== 'object') return values
  if (isLocal) return runStatsValues(values, localContext)

  let next = values
  const recovered = recoverZeroContextPressure(values.contextPressure, measuredTokens)
  if (recovered !== values.contextPressure) {
    next = { ...next, contextPressure: recovered }
  }

  const totalSamples = (streamedStats?.streamedSteps ?? 0) + (streamedStats?.unstreamedSteps ?? 0)
  if (totalSamples > 0) {
    if (streamedStats.streamedSteps > 0 && streamedStats.decodeMs > 0 && streamedStats.decodeTokens > 0) {
      next = {
        ...next,
        sessionStats: {
          ...next.sessionStats,
          decodeMs: streamedStats.decodeMs,
          decodeTokens: streamedStats.decodeTokens,
        },
      }
    } else if (next.sessionStats !== undefined) {
      next = {
        ...next,
        sessionStats: stripDecodeSpeed(next.sessionStats),
      }
    }
  }

  return next
}
