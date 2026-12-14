// Background pre-compaction for Bot Sessions (Plan A):
//
// In the must-use zone (default >= lines.check and < lines.hard / midTurnSoft),
// DS Bot fires at most one read-only Checkpoint summary request per (sessionId, epoch)
// while the provider's KV prefix cache is still warm, without mutating the Session
// history. When the part later crosses hard/midTurnSoft or ends its turn and the
// steward picks `compact`, DS Bot verifies exact prefix-seq equality, tool-pairing
// balance, shrink headroom, and target capacity before committing the pre-built
// summary with zero extra LLM calls and keeping all post-watermark messages verbatim.

export const DEFAULT_PRE_COMPACT_RATIO = 1.0
export const PRE_COMPACT_TIMEOUT_MS = 120_000
export const PRE_COMPACT_MIN_PREFIX_TOKENS = 1_500
// Matches DSH BasicCompactionEngine's three-block checkpoint framing + headroom
// reserve (`parts.js` writeCheckpoint budget reserve).
export const PRE_COMPACT_FRAME_HEADROOM = 112

export function resolvePreCompactRatio(preCompactRatio) {
  return typeof preCompactRatio === 'number'
    && Number.isFinite(preCompactRatio)
    && preCompactRatio > 0
    && preCompactRatio <= 1
    ? preCompactRatio
    : DEFAULT_PRE_COMPACT_RATIO
}

export function resolvePreCompactLine(lines, { preCompact, preCompactRatio } = {}) {
  if (preCompact === false) return undefined
  if (!lines
    || !Number.isFinite(lines.check) || lines.check <= 0
    || !Number.isFinite(lines.hard) || lines.hard <= 0) {
    return undefined
  }
  const ratio = resolvePreCompactRatio(preCompactRatio)
  const line = Math.floor(lines.check * ratio)
  if (line <= 0 || line >= lines.hard) return undefined
  return line
}

function leadingSystemIndex(session, surfaceNodes) {
  if (!Array.isArray(surfaceNodes) || surfaceNodes.length === 0 || typeof session?.eventAt !== 'function') {
    return 0
  }
  return session.eventAt(surfaceNodes[0])?.type === 'system/message' ? 1 : 0
}

function surfaceMatchesMeasurement(surfaceNodes, pricedNodes) {
  if (!Array.isArray(surfaceNodes) || !Array.isArray(pricedNodes)) return false
  if (surfaceNodes.length === 0 || surfaceNodes.length !== pricedNodes.length) return false
  for (let i = 0; i < surfaceNodes.length; i += 1) {
    if (pricedNodes[i]?.seq !== surfaceNodes[i]) return false
  }
  return true
}

function computeSurfaceCutBalance(session, surfaceNodes) {
  if (typeof session?.eventAt !== 'function' || !Array.isArray(surfaceNodes) || surfaceNodes.length === 0) {
    return null
  }
  const cutBalanced = Array.from({ length: surfaceNodes.length + 1 }, () => false)
  cutBalanced[0] = true
  let openCalls = 0
  for (let idx = 0; idx < surfaceNodes.length; idx += 1) {
    const event = session.eventAt(surfaceNodes[idx])
    if (event === undefined || event === null) return null
    if (event.type === 'assistant/message') {
      const content = event.data?.message?.content
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block?.type === 'tool-call') openCalls += 1
        }
      }
    } else if (event.type === 'tool/result') {
      openCalls -= 1
      if (openCalls < 0) return null
    }
    cutBalanced[idx + 1] = openCalls === 0
  }
  return cutBalanced
}

// Mirrors DSH BasicCompactionEngine's `selectCompactableRange(session, measurement, 0)`
// used by `engine.compactNow`: retains at least the final surface node and backs up
// to the latest balanced tool-pairing boundary strictly before it.
export function selectCompactNowRange(session, measurement) {
  const surfaceNodes = session?.surface?.nodes
  const pricedNodes = measurement?.nodes
  if (!surfaceMatchesMeasurement(surfaceNodes, pricedNodes)) return null
  const firstIdx = leadingSystemIndex(session, surfaceNodes)
  const cutBalanced = computeSurfaceCutBalance(session, surfaceNodes)
  if (cutBalanced === null) return null
  let keepFromIdx = pricedNodes.length - 1
  if (keepFromIdx <= firstIdx) return null
  while (keepFromIdx > firstIdx && !cutBalanced[keepFromIdx]) keepFromIdx -= 1
  if (keepFromIdx <= firstIdx) return null
  return {
    start: surfaceNodes[firstIdx],
    end: surfaceNodes[keepFromIdx - 1],
  }
}

function snapshotHeadMessages(session, surfaceNodes, firstIdx, endIdx, prefixSeqs) {
  if (typeof session?.deriveEventMessage === 'function') {
    const messages = []
    if (firstIdx === 1) {
      const systemEvent = session.eventAt(surfaceNodes[0])
      const systemMessage = systemEvent ? session.deriveEventMessage(systemEvent) : null
      if (systemMessage !== null && systemMessage !== undefined) messages.push(systemMessage)
    }
    for (const seq of prefixSeqs) {
      const event = session.eventAt(seq)
      const message = event ? session.deriveEventMessage(event) : null
      if (message !== null && message !== undefined) messages.push(message)
    }
    return messages.length > 0 ? Object.freeze(messages) : null
  }
  if (typeof session?.deriveMessages === 'function') {
    const derived = session.deriveMessages()
    if (!Array.isArray(derived) || derived.length === 0) return null
    if (endIdx === surfaceNodes.length - 1) return Object.freeze([...derived])
    const hasSystem = firstIdx === 1 && derived[0]?.role === 'system'
    const count = (hasSystem ? 1 : 0) + prefixSeqs.length
    if (derived.length < count) return null
    return Object.freeze(derived.slice(0, count))
  }
  return null
}

// Selects the latest tool-pairing-balanced prefix `[firstIdx..endIdx]` (skipping any
// leading `system/message`) that has at least 2 surface nodes and meets
// `PRE_COMPACT_MIN_PREFIX_TOKENS`, and synchronously snapshots its `head` messages.
export function selectPreCompactRange(session, measurement) {
  const surfaceNodes = session?.surface?.nodes
  const pricedNodes = measurement?.nodes
  if (!surfaceMatchesMeasurement(surfaceNodes, pricedNodes)) return null
  const firstIdx = leadingSystemIndex(session, surfaceNodes)
  if (surfaceNodes.length - firstIdx < 2) return null
  const cutBalanced = computeSurfaceCutBalance(session, surfaceNodes)
  if (cutBalanced === null || !cutBalanced[firstIdx]) return null

  let endIdx = -1
  for (let idx = surfaceNodes.length - 1; idx >= firstIdx + 1; idx -= 1) {
    if (cutBalanced[idx + 1]) {
      endIdx = idx
      break
    }
  }
  if (endIdx < firstIdx + 1) return null

  const prefixSeqs = surfaceNodes.slice(firstIdx, endIdx + 1)
  if (prefixSeqs.length < 2) return null

  let prefixTokens = 0
  for (let idx = firstIdx; idx <= endIdx; idx += 1) {
    const tokens = pricedNodes[idx]?.tokens
    if (!Number.isFinite(tokens) || tokens < 0) return null
    prefixTokens += tokens
  }
  if (prefixTokens < PRE_COMPACT_MIN_PREFIX_TOKENS) return null

  const head = snapshotHeadMessages(session, surfaceNodes, firstIdx, endIdx, prefixSeqs)
  if (head === null) return null

  return {
    start: surfaceNodes[firstIdx],
    end: surfaceNodes[endIdx],
    prefixSeqs,
    prefixTokens,
    head,
  }
}

// Verifies every safety, consistency, shrink, and capacity invariant before reusing
// a completed pre-compaction entry.
export function evaluatePreCompactHit({
  entry,
  session,
  measurement,
  epoch,
  routeKey,
  target,
  estimateCheckpointTokens,
} = {}) {
  if (!entry || typeof entry !== 'object') return { ok: false, reason: 'missing-entry' }
  if (entry.status !== 'ready') return { ok: false, reason: `status-${entry.status ?? 'unknown'}` }
  const summary = entry.result?.summary
  if (typeof summary !== 'string' || summary.trim() === '') return { ok: false, reason: 'empty-summary' }
  if (entry.epoch !== epoch) return { ok: false, reason: 'epoch-mismatch' }
  if (typeof routeKey !== 'string' || routeKey === '' || entry.routeKey !== routeKey) {
    return { ok: false, reason: 'route-mismatch' }
  }
  if (!Array.isArray(entry.prefixSeqs) || entry.prefixSeqs.length < 2) {
    return { ok: false, reason: 'invalid-prefix' }
  }
  if (!Number.isFinite(target) || target <= 0) return { ok: false, reason: 'invalid-target' }

  const surfaceNodes = session?.surface?.nodes
  const pricedNodes = measurement?.nodes
  if (!surfaceMatchesMeasurement(surfaceNodes, pricedNodes)) {
    return { ok: false, reason: 'surface-measurement-mismatch' }
  }

  const firstIdx = leadingSystemIndex(session, surfaceNodes)
  const bodyLength = surfaceNodes.length - firstIdx
  const prefixLength = entry.prefixSeqs.length
  if (bodyLength < prefixLength) return { ok: false, reason: 'surface-shorter-than-prefix' }
  for (let i = 0; i < prefixLength; i += 1) {
    if (surfaceNodes[firstIdx + i] !== entry.prefixSeqs[i]) {
      return { ok: false, reason: 'prefix-seq-mismatch' }
    }
  }

  const cutBalanced = computeSurfaceCutBalance(session, surfaceNodes)
  if (cutBalanced === null || !cutBalanced[firstIdx] || !cutBalanced[firstIdx + prefixLength]) {
    return { ok: false, reason: 'unbalanced-boundary' }
  }

  let currentPrefixTokens = 0
  for (let idx = firstIdx; idx < firstIdx + prefixLength; idx += 1) {
    const tokens = pricedNodes[idx]?.tokens
    if (!Number.isFinite(tokens) || tokens < 0) return { ok: false, reason: 'invalid-prefix-tokens' }
    currentPrefixTokens += tokens
  }

  const tailStartIdx = firstIdx + prefixLength
  const tailNodeCount = surfaceNodes.length - tailStartIdx
  let tailTokens = 0
  for (let idx = tailStartIdx; idx < surfaceNodes.length; idx += 1) {
    const tokens = pricedNodes[idx]?.tokens
    if (!Number.isFinite(tokens) || tokens < 0) return { ok: false, reason: 'invalid-tail-tokens' }
    tailTokens += tokens
  }

  const checkpointTokens = typeof estimateCheckpointTokens === 'function'
    ? estimateCheckpointTokens(summary)
    : NaN
  if (!Number.isFinite(checkpointTokens) || checkpointTokens < 0) {
    return { ok: false, reason: 'invalid-checkpoint-tokens' }
  }

  // Must strictly shrink under DSH BasicCompactionEngine's framed checkpoint check.
  if (!(currentPrefixTokens > checkpointTokens + PRE_COMPACT_FRAME_HEADROOM)) {
    return { ok: false, reason: 'insufficient-shrink' }
  }

  // Must leave both the retained tail + checkpoint AND the full projected surface below target.
  if (!(tailTokens + checkpointTokens < target)) {
    return { ok: false, reason: 'tail-exceeds-target' }
  }
  const systemTokens = firstIdx === 1 && Number.isFinite(pricedNodes[0]?.tokens) ? pricedNodes[0].tokens : 0
  const projectedTotal = Number.isFinite(measurement?.totalTokens)
    ? Math.max(0, measurement.totalTokens - currentPrefixTokens + checkpointTokens)
    : systemTokens + tailTokens + checkpointTokens
  if (!(projectedTotal < target)) {
    return { ok: false, reason: 'projected-total-exceeds-target' }
  }

  return {
    ok: true,
    tailNodeCount,
    tailTokens,
    currentPrefixTokens,
    checkpointTokens,
  }
}

// Volatile in-process single-slot state per sessionId. Guarantees at most one attempt
// per (sessionId, epoch), swallows background failures to prevent unhandledRejection,
// bounds every in-flight request with an unref'd timeout, and aborts cleanly on invalidate.
const ABORTED_SENTINEL = Symbol('pre-compact-aborted')

export function createPreCompactionManager({ timeoutMs = PRE_COMPACT_TIMEOUT_MS } = {}) {
  const entries = new Map()
  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : PRE_COMPACT_TIMEOUT_MS

  function invalidate(sessionId, reason = 'invalidated') {
    if (typeof sessionId !== 'string' || sessionId === '') return false
    const entry = entries.get(sessionId)
    if (entry === undefined) return false
    entries.delete(sessionId)
    if (entry.timeoutTimer !== undefined) {
      clearTimeout(entry.timeoutTimer)
      entry.timeoutTimer = undefined
    }
    if (!entry.controller.signal.aborted) {
      entry.controller.abort(new Error(`pre-compaction invalidated: ${reason}`))
    }
    return true
  }

  function invalidateAll(reason = 'disposed') {
    for (const sessionId of Array.from(entries.keys())) {
      invalidate(sessionId, reason)
    }
    entries.clear()
  }

  function canStart(sessionId, epoch) {
    if (typeof sessionId !== 'string' || sessionId === '') return false
    const existing = entries.get(sessionId)
    if (existing !== undefined && existing.epoch === epoch) return false
    return true
  }

  function start({ sessionId, epoch, routeKey, range, run }) {
    if (!canStart(sessionId, epoch) || !range || typeof run !== 'function') return null
    if (entries.has(sessionId)) invalidate(sessionId, 'epoch-changed')

    const controller = new AbortController()
    const entry = {
      sessionId,
      epoch,
      routeKey,
      range: { start: range.start, end: range.end },
      prefixSeqs: [...range.prefixSeqs],
      prefixTokens: range.prefixTokens,
      head: range.head,
      controller,
      status: 'running',
      promise: undefined,
      result: undefined,
      error: undefined,
      startedAt: Date.now(),
      completedAt: undefined,
      timeoutTimer: undefined,
    }
    entries.set(sessionId, entry)

    const timeoutTimer = setTimeout(() => {
      if (entries.get(sessionId) === entry && entry.status === 'running') {
        controller.abort(new Error('pre-compaction timed out'))
      }
    }, effectiveTimeoutMs)
    timeoutTimer.unref?.()
    entry.timeoutTimer = timeoutTimer

    let onAbort
    const abortRace = new Promise((resolve) => {
      onAbort = () => resolve(ABORTED_SENTINEL)
      controller.signal.addEventListener('abort', onAbort, { once: true })
    })
    const runPromise = Promise.resolve().then(() => run(controller.signal))
    // Prevent late rejections after abort/timeout from surfacing as unhandledRejection.
    runPromise.catch(() => {})

    entry.promise = Promise.race([runPromise, abortRace])
      .then((result) => {
        if (entries.get(sessionId) !== entry) return entry
        if (result === ABORTED_SENTINEL || controller.signal.aborted || !result || typeof result.summary !== 'string' || result.summary.trim() === '') {
          entry.status = 'failed'
          entry.completedAt = Date.now()
          return entry
        }
        entry.status = 'ready'
        entry.result = result
        entry.completedAt = Date.now()
        return entry
      })
      .catch((error) => {
        if (entries.get(sessionId) === entry) {
          entry.status = 'failed'
          entry.error = error
          entry.completedAt = Date.now()
        }
        return entry
      })
      .finally(() => {
        controller.signal.removeEventListener('abort', onAbort)
        if (entry.timeoutTimer !== undefined) {
          clearTimeout(entry.timeoutTimer)
          entry.timeoutTimer = undefined
        }
      })

    return entry
  }

  function get(sessionId) {
    return typeof sessionId === 'string' && sessionId !== '' ? entries.get(sessionId) : undefined
  }

  async function awaitReady(sessionId, { epoch, routeKey, signal, maxWaitMs } = {}) {
    const entry = get(sessionId)
    if (entry === undefined) return undefined
    if (epoch !== undefined && entry.epoch !== epoch) {
      invalidate(sessionId, 'epoch-mismatch')
      return undefined
    }
    if (routeKey !== undefined && entry.routeKey !== routeKey) {
      invalidate(sessionId, 'route-mismatch')
      return undefined
    }
    if (entry.status !== 'running') return entry
    if (signal?.aborted) return undefined

    let onAbort
    let waitTimer
    const racers = [entry.promise]
    // While a caller actively awaits an in-flight pre-compaction, keep the entry's
    // timeout timer ref'd so Node 22 cannot prematurely end the event loop. Timer
    // `.ref()`/`.unref()` are not counted operations, so concurrent waiters share one
    // reference count: only the first waiter (0 -> 1) refs, and only the last one
    // settling (1 -> 0) unrefs — an early abort can never strip the keep-alive the
    // remaining waiters still need, and once everyone is gone background work never
    // blocks process exit.
    entry.activeWaiters = (entry.activeWaiters ?? 0) + 1
    if (entry.activeWaiters === 1) entry.timeoutTimer?.ref?.()
    if (signal !== undefined) {
      racers.push(new Promise((resolve) => {
        onAbort = () => resolve(undefined)
        signal.addEventListener('abort', onAbort, { once: true })
      }))
    }
    if (Number.isFinite(maxWaitMs) && maxWaitMs > 0) {
      racers.push(new Promise((resolve) => {
        waitTimer = setTimeout(() => resolve(undefined), maxWaitMs)
      }))
    }
    try {
      await Promise.race(racers)
    } finally {
      entry.activeWaiters = Math.max(0, (entry.activeWaiters ?? 1) - 1)
      if (entry.activeWaiters === 0) entry.timeoutTimer?.unref?.()
      if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
      if (waitTimer !== undefined) clearTimeout(waitTimer)
    }
    if (signal?.aborted) return undefined
    const current = entries.get(sessionId)
    return current === entry ? current : undefined
  }

  return {
    canStart,
    start,
    get,
    awaitReady,
    invalidate,
    invalidateAll,
    size: () => entries.size,
  }
}
