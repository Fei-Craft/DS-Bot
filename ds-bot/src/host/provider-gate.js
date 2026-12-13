// Adaptive per-provider concurrency and priority gate on `llm/stream`.
//
// Healthy providers run unbounded (`limit = Infinity`) with zero artificial cap.
// Only when a provider exhibits concrete congestion under concurrent load (TIMEOUT,
// RATE_LIMIT, SERVER/overload, or TRANSPORT while >=2 streams overlap) does its
// concurrency window tighten (AIMD) and prioritize interactive user DMs ahead of
// group fan-out, restart-resumed turns, and background auxiliary calls. Cold
// restart-resumed turns also pace one at a time per provider so startup recovery
// never reproduces a multi-Bot thundering herd.
import { SOURCE_KIND } from './constants.js'
import { isContextOnlySource } from './context-messages.js'
import { isOverloadFailure, normalizeFailureCode } from './overload.js'
import { rootOf, serviceOf, unwrapService } from './services.js'

const DEFAULT_RECOVERY_WINDOW_MS = 60_000
const CONGESTION_CODES = new Set(['TIMEOUT', 'RATE_LIMIT', 'SERVER', 'TRANSPORT'])
// Preserve active entries, queued waiters, and learned congestion windows across
// in-place plugin reloads without mutating DSH services.
const GATE_STORES_KEY = Symbol.for('ds-bot:provider-gate-stores')
const gateStores = () => (globalThis[GATE_STORES_KEY] ??= new WeakMap())

// Prefer the application root context so all plugin fibers share one gate store.
// Under Cordis strict inject (DSH 0.2.3+) reading `ctx.root` throws, so fall back
// to the unwrapped `llm` service object (Cordis wraps each read in a fresh proxy,
// so unwrapping preserves identity across in-place plugin reloads). The final
// `ctx` fallback is only for synthetic test stubs with no `llm` service.
function storeKeyOf(ctx) {
  const root = rootOf(ctx)
  if (root !== undefined) return root
  const llm = unwrapService(serviceOf(ctx, 'llm'))
  if (llm !== undefined && typeof llm === 'object' && llm !== null) return llm
  return typeof ctx === 'object' && ctx !== null ? ctx : undefined
}

function storeOf(ctx) {
  const key = storeKeyOf(ctx)
  if (key === undefined) return { providers: new Map(), nextSeq: 0, activeRt: undefined, lastRecoveryWindowMs: DEFAULT_RECOVERY_WINDOW_MS }
  const stores = gateStores()
  let store = stores.get(key)
  if (store === undefined) {
    store = { providers: new Map(), nextSeq: 0, activeRt: undefined, lastRecoveryWindowMs: DEFAULT_RECOVERY_WINDOW_MS }
    stores.set(key, store)
  }
  return store
}

function congestionKind(failure) {
  if (failure === undefined || failure === null) return undefined
  const code = failure.code === 'PI_AI_ERROR' && isOverloadFailure(failure)
    ? 'SERVER'
    : normalizeFailureCode(failure)
  if (!CONGESTION_CODES.has(code)) return undefined
  return code === 'TIMEOUT' ? 'timeout' : 'overload'
}

const isResumeSource = source => source?.kind === SOURCE_KIND
  && (source.resumed === true || source.role === 'resume')

function currentTurnUserSources(rt, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  const session = serviceOf(rt.ctx, 'sessions')?.get?.(sessionId)
  if (session === undefined || typeof session.eventAt !== 'function' || !Number.isInteger(session.seq)) return undefined
  const sources = []
  for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
    const ev = session.eventAt(seq)
    if (ev?.type === 'turn/start') return sources
    if (ev?.type === 'turn/end') return undefined
    if (ev?.type === 'user/message') {
      const source = ev.data?.source ?? ev.data?.message?.source
      if (!isContextOnlySource(source)) sources.push(source)
    }
  }
  return undefined
}

function isResumeOpeningRequest(rt, options, logicalSessionId) {
  const messages = Array.isArray(options?.messages) ? options.messages : []
  const since = messages.findLastIndex(msg => msg?.role === 'assistant' || msg?.role === 'tool') + 1
  const turnUsers = messages.slice(since).filter(msg => msg?.role === 'user' && !isContextOnlySource(msg.source))
  if (turnUsers.length === 0) return false
  // Prefer the current open turn's consumed inputs from the live session so an unanswered
  // user prompt from a silently-interrupted earlier turn never masks a restart continuation,
  // while fresh user input arriving in the recovery turn still bypasses resume pacing.
  const currentSources = currentTurnUserSources(rt, logicalSessionId)
  if (currentSources !== undefined && currentSources.length > 0) {
    return currentSources.every(isResumeSource)
  }
  // Fallback when no live session event log is attached: the latest waking user message must
  // be a restart continuation (a fresh user message after it disqualifies resume pacing).
  return isResumeSource(turnUsers.at(-1)?.source)
}

function isSubagentSession(rt, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return false
  const session = serviceOf(rt.ctx, 'sessions')?.get?.(sessionId)
  return session?.origin === 'subagent' || session?.header?.origin === 'subagent'
}

function isKnownForegroundSession(rt, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return false
  return rt.isTeamSession?.(sessionId) === true
    || rt.isBotSession?.(sessionId) === true
    || rt.agentOf?.(sessionId) !== undefined
    || rt.chatOwners?.has(sessionId) === true
    || rt.groupOwners?.has(sessionId) === true
    || rt.taskOwners?.has(sessionId) === true
    || rt.roomOwners?.has(sessionId) === true
    || rt.pastOwners?.has(sessionId) === true
}

function isExternalPluginSession(rt, sessionId) {
  const hasOwnershipIndex = typeof rt.isTeamSession === 'function'
    || typeof rt.isBotSession === 'function'
    || typeof rt.agentOf === 'function'
    || (rt.chatOwners?.size ?? 0) > 0
    || (rt.groupOwners?.size ?? 0) > 0
    || (rt.taskOwners?.size ?? 0) > 0
    || (rt.roomOwners?.size ?? 0) > 0
    || (rt.pastOwners?.size ?? 0) > 0
  if (!hasOwnershipIndex) return false
  return !isKnownForegroundSession(rt, sessionId)
}

function classifyRequest(rt, options) {
  const logicalSessionId = rt.originalSessionId?.(options) ?? options?.sessionId
  const isAux = options?.purpose !== undefined
    || rt.ownRequest?.(options) === true
    || isSubagentSession(rt, logicalSessionId)
    || isExternalPluginSession(rt, logicalSessionId)
  const isResume = !isAux && isResumeOpeningRequest(rt, options, logicalSessionId)
  if (isAux || isResume) return { priority: 2, isResume, isAux, logicalSessionId }
  const isInteractiveDm = typeof logicalSessionId === 'string' && logicalSessionId !== ''
    && rt.chatOwners?.has(logicalSessionId) === true
    && rt.taskOwners?.has(logicalSessionId) !== true
    && rt.groupOwners?.has(logicalSessionId) !== true
  return { priority: isInteractiveDm ? 0 : 1, isResume: false, isAux: false, logicalSessionId }
}

function abortedChunk(message = 'Request aborted') {
  return {
    type: 'finish',
    reason: {
      kind: 'aborted',
      failure: { code: 'ABORTED', message },
    },
  }
}

export function install(rt) {
  const { ctx } = rt
  const store = storeOf(ctx)
  store.activeRt = rt
  const configuredWindow = rt.config?.providerGateRecoveryMs
  if (Number.isFinite(configuredWindow) && configuredWindow > 0) {
    store.lastRecoveryWindowMs = configuredWindow
  }
  const { providers } = store

  const recoveryWindowMs = () => {
    const configured = store.activeRt?.config?.providerGateRecoveryMs
    if (Number.isFinite(configured) && configured > 0) {
      store.lastRecoveryWindowMs = configured
      return configured
    }
    return store.lastRecoveryWindowMs ?? DEFAULT_RECOVERY_WINDOW_MS
  }

  const stateOf = (provider) => {
    let state = providers.get(provider)
    if (state === undefined) {
      state = {
        provider,
        limit: Infinity,
        inFlight: 0,
        foregroundInFlight: 0,
        auxInFlight: 0,
        resumeInFlight: 0,
        cleanStreak: 0,
        lastCongestedAt: 0,
        lastRecoveryStepAt: 0,
        congestedEpoch: 0,
        auxPaced: false,
        auxLastCongestedAt: 0,
        recoveryTimer: undefined,
        recoveryTimerDueAt: 0,
        active: new Set(),
        queue: [],
      }
      providers.set(provider, state)
    } else {
      state.foregroundInFlight ??= state.inFlight
      state.auxInFlight ??= 0
      state.lastRecoveryStepAt ??= 0
      state.auxPaced ??= false
      state.auxLastCongestedAt ??= 0
      state.recoveryTimerDueAt ??= 0
    }
    return state
  }

  const clearRecoveryTimer = (state) => {
    if (state.recoveryTimer !== undefined) {
      clearTimeout(state.recoveryTimer)
      state.recoveryTimer = undefined
    }
    state.recoveryTimerDueAt = 0
  }

  const nextRecoveryDueAt = (state) => {
    if (state.queue.length === 0) return undefined
    const windowMs = recoveryWindowMs()
    let dueAt
    const fgBlocked = Number.isFinite(state.limit)
      && state.lastCongestedAt > 0
      && state.queue.some(waiter => (
        waiter.isAux
          ? (state.foregroundInFlight > 0 || state.auxInFlight >= 1 || state.inFlight >= state.limit)
          : (state.foregroundInFlight >= state.limit && !(waiter.isResume && state.resumeInFlight >= 1))
      ))
    if (fgBlocked) {
      dueAt = Math.max(state.lastCongestedAt, state.lastRecoveryStepAt) + windowMs
    }
    const auxBlocked = state.auxPaced
      && state.auxLastCongestedAt > 0
      && state.queue.some(waiter => waiter.isAux)
    if (auxBlocked) {
      const auxDue = state.auxLastCongestedAt + windowMs
      dueAt = dueAt === undefined ? auxDue : Math.min(dueAt, auxDue)
    }
    return dueAt
  }

  const syncRecoveryTimer = (state, now = Date.now()) => {
    const dueAt = nextRecoveryDueAt(state)
    if (dueAt === undefined) {
      clearRecoveryTimer(state)
      return
    }
    if (state.recoveryTimer !== undefined && state.recoveryTimerDueAt === dueAt) return
    clearRecoveryTimer(state)
    const delay = Math.min(recoveryWindowMs(), Math.max(1, dueAt - now))
    state.recoveryTimerDueAt = dueAt
    state.recoveryTimer = setTimeout(() => {
      state.recoveryTimer = undefined
      state.recoveryTimerDueAt = 0
      drain(state)
    }, delay)
    state.recoveryTimer.unref?.()
  }

  const maybeRecover = (state, now = Date.now()) => {
    const windowMs = recoveryWindowMs()
    if (state.lastCongestedAt > now) state.lastCongestedAt = now
    if (state.lastRecoveryStepAt > now) state.lastRecoveryStepAt = now
    if (state.auxLastCongestedAt > now) state.auxLastCongestedAt = now
    let changed = false
    if (state.auxPaced && state.auxLastCongestedAt > 0 && now - state.auxLastCongestedAt >= windowMs) {
      state.auxPaced = false
      state.auxLastCongestedAt = 0
      changed = true
    }
    if (!Number.isFinite(state.limit) || state.lastCongestedAt <= 0) return changed
    if (state.inFlight === 0 && state.queue.length === 0) {
      if (now - state.lastCongestedAt >= windowMs) {
        state.limit = Infinity
        state.cleanStreak = 0
        state.lastCongestedAt = 0
        state.lastRecoveryStepAt = 0
        changed = true
      }
      return changed
    }
    const lastMark = Math.max(state.lastCongestedAt, state.lastRecoveryStepAt)
    if (now - lastMark < windowMs) return changed
    if (!state.queue.some(waiter => !waiter.isAux)) {
      state.limit = Infinity
      state.cleanStreak = 0
      state.lastCongestedAt = 0
      state.lastRecoveryStepAt = 0
      return true
    }
    state.limit += 1
    state.cleanStreak = 0
    state.lastRecoveryStepAt = now
    return true
  }

  const canAdmit = (state, { isResume, isAux }) => {
    if (isAux) {
      if (Number.isFinite(state.limit)) {
        if (state.foregroundInFlight > 0 || state.auxInFlight >= 1 || state.inFlight >= state.limit) return false
        return true
      }
      if (state.auxPaced) {
        if (state.foregroundInFlight > 0 || state.auxInFlight >= 1) return false
        return true
      }
      return true
    }
    if (state.foregroundInFlight >= state.limit) return false
    if (isResume && state.resumeInFlight >= 1) return false
    return true
  }

  const admitEntry = (state, { isResume, isAux }) => {
    state.inFlight += 1
    if (isAux) state.auxInFlight += 1
    else state.foregroundInFlight += 1
    if (isResume) state.resumeInFlight += 1
    const entry = {
      isResume,
      isAux,
      epoch: state.congestedEpoch,
      peakConcurrency: state.inFlight,
      peakForegroundConcurrency: state.foregroundInFlight,
    }
    state.active.add(entry)
    for (const active of state.active) {
      if (state.inFlight > active.peakConcurrency) active.peakConcurrency = state.inFlight
      if (state.foregroundInFlight > active.peakForegroundConcurrency) active.peakForegroundConcurrency = state.foregroundInFlight
    }
    return entry
  }

  const drain = (state) => {
    maybeRecover(state)
    while (state.queue.length > 0) {
      let pickedIndex = -1
      for (let i = 0; i < state.queue.length; i += 1) {
        const candidate = state.queue[i]
        if (!canAdmit(state, candidate)) continue
        if (pickedIndex === -1) {
          pickedIndex = i
          continue
        }
        const best = state.queue[pickedIndex]
        if (candidate.priority < best.priority || (candidate.priority === best.priority && candidate.seq < best.seq)) {
          pickedIndex = i
        }
      }
      if (pickedIndex === -1) break
      const [waiter] = state.queue.splice(pickedIndex, 1)
      waiter.cleanup()
      if (waiter.signal?.aborted) {
        waiter.resolve(undefined)
        continue
      }
      const entry = admitEntry(state, waiter)
      waiter.slot.entry = entry
      waiter.resolve(entry)
    }
    syncRecoveryTimer(state)
  }

  const acquire = (state, { priority, isResume, isAux }, signal, slot) => {
    maybeRecover(state)
    if (signal?.aborted) {
      syncRecoveryTimer(state)
      return Promise.resolve(undefined)
    }
    if (canAdmit(state, { isResume, isAux })) {
      const entry = admitEntry(state, { isResume, isAux })
      slot.entry = entry
      syncRecoveryTimer(state)
      return Promise.resolve(entry)
    }
    return new Promise((resolve) => {
      const waiter = {
        priority,
        isResume,
        isAux,
        seq: ++store.nextSeq,
        signal,
        slot,
        resolve,
        cleanup: () => signal?.removeEventListener('abort', onAbort),
      }
      function onAbort() {
        const idx = state.queue.indexOf(waiter)
        if (idx !== -1) state.queue.splice(idx, 1)
        waiter.cleanup()
        syncRecoveryTimer(state)
        resolve(undefined)
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      state.queue.push(waiter)
      syncRecoveryTimer(state)
    })
  }

  const recordSuccess = (state, entry) => {
    if (entry?.isAux) return
    if (!Number.isFinite(state.limit)) return
    state.cleanStreak += 1
    if (state.cleanStreak >= Math.max(2, state.limit)) {
      state.limit += 1
      state.cleanStreak = 0
    }
  }

  const recordFailure = (state, entry, failure) => {
    const kind = congestionKind(failure)
    if (kind === undefined || entry.peakConcurrency < 2) return
    const now = Date.now()
    if (entry.isAux || entry.peakForegroundConcurrency < 2) {
      const wasAuxPaced = state.auxPaced
      state.auxPaced = true
      state.auxLastCongestedAt = now
      syncRecoveryTimer(state, now)
      if (!wasAuxPaced) {
        store.activeRt?.warn?.(
          'ds-bot: provider %s showed %s under background overlap (concurrency %d); yielding auxiliary streams until healthy',
          state.provider,
          kind,
          entry.peakConcurrency,
        )
      }
      return
    }
    state.lastCongestedAt = now
    state.lastRecoveryStepAt = 0
    state.cleanStreak = 0
    if (entry.epoch < state.congestedEpoch && (kind !== 'timeout' || state.limit <= 1)) {
      syncRecoveryTimer(state, now)
      return
    }
    const previous = state.limit
    const base = Number.isFinite(state.limit)
      ? Math.min(state.limit, entry.peakForegroundConcurrency)
      : entry.peakForegroundConcurrency
    const nextLimit = kind === 'timeout' ? 1 : Math.max(1, Math.floor(base / 2))
    state.congestedEpoch += 1
    state.limit = Number.isFinite(state.limit) ? Math.min(state.limit, nextLimit) : nextLimit
    syncRecoveryTimer(state, now)
    if (state.limit !== previous) {
      store.activeRt?.warn?.(
        'ds-bot: provider %s showed %s under concurrency %d; pacing concurrent streams to %d until healthy',
        state.provider,
        kind,
        entry.peakForegroundConcurrency,
        state.limit,
      )
    }
  }

  const nextWithAbort = (iterator, signal) => {
    if (signal === undefined) {
      return iterator.next().then(result => ({ aborted: false, result }))
    }
    if (signal.aborted) return Promise.resolve({ aborted: true })
    return new Promise((resolve, reject) => {
      const onAbort = () => resolve({ aborted: true })
      signal.addEventListener('abort', onAbort, { once: true })
      iterator.next().then(
        (result) => {
          signal.removeEventListener('abort', onAbort)
          resolve({ aborted: false, result })
        },
        (error) => {
          signal.removeEventListener('abort', onAbort)
          reject(error)
        },
      )
    })
  }

  ctx.on?.('llm/stream', function gateSharedProvider(options, next) {
    const provider = typeof options?.provider === 'string' ? options.provider.trim() : ''
    if (provider === '' || rt.isLocalAgentRoute?.(provider) === true) return next()
    // Follow only the turn's own AbortSignal so in-place plugin reloads never abort
    // live DSH turns that the replacement runtime adopts.
    const signal = options.signal
    const state = stateOf(provider)
    const classification = classifyRequest(rt, options)

    return (async function* gatedStream() {
      if (signal?.aborted) {
        yield abortedChunk('Request aborted before provider dispatch')
        return
      }
      const slot = { entry: undefined }
      let iterator
      let completed = false
      let recorded = false
      try {
        await acquire(state, classification, signal, slot)
        const entry = slot.entry
        if (entry === undefined || signal?.aborted) {
          yield abortedChunk('Request aborted while waiting for provider capacity')
          return
        }
        store.activeRt?.noteProviderStreamDispatch?.(classification.logicalSessionId)
        const inner = next()
        iterator = inner[Symbol.asyncIterator]()
        while (true) {
          const step = await nextWithAbort(iterator, signal)
          if (step.aborted) {
            yield abortedChunk('Request aborted')
            return
          }
          const { done, value } = step.result
          if (done) {
            completed = true
            if (!recorded) {
              recorded = true
              recordSuccess(state, entry)
            }
            return
          }
          if (value?.type === 'finish' && !recorded) {
            recorded = true
            const kind = value.reason?.kind
            if (kind === 'error') {
              recordFailure(state, entry, value.reason?.failure)
            } else if (kind === 'stop' || kind === 'tool-calls' || kind === 'max-tokens') {
              recordSuccess(state, entry)
            }
          }
          yield value
        }
      } catch (error) {
        if (!signal?.aborted && !recorded && slot.entry !== undefined) {
          recorded = true
          recordFailure(state, slot.entry, error?.failure ?? error)
        }
        throw error
      } finally {
        if (!completed && iterator !== undefined) {
          // Do not await an abandoned stream's return: a hung transport read can leave
          // generator teardown pending past cancellation, which would leak this slot.
          try {
            void Promise.resolve(iterator.return?.(undefined)).catch(() => {})
          } catch {}
        }
        if (slot.entry !== undefined) {
          const entry = slot.entry
          slot.entry = undefined
          state.active.delete(entry)
          state.inFlight = Math.max(0, state.inFlight - 1)
          if (entry.isAux) state.auxInFlight = Math.max(0, state.auxInFlight - 1)
          else state.foregroundInFlight = Math.max(0, state.foregroundInFlight - 1)
          if (entry.isResume) state.resumeInFlight = Math.max(0, state.resumeInFlight - 1)
          drain(state)
        }
      }
    })()
  })

  const providerGateSnapshot = () => {
    const out = {}
    for (const [provider, state] of providers) {
      if (maybeRecover(state) && state.queue.length > 0) drain(state)
      else syncRecoveryTimer(state)
      out[provider] = {
        limit: state.limit,
        inFlight: state.inFlight,
        foregroundInFlight: state.foregroundInFlight,
        auxInFlight: state.auxInFlight,
        resumeInFlight: state.resumeInFlight,
        queued: state.queue.length,
        cleanStreak: state.cleanStreak,
        auxPaced: state.auxPaced,
      }
    }
    return out
  }

  ctx.effect?.(() => () => {
    // Keep active entries, queued waiters, and congestion limits intact in the host store so
    // an in-place plugin reload hands off seamlessly without bursting queued streams.
    if (store.activeRt === rt) store.activeRt = undefined
  }, 'ds-bot: provider concurrency gate')

  Object.assign(rt, { providerGateSnapshot })
}
