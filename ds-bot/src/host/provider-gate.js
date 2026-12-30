// Adaptive per-provider concurrency and priority gate on `llm/stream`.
//
// Healthy providers run unbounded (`limit = Infinity`) with zero artificial cap.
// Only when a provider exhibits concrete congestion under concurrent load (TIMEOUT,
// RATE_LIMIT, SERVER/overload, or TRANSPORT while >=2 streams overlap) does its
// concurrency window tighten (AIMD) and prioritize interactive user DMs ahead of
// group fan-out, restart-resumed turns, and background auxiliary calls. Cold
// restart-resumed turns also pace one at a time per provider so startup recovery
// never reproduces a multi-Bot thundering herd.
import { carrierKeyOf } from '@deepseek-ai/dsh-scope'
import { carryPrefixReusableCompaction } from './cache-prefix.js'
import { SOURCE_KIND } from './constants.js'
import { isContextOnlySource } from './context-messages.js'
import { isOverloadFailure, normalizeFailureCode } from './overload.js'
import { rootOf, serviceOf, unwrapService } from './services.js'

const DEFAULT_RECOVERY_WINDOW_MS = 60_000
// A stream that yields no chunk for this long is treated as a dead lease. Keep this
// generous: slow reasoning models may legitimately think for minutes, while a hung
// transport holding an AIMD slot starves every other request for that provider.
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 10 * 60_000
const CONGESTION_CODES = new Set(['TIMEOUT', 'RATE_LIMIT', 'SERVER', 'TRANSPORT'])
// Interactive and turn-blocking auxiliary purposes with tight user/turn timeouts
// that must never be starved behind pure background chores (`auxPaced`).
const BLOCKING_AUX_PURPOSES = new Set([
  'approval-review',
  'aside',
  'auto-review',
  'browser-task',
  'compaction',
  'handoff',
  'memory-ask',
  'provider-test',
  'settings-intent',
  'steward',
])
// Only blocking-aux purposes that can genuinely run nested inside an active
// foreground `llm/stream` interceptor for the same session need same-session
// re-entrancy (`hasActiveSession`) to avoid self-deadlock at `limit = 1`.
// Independent UI/panel/tool-phase requests (`memory-ask`, `approval-review`,
// `settings-intent`, `provider-test`, `browser-task`, `auto-review`, `aside`)
// cannot self-deadlock on the session's active stream and must obey
// `blockingAuxPaced`, `state.limit`, and `blockingSlotsFull` uniformly across
// `pi-ai` and non-`pi-ai` routes.
const REENTRANT_BLOCKING_AUX_PURPOSES = new Set([
  'compaction',
  'handoff',
  'steward',
])
// DSH synchronous subagent delegation tools (`turns.js` SUBAGENT_TOOLS).
const SUBAGENT_DELEGATION_TOOLS = new Set(['subagent', 'subagent_fork'])
const STICKY_AUX_SUBAGENTS_MAX = 512
const PENDING_SUBAGENTS_MAX = 512
const FOREGROUND_SUBAGENTS_MAX = 512
const ENDED_SUBAGENTS_MAX = 512
// Preserve active entries, queued waiters, and learned congestion windows across
// in-place plugin reloads without mutating DSH services.
const GATE_STORES_KEY = Symbol.for('ds-bot:provider-gate-stores')
const gateStores = () => (globalThis[GATE_STORES_KEY] ??= new WeakMap())
// Mark signal-rewritten requests dispatched through `ctx.llm.stream` so neither
// `provider-gate` nor earlier DS Bot `llm/stream` hooks re-process them on re-entry.
const REWRITTEN_REQUESTS_KEY = Symbol.for('ds-bot:provider-gate-rewritten')
const rewrittenRequests = () => (globalThis[REWRITTEN_REQUESTS_KEY] ??= new WeakMap())

export const isProviderGateRewritten = options => (
  options !== null && typeof options === 'object' && rewrittenRequests().has(options)
)

export const providerGateOriginalOf = options => (
  options !== null && typeof options === 'object' ? rewrittenRequests().get(options) : undefined
)

function combineAbortSignals(turnSignal, idleSignal) {
  if (turnSignal === undefined || turnSignal === null) {
    return { signal: idleSignal, cleanup: () => {} }
  }
  if (turnSignal instanceof AbortSignal && typeof AbortSignal.any === 'function') {
    return { signal: AbortSignal.any([turnSignal, idleSignal]), cleanup: () => {} }
  }
  // Duck-typed AbortSignal (used by unit test doubles): forward via a linked controller.
  const bridge = new AbortController()
  if (turnSignal.aborted) {
    bridge.abort(turnSignal.reason)
    return { signal: bridge.signal, cleanup: () => {} }
  }
  if (idleSignal.aborted) {
    bridge.abort(idleSignal.reason)
    return { signal: bridge.signal, cleanup: () => {} }
  }
  const cleanup = () => {
    turnSignal.removeEventListener?.('abort', onTurn)
    idleSignal.removeEventListener('abort', onIdle)
  }
  const onTurn = () => {
    cleanup()
    if (!bridge.signal.aborted) bridge.abort(turnSignal.reason)
  }
  const onIdle = () => {
    cleanup()
    if (!bridge.signal.aborted) bridge.abort(idleSignal.reason)
  }
  turnSignal.addEventListener?.('abort', onTurn, { once: true })
  idleSignal.addEventListener('abort', onIdle, { once: true })
  return { signal: bridge.signal, cleanup }
}

function canMutateSignal(options) {
  if (options === null || typeof options !== 'object' || Object.isFrozen(options)) return false
  const desc = Object.getOwnPropertyDescriptor(options, 'signal')
  if (desc === undefined) return Object.isExtensible(options)
  return desc.writable === true
}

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
  const makeStore = () => ({
    providers: new Map(),
    auxSubagents: new Set(),
    pendingSubagents: new Map(),
    foregroundSubagents: new Map(),
    endedSubagents: new Set(),
    nextSeq: 0,
    activeRt: undefined,
    lastRecoveryWindowMs: DEFAULT_RECOVERY_WINDOW_MS,
    lastIdleTimeoutMs: DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  })
  if (key === undefined) return makeStore()
  const stores = gateStores()
  let store = stores.get(key)
  if (store === undefined) {
    store = makeStore()
    stores.set(key, store)
  } else {
    if (!(store.auxSubagents instanceof Set)) store.auxSubagents = new Set()
    if (!(store.pendingSubagents instanceof Map)) {
      // Older registrations could come from a parent call alone. Recheck those ancestors.
      store.pendingSubagents = new Map()
      store.foregroundSubagents = new Map()
    }
    if (!(store.endedSubagents instanceof Set)) store.endedSubagents = new Set()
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

const isBackgroundDmSource = (source) => {
  if (source === undefined || source === null) return false
  if (source.kind === 'event' || source.kind === 'schedule' || source.kind === 'code-mode') return true
  if (source.kind === SOURCE_KIND && (source.role === 'event' || source.form === 'event')) return true
  return false
}

function currentTurnUserSources(rt, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  const session = serviceOf(rt.ctx, 'sessions')?.get?.(sessionId)
  if (session === undefined || typeof session.eventAt !== 'function' || !Number.isInteger(session.seq)) return undefined
  const waking = []
  const raw = []
  for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
    const ev = session.eventAt(seq)
    if (ev?.type === 'turn/start') return { waking, raw }
    if (ev?.type === 'turn/end') return undefined
    if (ev?.type === 'user/message') {
      const source = ev.data?.source ?? ev.data?.message?.source
      raw.push(source)
      if (!isContextOnlySource(source)) waking.push(source)
    }
  }
  return undefined
}

function fallbackTurnUserMessages(messages) {
  const lastAnswer = messages.findLastIndex((msg, idx) => msg?.role === 'assistant'
    && messages[idx + 1]?.role !== 'tool'
    && !(Array.isArray(msg.content) && msg.content.some(b => b?.type === 'tool-call' || b?.type === 'tool_use')))
  return messages.slice(lastAnswer + 1).filter(msg => msg?.role === 'user')
}

function isResumeOpeningRequest(rt, options, logicalSessionId, currentSources) {
  const messages = Array.isArray(options?.messages) ? options.messages : []
  const since = messages.findLastIndex(msg => msg?.role === 'assistant' || msg?.role === 'tool') + 1
  const turnUsers = messages.slice(since).filter(msg => msg?.role === 'user' && !isContextOnlySource(msg.source))
  if (turnUsers.length === 0) return false
  // Prefer the current open turn's consumed inputs from the live session so an unanswered
  // user prompt from a silently-interrupted earlier turn never masks a restart continuation,
  // while fresh user input arriving in the recovery turn still bypasses resume pacing.
  if (currentSources !== undefined && currentSources.waking.length > 0) {
    return currentSources.waking.every(isResumeSource)
  }
  // Fallback when no live session event log is attached: the latest waking user message must
  // be a restart continuation (a fresh user message after it disqualifies resume pacing).
  return isResumeSource(turnUsers.at(-1)?.source)
}

function isBackgroundDmTurn(options, currentSources) {
  if (currentSources !== undefined) {
    if (currentSources.waking.length > 0) {
      return currentSources.waking.every(isBackgroundDmSource)
    }
    return currentSources.raw.some(source => source?.kind === 'code-mode')
  }
  const messages = Array.isArray(options?.messages) ? options.messages : []
  if (messages.length === 0) return false
  const turnUsers = fallbackTurnUserMessages(messages)
  const waking = turnUsers.filter(msg => !isContextOnlySource(msg.source))
  if (waking.length > 0) {
    return waking.every(msg => isBackgroundDmSource(msg.source))
  }
  return turnUsers.some(msg => msg.source?.kind === 'code-mode')
}

function hasActiveSession(state, sessionId, { matchLegacy = true } = {}) {
  if (typeof sessionId !== 'string' || sessionId === '' || !(state?.active instanceof Set)) return false
  for (const entry of state.active) {
    if (entry?.isAux === true) continue
    // Legacy entries inherited across cross-version hot reloads lack `logicalSessionId`
    // as an own property; treat them conservatively as matching so same-session blocking
    // aux never self-deadlocks against an unknown in-flight stream.
    if (!entry || typeof entry !== 'object' || !Object.hasOwn(entry, 'logicalSessionId')) {
      if (matchLegacy) return true
      continue
    }
    if (entry.logicalSessionId === sessionId) return true
  }
  return false
}

function hasActiveForegroundSession(store, state, sessionId) {
  if (hasActiveSession(state, sessionId, { matchLegacy: false })) return true
  if (store?.providers instanceof Map) {
    for (const providerState of store.providers.values()) {
      if (providerState !== state && hasActiveSession(providerState, sessionId, { matchLegacy: false })) return true
    }
  }
  return false
}

function markStickyAuxSubagent(store, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return
  if (store === undefined || store === null || typeof store !== 'object') return
  if (!(store.auxSubagents instanceof Set)) store.auxSubagents = new Set()
  store.auxSubagents.delete(sessionId)
  store.auxSubagents.add(sessionId)
  while (store.auxSubagents.size > STICKY_AUX_SUBAGENTS_MAX) {
    store.auxSubagents.delete(store.auxSubagents.values().next().value)
  }
}

function rememberPendingSubagent(store, childId, parentId) {
  if (typeof childId !== 'string' || childId === '') return
  if (store === undefined || store === null || typeof store !== 'object') return
  if (!(store.pendingSubagents instanceof Map)) store.pendingSubagents = new Map()
  store.pendingSubagents.delete(childId)
  store.pendingSubagents.set(childId, parentId)
  while (store.pendingSubagents.size > PENDING_SUBAGENTS_MAX) {
    store.pendingSubagents.delete(store.pendingSubagents.keys().next().value)
  }
}

function rememberForegroundSubagent(store, childId, parentId) {
  if (typeof childId !== 'string' || childId === '' || typeof parentId !== 'string' || parentId === '') return
  if (store === undefined || store === null || typeof store !== 'object') return
  if (store.auxSubagents instanceof Set && store.auxSubagents.has(childId)) return
  if (!(store.foregroundSubagents instanceof Map)) store.foregroundSubagents = new Map()
  store.foregroundSubagents.delete(childId)
  store.foregroundSubagents.set(childId, parentId)
  while (store.foregroundSubagents.size > FOREGROUND_SUBAGENTS_MAX) {
    store.foregroundSubagents.delete(store.foregroundSubagents.keys().next().value)
  }
}

function markEndedSubagent(store, childId) {
  if (typeof childId !== 'string' || childId === '') return
  if (store === undefined || store === null || typeof store !== 'object') return
  if (!(store.endedSubagents instanceof Set)) store.endedSubagents = new Set()
  store.endedSubagents.delete(childId)
  store.endedSubagents.add(childId)
  while (store.endedSubagents.size > ENDED_SUBAGENTS_MAX) {
    store.endedSubagents.delete(store.endedSubagents.values().next().value)
  }
}

function firstNonEmptyId(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value !== '') return value
  }
  return undefined
}

function addNonEmptyIds(target, ...values) {
  for (const value of values) {
    if (typeof value === 'string' && value !== '') target.add(value)
  }
}

// Counts unsettled synchronous delegation tool calls (`subagent` / `subagent_fork`,
// either direct `tool/call` or PTC `tool/ptc-dispatch-start`) inside an open turn
// (`turn/start` without a subsequent `turn/end`). Returns 0 when the agent is
// explicitly non-running or when no open-turn delegation evidence exists.
function pendingDelegationCountInOpenTurn(rt, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return 0
  const agents = serviceOf(rt.ctx, 'agents')
  const hasAgentsService = typeof agents?.get === 'function'
  const agent = hasAgentsService ? agents.get(sessionId) : undefined
  if (hasAgentsService && (agent === undefined || (typeof agent.status === 'string' && agent.status !== 'running'))) {
    return 0
  }
  const session = agent?.session ?? serviceOf(rt.ctx, 'sessions')?.get?.(sessionId)
  if (session === undefined || session === null) return 0

  const useEventAt = typeof session.eventAt === 'function' && Number.isInteger(session.seq) && session.seq > 0
  let snapshot
  if (!useEventAt) {
    if (typeof session.snapshotEvents === 'function') {
      try { snapshot = session.snapshotEvents() } catch { return 0 }
    } else if (Array.isArray(session.events)) {
      snapshot = session.events
    }
    if (!Array.isArray(snapshot) || snapshot.length === 0) return 0
  }

  const count = useEventAt ? session.seq : snapshot.length
  const settledDirect = new Set()
  // A dispatch result with a subCallId settles only that child, never its siblings.
  const settledPtc = new Set()
  const settledOuter = new Set()
  let pendingDelegations = 0
  let sawTurnStart = false

  for (let i = count - 1; i >= 0; i -= 1) {
    const ev = useEventAt ? session.eventAt(i) : snapshot[i]
    if (ev === undefined || ev === null) continue
    if (ev.type === 'turn/end') return 0
    if (ev.type === 'turn/start') {
      sawTurnStart = true
      break
    }
    if (ev.type === 'tool/result') {
      const msg = ev.data?.message
      addNonEmptyIds(settledDirect, msg?.toolCallId, msg?.source?.callId, ev.data?.callId, ev.data?.toolCallId, ev.data?.id)
    } else if (ev.type === 'tool/ptc-dispatch') {
      const subCallId = firstNonEmptyId(ev.data?.subCallId)
      if (subCallId !== undefined) settledPtc.add(subCallId)
      else addNonEmptyIds(settledOuter, ev.data?.callId, ev.data?.id)
    } else if (ev.type === 'tool/call') {
      const name = String(ev.data?.name ?? '')
      if (SUBAGENT_DELEGATION_TOOLS.has(name)) {
        const callId = firstNonEmptyId(ev.data?.callId, ev.data?.toolCallId, ev.data?.id)
        if (callId === undefined || !settledDirect.has(callId)) pendingDelegations += 1
      }
    } else if (ev.type === 'tool/ptc-dispatch-start') {
      const name = String(ev.data?.name ?? '')
      if (SUBAGENT_DELEGATION_TOOLS.has(name)) {
        const subCallId = firstNonEmptyId(ev.data?.subCallId)
        const settled = subCallId === undefined
          ? settledOuter.has(firstNonEmptyId(ev.data?.callId, ev.data?.id))
          : settledPtc.has(subCallId)
        if (!settled) pendingDelegations += 1
      }
    }
  }
  return sawTurnStart ? pendingDelegations : 0
}

function hasPendingDelegationInOpenTurn(rt, sessionId) {
  return pendingDelegationCountInOpenTurn(rt, sessionId) > 0
}

function isKnownTeamOrAgentSession(rt, sessionId) {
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

function workspaceListOf(rt) {
  const registry = serviceOf(rt.ctx, 'workspaceRegistry')
  if (registry === undefined || typeof registry.list !== 'function') return undefined
  try {
    const list = registry.list()
    return Array.isArray(list) ? list : undefined
  } catch {
    return undefined
  }
}

function isWorkspaceSession(workspaces, sessionId) {
  if (!Array.isArray(workspaces) || typeof sessionId !== 'string' || sessionId === '') return false
  return workspaces.some(ws => Array.isArray(ws?.sessionIds) && ws.sessionIds.includes(sessionId))
}

function hasActiveTeamSessions(rt) {
  return (rt.chatOwners?.size ?? 0) > 0
    || (rt.groupOwners?.size ?? 0) > 0
    || (rt.taskOwners?.size ?? 0) > 0
    || (rt.roomOwners?.size ?? 0) > 0
    || (rt.pastOwners?.size ?? 0) > 0
    || Object.keys(rt.state?.bots ?? {}).length > 0
    || Object.keys(rt.state?.rooms ?? {}).length > 0
    || Object.keys(rt.state?.agents ?? {}).length > 0
}

function isForegroundRootSession(rt, sessionId, store) {
  if (typeof sessionId !== 'string' || sessionId === '') return true
  if (store?.auxSubagents?.has(sessionId) || store?.pendingSubagents?.has(sessionId) || store?.endedSubagents?.has(sessionId)) {
    return false
  }
  const session = serviceOf(rt.ctx, 'sessions')?.get?.(sessionId)
  if (isSubagentObject(session)) return false
  if (isKnownTeamOrAgentSession(rt, sessionId)) return true
  const workspaces = workspaceListOf(rt)
  if (isWorkspaceSession(workspaces, sessionId)) return true
  if (Array.isArray(workspaces) && workspaces.length > 0) return false
  if (!hasActiveTeamSessions(rt)) return true
  return typeof session?.header?.cwd === 'string' && session.header.cwd !== ''
}

function isSubagentObject(session) {
  return session?.origin === 'subagent' || session?.header?.origin === 'subagent'
}

function syncForegroundAncestorChain(rt, store, state, sessions, startSession, seen, startDepth = 0) {
  let current = startSession
  for (let depth = startDepth; depth < 8; depth += 1) {
    const parentId = current?.header?.parentSession ?? current?.parentSession
    if (typeof parentId !== 'string' || parentId === '' || seen.has(parentId)) return undefined
    seen.add(parentId)
    if (store?.auxSubagents?.has(parentId) || store?.endedSubagents?.has(parentId)) return undefined
    // Every ancestor link must NOT currently be streaming an LLM call and MUST be
    // waiting on an unsettled synchronous delegation tool call in an open turn.
    if (hasActiveForegroundSession(store, state, parentId) || !hasPendingDelegationInOpenTurn(rt, parentId)) {
      return undefined
    }
    if (store?.foregroundSubagents instanceof Map && store.foregroundSubagents.has(parentId)) {
      return verifyRegisteredForegroundChain(rt, store, state, sessions, store.foregroundSubagents.get(parentId), seen, depth + 1)
    }
    const parent = sessions?.get?.(parentId)
    if (!isSubagentObject(parent)) {
      return isForegroundRootSession(rt, parentId, store) ? parentId : undefined
    }
    if (store?.pendingSubagents?.has(parentId)) {
      return undefined
    }
    current = parent
  }
  return undefined
}

function verifyRegisteredForegroundChain(rt, store, state, sessions, startParentId, seen, startDepth = 0) {
  let parentId = startParentId
  for (let depth = startDepth; depth < 8; depth += 1) {
    if (typeof parentId !== 'string' || parentId === '' || seen.has(parentId)) return undefined
    seen.add(parentId)
    if (store?.auxSubagents?.has(parentId) || store?.endedSubagents?.has(parentId)) return undefined
    const nextRegistered = store?.foregroundSubagents instanceof Map
      ? store.foregroundSubagents.get(parentId)
      : undefined
    if (nextRegistered !== undefined) {
      parentId = nextRegistered
      continue
    }
    const parent = sessions?.get?.(parentId)
    if (!isSubagentObject(parent)) {
      return isForegroundRootSession(rt, parentId, store) ? parentId : undefined
    }
    if (store?.pendingSubagents?.has(parentId)) {
      return undefined
    }
    if (hasActiveForegroundSession(store, state, parentId) || !hasPendingDelegationInOpenTurn(rt, parentId)) {
      return undefined
    }
    return syncForegroundAncestorChain(rt, store, state, sessions, parent, seen, depth + 1)
  }
  return undefined
}

function syncForegroundAncestorOfSubagent(rt, store, state, sessionId) {
  const sessions = serviceOf(rt.ctx, 'sessions')
  const registeredParent = store?.foregroundSubagents instanceof Map
    ? store.foregroundSubagents.get(sessionId)
    : undefined
  if (registeredParent !== undefined) {
    // DSH async activation (`tool/call` -> `subagent/start` -> `tools/result`
    // `{ kind: 'activation', subagentId }` -> `tool/result` -> parent `turn/end`):
    // stay foreground until `subagent/end` while the ancestor chain reaches a
    // foreground root (and the child itself has not transitioned non-running).
    const childAgent = serviceOf(rt.ctx, 'agents')?.get?.(sessionId)
    if (typeof childAgent?.status === 'string' && childAgent.status !== 'running') return undefined
    return verifyRegisteredForegroundChain(rt, store, state, sessions, registeredParent, new Set([sessionId]), 0)
  }
  if (sessions === undefined || typeof sessions.get !== 'function') return undefined
  return syncForegroundAncestorChain(rt, store, state, sessions, sessions.get(sessionId), new Set([sessionId]), 0)
}

function hasImageContent(options) {
  const messages = Array.isArray(options?.messages) ? options.messages : []
  return messages.some(msg => Array.isArray(msg?.content) && msg.content.some(block => block?.type === 'image'))
}

function isBlockingOwnRequest(options) {
  const sid = options?.sessionId
  if (typeof sid === 'string' && (sid.startsWith('h:approval:') || sid.startsWith('h:browser-task:') || sid.startsWith('h:settings:'))) return true
  return hasImageContent(options)
}

function classifyRequest(rt, options, state, store) {
  const logicalSessionId = rt.originalSessionId?.(options) ?? options?.sessionId
  if (options?.purpose !== undefined) {
    const isBlockingAux = BLOCKING_AUX_PURPOSES.has(options.purpose)
    const canReenter = REENTRANT_BLOCKING_AUX_PURPOSES.has(options.purpose)
    return { priority: isBlockingAux ? 1 : 2, isResume: false, isAux: true, isBlockingAux, canReenter, logicalSessionId }
  }
  if (rt.ownRequest?.(options) === true) {
    const isBlockingAux = isBlockingOwnRequest(options)
    const canReenter = hasImageContent(options)
    return { priority: isBlockingAux ? 1 : 2, isResume: false, isAux: true, isBlockingAux, canReenter, logicalSessionId }
  }
  if (typeof logicalSessionId === 'string' && logicalSessionId !== '') {
    const session = serviceOf(rt.ctx, 'sessions')?.get?.(logicalSessionId)
    if (isSubagentObject(session)) {
      if (store.endedSubagents.has(logicalSessionId) || store.auxSubagents.has(logicalSessionId)) {
        return { priority: 2, isResume: false, isAux: true, isBlockingAux: false, canReenter: false, isSubagentStream: true, logicalSessionId }
      }
      if (store.pendingSubagents.has(logicalSessionId)) {
        // A `subagent/start` names only the child and creator, never which tool
        // call started it. Keep every unverified pending child in non-sticky aux
        // until an exact `tools/result` activation promotes and registers it.
        return { priority: 2, isResume: false, isAux: true, isBlockingAux: false, canReenter: false, isSubagentStream: true, logicalSessionId }
      }
      // Only a subagent whose ancestor chain up to a foreground root is currently
      // waiting on an unsettled synchronous delegation tool (`subagent`/`subagent_fork`)
      // in an open turn keeps foreground priority; idle/background subagents (such as
      // `dsh-mnemon` review or subagents launched during non-delegation tool gaps) are
      // classified as sticky background aux.
      const ancestor = syncForegroundAncestorOfSubagent(rt, store, state, logicalSessionId)
      if (ancestor === undefined) {
        markStickyAuxSubagent(store, logicalSessionId)
        return { priority: 2, isResume: false, isAux: true, isBlockingAux: false, canReenter: false, isSubagentStream: true, logicalSessionId }
      }
      return { priority: 1, isResume: false, isAux: false, isBlockingAux: false, canReenter: false, isSubagentStream: true, logicalSessionId }
    }
    if (!isForegroundRootSession(rt, logicalSessionId, store)) {
      return { priority: 2, isResume: false, isAux: true, isBlockingAux: false, canReenter: false, logicalSessionId }
    }
  }
  const currentSources = currentTurnUserSources(rt, logicalSessionId)
  const isResume = isResumeOpeningRequest(rt, options, logicalSessionId, currentSources)
  if (isResume) return { priority: 2, isResume: true, isAux: false, isBlockingAux: false, canReenter: false, logicalSessionId }
  const isInteractiveDm = typeof logicalSessionId === 'string' && logicalSessionId !== ''
    && rt.chatOwners?.has(logicalSessionId) === true
    && rt.taskOwners?.has(logicalSessionId) !== true
    && rt.groupOwners?.has(logicalSessionId) !== true
    && !isBackgroundDmTurn(options, currentSources)
  return { priority: isInteractiveDm ? 0 : 1, isResume: false, isAux: false, isBlockingAux: false, canReenter: false, logicalSessionId }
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
  const configuredIdle = rt.config?.providerGateIdleTimeoutMs
  if (Number.isFinite(configuredIdle) && configuredIdle > 0) {
    store.lastIdleTimeoutMs = configuredIdle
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

  const syncInFlightCounts = (state) => {
    if (state.active instanceof Set) {
      let fg = 0
      let aux = 0
      let blockingAux = 0
      let resume = 0
      for (const entry of state.active) {
        if (!entry || typeof entry !== 'object') continue
        // Backfill missing flags on legacy entries inherited across hot reloads.
        if (typeof entry.isAux !== 'boolean') entry.isAux = false
        if (typeof entry.isBlockingAux !== 'boolean') entry.isBlockingAux = false
        if (typeof entry.isResume !== 'boolean') entry.isResume = false
        if (!Number.isFinite(entry.peakConcurrency) || entry.peakConcurrency < 1) {
          entry.peakConcurrency = Math.max(1, state.active.size)
        }
        if (entry.isAux === true) {
          aux += 1
          if (entry.isBlockingAux === true) blockingAux += 1
        } else {
          fg += 1
        }
        if (entry.isResume === true) resume += 1
      }
      for (const entry of state.active) {
        if (!entry || typeof entry !== 'object') continue
        if (!Number.isFinite(entry.peakForegroundConcurrency)) {
          entry.peakForegroundConcurrency = entry.isAux === true
            ? 0
            : Math.max(1, fg, entry.peakConcurrency)
        }
      }
      state.foregroundInFlight = fg
      state.auxInFlight = aux
      state.blockingAuxInFlight = blockingAux
      state.resumeInFlight = resume
      state.inFlight = state.active.size
      return
    }
    if (state.inFlight <= 0) {
      state.inFlight = 0
      state.foregroundInFlight = 0
      state.auxInFlight = 0
      state.blockingAuxInFlight = 0
      state.resumeInFlight = 0
    }
  }

  const idleTimeoutMs = () => {
    const configured = store.activeRt?.config?.providerGateIdleTimeoutMs
    if (Number.isFinite(configured) && configured > 0) {
      store.lastIdleTimeoutMs = configured
      return configured
    }
    return store.lastIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS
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
        blockingAuxInFlight: 0,
        resumeInFlight: 0,
        cleanStreak: 0,
        lastCongestedAt: 0,
        lastRecoveryStepAt: 0,
        congestedEpoch: 0,
        auxPaced: false,
        blockingAuxPaced: false,
        auxLastCongestedAt: 0,
        auxLimit: Infinity,
        auxRecoveryStepAt: 0,
        recoveryTimer: undefined,
        recoveryTimerDueAt: 0,
        active: new Set(),
        queue: [],
      }
      providers.set(provider, state)
    } else {
      state.lastRecoveryStepAt ??= 0
      state.auxPaced ??= false
      state.blockingAuxPaced ??= false
      state.blockingAuxInFlight ??= 0
      state.auxLastCongestedAt ??= 0
      state.auxLimit ??= Infinity
      state.auxRecoveryStepAt ??= 0
      state.recoveryTimerDueAt ??= 0
      syncInFlightCounts(state)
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

  const isBgAux = item => item?.isAux === true && item?.isBlockingAux !== true
  const isReentrantBlockingAux = (state, item) => (
    item?.isBlockingAux === true
    && item?.canReenter === true
    && hasActiveSession(state, item.logicalSessionId)
  )
  const isNonReentrantBlockingAux = (state, item) => (
    item?.isBlockingAux === true && !isReentrantBlockingAux(state, item)
  )

  const blockingSlotsFull = state => (
    (state.auxPaced && state.blockingAuxInFlight >= 1)
    || (Number.isFinite(state.auxLimit) && state.blockingAuxInFlight >= state.auxLimit)
  )
  const needsAuxStep = (state, extraReq) => {
    const blocked = item => (isBgAux(item) && state.auxInFlight >= state.auxLimit)
      || (blockingSlotsFull(state) && isNonReentrantBlockingAux(state, item))
    return blocked(extraReq) || state.queue.some(blocked)
  }

  const isWaiterBlockedByLimit = (state, waiter) => {
    if (!Number.isFinite(state.limit)) return false
    if (waiter.isAux) {
      if (waiter.isBlockingAux) {
        if (isReentrantBlockingAux(state, waiter)) return false
        if (state.blockingAuxPaced && state.inFlight > 0) return false
        if (blockingSlotsFull(state)) return false
        return state.inFlight >= state.limit
      }
      if (state.auxPaced) return false
      if (Number.isFinite(state.auxLimit) && state.auxInFlight >= state.auxLimit) return false
      return state.auxInFlight < 1 && state.inFlight >= state.limit
    }
    if (waiter.isResume && state.resumeInFlight >= 1) return false
    return state.inFlight >= state.limit
  }

  const hasLimitBlockedWaiter = (state, extraReq) => (
    (extraReq !== undefined && isWaiterBlockedByLimit(state, extraReq))
    || state.queue.some(waiter => isWaiterBlockedByLimit(state, waiter))
  )

  const nextRecoveryDueAt = (state) => {
    if (state.queue.length === 0) return undefined
    const windowMs = recoveryWindowMs()
    let dueAt
    if (Number.isFinite(state.limit) && state.lastCongestedAt > 0 && hasLimitBlockedWaiter(state)) {
      dueAt = Math.max(state.lastCongestedAt, state.lastRecoveryStepAt) + windowMs
    }
    if (state.auxLastCongestedAt > 0 && (
      (state.auxPaced && state.queue.some(isBgAux))
      || ((state.blockingAuxPaced || blockingSlotsFull(state)) && state.queue.some(waiter => isNonReentrantBlockingAux(state, waiter)))
    )) {
      const auxDue = state.auxLastCongestedAt + windowMs
      dueAt = dueAt === undefined ? auxDue : Math.min(dueAt, auxDue)
    } else if (!state.auxPaced
      && Number.isFinite(state.auxLimit)
      && state.auxRecoveryStepAt > 0
      && needsAuxStep(state)) {
      const auxStepDue = state.auxRecoveryStepAt + windowMs
      dueAt = dueAt === undefined ? auxStepDue : Math.min(dueAt, auxStepDue)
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

  const maybeRecover = (state, now = Date.now(), extraReq = undefined) => {
    const windowMs = recoveryWindowMs()
    if (state.lastCongestedAt > now) state.lastCongestedAt = now
    if (state.lastRecoveryStepAt > now) state.lastRecoveryStepAt = now
    if (state.auxLastCongestedAt > now) state.auxLastCongestedAt = now
    if (state.auxRecoveryStepAt > now) state.auxRecoveryStepAt = now
    let changed = false

    // 1) Background and blocking-aux pacing recovery: step aux concurrency back up from 1
    // instead of releasing an entire backlog onto an active stream, and keep `auxPaced`
    // lifting separated from foreground `state.limit` expansion by one recovery window.
    if ((state.auxPaced || state.blockingAuxPaced) && state.auxLastCongestedAt > 0 && now - state.auxLastCongestedAt >= windowMs) {
      state.auxPaced = false
      state.blockingAuxPaced = false
      state.auxLastCongestedAt = 0
      const queuedBgAux = state.queue.filter(isBgAux).length + (isBgAux(extraReq) ? 1 : 0)
      const queuedBlockingAux = state.queue.filter(w => isNonReentrantBlockingAux(state, w)).length
        + (isNonReentrantBlockingAux(state, extraReq) ? 1 : 0)
      if (state.inFlight > 0 || queuedBgAux > 1 || queuedBlockingAux > 1) {
        state.auxLimit = 1
        state.auxRecoveryStepAt = now
      } else {
        state.auxLimit = Infinity
        state.auxRecoveryStepAt = 0
      }
      changed = true
      // Only stagger foreground limit recovery when either (a) an auxiliary waiter
      // can actually enter under current `state.limit` right now and compete for a
      // real slot, or (b) no foreground waiter is blocked by `state.limit` (so an
      // aux-only queue does not lift `auxPaced` and expand `state.limit` on one tick).
      const isAuxWaiter = w => isBgAux(w) || isNonReentrantBlockingAux(state, w)
      const auxCanEnterNow = (isAuxWaiter(extraReq) && canAdmit(state, extraReq))
        || state.queue.some(w => isAuxWaiter(w) && canAdmit(state, w))
      const hasFgLimitWaiter = (extraReq !== undefined && !extraReq.isAux && isWaiterBlockedByLimit(state, extraReq))
        || state.queue.some(w => !w.isAux && isWaiterBlockedByLimit(state, w))
      if (state.inFlight > 0 && (auxCanEnterNow || (!hasFgLimitWaiter && (queuedBgAux > 0 || queuedBlockingAux > 0)))) {
        if (Number.isFinite(state.limit) && state.lastCongestedAt > 0) state.lastRecoveryStepAt = now
        return true
      }
    } else if (!state.auxPaced && Number.isFinite(state.auxLimit)) {
      const hasQueuedBg = state.queue.some(isBgAux)
      const hasQueuedBlocking = state.queue.some(w => w?.isBlockingAux === true)
      if (state.inFlight === 0 && !hasQueuedBg && !hasQueuedBlocking) {
        if (now - state.auxRecoveryStepAt >= windowMs) {
          state.auxLimit = Infinity
          state.auxRecoveryStepAt = 0
          changed = true
        }
      } else if (needsAuxStep(state, extraReq)
        && now - state.auxRecoveryStepAt >= windowMs) {
        state.auxLimit += 1
        state.auxRecoveryStepAt = now
        changed = true
      }
    }

    // 2) Foreground limit recovery: only reset to Infinity when completely idle (`inFlight === 0`
    // and no queued foreground waiters); while `inFlight > 0`, step up by +1 only when a waiter is
    // genuinely blocked by `state.limit` (never spinning on `isResume` waiters or bursting on empty queue).
    if (!Number.isFinite(state.limit) || state.lastCongestedAt <= 0) return changed
    if (state.inFlight === 0 && !state.queue.some(waiter => !waiter.isAux)) {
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
    if (hasLimitBlockedWaiter(state, extraReq)) {
      state.limit += 1
      state.cleanStreak = 0
      state.lastRecoveryStepAt = now
      return true
    }
    return changed
  }

  const canAdmit = (state, req) => {
    const { isResume, isAux, isBlockingAux } = req
    if (isAux) {
      if (isBlockingAux) {
        if (isReentrantBlockingAux(state, req)) return true
        if (state.blockingAuxPaced && state.inFlight > 0) return false
        if (Number.isFinite(state.limit) && state.inFlight >= state.limit) return false
        if (blockingSlotsFull(state)) return false
        return true
      }
      if (state.auxPaced) {
        return state.foregroundInFlight === 0 && state.auxInFlight < 1
      }
      if (Number.isFinite(state.auxLimit) && state.auxInFlight >= state.auxLimit) return false
      if (Number.isFinite(state.limit)) {
        return state.inFlight < state.limit && state.auxInFlight < 1
      }
      return true
    }
    if (Number.isFinite(state.limit) && state.inFlight >= state.limit) return false
    if (isResume && state.resumeInFlight >= 1) return false
    return true
  }

  const admitEntry = (state, { isResume, isAux, isBlockingAux, isSubagentStream, logicalSessionId }) => {
    const blockingAux = Boolean(isBlockingAux)
    const hadBlockingAux = state.blockingAuxInFlight > 0
    state.inFlight += 1
    if (isAux) {
      state.auxInFlight += 1
      if (blockingAux) state.blockingAuxInFlight += 1
    } else {
      state.foregroundInFlight += 1
    }
    if (isResume) state.resumeInFlight += 1
    const entry = {
      isResume,
      isAux,
      isBlockingAux: blockingAux,
      isSubagentStream: Boolean(isSubagentStream),
      sawBlockingAuxOverlap: hadBlockingAux,
      logicalSessionId,
      epoch: state.congestedEpoch,
      peakConcurrency: state.inFlight,
      peakForegroundConcurrency: state.foregroundInFlight,
    }
    state.active.add(entry)
    for (const active of state.active) {
      const peakC = Number.isFinite(active.peakConcurrency) ? active.peakConcurrency : 0
      const peakFg = Number.isFinite(active.peakForegroundConcurrency) ? active.peakForegroundConcurrency : 0
      if (state.inFlight > peakC) active.peakConcurrency = state.inFlight
      if (state.foregroundInFlight > peakFg) active.peakForegroundConcurrency = state.foregroundInFlight
      if (blockingAux && active !== entry) active.sawBlockingAuxOverlap = true
    }
    return entry
  }

  const drain = (state, { skipRecover = false } = {}) => {
    syncInFlightCounts(state)
    if (!skipRecover) maybeRecover(state)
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

  const acquire = (state, classification, signal, slot) => {
    syncInFlightCounts(state)
    if (signal?.aborted) {
      if (maybeRecover(state)) drain(state, { skipRecover: true })
      else syncRecoveryTimer(state)
      return Promise.resolve(undefined)
    }
    const recovered = maybeRecover(state, Date.now(), classification)
    if (recovered && state.queue.length > 0) {
      drain(state, { skipRecover: true })
    }
    if (canAdmit(state, classification)) {
      const entry = admitEntry(state, classification)
      slot.entry = entry
      syncRecoveryTimer(state)
      return Promise.resolve(entry)
    }
    return new Promise((resolve) => {
      const waiter = {
        priority: classification.priority,
        isResume: classification.isResume,
        isAux: classification.isAux,
        isBlockingAux: classification.isBlockingAux,
        canReenter: Boolean(classification.canReenter),
        isSubagentStream: Boolean(classification.isSubagentStream),
        logicalSessionId: classification.logicalSessionId,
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
    const peakConcurrency = Number.isFinite(entry?.peakConcurrency) ? entry.peakConcurrency : state.inFlight
    if (kind === undefined) return
    const now = Date.now()
    if (peakConcurrency < 2) {
      // Once AIMD has narrowed the window (e.g. limit=1 prevents concurrent admission),
      // a single-stream congestion failure or dead-lease eviction still proves the
      // provider is unhealthy: refresh lastCongestedAt and reset cleanStreak so
      // recovery cannot immediately blow limit back to Infinity.
      if (Number.isFinite(state.limit)) {
        state.lastCongestedAt = now
        state.cleanStreak = 0
      }
      return
    }
    const peakForeground = Number.isFinite(entry?.peakForegroundConcurrency)
      ? entry.peakForegroundConcurrency
      : (entry?.isAux === true ? 0 : Math.max(1, state.foregroundInFlight, peakConcurrency))
    if (entry?.isAux === true || peakForeground < 2) {
      const wasAuxPaced = state.auxPaced
      const wasBlockingAuxPaced = state.blockingAuxPaced
      const touchesBlockingAux = entry?.isBlockingAux === true || entry?.sawBlockingAuxOverlap === true
      state.auxPaced = true
      if (touchesBlockingAux) state.blockingAuxPaced = true
      state.auxLastCongestedAt = now
      state.auxLimit = Infinity
      state.auxRecoveryStepAt = 0
      syncRecoveryTimer(state, now)
      if (!wasAuxPaced || (touchesBlockingAux && !wasBlockingAuxPaced)) {
        store.activeRt?.warn?.(
          'ds-bot: provider %s showed %s under background overlap (concurrency %d); yielding auxiliary streams until healthy',
          state.provider,
          kind,
          peakConcurrency,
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
    const rawBase = Number.isFinite(state.limit)
      ? Math.min(state.limit, peakForeground)
      : peakForeground
    const base = Number.isFinite(rawBase) && rawBase >= 1 ? rawBase : 1
    const nextLimit = kind === 'timeout' ? 1 : Math.max(1, Math.floor(base / 2))
    if (!Number.isFinite(nextLimit)) return
    state.congestedEpoch += 1
    state.limit = Number.isFinite(state.limit) ? Math.min(state.limit, nextLimit) : nextLimit
    syncRecoveryTimer(state, now)
    if (state.limit !== previous) {
      store.activeRt?.warn?.(
        'ds-bot: provider %s showed %s under concurrency %d; pacing concurrent streams to %d until healthy',
        state.provider,
        kind,
        peakForeground,
        state.limit,
      )
    }
  }

  const nextWithAbort = (iterator, signal, idleSignal) => {
    if (signal?.aborted) return Promise.resolve({ aborted: true })
    if (idleSignal?.aborted) return Promise.resolve({ timedOut: true })
    return new Promise((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort)
        idleSignal?.removeEventListener('abort', onIdle)
      }
      const finish = (outcome) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(outcome)
      }
      const fail = (error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }
      const onAbort = () => finish({ aborted: true })
      const onIdle = () => finish({ timedOut: true })
      signal?.addEventListener('abort', onAbort, { once: true })
      idleSignal?.addEventListener('abort', onIdle, { once: true })
      let pending
      try {
        pending = iterator.next()
      } catch (error) {
        fail(error)
        return
      }
      Promise.resolve(pending).then(
        (result) => finish({ aborted: false, result }),
        fail,
      )
    })
  }

  const promoteSubagentInProviders = (childId) => {
    for (const state of providers.values()) {
      let changed = false
      for (const waiter of state.queue) {
        if (waiter.logicalSessionId === childId && waiter.isSubagentStream === true && isBgAux(waiter)) {
          waiter.priority = 1
          waiter.isAux = false
          waiter.isBlockingAux = false
          changed = true
        }
      }
      let upgradedActive = false
      if (state.active instanceof Set) {
        for (const entry of state.active) {
          if (entry && entry.logicalSessionId === childId && entry.isSubagentStream === true && entry.isAux === true && entry.isBlockingAux !== true) {
            entry.isAux = false
            entry.isBlockingAux = false
            upgradedActive = true
            changed = true
          }
        }
      }
      if (upgradedActive) {
        syncInFlightCounts(state)
        for (const active of state.active) {
          if (!active || typeof active !== 'object') continue
          const peakFg = Number.isFinite(active.peakForegroundConcurrency) ? active.peakForegroundConcurrency : 0
          if (state.foregroundInFlight > peakFg) active.peakForegroundConcurrency = state.foregroundInFlight
        }
      }
      if (changed) drain(state)
    }
  }

  ctx.on?.('subagent/start', function (info) {
    const childId = info?.id
    if (typeof childId !== 'string' || childId === '') return
    store.endedSubagents.delete(childId)
    store.auxSubagents.delete(childId)
    // A start identifies a child and its creator, not the tool that started it.
    // Plugin work can share both the carrier and the provider with a delegation.
    const parentId = info.parentSessionId
      ?? serviceOf(ctx, 'sessions')?.get?.(childId)?.header?.parentSession
      ?? carrierKeyOf(this)?.session?.id
    store.foregroundSubagents.delete(childId)
    rememberPendingSubagent(store, childId, parentId)
  })
  ctx.on?.('tools/result', (exec, result) => {
    if (!SUBAGENT_DELEGATION_TOOLS.has(exec?.name) || result?.isError === true) return
    const value = result?.value
    if (value?.kind !== undefined && value.kind !== 'activation') return
    let childId = firstNonEmptyId(value?.subagentId)
    const parentId = exec?.agent?.id ?? exec?.agent?.session?.id
      ?? (childId && serviceOf(ctx, 'sessions')?.get?.(childId)?.header?.parentSession)
    if (typeof parentId !== 'string' || parentId === '') return
    const parentIsForeground = isForegroundRootSession(rt, parentId, store)
      || (store.foregroundSubagents.has(parentId) && !store.auxSubagents.has(parentId) && !store.endedSubagents.has(parentId))
    if (!parentIsForeground) return
    // Current DSH returns the child's model-facing path, older versions return its id.
    if (childId === undefined && value?.kind === 'activation' && firstNonEmptyId(value.name)) {
      const agents = serviceOf(ctx, 'agents')
      const subagents = serviceOf(ctx, 'subagents')
      for (const [id, creator] of store.pendingSubagents) {
        if (creator !== parentId) continue
        const agent = agents?.get?.(id)
        if (agent && subagents?.namesOf?.(agent)?.self === value.name) {
          childId = id
          break
        }
      }
    }
    if (childId === undefined || store.endedSubagents.has(childId)) return
    const creator = store.pendingSubagents.get(childId)
    if (creator !== undefined && creator !== parentId) return
    store.auxSubagents.delete(childId)
    store.pendingSubagents.delete(childId)
    rememberForegroundSubagent(store, childId, parentId)
    promoteSubagentInProviders(childId)
  })
  ctx.on?.('subagent/end', (info) => {
    const childId = info?.id
    if (typeof childId !== 'string' || childId === '') return
    store.foregroundSubagents.delete(childId)
    store.pendingSubagents.delete(childId)
    store.auxSubagents.delete(childId)
    markEndedSubagent(store, childId)
  })

  ctx.on?.('llm/stream', function gateSharedProvider(options, next) {
    if (isProviderGateRewritten(options)) return next()
    const provider = typeof options?.provider === 'string' ? options.provider.trim() : ''
    if (provider === '' || rt.isLocalAgentRoute?.(provider) === true) return next()
    // Follow only the turn's own AbortSignal so in-place plugin reloads never abort
    // live DSH turns that the replacement runtime adopts.
    const signal = options.signal
    const state = stateOf(provider)

    return (async function* gatedStream() {
      if (signal?.aborted) {
        yield abortedChunk('Request aborted before provider dispatch')
        return
      }
      const classification = classifyRequest(rt, options, state, store)
      const slot = { entry: undefined }
      let iterator
      let completed = false
      let recorded = false
      let timedOut = false
      let sawFinish = false
      let idleTimer
      let armedIdleMs = 0
      let cleanupCombinedSignal
      let restoreMutableSignal
      const idleAbort = new AbortController()

      const clearIdle = () => {
        if (idleTimer !== undefined) {
          clearTimeout(idleTimer)
          idleTimer = undefined
        }
      }
      const restoreSignal = () => {
        const restore = restoreMutableSignal
        restoreMutableSignal = undefined
        if (restore !== undefined) restore()
      }
      const cleanupTransportSignal = () => {
        restoreSignal()
        const cleanup = cleanupCombinedSignal
        cleanupCombinedSignal = undefined
        if (cleanup !== undefined) cleanup()
      }
      const releaseSlot = () => {
        clearIdle()
        const entry = slot.entry
        if (entry === undefined) return
        slot.entry = undefined
        state.active.delete(entry)
        syncInFlightCounts(state)
        drain(state)
      }
      const abandon = () => {
        if (iterator === undefined) return
        const victim = iterator
        iterator = undefined
        // Do not await an abandoned stream's return: a hung transport read can leave
        // generator teardown pending past cancellation, which would leak this slot.
        try { void Promise.resolve(victim.return?.(undefined)).catch(() => {}) } catch {}
      }
      const dispatchDownstream = () => {
        const timeoutMs = idleTimeoutMs()
        if (!(timeoutMs > 0)) return next()
        const combined = combineAbortSignals(signal, idleAbort.signal)
        cleanupCombinedSignal = combined.cleanup
        const llm = serviceOf(ctx, 'llm')
        if (typeof llm?.stream === 'function') {
          // DSH freezes `llm/stream` requests, so pass a fresh request with the linked
          // downstream signal through DSH's official re-entry path. The caller's turn
          // `options.signal` is never mutated and stays un-aborted on idle TIMEOUT.
          const copy = { ...options, signal: combined.signal }
          const rewritten = Object.isFrozen(options) ? Object.freeze(copy) : copy
          rewrittenRequests().set(rewritten, options)
          carryPrefixReusableCompaction(options, rewritten)
          return llm.stream(rewritten)
        }
        // Unit test doubles without `ctx.llm.stream`: temporarily bind `options.signal`
        // when mutable so downstream iterators still receive the linked idle signal.
        if (canMutateSignal(options)) {
          const hadOwn = Object.hasOwn(options, 'signal')
          const previous = options.signal
          options.signal = combined.signal
          restoreMutableSignal = () => {
            if (hadOwn) options.signal = previous
            else delete options.signal
          }
        }
        return next()
      }
      const expireIdle = () => {
        if (timedOut || completed || slot.entry === undefined) return
        idleTimer = undefined
        if (signal?.aborted) {
          try {
            idleAbort.abort(signal.reason)
            restoreSignal()
            abandon()
          } finally {
            releaseSlot()
          }
          return
        }
        timedOut = true
        const entry = slot.entry
        if (!sawFinish) {
          store.activeRt?.warn?.(
            'ds-bot: provider %s stream was idle for %dms without chunks; reclaiming its concurrency slot',
            state.provider,
            armedIdleMs,
          )
          if (!recorded) {
            recorded = true
            recordFailure(state, entry, { code: 'TIMEOUT', message: `provider stream idle for ${armedIdleMs}ms` })
          }
        }
        // Abort the downstream HTTP/SSE transport before draining the next waiter so
        // the zombie connection and downstream `usage.js` meter tear down immediately.
        try {
          idleAbort.abort(new Error(`provider stream idle timeout: no chunks for ${armedIdleMs}ms`))
          restoreSignal()
          abandon()
        } finally {
          releaseSlot()
        }
      }
      const armIdle = () => {
        clearIdle()
        if (timedOut || completed) return
        const timeoutMs = idleTimeoutMs()
        if (!(timeoutMs > 0)) return
        armedIdleMs = timeoutMs
        idleTimer = setTimeout(expireIdle, timeoutMs)
        idleTimer.unref?.()
      }
      const timeoutChunk = () => ({
        type: 'finish',
        reason: {
          kind: 'error',
          failure: { code: 'TIMEOUT', message: `provider stream idle timeout: no chunks for ${armedIdleMs}ms` },
        },
      })
      try {
        await acquire(state, classification, signal, slot)
        if (slot.entry === undefined || signal?.aborted) {
          releaseSlot()
          yield abortedChunk('Request aborted while waiting for provider capacity')
          return
        }
        const entry = slot.entry
        store.activeRt?.noteProviderStreamDispatch?.(classification.logicalSessionId)
        const inner = dispatchDownstream()
        iterator = inner[Symbol.asyncIterator]()
        armIdle()
        while (true) {
          if (timedOut) {
            if (!sawFinish) yield timeoutChunk()
            return
          }
          const step = await nextWithAbort(iterator, signal, idleAbort.signal)
          if (timedOut || step.timedOut) {
            if (!sawFinish) yield timeoutChunk()
            return
          }
          if (step.aborted) {
            abandon()
            cleanupTransportSignal()
            releaseSlot()
            if (!sawFinish) yield abortedChunk('Request aborted')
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
          if (value?.type === 'finish') sawFinish = true
          armIdle()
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
        if (timedOut) {
          if (!sawFinish) yield timeoutChunk()
          return
        }
        if (signal?.aborted) {
          abandon()
          cleanupTransportSignal()
          releaseSlot()
          if (!sawFinish) yield abortedChunk('Request aborted')
          return
        }
        if (!recorded && slot.entry !== undefined) {
          recorded = true
          recordFailure(state, slot.entry, error?.failure ?? error)
        }
        throw error
      } finally {
        if (!completed) abandon()
        cleanupTransportSignal()
        releaseSlot()
      }
    })()
  })

  const providerGateSnapshot = () => {
    const out = {}
    for (const [provider, state] of providers) {
      syncInFlightCounts(state)
      if (maybeRecover(state) && state.queue.length > 0) drain(state, { skipRecover: true })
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
        auxLimit: state.auxLimit,
        idleTimeoutMs: idleTimeoutMs(),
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
