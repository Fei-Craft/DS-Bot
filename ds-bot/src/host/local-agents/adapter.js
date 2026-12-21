// The LlmAdapter that serves every local-agent route. A DS Bot Bot whose model
// is one of these routes answers through a local agent CLI instead of a model
// API: the loop, Sessions, tools and approvals are the ordinary ones; this
// adapter turns each request into a prompt for the CLI session the Session is
// mapped to, and the CLI's output back into stream chunks.
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { LlmAdapter, LlmError, isContextWindowExceededError, isQuotaExceededError, resolveImageAttachmentAccess, resolveRetryPolicy, textOnlyImageText } from '@deepseek-ai/dsh-llm'
import { assistantAnsweredMessages, formatOffloadedImageBlock } from '../images.js'
import { REPLY_KIND, SOURCE_KIND } from '../constants.js'
import { isClockSource, isContextOnlyMessage, isSnapshotContextSource } from '../context-messages.js'
import { buildCompactDigest, buildReplayPack } from '../context-pack.js'
import { truncateUtf8Bytes, utf8Bytes } from '../handoff-budget.js'
import { GROUP_MEMORY_SOURCE, MEMORY_RECALL_SOURCE, MEMORY_UPDATE_SOURCE, OWN_HEADING, OWN_MEMORY_SOURCE } from '../memory-copy.js'
import { textOf } from '../text.js'
import { httpStatusOfError, INPUT_CONTENT_BLOCKED, isLocalAgentInputBlockCode, isOutputConfigLimitMessage, isOverloadFailure, normalizeFailureCode } from '../overload.js'
import { engineOf, cliMode, grokSocketIsolationAvailable, localTeamCall, MIN_GROK_SOCKET_VERSION, signInFor, sortEfforts, supportsSecretEnv } from './engines.js'
import { PROBE_FORCE_KILL_AFTER_MS } from './discover.js'
import { LoopbackMcp, toolSignature } from './mcp.js'

async function cleanupProbeDir(dir) {
  if (typeof dir !== 'string' || dir === '') return
  const resolved = resolve(dir)
  if (dirname(resolved) !== resolve(tmpdir()) || !basename(resolved).startsWith('dsb-probe-')) return
  await rm(resolved, { recursive: true, force: true }).catch(() => {})
}

export const DEFAULT_CONTEXT_WINDOW = 200_000
// A window belongs to the model, not to the Session that reported it, and the model
// card reads it from resolveModel rather than from the Session's own figures.
const windowKey = (route, model) => `${route}\u0000${model}`
// The replay window when a CLI session is new or its resume failed: 12 recent user/assistant
// turns (not counting tool results or memory snapshots) within a 24 KB cap, plus a
// dedicated bounded cap for incremental memory updates.
const REPLAY_MESSAGES = 12
const REPLAY_TOTAL_MAX = 36
const REPLAY_BYTES = 24 * 1024
const REPLAY_LINE_MAX = 2_000
const MEMORY_UPDATE_REPLAY_MAX = 4
const MEMORY_UPDATE_REPLAY_BYTES = 8 * 1024
// Events that prove the CLI actually accepted and began working on the dispatched turn.
// Housekeeping notices (effort, status, context, compaction, models) can fire before
// `session/prompt` is sent or trail a finished turn and must not suppress unread rollback.
const TURN_CONFIRMING_EVENTS = new Set(['text', 'thought', 'activity', 'call', 'permission', 'usage', 'done'])

// A running prompt with no active tool stalls after 10 minutes of silence; a
// finished, idle CLI session stays warm for 45 minutes between turns so normal
// breaks during real tasks do not trigger unnecessary cold starts.
const IDLE_CLOSE_MS = 10 * 60_000
const IDLE_SESSION_CLOSE_MS = 45 * 60_000
const hasUnackedCancel = live => live?.engineSession !== undefined && live.engine?.hasPendingCancel?.(live.engineSession) === true
// A turn whose CLI reports a tool call still running (a long build or test run)
// is not idle; only one silent this long is treated as stalled.
const ACTIVE_TOOL_CLOSE_MS = 60 * 60_000
// Brief coalescing window to batch parallel MCP tools/call requests from one CLI step.
const CALL_BATCH_WINDOW_MS = 8
const MEMORY_CONTEXT_KINDS = new Set([OWN_MEMORY_SOURCE, GROUP_MEMORY_SOURCE, MEMORY_UPDATE_SOURCE, MEMORY_RECALL_SOURCE])
const isDshOnlyContext = kind => kind === 'skill-catalog' || kind === 'runtime-context'
const keepCliMessage = message => !isDshOnlyContext(message.source?.kind)
// A local CLI may have already performed actions before its request fails.
const LOCAL_RETRY_POLICY = resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, 'local-agent')
const APPROVE_TOOL = 'approve_agent_action'
// Interactive user-card tools wait on human input; if a CLI's loopback MCP
// transport reconnects and retries the exact same call before the card is
// answered (even while the old SSE is still half-open), coalesce onto the
// already-pending card instead of emitting a duplicate card (#2279).
const DEDUP_OPEN_TOOLS = new Set(['ask_user'])
// Bridged team tools that can conclude the DSH turn (card/handoff tools) leave
// the local CLI suspended on its loopback MCP call until the next turn delivers
// both the placeholder tool result ("card is on screen...") and the matching
// card answer in the same delta. Match strictly by source/callId/role so plain
// human steers on non-concluding calls (e.g. display-only show_view or already-
// saved request_secret) still keep full mid-turn interrupt semantics.
const REPLY_CARD_TOOLS = new Set(['ask_user', 'show_view', 'browser_handoff', 'computer_handoff'])
// Tools that always wait on user text when left open in `live.pending` without
// a tool result (unlike `show_view`, which can be display-only).
const OPEN_TEXT_ANSWER_TOOLS = new Set(['ask_user', 'browser_handoff', 'computer_handoff'])
const ROLE_CARD_TOOLS = {
  secret: new Set(['request_secret']),
  connector: new Set(['request_connector']),
  mail: new Set(['mail_send']),
  answer: new Set(['ask_back', 'browser_handoff']),
}
const allowedCardToolsFor = (source) => {
  if (source?.kind === REPLY_KIND) return REPLY_CARD_TOOLS
  if (source?.kind === SOURCE_KIND && typeof source.role === 'string') return ROLE_CARD_TOOLS[source.role]
  return undefined
}
const hasImageBlock = message => Array.isArray(message?.content)
  && message.content.some(block => block?.type === 'image')
const isNonCardToolResult = entry => (entry.name === 'request_secret'
  && /(?:is already saved|is already available|Saved .+ to a private temporary file)/.test(entry.text))
  || (entry.name === 'mail_send' && /^Sent "/.test(entry.text))
// A card receipt pins the call it answers by `source.callId` (the card tool's
// own DSH call). Cards raised inside a bridged `run_code` program run as PTC
// sub-calls whose callId is `<outer run_code id>:ptc:<n>` while the suspended
// loopback call is keyed by the outer run_code id; the executor supplies the
// outer call id as the sub-call's `rootCallId`, so the receipt carries it as
// `source.rootCallId` and either id may identify the pending entry. Matching
// stays strict equality on executor-supplied ids only — never a `:ptc:`
// prefix carve-out — and a receipt without either id can never attach to a
// newer unrelated card of the same role.
const receiptCallIds = (source) => {
  const ids = []
  if (typeof source?.callId === 'string' && source.callId !== '') ids.push(source.callId)
  if (typeof source?.rootCallId === 'string' && source.rootCallId !== '' && !ids.includes(source.rootCallId)) ids.push(source.rootCallId)
  return ids
}
function matchCardAnswerTarget(message, resolvedPending, claimed) {
  if (hasImageBlock(message)) return undefined
  const source = message?.source
  const allowed = allowedCardToolsFor(source)
  if (allowed === undefined) return undefined
  const ids = receiptCallIds(source)
  if (ids.length === 0) return undefined
  return resolvedPending.find(entry => !entry.isError
    && !claimed.has(entry)
    && ids.includes(entry.toolCallId)
    && allowed.has(entry.name)
    && !isNonCardToolResult(entry))
}

function stableCallArgs(value) {
  const canonical = (node, seen) => {
    if (node === null || typeof node !== 'object') return node
    if (seen.has(node)) throw new Error('circular')
    seen.add(node)
    try {
      if (Array.isArray(node)) return node.map(item => canonical(item, seen))
      const out = {}
      for (const key of Object.keys(node).sort()) {
        if (node[key] !== undefined) out[key] = canonical(node[key], seen)
      }
      return out
    } finally {
      seen.delete(node)
    }
  }
  try {
    return JSON.stringify(canonical(value ?? {}, new Set()))
  } catch {
    return undefined
  }
}
// A CLI that answers its compaction command first and condenses after (Devin) says
// that it started within this long, or it is taken to have condensed without a word.
const COMPACT_START_MS = 15_000
const HANDOFF_INTERRUPT_MS = 15_000
// What a request DS Bot makes of the CLI for itself answers to a tool call it tries.
const NO_TOOLS = 'Tools are not available for this request. Answer with text only.'

// Bridge rules appended to the team instructions a CLI session is opened with.
// Two facts the CLI's own prompt cannot know: the team's tools arrive over the
// loopback MCP server (a runtime that defers them must search/activate first),
// and scheduled tasks belong to that server alone — the CLI's native scheduler,
// cron or reminder tools act outside the user's team and invisibly to it.
// Scope: ACP prompt assembly only (`withScope` applies it only to ACP). ACP has
// no dedicated system channel, so the rules ride inside its first prompt with the
// team instructions. Codex and Claude never carry LOCAL_BRIDGE_RULES: their
// native channels pass the team's words through verbatim, and their schedule_*
// access comes only through LoopbackMcp.
const LOCAL_BRIDGE_RULES = [
  '',
  '## Working inside DS Bot',
  '- The tools of the user\'s team reach you through the MCP server named "dsbot". If they are not listed up front, discover and activate them with your tool-search facilities (such as search_tool/use_tool) before assuming they are missing.',
  '- Scheduled tasks, reminders and recurring automation for the user are created ONLY with the dsbot tools schedule_create / schedule_list / schedule_view / schedule_edit, or group_schedule_create to post to the current group. Never use your own built-in scheduler, cron, reminder, tasks or automation tools for them: those run outside the user\'s team, and the user can neither see nor manage what they create.',
].join('\n')
const withBridgeRules = text => (typeof text !== 'string' || text === '' ? text : `${text}${LOCAL_BRIDGE_RULES}`)
const NO_SECRET_ENV_RULE = '\n- Shell environment injection for DS Bot Secrets ($DSH_SECRET_* / $DSH_SECRET_FILE_*) is unavailable on this local agent; use request_secret with delivery="ref" for Bot host tools or delivery="file" for a private 0600 temporary file instead.'
const GROUP_NO_SECRET_ENV_RULE = '\n- Shell environment injection for DS Bot Secrets ($DSH_SECRET_* / $DSH_SECRET_FILE_*) is unavailable for local agents in group sessions; use them in your own chat instead.'
const hasSecretEnv = secrets => secrets !== undefined && secrets !== null && Object.keys(secrets).length > 0
const usesSharedAcpPeer = live => live?.spec?.kind === 'acp' && !live.spec?.sessionPerProcess && !hasSecretEnv(live.secrets)
const hasWireAttempt = live => live.dispatched
  || (live.spec.kind === 'acp' && (live.engineSession?.promptSeq ?? 0) > (live.startPromptSeq ?? 0))
  || (live.spec.kind === 'codex' && (live.engineSession?.pendingStart !== undefined || live.engineSession?.turnId !== undefined))

// A title request never reaches the CLI.
const TITLE_ARRAY_PREFIX = 'Generate the session title from this JSON array of human messages:'
const TITLE_OBJECT_PREFIX = 'Update the session title from this JSON object:'

function firstNonEmptyLine(text) {
  return (String(text ?? '').split('\n').find(line => line.trim() !== '') ?? '').trim()
}

// DSH's session-title-llm wraps human messages in a fixed instruction line followed by
// JSON; unwrap that payload so the fallback title uses the user's message instead of
// the instruction prefix.
function extractSessionTitle(raw) {
  const trimmed = String(raw ?? '').trim()
  let jsonText
  if (trimmed.startsWith(TITLE_ARRAY_PREFIX)) jsonText = trimmed.slice(TITLE_ARRAY_PREFIX.length).trim()
  else if (trimmed.startsWith(TITLE_OBJECT_PREFIX)) jsonText = trimmed.slice(TITLE_OBJECT_PREFIX.length).trim()
  if (jsonText !== undefined) {
    try {
      const parsed = JSON.parse(jsonText)
      const items = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.messages) ? parsed.messages : undefined
      if (items !== undefined) {
        for (const item of items) {
          const line = firstNonEmptyLine(typeof item === 'string' ? item : item?.text)
          if (line !== '') return line
        }
      }
      if (typeof parsed?.currentTitle === 'string') {
        const line = firstNonEmptyLine(parsed.currentTitle)
        if (line !== '') return line
      }
    } catch { /* fall through to default */ }
    return 'Chat'
  }
  const line = firstNonEmptyLine(trimmed)
  return line === '' ? 'Chat' : line
}

function titleChunk(text) {
  const title = text.slice(0, 60)
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: title },
    { type: 'block-end', index: 0, block: { type: 'text', text: title } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

// A compaction request neither: a deterministic digest of the newest messages.
function digestChunks(messages) {
  const text = buildCompactDigest(messages?.filter(keepCliMessage))
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

// Marks the one retry of a turn whose saved Claude conversation was gone.
const RESUME_RETRIED = Symbol('resume retried')
// Marks the one reconnect of a warm ACP worker that died before confirming a turn.
const EXIT_RETRIED = Symbol('exit retried')
const EXIT_ORPHANED = Symbol('exit orphaned')
const specConfigChanged = (prev, next) => prev === undefined
  || next === undefined
  || prev.kind !== next.kind
  || prev.command !== next.command
  || prev.profileDir !== next.profileDir
  || prev.socketDir !== next.socketDir
  || !isDeepStrictEqual(prev.args ?? [], next.args ?? [])
  || !isDeepStrictEqual(prev.env ?? {}, next.env ?? {})

// Carries already-spliced staged context across pre-send reroutes so retries never drop it.
const RETRY_CONTEXT = Symbol('retry context')
// Bounds automatic retries when secrets change before a turn hits the wire.
const SECRETS_RETRIED = Symbol('secrets retried')
// Carries cross-account quota failover state across recursive stream/ask attempts.
const FAILOVER_ROUTE = Symbol('failover route')
const FAILOVER_TRIED = Symbol('failover tried')
const FAILOVER_REQUESTED = Symbol('failover requested')
const FAILOVER_IDENTITY_CHANGED = Symbol('failover identity changed')
const FAILOVER_ORIGIN_EPOCH = Symbol('failover origin epoch')
const FAILOVER_ORIGIN_GATED = Symbol('failover origin gated')
const QUOTA_REPORTED = Symbol('quota reported')
const SIGNIN_REPORTED = Symbol('signin reported')
// Marks MCP startup errors caused specifically by the owning live session/route closing,
// distinguishing them from unrelated OS bind/listen errors (e.g. EADDRINUSE).
const MCP_ROUTE_CLOSED = Symbol('mcp route closed')
// Marks pre-send checks blocked solely by a transient (non-parked) account update gate
// or a pre-wire failover/config change before any bytes reached the CLI, so stream() can
// wait/reroute cleanly without dropping staged context.
const PRE_SEND_GATE_RETRY = Symbol('pre-send gate retry')
const PRE_SEND_GATE_ROUTES = Symbol('pre-send gate routes')
const PRE_SEND_REROUTE = Symbol('pre-send reroute')
const PRE_SEND_EXCLUDE = Symbol('pre-send exclude')
const PRE_SEND_CLOSE_LIVE = Symbol('pre-send close live')
const positiveInt = value => (Number.isSafeInteger(value) && value > 0 ? value : undefined)
const nonNegativeInt = value => (Number.isSafeInteger(value) && value >= 0 ? value : undefined)
const nonNegativeMs = value => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined)

export class LocalAgentAdapter extends LlmAdapter {
  // deps: {rt, findExecutable, spawnEngine(kind,route,engine), record(sessionId),
  //        saveRecord, dropRecord, presetFor(sessionId), toolsFor(options), signInHint(route),
  //        usedModels(route), savedWindow(route,model), saveWindow(route,model,size),
  //        setTimeout, clearTimeout}
  // setTimeout/clearTimeout are an optional clock for the idle watchdog alone,
  // defaulting to the globals; tests inject a fake one so the watchdog's state
  // machine is stepped deterministically instead of by wall clock (#2716). The
  // pair is read at each use, so t.mock.timers keeps working for callers that
  // mock the globals after construction.
  constructor(deps) {
    super()
    this.deps = deps
    this.engines = new Map()   // route -> engine driver
    this.engineSpecs = new Map() // route -> the spec args/env handed to spawnEngine
    this.live = new Map()      // sessionId -> live session
    this.modelCache = new Map()
    this.modelCatalogCwds = new Map()
    this.workspaceModelProbes = new Map()
    this.workspaceModelScope = new AsyncLocalStorage()
    this.nextModelEpoch = 0
    this.globalModelEpoch = 0
    this.modelEpochs = new Map() // route -> monotonic epoch for modelCache writes
    this.closingRoutes = new Map() // route -> in-flight closeRoute promise
    this.routeGates = new Map() // route -> [{gate, release}] identity-change holds
    this.routeParkWaiters = new Map() // route -> Set<() => void> woken if a transient gate parks
    this.routeIdentityEpochs = new Map() // route -> monotonic epoch bumped on gateRoute / closeRoute
    this.closingSessions = new Map() // sessionId -> Set<Promise> of in-flight closeSession/closeLive barriers
    this.maintainingSessions = new Map() // sessionId -> Array<{ promise, route, isolated, controller, cancelError, cancel }> FIFO queue
    this.windows = new Map()   // route\0model -> the window the CLI reported for it
    this.probes = new Map()    // route -> { epoch, promise }
    this.activeProbes = new Set() // active askModels runs, so superseding probes stay protected
    this.sideRequests = new Set()
    this.approvalDecisions = new Map() // sessionId -> Map(callId -> structured approval decision)
    this.carriedSessionState = new Map() // sessionId -> { orphanedPending?: Map, pendingContext?: Array }
    this.forkUnsupportedRoutes = new Set()
    this.syncingSecrets = false
    this.revokingSecretsSync = false
    this.secretsChangedPending = false
    this.secretsChangedPromise = undefined
    this.pendingSyncCloses = new Set()
    this.disposed = false
  }

  isGroupSession(sessionId) {
    if (typeof this.deps.isGroupSession === 'function') return this.deps.isGroupSession(sessionId) === true
    const rt = this.deps.rt
    if (rt === undefined || rt === null) return false
    const id = String(sessionId)
    return rt.groupOwners?.has(id) === true
      || rt.roomOwners?.has(id) === true
      || rt.taskOwners?.get(id)?.roomId !== undefined
      || rt.pastOwners?.get(id)?.roomId !== undefined
  }

  scopeSystem(live, sessionId, text) {
    if (typeof text !== 'string' || text === '') return text
    const scoped = live.spec.kind === 'acp' ? withBridgeRules(text) : text
    if (!supportsSecretEnv(live.spec)) return `${scoped}${NO_SECRET_ENV_RULE}`
    if (this.isGroupSession(sessionId)) return `${scoped}${GROUP_NO_SECRET_ENV_RULE}`
    return scoped
  }

  stashCarriedState(live) {
    if (live?.sessionId === undefined) return
    const key = String(live.sessionId)
    const prev = this.carriedSessionState.get(key)
    const hasOrphaned = live.pending.size > 0 || (live.orphanedPending?.size ?? 0) > 0 || (prev?.orphanedPending?.size ?? 0) > 0
    const orphanedPending = hasOrphaned
      ? new Map([
          ...(prev?.orphanedPending?.entries() ?? []),
          ...(live.orphanedPending?.entries() ?? []),
          ...[...live.pending.entries()].map(([id, entry]) => [id, { name: entry.name }]),
        ])
      : undefined
    const contextList = []
    const seenIds = new Set()
    for (const source of [prev?.pendingContext, live.pendingContext]) {
      if (!Array.isArray(source)) continue
      for (const entry of source) {
        if (entry?.id !== undefined && seenIds.has(entry.id)) continue
        if (entry?.id !== undefined) seenIds.add(entry.id)
        contextList.push({ ...entry })
      }
    }
    if (orphanedPending !== undefined || contextList.length > 0) {
      this.carriedSessionState.set(key, {
        ...(orphanedPending !== undefined ? { orphanedPending } : {}),
        ...(contextList.length > 0 ? { pendingContext: contextList } : {}),
      })
    }
  }

  takeCarriedState(sessionId) {
    const key = String(sessionId)
    const carried = this.carriedSessionState.get(key)
    if (carried !== undefined) this.carriedSessionState.delete(key)
    return carried
  }

  stashQueuedContext(sessionId, queuedItems, targetLive) {
    if (sessionId === undefined || !Array.isArray(queuedItems) || queuedItems.length === 0) return
    const extraContext = queuedItems.flatMap(entry => (Array.isArray(entry?.flushedContext) ? entry.flushedContext : []))
    if (extraContext.length === 0) return
    if (targetLive !== undefined && !targetLive.dead) {
      const existing = targetLive.pendingContext ?? []
      const seenIds = new Set(existing.map(entry => entry?.id).filter(Boolean))
      const restored = extraContext.filter(entry => entry?.id === undefined || !seenIds.has(entry.id)).map(entry => ({ ...entry }))
      if (restored.length > 0) targetLive.pendingContext = [...restored, ...existing]
      return
    }
    const key = String(sessionId)
    const prev = this.carriedSessionState.get(key)
    const existing = prev?.pendingContext ?? []
    const seenIds = new Set(existing.map(entry => entry?.id).filter(Boolean))
    const restored = extraContext.filter(entry => entry?.id === undefined || !seenIds.has(entry.id)).map(entry => ({ ...entry }))
    if (restored.length > 0) {
      this.carriedSessionState.set(key, {
        ...prev,
        pendingContext: [...restored, ...existing],
      })
    }
  }

  specOf(route) {
    return engineOf(route, this.deps.customAgents?.() ?? [], this.deps.profiles?.() ?? [], {
      home: this.deps.home ?? this.deps.rt?.home,
      globals: this.deps.globals?.(),
    })
  }

  providerInfo(route) {
    const engine = this.specOf(route)
    return { id: route, name: engine?.name ?? route }
  }
  providerRetryPolicy() { return LOCAL_RETRY_POLICY }
  imageRequestPricing() { return undefined }

  // Reuses an already-running engine peer for fast zero-spawn quota reads; never starts a CLI.
  readLiveQuota(route, options) {
    const driver = this.engines.get(route)
    if (driver === undefined || typeof driver.readRateLimits !== 'function') return Promise.resolve(undefined)
    return driver.readRateLimits(options)
  }

  engine(route) {
    let driver = this.engines.get(route)
    if (driver !== undefined) {
      // The shared engine bakes its spec at spawn. A spec change that arrives
      // without closeRoute — a profile gaining a Grok leader-socket flag, for
      // one — must recycle the cached process instead of reusing a process
      // launched with the old arguments. The comparison reads the spec this
      // adapter handed to spawnEngine, never the engine's own copy: tests and
      // the secret-env merge legitimately reshape that one.
      const spec = this.specOf(route)
      const baked = this.engineSpecs.get(route)
      if (spec === undefined || baked === undefined || specConfigChanged(baked, spec)) {
        this.engines.delete(route)
        this.engineSpecs.delete(route)
        void driver.close?.().catch(() => {})
        driver = undefined
      }
    }
    if (driver === undefined) {
      const spec = this.specOf(route)
      if (spec === undefined) throw new LlmError(`Unknown local agent ${route}`, 'NO_ADAPTER')
      driver = this.deps.spawnEngine(spec.kind, route, spec)
      this.engines.set(route, driver)
      this.engineSpecs.set(route, {
        kind: spec.kind,
        command: spec.command,
        profileDir: spec.profileDir,
        socketDir: spec.socketDir,
        args: spec.args ?? [],
        env: spec.env ?? {},
      })
    }
    return driver
  }

  // What DS Bot knows of a route without starting its CLI: the CLI's default, what a
  // probe found, and what a Bot runs on. DSH and the catalog ask this for every route.
  async listModels(route) {
    const spec = this.specOf(route)
    if (spec === undefined) return []
    const supportsImage = spec.kind !== 'acp' || this.engines.get(route)?.supportsImages?.() !== false
    const inputModalities = supportsImage ? ['text', 'image'] : ['text']
    const scoped = this.workspaceModelScope.getStore()
    if (scoped?.route === route) return (await scoped.models).map(entry => ({ ...entry, provider: route, inputModalities }))
    const listed = [{ provider: route, id: 'default', name: 'CLI default' }, ...(this.modelCache.get(route) ?? [])]
    const used = (this.deps.usedModels?.(route) ?? []).filter(id => !listed.some(model => model.id === id))
    return [...listed, ...used.map(id => ({ provider: route, id, name: id }))]
      .map(entry => ({ ...entry, inputModalities }))
  }

  modelEpochOf(route) {
    return Math.max(this.globalModelEpoch, this.modelEpochs.get(route) ?? 0)
  }

  bumpModelEpoch(route) {
    const next = ++this.nextModelEpoch
    this.modelEpochs.set(route, next)
    return next
  }

  recordDiscoveredModels(route, models, { epoch, cwd, liveModel } = {}) {
    const current = this.modelEpochOf(route)
    if (epoch !== undefined && epoch !== current) return false
    const discovered = (models ?? []).filter(model => model.id !== 'default')
    if (discovered.length === 0) return false
    const scoped = this.specOf(route)?.modelScopedThoughtLevels
    const sameWorkspace = cwd === undefined || cwd === this.modelCatalogCwds.get(route)
    if (scoped && cwd !== undefined) this.modelCatalogCwds.set(route, cwd)
    // An OpenCode session only knows its own levels; its update cannot replace a catalog probe.
    if (epoch === undefined && !(scoped && sameWorkspace && this.probes.has(route))) {
      this.bumpModelEpoch(route)
      this.probes.delete(route)
    }
    const listed = discovered.map(model => ({
      provider: route,
      id: model.id,
      name: model.name ?? model.id,
      // Every consumer of `reasoning.efforts` — the client's left-to-right
      // effort bar and this adapter's cheapest-level pick in ask() — assumes a
      // weak-to-strong list, while CLIs report their own order (Grok lists
      // xhigh first). The list is normalized here, once, at the intake.
      ...(model.reasoning ? { reasoning: { ...model.reasoning, efforts: sortEfforts(model.reasoning.efforts ?? []) } } : {}),
    }))
    this.modelCache.set(route, listed)
    if (scoped && cwd !== undefined && epoch === undefined) this.workspaceModelProbes.get(route)?.delete(`${cwd}\u0000default`)
    // Only the selected model's live options are authoritative; other entries
    // may still be filled in from a probe.
    if (scoped && cwd !== undefined && liveModel !== undefined && listed.some(entry => entry.id === liveModel)) {
      this.workspaceProbesFor(route).set(`${cwd}\u0000${liveModel}`, Promise.resolve(listed))
    }
    return true
  }

  // Asks one CLI what it serves. Failed probes can be retried; the process
  // leaves unless a Session runs on it.
  async probeModels(route, target) {
    const spec = this.specOf(route)
    if (spec === undefined) return []
    for (;;) {
      const workspace = this.modelCatalogCwds.get(route)
      const cache = this.modelCache.get(route)
      const epoch = this.modelEpochOf(route)
      let entry = this.probes.get(route)
      if (cache !== undefined && entry?.epoch !== epoch) {
        if (!spec.modelScopedThoughtLevels) return this.listModels(route)
        const wanted = target === undefined ? cache.map(entry => entry.id) : cache.some(entry => entry.id === target) ? [target] : []
        if (this.engines.get(route)?.hasProbedThoughtOptions(workspace, wanted)) return this.listModels(route)
      }
      if (entry === undefined || entry.epoch !== epoch) {
        entry = { epoch, target, promise: undefined }
        entry.promise = this.askModels(route, epoch, workspace, target).finally(() => {
          if (this.probes.get(route) === entry) this.probes.delete(route)
        })
        this.probes.set(route, entry)
      }
      await entry.promise
      const attempted = entry.target === target
      while (this.probes.get(route) !== undefined && this.probes.get(route) !== entry) {
        entry = this.probes.get(route)
        await entry.promise
      }
      // A catalog probe may have stopped before it reached this model.
      if (!spec.modelScopedThoughtLevels || target === undefined || ((attempted || entry.target === target) && this.modelCatalogCwds.get(route) === workspace)) return this.listModels(route)
    }
  }

  workspaceProbesFor(route) {
    let probes = this.workspaceModelProbes.get(route)
    if (probes === undefined) this.workspaceModelProbes.set(route, probes = new Map())
    return probes
  }

  modelsInWorkspace(route, model, cwd, { discoverDefault = false } = {}) {
    if (!this.specOf(route)?.modelScopedThoughtLevels) return undefined
    if (model === 'default' && !discoverDefault) return Promise.resolve([{ id: 'default' }])
    const probes = this.workspaceProbesFor(route)
    const key = `${cwd}\u0000${model}`
    if (probes.has(key)) return probes.get(key)
    if (cwd === this.modelCatalogCwds.get(route) && this.engines.get(route)?.hasProbedThoughtOptions(cwd, [model])) {
      const cached = this.modelCache.get(route)
      if (cached?.some(entry => entry.id === model)) return Promise.resolve(cached)
    }
    let complete = false
    const pending = this.askModels(route, this.modelEpochOf(route), cwd, model, {
      publishWorkspaceModels: options => { complete = model === 'default' ? options?.size > 0 : options?.has(model) === true },
    }).then(models => {
      const latest = probes.get(key)
      return latest !== undefined && latest !== pending ? latest : models
    }).finally(() => {
      if (!complete && probes.get(key) === pending) probes.delete(key)
    })
    probes.set(key, pending)
    return pending
  }

  withWorkspaceModels(route, models, run) {
    return this.workspaceModelScope.run({ route, models }, run)
  }

  async askModels(route, epoch = this.modelEpochOf(route), workspace, target, { publishWorkspaceModels } = {}) {
    // A probe must not spawn its CLI while the route's identity is switching —
    // but it must NOT wait on the gate either: the invalidation that holds it
    // itself awaits the catalog, and the catalog of a used local model reaches
    // back into exactly this probe. Waiting would deadlock the chain; the
    // empty answer degrades to "models unknown" for the switch's duration,
    // which is correct — no CLI starts against the identity being replaced.
    if (this.hasRouteGate(route)) return []
    const spec = this.specOf(route)
    if (spec === undefined || spec.enabled === false) return []
    const engine = this.engine(route)
    const token = { route, engine, epoch }
    const cwd = workspace ?? this.deps.probeCwd()
    this.activeProbes.add(token)
    try {
      const publishModels = models => this.recordDiscoveredModels(route, models, { epoch })
      const scoped = this.specOf(route)?.modelScopedThoughtLevels
      const models = await engine.listModels({ cwd, mcp: undefined, workspace, target, publishModels: scoped ? publishModels : undefined, publishWorkspaceModels })
      if (!scoped) publishModels(models)
      return models
    } catch {
      return []
    } finally {
      this.activeProbes.delete(token)
      if (!this.engineInUse(engine, token)) await engine.close?.({ forceKillAfterMs: PROBE_FORCE_KILL_AFTER_MS }).catch(() => {})
      if (workspace === undefined) await cleanupProbeDir(cwd)
    }
  }

  dropModelCache(route) {
    if (route === undefined) {
      this.globalModelEpoch = ++this.nextModelEpoch
      this.modelCache.clear()
      this.modelCatalogCwds.clear()
      this.workspaceModelProbes.clear()
      this.probes.clear()
      for (const engine of this.engines.values()) engine.invalidateListed?.()
    } else {
      this.bumpModelEpoch(route)
      this.modelCache.delete(route)
      this.modelCatalogCwds.delete(route)
      this.workspaceModelProbes.delete(route)
      this.probes.delete(route)
      this.engines.get(route)?.invalidateListed?.()
    }
  }

  dropWindows(route) {
    if (route === undefined) {
      this.windows.clear()
      return
    }
    const prefix = `${route}\u0000`
    for (const key of this.windows.keys()) {
      if (key.startsWith(prefix)) this.windows.delete(key)
    }
  }

  // The window a CLI last reported for this (route, model), hydrated across restarts
  // so model cards and request/context do not fall back to 200K after restart (#1896).
  windowOf(route, model) {
    const key = windowKey(route, model)
    const cached = this.windows.get(key)
    if (cached !== undefined) return cached
    const saved = positiveInt(this.deps.savedWindow?.(route, model))
    if (saved !== undefined) this.windows.set(key, saved)
    return saved
  }

  // The folder to open a Session in. `live.cwd` starts as the folder an earlier run saved, which
  // can be stale: DS Bot's own answer may have moved on (a Bot's or a group's work folder was set,
  // or a local Agent's Session only now resolves to one). A process that is already open keeps the
  // folder it was started in, so this is only asked when one is about to open.
  async openCwdFor(live, sessionId, signal) {
    signal?.throwIfAborted()
    const pending = Promise.resolve(this.deps.cwdFor(sessionId)).catch(() => undefined)
    const resolved = await awaitPromiseOrAbort(pending, signal)
    signal?.throwIfAborted()
    return resolved ?? live.cwd
  }

  // The folder a running CLI was started in, or nothing when no process holds one. The saved
  // record is not the answer here: it is where the last run started, which a Bot that changed its
  // work folder has moved on from. A process that died on its own still has its live entry until
  // the idle sweep reaps it, so its engine session decides.
  sessionCwd(sessionId, route) {
    const live = this.live.get(String(sessionId))
    if (live?.route === route && live?.engineSession !== undefined && live.engineSession.dead !== true && live?.cwd !== undefined) return live.cwd
    return undefined
  }

  async resolveModel(route, model) {
    const spec = this.specOf(route)
    const explicitlyScoped = this.workspaceModelScope.getStore()?.route === route
    const session = !explicitlyScoped && model !== 'default' && spec?.modelScopedThoughtLevels
      ? this.deps.rt?.ctx?.get?.('agents')?.currentInitiator?.()?.session : undefined
    const workspaceModels = session === undefined ? undefined : this.modelsInWorkspace(route, model,
      this.sessionCwd(session.id, route) ?? await this.deps.cwdFor(session.id, session))
    let listed = (await (workspaceModels ?? this.listModels(route)).catch(() => [])).find(entry => entry.id === model)
    // DSH validates the requested reasoning effort on every turn against what this
    // answers, but 'default' and used-but-unprobed entries carry no levels — after a
    // restart, before any probe ran, a Bot's saved effort then reads as unsupported.
    // A named model whose levels are not known yet gets the probe it needs first;
    // 'default' stays lazy (no CLI starts just for a model-card look). A CLI that is
    // not there fails the probe silently and the entry stays level-less, as before.
    if (!explicitlyScoped && workspaceModels === undefined && model !== 'default' && listed?.reasoning === undefined
      && (!this.modelCache.has(route) || spec?.modelScopedThoughtLevels)) {
      await this.probeModels(route, model).catch(() => [])
      listed = (await this.listModels(route).catch(() => [])).find(entry => entry.id === model)
    }
    const supportsImage = spec?.kind !== 'acp' || this.engines.get(route)?.supportsImages?.() !== false
    return {
      provider: route,
      id: model,
      name: listed?.name ?? model,
      inputModalities: supportsImage ? ['text', 'image'] : ['text'],
      context: { contextWindow: positiveInt(spec?.contextWindow) ?? this.windowOf(route, model) ?? DEFAULT_CONTEXT_WINDOW },
      // The thinking levels the engine advertises for this model, if any.
      ...(listed?.reasoning ? { reasoning: listed.reasoning } : {}),
    }
  }

  // Synchronously invalidates any live session, engine, maintenance job, or
  // in-flight side request whose baked spec or persisted session record no
  // longer matches the newly adopted state (e.g. changed configDir/env,
  // disabled/removed route, or sessions cleared/replaced by another window).
  invalidateStaleRoutes() {
    const stale = new Set()
    const recordDivergedLives = []
    for (const live of this.live.values()) {
      const current = this.specOf(live.route)
      const routeStale = current === undefined || current.enabled === false || specConfigChanged(live.spec, current)
      const rec = this.deps.record(live.sessionId)
      const hadPersistedRecord = live.cliSessionId !== undefined || live.started === true || live.handed !== undefined
      const recordDiverged = rec !== undefined
        ? (rec.route !== live.route || (live.cliSessionId !== undefined && rec.cliSessionId !== live.cliSessionId))
        : hadPersistedRecord
      if (routeStale || recordDiverged) {
        live.configInvalidated = true
        live.adoptedInvalidated = true
        if (routeStale) stale.add(live.route)
        else recordDivergedLives.push(live)
      }
    }
    for (const [route, baked] of this.engineSpecs) {
      const current = this.specOf(route)
      if (current === undefined || current.enabled === false || specConfigChanged(baked, current)) {
        stale.add(route)
      }
    }
    for (const request of this.sideRequests) {
      if (request?.route === undefined) continue
      const current = this.specOf(request.route)
      const routeStale = current === undefined || current.enabled === false || (request.spec !== undefined && specConfigChanged(request.spec, current))
      let sessionDiverged = false
      if (!routeStale && request.sessionId !== undefined && request.expectedCliSessionId !== undefined) {
        const rec = this.deps.record(request.sessionId)
        sessionDiverged = rec === undefined || rec.route !== request.route || rec.cliSessionId !== request.expectedCliSessionId
      }
      if (routeStale || sessionDiverged) {
        if (routeStale) stale.add(request.route)
        request.controller?.abort(new LlmError(
          routeStale
            ? 'the local agent configuration changed after state reload'
            : 'the local agent session changed after state reload',
          'LOCAL_AGENT_EXIT',
        ))
      }
    }
    for (const live of recordDivergedLives) {
      this.carriedSessionState.delete(String(live.sessionId))
      void this.closeLive(live, {
        releaseMcp: true,
        error: new LlmError('the local agent session changed after state reload', 'LOCAL_AGENT_EXIT'),
      }).catch(() => {})
    }
    for (const route of stale) {
      void this.closeRoute(route, 'the local agent configuration changed after state reload', { code: 'LOCAL_AGENT_EXIT' }).catch(() => {})
    }
  }

  // Tears down a route's engine and live sessions (e.g. after a profile's configDir
  // or env changes, or when a profile is removed) so subsequent turns spawn fresh.
  // Any session with an in-flight turn or waiting reader fails explicitly so an
  // interrupted reply is never reported as completed and unread markers roll back.
  async closeRoute(route, reason = 'the local agent configuration changed', { code = 'LOCAL_AGENT_EXIT', configInvalidation = true, preservePendingCalls = false } = {}) {
    this.routeIdentityEpochs.set(route, (this.routeIdentityEpochs.get(route) ?? 0) + 1)
    const cancelError = new LlmError(reason, code)
    const cancelRouteMaintains = () => {
      for (const [sessionKey, queue] of this.maintainingSessions) {
        for (const item of queue) {
          const itemRoute = item.route ?? this.live.get(sessionKey)?.route ?? this.deps.record(sessionKey)?.route
          const itemBound = item.boundRoute ?? this.deps.boundRouteFor?.(sessionKey)
          if (itemRoute === route || itemBound === route) item.cancel(cancelError)
        }
      }
    }
    const revokeRouteState = () => {
      cancelRouteMaintains()
      this.dropModelCache(route)
      this.dropWindows(route)
      const matching = [...this.live.values()].filter(live => live.route === route)
      // Synchronously revoke dispatch eligibility and detach every matching live
      // before any closeLive runs engineInUse() or awaits worker exit, so a slow
      // teardown on one worker cannot leave sibling sessions open on the old spec.
      const prepared = matching.map((live) => {
        if (configInvalidation) live.configInvalidated = true
        if (preservePendingCalls) {
          this.stashCarriedState(live)
        } else {
          this.carriedSessionState.delete(String(live.sessionId))
        }
        live.secretsStale = true
        const active = !live.started || live.state !== 'idle' || live.waiters.length > 0 || live.pending.size > 0 || live.queue.length > 0 || live.activeStreams > 0
        const error = active
          ? new LlmError(`${live.spec.name} stopped: ${reason}.`, code)
          : undefined
        if (error !== undefined && live.closeFailure === undefined) {
          live.closeFailure = { type: 'error', error }
        }
        if (this.live.get(String(live.sessionId)) === live) this.live.delete(String(live.sessionId))
        return { live, error }
      })
      const waits = []
      for (const { live, error } of prepared) {
        if (error === undefined) this.stopTurn(live, reason)
        waits.push(this.closeLive(live, { idle: true, forceCloseMcp: true, error }))
      }
      if (!preservePendingCalls) {
        for (const sessionKey of this.carriedSessionState.keys()) {
          if (this.deps.record(sessionKey)?.route === route) this.carriedSessionState.delete(sessionKey)
        }
      }
      const routeRequests = [...this.sideRequests].filter(request => request.route === route)
      for (const request of routeRequests) {
        request.controller.abort(new LlmError(reason, code))
      }
      const routeEngines = new Set(routeRequests.map(request => request.engine).filter(Boolean))
      const engine = this.engines.get(route)
      if (engine !== undefined) {
        this.engines.delete(route)
        this.engineSpecs.delete(route)
        routeEngines.add(engine)
      }
      for (const targetEngine of routeEngines) {
        const closing = targetEngine.close?.()
        if (closing !== undefined) waits.push(closing)
      }
      for (const request of routeRequests) {
        waits.push(request.done.promise)
      }
      return waits
    }
    const prev = this.closingRoutes.get(route)
    const deferred = Promise.withResolvers()
    this.closingRoutes.set(route, deferred.promise)
    try {
      const firstWaits = revokeRouteState()
      const firstSettled = firstWaits.length > 0 ? Promise.allSettled(firstWaits) : undefined
      if (prev !== undefined) await prev.catch(() => {})
      if (firstSettled !== undefined) await firstSettled
      if (prev !== undefined) {
        const secondWaits = revokeRouteState()
        if (secondWaits.length > 0) await Promise.allSettled(secondWaits)
      }
    } finally {
      if (this.closingRoutes.get(route) === deferred.promise) this.closingRoutes.delete(route)
      deferred.resolve()
    }
  }

  // The account behind a route is switching: no new model session may start on
  // it until the identity change has fully persisted, because a session begun
  // in the gap would resume the OLD account's CLI threads. `liveFor` waits for
  // the gate exactly like it waits for a closing route. The returned release
  // function is idempotent.
  gateRoute(route) {
    this.routeIdentityEpochs.set(route, (this.routeIdentityEpochs.get(route) ?? 0) + 1)
    let release
    const gate = new Promise((resolve) => { release = resolve })
    let waiters = this.routeGates.get(route)
    if (waiters === undefined) {
      waiters = []
      this.routeGates.set(route, waiters)
    }
    let done = false
    const entry = { gate }
    waiters.push(entry)
    entry.release = () => {
      if (done) return
      done = true
      const list = this.routeGates.get(route)
      if (list !== undefined) {
        const index = list.indexOf(entry)
        if (index !== -1) list.splice(index, 1)
        if (list.length === 0) this.routeGates.delete(route)
      }
      release()
    }
    return entry.release
  }

  isRouteParked(route) {
    return this.deps.isRouteParked?.(route) === true
  }

  parkedRouteError(route) {
    const name = this.specOf(route)?.name ?? route ?? 'This local agent account'
    return new LlmError(
      `${name} is waiting for a previous account cleanup to finish saving. Retry sign-in or update the account in Settings → Local agents.`,
      'LOCAL_AGENT_EXIT',
    )
  }

  notifyRouteParked(route) {
    const waiters = this.routeParkWaiters.get(route)
    if (waiters === undefined) return
    this.routeParkWaiters.delete(route)
    for (const wake of waiters) {
      try { wake() } catch {}
    }
  }

  async gateOfRoute(route) {
    if (this.isRouteParked(route)) return
    const waiters = this.routeGates.get(route)
    if (waiters === undefined || waiters.length === 0) return
    let wake
    const parked = new Promise((resolve) => { wake = resolve })
    let set = this.routeParkWaiters.get(route)
    if (set === undefined) this.routeParkWaiters.set(route, set = new Set())
    set.add(wake)
    try {
      if (this.isRouteParked(route)) return
      await Promise.race([
        Promise.all(waiters.map(entry => entry.gate)).catch(() => {}),
        parked,
      ])
    } finally {
      set.delete(wake)
      if (set.size === 0) this.routeParkWaiters.delete(route)
    }
  }

  hasRouteGate(route) {
    return (this.routeGates.get(route) ?? []).length > 0
  }

  registerClosingSession(sessionId, promise) {
    const key = String(sessionId)
    let set = this.closingSessions.get(key)
    if (set === undefined) this.closingSessions.set(key, set = new Set())
    set.add(promise)
    return promise.finally(() => {
      set.delete(promise)
      if (set.size === 0 && this.closingSessions.get(key) === set) this.closingSessions.delete(key)
    })
  }

  hasSessionBarriers(sessionId, { skipMaintainBarrier = false, skipClosing } = {}) {
    const key = String(sessionId)
    const closing = this.closingSessions.get(key)
    if (closing !== undefined) {
      for (const promise of closing) {
        if (promise !== skipClosing) return true
      }
    }
    if (!skipMaintainBarrier) {
      const maintaining = this.maintainingSessions.get(key)
      if (maintaining !== undefined && maintaining.length > 0) return true
    }
    return false
  }

  async waitForSessionBarriers(sessionId, signal, { skipMaintainBarrier = false, skipClosing } = {}) {
    const key = String(sessionId)
    for (;;) {
      signal?.throwIfAborted()
      const waits = []
      const closing = this.closingSessions.get(key)
      if (closing !== undefined) {
        for (const promise of closing) {
          if (promise !== skipClosing) waits.push(promise)
        }
      }
      if (!skipMaintainBarrier) {
        const maintaining = this.maintainingSessions.get(key)
        if (maintaining !== undefined) {
          for (const item of maintaining) waits.push(item.promise)
        }
      }
      if (waits.length === 0) return
      await awaitAllSettledOrAbort(waits, signal)
      signal?.throwIfAborted()
    }
  }

  createLive({ sessionId, route, spec, engine, secrets = {}, record, effectivePreset, model, carriedContext, orphanedPending }) {
    // A persisted CLI session belongs strictly to the account route that created
    // it; when failing over to a sibling account of the same engine, keep the
    // workspace folder and staged context but start a clean CLI thread so the
    // failover account replays history instead of failing to resume another
    // account's CLI session id.
    const sameRouteRecord = record?.route === undefined || record.route === route ? record : undefined
    // If a child session was natively forked on a failover sibling B, and before
    // its first turn runs B becomes unavailable (or affinity was lost across
    // restart) so it lands on A/C instead, carry its retained fallback summary
    // so turn 1 never silently loses inherited parent context.
    const crossRouteForkFallback = sameRouteRecord === undefined
      && record?.route !== undefined
      && record.route !== route
      && typeof record.forkFallbackContext === 'string'
      && record.forkFallbackContext !== ''
      ? record.forkFallbackContext
      : undefined
    const pendingContext = Array.isArray(record?.pendingContext)
      ? record.pendingContext.filter(entry => !isDshOnlyContext(entry.kind ?? entry.key)).map(entry => ({ ...entry }))
      : []
    if (carriedContext !== undefined) {
      const seenIds = new Set(pendingContext.map(entry => entry.id).filter(Boolean))
      for (const entry of carriedContext) {
        if (entry.id !== undefined && seenIds.has(entry.id)) continue
        pendingContext.push(entry)
      }
    }
    const live = {
      sessionId, route, spec, engine, secrets, secretsStale: false, dead: false,
      record: sameRouteRecord,
      cliSessionId: sameRouteRecord?.cliSessionId,
      handed: sameRouteRecord?.handedId,
      promptHash: sameRouteRecord?.promptHash,
      defaultEffort: sameRouteRecord?.model === model ? sameRouteRecord?.defaultEffort : undefined,
      effort: sameRouteRecord?.effort,
      engineSession: undefined,
      mcp: undefined,
      pendingMcp: undefined,
      claimedMcpMeta: undefined,
      pendingAttachMeta: undefined,
      openPromise: undefined,
      _closeLiveAwaitsOpen: false,
      _closeLivePromise: undefined,
      activeStreams: 0,
      openingCount: 0,
      openAttempts: new Set(),
      unattachedFreshMcp: undefined,
      mcpInitPromise: undefined,
      _registered: false,
      events: [],
      waiters: [],
      pending: new Map(),   // dshCallId -> {name, mcpCallId?, reply?}
      ...(orphanedPending !== undefined ? { orphanedPending } : {}),
      started: false,
      // 'idle': no CLI turn. 'running': a prompt is in flight. 'suspended': the
      // turn waits on a bridged tool call or a permission answer.
      state: 'idle',
      // Prompts queued while a turn runs (ACP speaks one prompt at a time);
      // the drain sends the next one when the turn ends.
      queue: [],
      // Context-only messages (clock snapshots, silent notices, memory updates)
      // held until the next real prompt or settled continuation goes out.
      pendingContext,
      flushedContext: undefined,
      turnConfirmed: true,
      dispatched: true,
      startPromptSeq: 0,
      preDispatchAbort: undefined,
      steerPreDispatchAbort: undefined,
      pendingAttempt: undefined,
      staleRecovery: undefined,
      handedRolledBack: false,
      idle: undefined,
      cwd: record?.cwd,
      model,
      preset: effectivePreset,
      forkFrom: sameRouteRecord?.forkFrom === true,
      forkedRoute: sameRouteRecord?.forkedRoute === true,
      forkFallbackContext: crossRouteForkFallback
        ?? (typeof sameRouteRecord?.forkFallbackContext === 'string' && sameRouteRecord.forkFallbackContext !== '' ? sameRouteRecord.forkFallbackContext : undefined),
      ...(crossRouteForkFallback !== undefined || sameRouteRecord?.applyForkFallback === true ? { applyForkFallback: true } : {}),
      // What the CLI reported of its own context ({used, size, stale}) and how often
      // it condensed in this Session; the parts module decides with them.
      context: sameRouteRecord?.context,
      contextDirty: false,
      compactions: sameRouteRecord?.compactions ?? 0,
      // Output of a request DS Bot made for itself may trail its end (Devin's
      // "Context compacted"); until the next prompt, text, thoughts and activity drop.
      mute: false,
    }
    const idleCloseMs = this.deps.idleCloseMs ?? IDLE_CLOSE_MS
    const idleSessionCloseMs = this.deps.idleSessionCloseMs ?? this.deps.idleCloseMs ?? IDLE_SESSION_CLOSE_MS
    const activeToolCloseMs = Math.max(idleCloseMs, this.deps.activeToolCloseMs ?? ACTIVE_TOOL_CLOSE_MS)
    // An engine whose CLI retries a dead model stream quietly (Antigravity waits
    // out its own ten-minute timeout, then backs off and retries without an ACP
    // update) gets turnIdleGraceMs past the idle deadline for a running prompt
    // with no active tool; the idle session close and the active-tool deadline
    // stay as they are. An injected idleCloseMs scales the whole timeline for a
    // test, so the spec grace applies only at the production idle deadline unless
    // the test injects turnIdleGraceMs itself.
    const depGrace = nonNegativeMs(this.deps.turnIdleGraceMs)
    const graceMs = depGrace ?? (this.deps.idleCloseMs === undefined ? nonNegativeMs(live.spec?.turnIdleGraceMs) ?? 0 : 0)
    const turnIdleMs = idleCloseMs + graceMs
    let quietMs = 0
    let toolWasRunning = false
    const arm = (ms) => {
      const setClockTimeout = this.deps.setTimeout ?? setTimeout
      live.idle = setClockTimeout(() => {
        live.idle = undefined
        if (live.dead) return
        quietMs += ms
        if (live.state === 'suspended') {
          live.scheduleIdle()
          return
        }
        const running = live.state === 'running'
        if (!running) {
          if (live.openPromise !== undefined || live.mcpInitPromise !== undefined) {
            live.scheduleIdle()
            return
          }
          const deadlineMs = hasUnackedCancel(live) ? idleCloseMs : idleSessionCloseMs
          if (!(deadlineMs > 0)) return
          if (quietMs < deadlineMs) {
            arm(deadlineMs - quietMs)
            return
          }
          void this.closeLive(live, { idle: true })
          return
        }
        if (!(idleCloseMs > 0)) return
        const toolRunning = live.engine.toolRunning?.(live.engineSession) === true
        if (toolRunning && quietMs < activeToolCloseMs) {
          toolWasRunning = true
          arm(Math.min(idleCloseMs, activeToolCloseMs - quietMs))
          return
        }
        if (!toolRunning && toolWasRunning) {
          live.scheduleIdle()
          return
        }
        if (!toolRunning && quietMs < turnIdleMs) {
          arm(Math.min(idleCloseMs, turnIdleMs - quietMs))
          return
        }
        const error = new LlmError(`${live.spec.name} stalled: no activity before the local-agent idle timeout.`, 'LOCAL_AGENT_EXIT')
        void this.closeLive(live, { idle: true, error })
      }, ms)
      live.idle.unref?.()
    }
    live.scheduleIdle = () => {
      const clearClockTimeout = this.deps.clearTimeout ?? clearTimeout
      clearClockTimeout(live.idle)
      live.idle = undefined
      quietMs = 0
      toolWasRunning = false
      const deadlineMs = live.state === 'idle' && !hasUnackedCancel(live) ? idleSessionCloseMs : idleCloseMs
      if (live.dead || !(deadlineMs > 0)) return
      arm(deadlineMs)
    }
    live.push = (event) => {
      if (live.dead) return
      const canConfirm = hasWireAttempt(live)
      if (canConfirm && TURN_CONFIRMING_EVENTS.has(event?.type)) {
        live.preDispatchAbort = undefined
        live.pendingAttempt = undefined
        const hadFlushed = live.flushedContext !== undefined
        const hadForkMeta = live.forkedRoute === true || live.applyForkFallback === true || live.forkFallbackContext !== undefined
        live.turnConfirmed = true
        delete live.handedBefore
        delete live.promptHashBefore
        live.flushedContext = undefined
        live.forkedRoute = false
        live.applyForkFallback = false
        live.forkFallbackContext = undefined
        if (hadFlushed || hadForkMeta) {
          this.persistLiveRecord(live)
        }
      }
      this.observe(live, event)
      if (event?.type === 'models') return
      if (live.mute && live.state === 'idle' && (event?.type === 'text' || event?.type === 'thought' || event?.type === 'activity' || event?.type === 'status')) return
      if (live.state !== 'idle') live.scheduleIdle()
      const waiter = live.waiters.shift()
      if (waiter !== undefined) waiter(event)
      else live.events.push(event)
    }
    live.next = () => (live.events.length > 0 ? Promise.resolve(live.events.shift()) : new Promise(resolve => live.waiters.push(resolve)))
    return live
  }

  // ---------------------------------------------------------------------------
  // The live bridge for one DS Bot Session.
  async liveFor(options, preset, { checkTools = false, skipMaintainBarrier = false, onClaim } = {}) {
    const sessionId = String(options.sessionId)
    const route = options.provider
    const resolvePreset = typeof preset === 'function'
      ? preset
      : preset !== undefined
        ? () => preset
        : () => this.deps.presetFor?.(sessionId)
    let preparedSecrets = false
    let orphanedPending
    let carriedContext
    const cleanedOtherEngines = new Set()
    const absorbStashed = () => {
      const stashed = this.takeCarriedState(sessionId)
      if (stashed === undefined) return
      if (Array.isArray(stashed.pendingContext) && stashed.pendingContext.length > 0) {
        carriedContext ??= []
        const seenIds = new Set(carriedContext.map(entry => entry.id).filter(Boolean))
        for (const entry of stashed.pendingContext) {
          if (entry.id !== undefined && seenIds.has(entry.id)) continue
          carriedContext.push({ ...entry })
        }
      }
      if (stashed.orphanedPending !== undefined && stashed.orphanedPending.size > 0) {
        orphanedPending ??= new Map()
        for (const [id, entry] of stashed.orphanedPending) {
          if (!orphanedPending.has(id)) orphanedPending.set(id, entry)
        }
      }
    }
    const mergeCarriedInto = (target) => {
      absorbStashed()
      if (carriedContext !== undefined && carriedContext.length > 0) {
        target.pendingContext ??= []
        const seenIds = new Set(target.pendingContext.map(entry => entry.id).filter(Boolean))
        for (const entry of carriedContext) {
          if (entry.id !== undefined && seenIds.has(entry.id)) continue
          target.pendingContext.push(entry)
        }
        carriedContext = undefined
      }
      if (orphanedPending !== undefined && orphanedPending.size > 0) {
        target.orphanedPending ??= new Map()
        for (const [id, entry] of orphanedPending) {
          if (!target.orphanedPending.has(id)) target.orphanedPending.set(id, entry)
        }
        orphanedPending = undefined
      }
    }

    const requestedRoute = options[FAILOVER_REQUESTED] ?? route
    const verifyPairSync = () => {
      const targetSpec = this.specOf(route)
      if (requestedRoute !== undefined && requestedRoute !== route) {
        const reqSpec = this.specOf(requestedRoute)
        if (reqSpec === undefined || reqSpec.enabled === false) {
          return {
            ok: false,
            error: new LlmError(
              reqSpec === undefined
                ? `Unknown local agent ${requestedRoute}`
                : `${reqSpec.name} is disabled. Enable it in Settings → Local agents or choose another account.`,
              'LOCAL_AGENT_MISSING',
            ),
          }
        }
        // If failover sibling B was removed, disabled, or opted out of failover — or
        // bound route A opted out of failover — never hard-fail while another sibling C
        // may be healthy: disqualify B and let stream() re-route from A's latest policy.
        if (targetSpec === undefined || targetSpec.enabled === false || targetSpec.autoFailover === false || reqSpec.autoFailover === false) {
          const disqualified = targetSpec === undefined || targetSpec.enabled === false || targetSpec.autoFailover === false
            ? route
            : undefined
          return {
            ok: false,
            error: Object.assign(new Error('local agent failover policy changed'), {
              code: 'LOCAL_AGENT_REROUTE',
              disqualifiedRoute: disqualified,
            }),
          }
        }
        return { ok: true, spec: targetSpec }
      }
      if (targetSpec === undefined) {
        return { ok: false, error: new LlmError(`Unknown local agent ${route}`, 'LOCAL_AGENT_MISSING') }
      }
      if (targetSpec.enabled === false) {
        return {
          ok: false,
          error: new LlmError(`${targetSpec.name} is disabled. Enable it in Settings → Local agents or choose another account.`, 'LOCAL_AGENT_MISSING'),
        }
      }
      return { ok: true, spec: targetSpec }
    }
    const verifyPair = async (closeExisting = true) => {
      const check = verifyPairSync()
      if (check.ok) return check.spec
      if (closeExisting) {
        const cur = this.live.get(sessionId)
        if (cur !== undefined) await this.closeLive(cur)
      }
      throw check.error
    }

    for (;;) {
      let spec = await verifyPair(true)
      if (!preparedSecrets && supportsSecretEnv(spec) && this.deps.prepareSecretEnvForSession !== undefined) {
        preparedSecrets = true
        await this.deps.prepareSecretEnvForSession(sessionId, options.signal)
        options.signal?.throwIfAborted()
      }
      const closing = this.closingRoutes.get(route)
      if (closing !== undefined) {
        await closing.catch(() => {})
        options.signal?.throwIfAborted()
      }
      if (this.isRouteParked(route)) {
        if (requestedRoute !== undefined && requestedRoute !== route) {
          throw Object.assign(new Error('local agent failover route parked'), {
            code: 'LOCAL_AGENT_REROUTE',
            disqualifiedRoute: route,
          })
        }
        throw this.parkedRouteError(route)
      }
      if (requestedRoute !== undefined && requestedRoute !== route && this.isRouteParked(requestedRoute)) {
        throw this.parkedRouteError(requestedRoute)
      }
      // An identity change in progress bars entry entirely: a turn begun inside
      // the gap would ride the OLD account's CLI threads. Both the bound route and
      // effective route gates are awaited with AbortSignal so cancelled turns never hang.
      const pendingGates = []
      if (this.hasRouteGate(route)) pendingGates.push(route)
      if (requestedRoute !== undefined && requestedRoute !== route && this.hasRouteGate(requestedRoute)) pendingGates.push(requestedRoute)
      if (pendingGates.length > 0) {
        await this.waitAnyGate(pendingGates, options.signal)
        options.signal?.throwIfAborted()
        continue
      }
      await this.waitForSessionBarriers(sessionId, options.signal, { skipMaintainBarrier })
      if (this.closingRoutes.get(route) !== undefined
        || this.hasRouteGate(route)
        || (requestedRoute !== undefined && requestedRoute !== route && this.hasRouteGate(requestedRoute))
        || this.hasSessionBarriers(sessionId, { skipMaintainBarrier })) {
        continue
      }
      const preExistingCheck = verifyPairSync()
      if (!preExistingCheck.ok) {
        await verifyPair(true)
      }
      spec = preExistingCheck.spec
      if (this.disposed) throw new LlmError('the local agents adapter is disposed', 'NO_ADAPTER')
      const resolveSecrets = () => (supportsSecretEnv(spec) ? this.deps.secretEnvForSession?.(sessionId) ?? {} : {})
      const existing = this.live.get(sessionId)
      if (existing !== undefined && !existing.dead && existing.route === route) {
        // An agent CLI can exit between the spawn and its first message (a failed
        // sign-in, for one): the cached bridge is dead, so the next call starts a
        // new process instead of writing into the one that is gone.
        if (existing.engineSession?.dead === true) {
          this.rollbackUnread(existing, sessionId)
          existing.engineSession = undefined
          existing.pumpToken = {}
          // The queue belongs to the process that is gone: the retry starts clean
          // instead of reading its exit as the new turn's failure.
          existing.events.length = 0
        }
        // A CLI takes its model and permission mode when its session opens. A
        // changed secret set also requires replacing the CLI process, even mid-turn.
        // When the tool set changed and the CLI has no open GET /mcp SSE stream to
        // receive `notifications/tools/list_changed` (codex app-server opens 0 GET
        // streams, #2565), recycle an idle resumable session so the next turn cold-
        // resumes the saved thread/session and re-fetches `tools/list`.
        const servedSig = existing.mcp?.lastServedToolSig ?? existing.servedToolSig
        const canRecycleForTools = checkTools
          && (existing.spec.kind === 'codex' || existing.spec.kind === 'claude')
          && existing.state === 'idle'
          && existing.pending.size === 0
          && existing.engineSession !== undefined
          && existing.cliSessionId !== undefined
          && existing.mcp !== undefined
          && (existing.mcp.streams?.size ?? 0) === 0
          && servedSig !== undefined
        const needsToolRefresh = canRecycleForTools
          && toolSignature(this.deps.toolsFor?.(options, sessionId)) !== servedSig
        const currentPreset = resolvePreset()
        const envOrArgsChanged = existing.secretsStale === true
          || supportsSecretEnv(existing.spec) !== supportsSecretEnv(spec)
          || !isDeepStrictEqual(existing.secrets, resolveSecrets())
          || existing.spec?.command !== spec.command
          || !isDeepStrictEqual(existing.spec?.env ?? {}, spec.env ?? {})
          || !isDeepStrictEqual(existing.spec?.args ?? [], spec.args ?? [])
        if (!envOrArgsChanged) {
          if ((existing.model === options.model && existing.preset === currentPreset && !needsToolRefresh) || existing.state !== 'idle') {
            if (this.closingRoutes.get(route) !== undefined || this.hasRouteGate(route) || this.hasSessionBarriers(sessionId, { skipMaintainBarrier })) {
              continue
            }
            mergeCarriedInto(existing)
            onClaim?.(existing)
            return existing
          }
          if (Array.isArray(existing.pendingContext) && existing.pendingContext.length > 0) {
            carriedContext = existing.pendingContext.map(entry => ({ ...entry }))
          }
          await this.closeLive(existing, { idle: true })
        } else {
          if (existing.pending.size > 0 || existing.orphanedPending?.size > 0) {
            orphanedPending = new Map([
              ...(existing.orphanedPending?.entries() ?? []),
              ...[...existing.pending.entries()].map(([id, entry]) => [id, { name: entry.name }]),
            ])
          }
          if (Array.isArray(existing.pendingContext) && existing.pendingContext.length > 0) {
            carriedContext = existing.pendingContext.map(entry => ({ ...entry }))
          }
          if (existing.state !== 'idle') {
            await Promise.resolve(this.stopTurn(existing, 'secret access changed for this conversation')).catch(() => {})
          }
          await this.closeLive(existing, { idle: true, releaseMcp: true, retainOnUnloadFailure: false })
        }
        continue
      }
      if (existing !== undefined) {
        await this.closeLive(existing)
        continue
      }

      const pendingSecrets = resolveSecrets()
      const sameRouteEngine = this.engines.get(route)
      const isolateAcpForSecrets = spec.kind === 'acp' && !spec.sessionPerProcess && hasSecretEnv(pendingSecrets)
      const routeEngine = spec.kind === 'codex' || isolateAcpForSecrets ? undefined : sameRouteEngine
      const otherEngines = [...this.engines.values()].filter(
        other => other !== routeEngine && other.closeRetainedSession !== undefined && !cleanedOtherEngines.has(other),
      )
      if (otherEngines.length > 0) {
        for (const other of otherEngines) cleanedOtherEngines.add(other)
        await Promise.all(otherEngines.map(other => other.closeRetainedSession(
          sessionId,
          isolateAcpForSecrets && other === sameRouteEngine ? { forceRelease: true } : undefined,
        ).catch(() => {})))
        options.signal?.throwIfAborted()
        // Synchronously re-check live, gates, barriers, and route policy with zero
        // awaits between this check and `this.live.set(sessionId, live)` so concurrent
        // cold callers reuse the first published live instead of clobbering it.
        if (this.live.get(sessionId) !== undefined
          || this.closingRoutes.get(route) !== undefined
          || this.hasRouteGate(route)
          || (requestedRoute !== undefined && requestedRoute !== route && this.hasRouteGate(requestedRoute))
          || this.hasSessionBarriers(sessionId, { skipMaintainBarrier })) {
          continue
        }
        const postCleanupCheck = verifyPairSync()
        if (!postCleanupCheck.ok) {
          await verifyPair(true)
        }
        spec = postCleanupCheck.spec
        if (this.disposed) throw new LlmError('the local agents adapter is disposed', 'NO_ADAPTER')
      }

      // A named Grok account only exists on the `--leader-socket` isolation that
      // version 1.0.97 introduced. Spawning an older CLI would silently share the
      // global leader — fail closed exactly like the login flow does.
      if (spec.profile === true && spec.id === 'grok-cli') {
        const version = this.deps.versionForBase?.(spec.baseRoute)
        if (!grokSocketIsolationAvailable(version)) {
          throw new LlmError(`${spec.name} needs Grok ${MIN_GROK_SOCKET_VERSION} or newer to run isolated; this installation cannot isolate the leader socket a named account depends on`, 'LOCAL_AGENT_MISSING')
        }
      }

      const secrets = resolveSecrets()
      if (spec.kind === 'acp'
        && !spec.sessionPerProcess
        && hasSecretEnv(secrets)
        && sameRouteEngine?.closeRetainedSession !== undefined
        && !cleanedOtherEngines.has(sameRouteEngine)) {
        continue
      }
      const effectivePreset = resolvePreset()
      // Codex warm-resumes a loaded thread with its old MCP address (#2110), and all
      // threads in one app-server share its process environment. Each live Session
      // gets its own app-server, with its authorized secrets merged into spec.env.
      const engine = spec.kind === 'codex'
        ? this.deps.spawnEngine(spec.kind, route, Object.keys(secrets).length === 0 ? spec : { ...spec, env: { ...spec.env, ...secrets } })
        : this.engine(route)
      const record = this.deps.record(sessionId)
      absorbStashed()
      const live = this.createLive({
        sessionId,
        route,
        spec,
        engine,
        secrets,
        record,
        effectivePreset,
        model: options.model,
        carriedContext,
        orphanedPending,
      })
      live._registered = true
      this.live.set(sessionId, live)
      onClaim?.(live)
      return live
    }
  }

  // A Session's record: its CLI session, what was handed to it, and what the CLI said
  // about its context.
  recordOf(live, extra = {}) {
    return {
      route: live.route,
      cliSessionId: live.cliSessionId,
      cwd: live.cwd,
      handedId: live.handed,
      promptHash: live.promptHash,
      model: live.model,
      ...(live.defaultEffort === undefined ? {} : { defaultEffort: live.defaultEffort }),
      ...(live.effort === undefined ? {} : { effort: live.effort }),
      ...(live.forkFrom === true ? { forkFrom: true } : {}),
      ...(live.forkedRoute === true ? { forkedRoute: true } : {}),
      ...(live.applyForkFallback === true ? { applyForkFallback: true } : {}),
      ...(typeof live.forkFallbackContext === 'string' && live.forkFallbackContext !== '' ? { forkFallbackContext: live.forkFallbackContext } : {}),
      ...(live.context === undefined ? {} : { context: live.context }),
      ...(live.compactions > 0 ? { compactions: live.compactions } : {}),
      ...(Array.isArray(live.pendingContext) && live.pendingContext.length > 0 ? { pendingContext: live.pendingContext.map(entry => ({ ...entry })) } : {}),
      ...extra,
    }
  }

  // The CLI's own word on its context. A size it reports replaces the default
  // window; a compaction makes the last figure stale until the CLI reports again,
  // except where it reported during the compaction itself (Codex).
  observe(live, event) {
    if (event?.type === 'models') {
      if (Array.isArray(event.models) && event.models.length > 0) this.recordDiscoveredModels(live.route, event.models, { cwd: live.cwd, liveModel: event.liveModel })
      return
    }
    if (event?.type === 'effort') {
      if (event.defaultEffort !== undefined) live.defaultEffort = event.defaultEffort
      live.effort = event.effort
      this.persistLiveRecord(live)
      return
    }
    if (event?.type === 'context') {
      // A size the CLI reports now, as against one carried by the Session from its
      // record: only the former is this model's window.
      const reported = positiveInt(event.size)
      const size = reported ?? live.context?.size
      const used = nonNegativeInt(event.used)
      live.context = used !== undefined
        ? { used, ...(size === undefined ? {} : { size }) }
        : { ...live.context, ...(size === undefined ? {} : { size }) }
      // The same figure is the model's window: the model card and the percentage it
      // renders read it from resolveModel, so it is kept for the route and model this
      // Session runs, not for this Session alone (#1823). A usage-only report carries
      // no size, and the Session may still hold the size of the model it ran before:
      // publishing that one under this model's key would give the new model a window
      // nothing has reported for it.
      if (reported !== undefined && this.windowOf(live.route, live.model) !== reported) {
        this.windows.set(windowKey(live.route, live.model), reported)
        this.deps.saveWindow?.(live.route, live.model, reported)
      }
      live.contextDirty = true
      this.deps.patchRecord?.(live.sessionId, { context: live.context })
      return
    }
    if (event?.type !== 'compaction') return
    if (event.status === 'started') {
      live.compacting = { before: live.context }
      live.context = { ...live.context, stale: true }
      return
    }
    const during = live.compacting
    live.compacting = undefined
    if (event.status !== 'completed') {
      if (during !== undefined && live.context?.stale === true) live.context = during.before
      return
    }
    live.compactions += 1
    if (during === undefined) live.context = { ...live.context, stale: true }
    // An ACP agent read the team instructions as a prompt, which a compaction may
    // have condensed away: the next prompt carries them again.
    if (live.spec.kind === 'acp') live.promptHash = undefined
    // Drop pre-compaction memory updates/snapshots from pendingContext; the next
    // step in the new epoch injects fresh full own+group memory snapshots.
    if (Array.isArray(live.pendingContext) && live.pendingContext.length > 0) {
      live.pendingContext = live.pendingContext.filter(entry => !MEMORY_CONTEXT_KINDS.has(entry.kind ?? entry.key))
    }
    this.persistLiveRecord(live)
    this.deps.onCompaction?.(live.sessionId, { compactions: live.compactions, kind: live.spec.kind, reason: 'cli-self-compact' })
  }

  isLiveCurrent(live) {
    if (live === undefined || live === null || live.dead === true || live.adoptedInvalidated === true) return false
    if (live._registered === true && live.sessionId !== undefined && this.live.get(live.sessionId) !== live) return false
    return true
  }

  persistLiveRecord(live, extra) {
    if (!this.isLiveCurrent(live)) return false
    live.contextDirty = false
    this.deps.saveRecord(live.sessionId, this.recordOf(live, extra))
    return true
  }

  // Persist the latest CLI context sample once a turn settles, suspends for bridged
  // work/approval, or before closing the bridge so patchRecord-only updates survive
  // a restart without saving state on every stream delta.
  flushContext(live) {
    if (!live?.contextDirty || live.context === undefined || live.sessionId === undefined) return
    live.contextDirty = false
    if (live.adoptedInvalidated === true) return
    if (live._registered === true && this.live.has(live.sessionId) && this.live.get(live.sessionId) !== live) return
    if (this.deps.record(live.sessionId) !== undefined) this.deps.saveRecord(live.sessionId, this.recordOf(live))
  }

  // {used, size, compactions} of a Session's CLI session; `used` is undefined while
  // the CLI has not said how full it is since it last condensed.
  contextOf(sessionId) {
    const live = this.live.get(String(sessionId))
    const record = live === undefined ? this.deps.record(sessionId) : undefined
    const context = live?.context ?? record?.context
    const compactions = live?.compactions ?? record?.compactions ?? 0
    if (context === undefined && compactions === 0) return undefined
    return {
      ...(context?.stale === true || context?.used === undefined ? {} : { used: context.used }),
      ...(context?.size === undefined ? {} : { size: context.size }),
      compactions,
    }
  }

  engineInUse(engine, except) {
    return [...this.live.values()].some(other => other.engine === engine && !other.dead)
      || [...this.sideRequests].some(request => request !== except && request.engine === engine)
      || [...this.activeProbes].some(probe => probe !== except && probe.engine === engine)
  }

  async closeLive(live, { idle = false, releaseMcp = false, forceCloseMcp = false, retainOnUnloadFailure = true, sessionClosed = false, error } = {}) {
    if (live.dead) return
    const run = (async () => {
      // Synchronous teardown runs before the first await so concurrent stream(),
      // liveFor(), or ensureMcp() calls never observe or reuse this live.
      this.flushContext(live)
      live.dead = true
      const clearClockTimeout = this.deps.clearTimeout ?? clearTimeout
      clearClockTimeout(live.idle)
      if (live.pendingMcp !== undefined) {
        const pendingMcp = live.pendingMcp
        live.pendingMcp = undefined
        pendingMcp.close()
      }
      if (live.preDispatchAbort !== undefined) {
        const preDispatch = live.preDispatchAbort
        live.preDispatchAbort = undefined
        preDispatch.abort(error ?? new LlmError(`${live.spec.name} session closed before its prompt was sent`, 'LOCAL_AGENT_EXIT'))
      }
      if (live.steerPreDispatchAbort !== undefined) {
        const steerPreDispatch = live.steerPreDispatchAbort
        live.steerPreDispatchAbort = undefined
        steerPreDispatch.abort(error ?? new LlmError(`${live.spec.name} session closed before its prompt was sent`, 'LOCAL_AGENT_EXIT'))
      }
      if (error !== undefined) {
        live.closeFailure = { type: 'error', error }
        void this.stopTurn(live, error.message)
      }
      if (this.live.get(String(live.sessionId)) === live) this.live.delete(String(live.sessionId))
      this.approvalDecisions.delete(String(live.sessionId))
      let engineSession = live.engineSession
      const openPromise = live.openPromise
      const pendingOpens = live.openAttempts !== undefined && live.openAttempts.size > 0
        ? [...live.openAttempts]
        : (openPromise !== undefined ? [{ promise: openPromise, cleanup: undefined }] : [])
      const mcpInitPromise = live.mcpInitPromise
      if (engineSession !== undefined) live.engine.abortSession?.(engineSession)
      if (error !== undefined && Object.hasOwn(live, 'handedBefore')) this.rollbackUnread(live, live.sessionId)
      const stillUsed = this.engineInUse(live.engine)
      const isSharedAcp = usesSharedAcpPeer(live)
      const wantsRelease = !idle || releaseMcp || error !== undefined
      live._releaseMcpOnClose = wantsRelease
      if (idle) {
        // The CLI session survives on the agent side; the process leaves and the
        // next prompt resumes it.
        live.engineSession = undefined
        live.started = false
      }
      try {
        if (isSharedAcp && !forceCloseMcp && stillUsed && live.mcp === undefined && mcpInitPromise !== undefined) {
          await mcpInitPromise.catch(() => {})
        }
        let didPreForget = false
        let preForgotten
        let preClosedEngine = false
        if (isSharedAcp && !forceCloseMcp && stillUsed && engineSession === undefined && pendingOpens.length > 0) {
          live._closeLiveAwaitsOpen = true
          for (const item of pendingOpens) {
            const lateSession = await item.promise.catch(() => undefined)
            if (lateSession !== undefined) {
              engineSession = lateSession
              live.engine.abortSession?.(engineSession)
            }
            if (item.cleanup !== undefined) await item.cleanup.catch(() => {})
          }
        } else if (engineSession === undefined && pendingOpens.length > 0) {
          // Kill/forget any hanging pending opens first so awaiting them settles
          // promptly, then wait for every in-flight attempt and tear down any late
          // session before closeLive resolves (even when !stillUsed).
          didPreForget = true
          preForgotten = live.engine.forget?.(live.sessionId)
          live._closeLiveAwaitsOpen = true
          let preClosePromise
          if (!stillUsed && (isSharedAcp || live.spec.kind === 'codex')) {
            preClosedEngine = true
            preClosePromise = live.engine.close?.().catch(() => {})
          }
          for (const item of pendingOpens) {
            const lateSession = await item.promise.catch(() => undefined)
            if (lateSession !== undefined) {
              engineSession = lateSession
              live.engine.abortSession?.(lateSession)
              await live.engine.closeSession?.(lateSession).catch(() => {})
              await Promise.resolve(live.engine.forget?.(live.sessionId, { expectedSession: lateSession })).catch(() => {})
            }
            if (item.cleanup !== undefined) await item.cleanup.catch(() => {})
          }
          if (preClosePromise !== undefined) await preClosePromise
        }
        const pendingAttachMeta = live.pendingAttachMeta ?? live.claimedMcpMeta
        live.pendingAttachMeta = undefined
        live.claimedMcpMeta = undefined
        live.unattachedFreshMcp = undefined

        let unloaded = sessionClosed
        let unloadedTarget
        if (isSharedAcp && wantsRelease && !forceCloseMcp && this.engineInUse(live.engine) && !unloaded) {
          if (engineSession !== undefined) {
            unloaded = await live.engine.closeSession?.(engineSession, { forget: true }).catch(() => false) === true
            if (unloaded && engineSession._peer !== undefined) {
              unloadedTarget = {
                peer: engineSession._peer,
                cliSessionId: engineSession.acpSessionId,
                generation: engineSession._generation,
              }
            }
          } else if (pendingAttachMeta !== undefined) {
            unloaded = await live.engine.closeClaimedSession?.(pendingAttachMeta).catch(() => false) === true
            if (unloaded && pendingAttachMeta.peer !== undefined) {
              unloadedTarget = {
                peer: pendingAttachMeta.peer,
                cliSessionId: pendingAttachMeta.cliSessionId,
                generation: pendingAttachMeta.generation,
              }
            }
          }
          if (!unloaded && !retainOnUnloadFailure && engineSession !== undefined) {
            live.engine.markSessionStale?.(engineSession)
          }
        }
        const forgotten = didPreForget ? preForgotten : live.engine.forget?.(live.sessionId, { expectedSession: engineSession })

        const stillUsedAfter = this.engineInUse(live.engine)
        let retainedCurrentMcp
        if (live.mcp !== undefined) {
          if (forceCloseMcp || !stillUsedAfter) {
            live.mcp.close()
          } else if (isSharedAcp && (!wantsRelease || (!unloaded && retainOnUnloadFailure))) {
            const servedToolSig = live.mcp.lastServedToolSig ?? live.servedToolSig
            const retained = engineSession !== undefined
              ? live.engine.retainMcp?.(live.sessionId, engineSession, live.mcp, {
                  cliSessionId: engineSession.acpSessionId ?? live.cliSessionId,
                  servedToolSig,
                }) === true
              : pendingAttachMeta !== undefined
                ? live.engine.reRetainMcp?.(live.sessionId, pendingAttachMeta, live.mcp, {
                    servedToolSig,
                  }) === true
                : false
            if (retained) retainedCurrentMcp = live.mcp
            else live.mcp.close()
          } else {
            live.mcp.close()
          }
        }
        if (isSharedAcp && wantsRelease && !forceCloseMcp && stillUsedAfter) {
          const opts = {}
          if (unloadedTarget !== undefined) opts.unloadedTarget = unloadedTarget
          if (retainedCurrentMcp !== undefined) opts.excludeMcp = retainedCurrentMcp
          if (!retainOnUnloadFailure) opts.forceRelease = true
          await live.engine.closeRetainedSession?.(live.sessionId, opts).catch(() => {})
        }

        if (forgotten !== undefined) await Promise.resolve(forgotten).catch(() => {})
        if (!preClosedEngine && !this.engineInUse(live.engine)) {
          await live.engine.close?.().catch(() => {})
        }
      } finally {
        // Wake parked stream waiters only after child exit settles so callers
        // awaiting closeLive/closeRoute before attaching a rejection handler
        // never hit an unhandledRejection across the subprocess teardown turn.
        for (const waiter of live.waiters.splice(0)) waiter(live.closeFailure ?? { type: 'done', reason: 'stop' })
      }
    })()
    live._closeLivePromise = run
    return this.registerClosingSession(live.sessionId, run)
  }

  // Only driver permission callbacks populate this evidence; MCP/model arguments cannot.
  approvalEvidence(sessionId, callId) {
    const live = this.live.get(String(sessionId))
    if (!live || live.dead || !live.engineSession || live.engineSession.dead) return undefined
    return live.pending.get(callId)?.approvalEvidence
  }

  // The approval tool reports its outcome through this in-process channel too:
  // under PTC the model-facing run_code text is a rendering (and may carry
  // sandbox hints), never the structured value the decision belongs to.
  recordApprovalDecision(sessionId, callId, decision) {
    if (sessionId === undefined || callId === undefined || decision !== 'allow') return
    const sid = String(sessionId)
    let byCall = this.approvalDecisions.get(sid)
    if (byCall === undefined) this.approvalDecisions.set(sid, byCall = new Map())
    byCall.set(String(callId), decision)
  }

  consumeApprovalDecision(sessionId, callId) {
    const byCall = this.approvalDecisions.get(String(sessionId))
    const decision = byCall?.get(String(callId))
    if (decision !== undefined) byCall.delete(String(callId))
    if (byCall?.size === 0) this.approvalDecisions.delete(String(sessionId))
    return decision
  }

  clearCancelledEvents(live) {
    for (const event of live.events.splice(0)) {
      if (event?.type === 'permission') event.reply?.(null)
    }
  }

  // The turn under way ends: the CLI stops, and a call it waits on gets an answer.
  stopTurn(live, reason) {
    live.state = 'idle'
    live.stopped = true
    if (live.preDispatchAbort !== undefined) {
      const preDispatch = live.preDispatchAbort
      live.preDispatchAbort = undefined
      preDispatch.abort(new LlmError(reason, 'LOCAL_AGENT_EXIT'))
    }
    if (live.steerPreDispatchAbort !== undefined) {
      const steerPreDispatch = live.steerPreDispatchAbort
      live.steerPreDispatchAbort = undefined
      steerPreDispatch.abort(new LlmError(reason, 'LOCAL_AGENT_EXIT'))
    }
    if (live.closeFailure?.error?.secretsStaleRetry !== true) {
      live.pendingAttempt = undefined
    }
    live.queue.length = 0
    // Refuse late loopback calls the cancelled turn fires before it notices the
    // stop: the tool result and the cancel travel on different channels, so
    // anything the CLI posts in between belongs to the dead turn, never the
    // next one. The gate lifts when the next prompt is dispatched.
    this.gateLoopbackCalls(live, reason)
    this.clearCancelledEvents(live)
    const stopped = live.engineSession === undefined ? undefined : live.engine.cancel?.(live.engineSession)
    // A stopped turn may hold the longer running-tool deadline; idle again starts
    // the idle one (staying on the shorter idleCloseMs while an ACP cancel is
    // unacknowledged, then extending to idleSessionCloseMs in arm() once settled).
    live.scheduleIdle?.()
    live.mcp?.failAll(new Error(reason))
    for (const pending of live.pending.values()) pending.resolve({ text: reason, isError: true })
    live.pending.clear()
    // Approval decisions of the stopped turn have no resolve left to consume
    // them; keeping them would only ever leak memory.
    if (live.sessionId !== undefined) this.approvalDecisions.delete(String(live.sessionId))
    return stopped
  }

  // Loopback admission is paused for the turn being cancelled. The gate binds
  // to both the CLI session object and the LoopbackMcp admission epoch so any
  // HTTP request whose headers arrived before cancel is rejected even if its
  // body finishes streaming after the replacement prompt opens a new epoch, and
  // the cancel-ack timeout recovery path (a fresh engine session) reopens
  // admission on a fresh epoch as well.
  gateLoopbackCalls(live, reason) {
    live.activeTurnToken = undefined
    if (live.engineSession === undefined) return
    const text = String(reason ?? 'the turn was stopped')
    live.mcpGate = { session: live.engineSession, reason: text }
    live.mcp?.closeAdmission(text)
  }

  openLoopbackCalls(live) {
    live.mcpGate = undefined
    live.mcp?.openAdmission()
  }

  loopbackGateError(live, admissionEpoch) {
    const gate = live.mcpGate
    if (gate !== undefined && gate.session === live.engineSession) {
      return { isError: true, text: `${gate.reason}. This tool call belongs to the cancelled turn and was not run; the replacement prompt starts over.` }
    }
    if (admissionEpoch !== undefined && live.mcp !== undefined) {
      return live.mcp.admissionError(admissionEpoch)
    }
    return undefined
  }

  hasStaleSecrets(live) {
    if (live.secretsStale === true) return true
    const currentSpec = this.specOf(live.route)
    if (currentSpec === undefined) return true
    if (!supportsSecretEnv(live.spec) && !supportsSecretEnv(currentSpec)) return false
    if (supportsSecretEnv(live.spec) !== supportsSecretEnv(currentSpec)) return true
    const next = supportsSecretEnv(currentSpec) ? (this.deps.secretEnvForSession?.(live.sessionId) ?? {}) : {}
    return !isDeepStrictEqual(live.secrets, next)
  }

  // Synchronously mark stale sessions and abort any pre-wire turn before it can
  // send a prompt, even when an earlier secretsChanged() teardown is in flight.
  revokeStaleSecretsSync() {
    if (this.revokingSecretsSync) {
      this.secretsChangedPending = true
      return
    }
    this.revokingSecretsSync = true
    try {
      for (const live of Array.from(this.live.values())) {
        if (live.dead || !this.hasStaleSecrets(live)) continue
        live.secretsStale = true
        if (live.steerPreDispatchAbort !== undefined) {
          const staleSteerError = Object.assign(
            new LlmError('secret access changed before prompt dispatch', 'LOCAL_AGENT_EXIT'),
            { secretsStaleRetry: true },
          )
          const steerPreDispatch = live.steerPreDispatchAbort
          live.steerPreDispatchAbort = undefined
          steerPreDispatch.abort(staleSteerError)
        }
        if (live.state === 'running' && live.preDispatchAbort !== undefined && !hasWireAttempt(live) && !live.turnConfirmed) {
          const staleError = Object.assign(
            new LlmError('secret access changed before prompt dispatch', 'LOCAL_AGENT_EXIT'),
            { secretsStaleRetry: true },
          )
          const preDispatch = live.preDispatchAbort
          live.preDispatchAbort = undefined
          preDispatch.abort(staleError)
          if (live.pendingAttempt?.fromDrain === true) {
            live.staleRecovery = { attempt: live.pendingAttempt, queue: live.queue.splice(0) }
            live.flushedContext = undefined
          }
          this.rollbackUnread(live, live.sessionId)
          this.stashCarriedState(live)
          live.pendingStaleCloseError = staleError
        } else if (
          ((live.state === 'idle' && live.pending.size === 0) || live.state === 'suspended')
          && ((live.activeStreams ?? 0) > 0 || live.openingSession !== undefined || (live.openingCount ?? 0) > 0)
        ) {
          // Close stale idle/suspended sessions with an active stream or open right
          // away with secretsStaleRetry instead of deferring behind another session's
          // slow closeLive() in secretsChanged().
          const wasSuspended = live.state === 'suspended'
          const staleOpenError = Object.assign(
            new LlmError(wasSuspended ? 'secret access changed for this conversation' : 'secret access changed while opening session', 'LOCAL_AGENT_EXIT'),
            { secretsStaleRetry: true },
          )
          if (wasSuspended) {
            this.stashCarriedState(live)
            this.stopTurn(live, 'secret access changed for this conversation')
          }
          live.pendingStaleCloseError = undefined
          const closePromise = this.closeLive(live, {
            idle: true,
            releaseMcp: true,
            retainOnUnloadFailure: false,
            error: staleOpenError,
          }).catch(() => {})
          this.pendingSyncCloses.add(closePromise)
          void closePromise.finally(() => { this.pendingSyncCloses.delete(closePromise) })
        }
      }
    } finally {
      this.revokingSecretsSync = false
    }
  }

  // Close idle and suspended CLI sessions whose secret environment changed so
  // revoked or rotated values do not linger in a live process. Active running
  // turns are marked stale and recycled immediately upon completion (never
  // delivering queued turns to the stale process).
  secretsChanged() {
    if (this.disposed) return Promise.resolve()
    if (this.syncingSecrets) {
      this.secretsChangedPending = true
      if (!this.revokingSecretsSync) this.revokeStaleSecretsSync()
      return this.secretsChangedPromise
    }
    this.syncingSecrets = true
    const { promise, resolve, reject } = Promise.withResolvers()
    this.secretsChangedPromise = promise
    this.revokeStaleSecretsSync()
    void (async () => {
      try {
        do {
          this.secretsChangedPending = false
          this.revokeStaleSecretsSync()
          const closing = []
          for (const live of Array.from(this.live.values())) {
            if (live.dead || !this.hasStaleSecrets(live)) continue
            live.secretsStale = true
            if (live.pendingStaleCloseError !== undefined) {
              const staleError = live.pendingStaleCloseError
              live.pendingStaleCloseError = undefined
              closing.push(this.closeLive(live, { idle: true, releaseMcp: true, retainOnUnloadFailure: false, error: staleError }).catch(() => {}))
            } else if (live.state === 'idle' && live.pending.size === 0) {
              const staleOpenError = ((live.activeStreams ?? 0) > 0 || live.openingSession !== undefined || (live.openingCount ?? 0) > 0)
                ? Object.assign(new LlmError('secret access changed while opening session', 'LOCAL_AGENT_EXIT'), { secretsStaleRetry: true })
                : undefined
              closing.push(this.closeLive(live, {
                idle: true,
                releaseMcp: true,
                retainOnUnloadFailure: false,
                ...(staleOpenError === undefined ? {} : { error: staleOpenError }),
              }).catch(() => {}))
            } else if (live.state === 'suspended' || (live.state === 'idle' && live.activeStreams === 0)) {
              const staleSuspendedError = live.state === 'suspended' && (live.activeStreams ?? 0) > 0
                ? Object.assign(new LlmError('secret access changed for this conversation', 'LOCAL_AGENT_EXIT'), { secretsStaleRetry: true })
                : undefined
              this.stashCarriedState(live)
              this.stopTurn(live, 'secret access changed for this conversation')
              closing.push(this.closeLive(live, {
                idle: true,
                releaseMcp: true,
                retainOnUnloadFailure: false,
                ...(staleSuspendedError === undefined ? {} : { error: staleSuspendedError }),
              }).catch(() => {}))
            }
          }
          if (closing.length > 0) await Promise.all(closing)
          if (this.pendingSyncCloses.size > 0) await Promise.all(Array.from(this.pendingSyncCloses))
        } while (!this.disposed && this.secretsChangedPending)
      } finally {
        this.syncingSecrets = false
        if (this.secretsChangedPromise === promise) this.secretsChangedPromise = undefined
      }
    })().then(resolve, reject)
    return promise
  }

  // The Session left this CLI: its part moved on. Its process leaves; the CLI session
  // and its record stay, so opening that part again resumes it.
  async closeSession(sessionId, reason = 'the conversation moved on') {
    const key = String(sessionId)
    this.carriedSessionState.delete(key)
    const closeError = new LlmError(reason, 'LOCAL_AGENT_EXIT')
    const activeMaintains = [...(this.maintainingSessions.get(key) ?? [])]
    for (const item of activeMaintains) item.cancel(closeError)
    const prev = [...(this.closingSessions.get(key) ?? [])]
    const run = (async () => {
      const live = this.live.get(key)
      if (live !== undefined) {
        this.stopTurn(live, reason)
        // Quarantine synchronously before any await so concurrent stream()/liveFor()
        // serializes behind the barrier instead of reusing a half-closing live.
        this.live.delete(key)
        await this.closeLive(live, { idle: true, releaseMcp: true })
        for (const engine of this.engines.values()) {
          if (engine !== live.engine && engine.closeRetainedSession !== undefined) {
            await engine.closeRetainedSession(key).catch(() => {})
          }
        }
      }
      const isolatedEntries = activeMaintains.filter(item => item.isolated === true)
      if (isolatedEntries.length > 0) await Promise.allSettled(isolatedEntries.map(item => item.promise))
      if (live !== undefined) return
      if (prev.length > 0) await Promise.allSettled(prev)
      for (const engine of this.engines.values()) {
        if (engine.closeRetainedSession !== undefined) await engine.closeRetainedSession(key).catch(() => {})
      }
    })()
    const wrapped = this.registerClosingSession(key, run)
    await wrapped
    if (prev.length > 0) await Promise.allSettled(prev)
  }

  hasWarmSession(sessionId) {
    const live = this.live.get(String(sessionId))
    return live !== undefined
      && !live.dead
      && live.state === 'idle'
      && live.engineSession !== undefined
      && live.engineSession.dead !== true
      && !hasUnackedCancel(live)
      && live.idle !== undefined
  }

  isForkUnsupported(route) {
    return this.forkUnsupportedRoutes.has(route) || this.engines.get(route)?.forkSupported === false
  }

  isValidFailoverRouteForBound(sessionId, route, boundRoute) {
    if (boundRoute === undefined || boundRoute === route) return true
    if (typeof this.deps.resolveQuotaRoute !== 'function') return true
    const resolved = this.deps.resolveQuotaRoute(boundRoute, {
      sessionId: String(sessionId),
      warmRoute: route,
      ephemeral: true,
    })
    return resolved?.route === route && resolved?.sticky === true
  }

  // Forks a local CLI session natively when the engine supports it (Codex `thread/fork`
  // or Claude `--resume <id> --fork-session`) so a background task inherits parent context.
  // Returns `{ cliSessionId }` on success, or `undefined` to fall back to a fresh Session.
  async forkSession(fromSessionId, toSessionId, { cwd, model, fallbackContext } = {}) {
    const fromId = String(fromSessionId ?? '')
    const toId = String(toSessionId ?? '')
    if (fromId === '' || toId === '') return undefined
    const sourceLive = this.live.get(fromId)
    const sourceRecord = this.deps.record(fromId)
    const route = sourceLive?.route ?? sourceRecord?.route
    const sourceCliId = sourceLive?.cliSessionId ?? sourceRecord?.cliSessionId
    if (!route || !sourceCliId) return undefined
    const verifyForkBase = () => {
      const liveNow = this.live.get(fromId)
      const recordNow = this.deps.record(fromId)
      const routeNow = liveNow?.route ?? recordNow?.route
      const cliIdNow = liveNow?.cliSessionId ?? recordNow?.cliSessionId
      if (routeNow !== route || cliIdNow !== sourceCliId) return null
      const specNow = this.specOf(routeNow)
      if (specNow === undefined || specNow.enabled === false) return null
      const boundRouteNow = this.deps.boundRouteFor?.(fromId)
      if (boundRouteNow === null) return null
      if (boundRouteNow !== undefined) {
        const boundSpecNow = this.specOf(boundRouteNow)
        if (boundSpecNow === undefined || boundSpecNow.enabled === false) return null
        if (routeNow !== boundRouteNow) {
          const sourceBase = specNow.baseRoute ?? routeNow
          const boundBase = boundSpecNow.baseRoute ?? boundRouteNow
          if (sourceBase !== boundBase) return null
          if (boundSpecNow.autoFailover === false || specNow.autoFailover === false) return null
        }
      }
      return { liveNow, recordNow, specNow, boundRouteNow }
    }
    const checkForkSync = () => {
      const state = verifyForkBase()
      if (state === null) return null
      // Reject parked gates immediately and wait on transient gates BEFORE checking
      // failover affinity so a brief alias save on backup B does not discard a valid
      // native fork.
      if (this.isRouteParked(route)) return null
      if (state.boundRouteNow !== undefined && state.boundRouteNow !== route && this.isRouteParked(state.boundRouteNow)) return null
      const gates = []
      if (this.hasRouteGate(route)) gates.push(this.gateOfRoute(route))
      if (state.boundRouteNow !== undefined && state.boundRouteNow !== route && this.hasRouteGate(state.boundRouteNow)) {
        gates.push(this.gateOfRoute(state.boundRouteNow))
      }
      if (gates.length > 0) return { retry: gates }
      if (state.boundRouteNow !== undefined && state.boundRouteNow !== route
        && !this.isValidFailoverRouteForBound(fromId, route, state.boundRouteNow)) {
        return null
      }
      return state
    }
    let resolvedCwd = cwd
    let liveNow
    let recordNow
    let specNow
    for (;;) {
      const checked = checkForkSync()
      if (checked === null) return undefined
      if (checked.retry !== undefined) {
        await Promise.all(checked.retry)
        continue
      }
      ;({ liveNow, recordNow, specNow } = checked)
      if (this.isForkUnsupported(route) || liveNow?.engine?.forkSupported === false) {
        this.forkUnsupportedRoutes.add(route)
        return undefined
      }
      if (resolvedCwd === undefined) {
        const syncCwd = liveNow?.cwd ?? recordNow?.cwd
        if (syncCwd !== undefined) {
          resolvedCwd = syncCwd
        } else {
          resolvedCwd = await this.deps.cwdFor(toId)
          // Re-check synchronously after async cwdFor before touching engine.fork() or saveRecord().
          continue
        }
      }
      break
    }
    const resolvedModel = model ?? liveNow?.model ?? recordNow?.model
    const trimmedFallback = typeof fallbackContext === 'string' ? fallbackContext.trim() : ''
    if (specNow.kind === 'codex') {
      // Prefer the live parent session's existing Codex app-server so we neither spawn
      // an extra persistent child process nor miss un-flushed in-memory thread state.
      const engine = liveNow?.engine ?? this.engine(route)
      if (engine.forkSupported === false || typeof engine.fork !== 'function') {
        if (engine.forkSupported === false) this.forkUnsupportedRoutes.add(route)
        return undefined
      }
      const preset = this.deps.presetFor(toId)
      const mode = cliMode('codex', preset)
      const forked = await engine.fork(sourceCliId, toId, {
        cwd: resolvedCwd,
        mode,
        model: resolvedModel,
        review: this.deps.reviewFor?.(toId) === true,
        beforeFork: async () => {
          for (;;) {
            const state = checkForkSync()
            if (state === null) return false
            if (state.retry !== undefined) {
              await Promise.all(state.retry)
              continue
            }
            return true
          }
        },
        beforeForkSync: () => checkForkSync(),
      })
      if (engine.forkSupported === false) this.forkUnsupportedRoutes.add(route)
      if (!forked?.cliSessionId) return undefined
      // Final verification before saving the forked record: wait out transient
      // config-save gates without re-sending the RPC, and decline parked or
      // invalidated state.
      let afterFork
      for (;;) {
        afterFork = checkForkSync()
        if (afterFork === null) return undefined
        if (afterFork.retry !== undefined) {
          await Promise.all(afterFork.retry)
          continue
        }
        break
      }
      this.deps.saveRecord(toId, {
        route,
        cliSessionId: forked.cliSessionId,
        forkedRoute: true,
        ...(trimmedFallback !== '' ? { forkFallbackContext: trimmedFallback } : {}),
        cwd: resolvedCwd,
        model: resolvedModel,
        compactions: 0,
      })
      if (afterFork.boundRouteNow !== undefined && route !== afterFork.boundRouteNow) {
        this.deps.onQuotaFailover?.({
          sessionId: String(toId),
          requestedRoute: afterFork.boundRouteNow,
          fromRoute: afterFork.boundRouteNow,
          toRoute: route,
          silent: true,
        })
      }
      return forked
    }
    if (specNow.kind === 'claude') {
      // Claude forks lazily on first spawn via `--resume <sourceCliId> --fork-session`,
      // receiving a fresh `cliSessionId` on `system/init`. Retain optional `fallbackContext`
      // only until init succeeds so if `--fork-session` is rejected, we fall back to a
      // fresh CLI session with parent context instead of failing or resuming the parent.
      const boundNow = this.deps.boundRouteFor?.(fromId)
      this.deps.saveRecord(toId, {
        route,
        cliSessionId: sourceCliId,
        forkFrom: true,
        forkedRoute: true,
        ...(trimmedFallback !== '' ? { forkFallbackContext: trimmedFallback } : {}),
        cwd: resolvedCwd,
        model: resolvedModel,
        compactions: 0,
      })
      if (boundNow !== undefined && boundNow !== null && route !== boundNow) {
        this.deps.onQuotaFailover?.({
          sessionId: String(toId),
          requestedRoute: boundNow,
          fromRoute: boundNow,
          toRoute: route,
          silent: true,
        })
      }
      return { cliSessionId: sourceCliId, deferred: true }
    }
    return undefined
  }

  // Restores handed cursor, promptHash, and staged context when a turn fails
  // before the CLI confirms or accepts it (pre-init exit on Claude, immediate
  // RPC rejection on Codex/ACP), while never replaying a turn that already ran.
  rollbackUnread(live, sessionId) {
    if (live?.adoptedInvalidated === true) return
    const restoreContext = () => {
      if (Array.isArray(live.flushedContext) && live.flushedContext.length > 0) {
        const existing = live.pendingContext ?? []
        const seenIds = new Set(existing.map(entry => entry.id).filter(Boolean))
        const restored = live.flushedContext.filter(entry => entry.id === undefined || !seenIds.has(entry.id))
        live.pendingContext = [...restored, ...existing]
        live.flushedContext = undefined
      }
    }
    if (live.spec.kind === 'claude') {
      const session = live.engineSession
      if (session?.dead === true && session.cliSessionId === undefined && session.rolledBack !== true) {
        session.rolledBack = true
        live.handedRolledBack = true
        restoreContext()
        // A deferred Claude fork rejected `--fork-session` or could not find the parent
        // conversation before init: never resume the parent without `--fork-session`;
        // drop the parent id and retry once on a clean fresh session with fallback context.
        if (live.forkFrom === true && (session.forkUnsupported === true || session.resumeMissing === true)) {
          if (session.forkUnsupported === true) this.forkUnsupportedRoutes.add(live.route)
          live.forkFrom = false
          live.cliSessionId = undefined
          live.handed = undefined
          live.promptHash = undefined
          live.pumpToken = undefined
          live.events.length = 0
          live.engine.forget?.(sessionId)
          live.engineSession = undefined
          live.started = false
          live.dispatched = false
          live.forkFallbackRetry = true
          live.applyForkFallback = true
          live.contextDirty = false
          this.deps.saveRecord(sessionId, this.recordOf(live))
          return
        }
        if (session.resumeMissing === true) {
          if (this.deps.switchOnResumeLost?.(sessionId) === true) {
            live.handed = live.handedBefore
            if (Object.hasOwn(live, 'promptHashBefore')) live.promptHash = live.promptHashBefore
            live.resumeLost = true
          } else {
            live.cliSessionId = undefined
            live.handed = undefined
            live.context = live.context?.size === undefined ? undefined : { size: live.context.size }
            live.compactions = 0
            live.resumeLost = true
          }
        } else {
          if (session.promptFileUnsupported === true) live.promptFileRetry = true
          if (session.cliFlagUnsupported === true) live.cliFlagRetry = true
          live.handed = live.handedBefore
          if (Object.hasOwn(live, 'promptHashBefore')) live.promptHash = live.promptHashBefore
        }
        live.contextDirty = false
        this.deps.saveRecord(sessionId, this.recordOf(live))
        return
      }
    }
    if (live.turnConfirmed === false && Object.hasOwn(live, 'handedBefore') && live.handedRolledBack !== true) {
      live.handedRolledBack = true
      live.handed = live.handedBefore
      if (Object.hasOwn(live, 'promptHashBefore')) live.promptHash = live.promptHashBefore
      restoreContext()
      live.contextDirty = false
      this.deps.saveRecord(sessionId, this.recordOf(live))
    } else if (live.turnConfirmed === false && Array.isArray(live.flushedContext) && live.flushedContext.length > 0) {
      restoreContext()
    }
  }

  notifyToolsChanged(sessionId) {
    const targets = sessionId !== undefined
      ? [this.live.get(String(sessionId))].filter(Boolean)
      : [...this.live.values()]
    for (const live of targets) {
      if (live.mcp === undefined) continue
      const sig = toolSignature(live.tools?.())
      const servedSig = live.mcp.lastServedToolSig ?? live.servedToolSig
      if (servedSig === sig) continue
      if ((live.mcp.streams?.size ?? 0) > 0 && live.notifiedToolSig === sig) continue
      // Track SSE notifications separately from `servedToolSig` (which updates only
      // when `tools/list` actually runs): if an SSE client disconnects before
      // fetching `tools/list`, the next idle non-SSE turn still detects
      // `servedToolSig !== currentSig` and recycles cleanly (#2565).
      if (live.mcp.notifyToolsChanged() > 0) live.notifiedToolSig = sig
    }
  }

  // The loopback MCP server for one live session; tools/call lands in its event queue.
  // `tools` lists the current turn's tools; the server outlives the turn that
  // started it, so tools/list reads the latest one.
  async ensureMcp(live, tools, cwd = live.cwd, signal) {
    const isLiveOwned = () => !live.dead && !this.disposed
      && (live.sessionId === undefined
        || (live._registered === true
          ? this.live.get(live.sessionId) === live
          : (!this.live.has(live.sessionId) || this.live.get(live.sessionId) === live)))
    const liveName = live.spec?.name ?? 'local agent'
    if (!isLiveOwned()) {
      throw toLlmError(live.closeFailure?.error ?? new LlmError(`${liveName} session closed before MCP started.`, 'LOCAL_AGENT_EXIT'), live)
    }
    live.tools = tools
    const sig = toolSignature(tools?.())
    if (live.mcp !== undefined) {
      const servedSig = live.mcp.lastServedToolSig ?? live.servedToolSig
      if (servedSig !== undefined && servedSig !== sig) {
        if (!((live.mcp.streams?.size ?? 0) > 0 && live.notifiedToolSig === sig)) {
          if (live.mcp.notifyToolsChanged() > 0) live.notifiedToolSig = sig
        }
      } else if (live.servedToolSig === undefined) {
        live.servedToolSig = sig
      }
      return live.mcp
    }
    if (live.mcpInitPromise !== undefined) return live.mcpInitPromise
    const init = (async () => {
      const onCall = ({ name, arguments: args, callId, admissionEpoch }) => {
        // A cancelled turn's late tool calls are refused before they can become
        // DSH work: admission stays closed from session/cancel until the
        // replacement prompt is sent (or the wedged session is swapped out),
        // and any HTTP request captured in an older admission epoch is refused.
        const gated = this.loopbackGateError(live, admissionEpoch)
        if (gated !== undefined) return gated
        const argsKey = stableCallArgs(args)
        if (argsKey !== undefined) {
          for (const entry of live.pending.values()) {
            if (entry.name !== name || entry.argsKey !== argsKey) continue
            if (entry.detached !== true && !DEDUP_OPEN_TOOLS.has(name)) continue
            return new Promise((resolve) => {
              entry.waiters.set(callId, resolve)
              entry.detached = false
              entry.mcpCallId = callId
            })
          }
        }
        const dshCallId = `dsbot-${callId}`
        return new Promise((resolve) => {
          const waiters = new Map([[callId, resolve]])
          let resolved = false
          live.pending.set(dshCallId, {
            name,
            argsKey,
            mcpCallId: callId,
            waiters,
            detached: false,
            resolve: (result) => {
              if (resolved) return
              resolved = true
              const pendingWaiters = [...waiters.values()]
              waiters.clear()
              for (const waiter of pendingWaiters) waiter(result)
            },
          })
          live.push({ type: 'call', name, args, dshCallId })
        })
      }
      const mcpOpts = {
        schemaBudget: live.spec?.mcpSchemaBudget,
        onToolsListed: (listed) => {
          const listedSig = toolSignature(listed)
          live.servedToolSig = listedSig
          live.notifiedToolSig = listedSig
        },
        onStreamsEmpty: () => {
          live.notifiedToolSig = undefined
        },
        onCallClosed: (closedCallId) => {
          for (const entry of live.pending.values()) {
            if (!entry.waiters?.delete(closedCallId)) continue
            if (entry.waiters.size === 0) entry.detached = true
            break
          }
        },
      }
      const attachClaimed = (claimed) => {
        if (!isLiveOwned()) return false
        const currentSig = toolSignature(live.tools?.())
        const priorServedSig = claimed.mcp.lastServedToolSig ?? claimed.servedToolSig
        claimed.mcp.rebind(() => live.tools(), onCall, mcpOpts)
        live.mcp = claimed.mcp
        live.claimedMcpMeta = {
          dshSessionId: claimed.dshSessionId ?? String(live.sessionId),
          peer: claimed.peer,
          cliSessionId: claimed.cliSessionId,
          worker: claimed.worker,
          mcp: claimed.mcp,
          generation: claimed.generation,
        }
        live.pendingAttachMeta = live.claimedMcpMeta
        live.servedToolSig = priorServedSig ?? currentSig
        live.notifiedToolSig = undefined
        if (live.servedToolSig !== currentSig && (claimed.mcp.streams?.size ?? 0) > 0) {
          try {
            if (claimed.mcp.notifyToolsChanged() > 0) live.notifiedToolSig = currentSig
          } catch {}
        }
        return true
      }
      let claimedAttached = false
      const retained = usesSharedAcpPeer(live)
        ? await live.engine?.claimRetainedMcp?.(live.sessionId, {
            cwd,
            cliSessionId: live.cliSessionId,
            signal,
            canClaim: isLiveOwned,
            onClaimed: (claimed) => {
              claimedAttached = attachClaimed(claimed)
              return claimedAttached
            },
          })
        : undefined
      if (retained !== undefined) {
        if (claimedAttached) {
          if (!isLiveOwned()) {
            throw toLlmError(live.closeFailure?.error ?? new LlmError(`${liveName} session closed while claiming MCP.`, 'LOCAL_AGENT_EXIT'), live)
          }
          return retained.mcp
        }
        if (!isLiveOwned()) {
          const teardown = (async () => {
            let keepOpen = false
            if (!this.disposed && this.engineInUse(live.engine)) {
              const wantsRelease = live._releaseMcpOnClose !== false
              const unloaded = wantsRelease
                ? await live.engine?.closeClaimedSession?.({
                    ...retained,
                    dshSessionId: retained.dshSessionId ?? String(live.sessionId),
                  }).catch(() => false) === true
                : false
              if (!unloaded) {
                keepOpen = live.engine?.reRetainMcp?.(live.sessionId, retained, retained.mcp, {
                  servedToolSig: retained.mcp.lastServedToolSig ?? retained.servedToolSig,
                }) === true
              }
            }
            if (!keepOpen) retained.mcp.close()
          })()
          await this.registerClosingSession(live.sessionId, teardown)
          throw toLlmError(live.closeFailure?.error ?? new LlmError(`${liveName} session closed while claiming MCP.`, 'LOCAL_AGENT_EXIT'), live)
        }
        let fallbackAttached = false
        try {
          fallbackAttached = attachClaimed(retained)
        } catch (error) {
          const kept = live.engine?.reRetainMcp?.(live.sessionId, retained, retained.mcp, {
            servedToolSig: retained.mcp.lastServedToolSig ?? retained.servedToolSig,
          }) === true
          if (!kept) retained.mcp.close()
          throw error
        }
        if (!fallbackAttached) {
          const kept = live.engine?.reRetainMcp?.(live.sessionId, retained, retained.mcp, {
            servedToolSig: retained.mcp.lastServedToolSig ?? retained.servedToolSig,
          }) === true
          if (!kept) retained.mcp.close()
          const closedErr = toLlmError(live.closeFailure?.error ?? new LlmError(`${liveName} session closed while claiming MCP.`, 'LOCAL_AGENT_EXIT'), live)
          throw Object.assign(new LlmError(closedErr.message, closedErr.code, closedErr.status === undefined ? {} : { status: closedErr.status }), {
            [MCP_ROUTE_CLOSED]: true,
          })
        }
        return retained.mcp
      }
      if (!isLiveOwned()) {
        const closedErr = toLlmError(live.closeFailure?.error ?? new LlmError(`${liveName} session closed before MCP started.`, 'LOCAL_AGENT_EXIT'), live)
        throw Object.assign(new LlmError(closedErr.message, closedErr.code, closedErr.status === undefined ? {} : { status: closedErr.status }), {
          [MCP_ROUTE_CLOSED]: true,
        })
      }
      live.servedToolSig = toolSignature(live.tools?.())
      live.notifiedToolSig = undefined
      const mcp = new LoopbackMcp(() => live.tools(), onCall, mcpOpts)
      live.pendingMcp = mcp
      try {
        await mcp.listen()
      } catch (error) {
        mcp.close()
        // Only classify listen failure as a session-close error when LoopbackMcp.listen()
        // explicitly failed due to close(); never mask unrelated bind/listen errors (e.g. EADDRINUSE).
        if (!isLiveOwned() && error?.message === 'the session closed') {
          const closedErr = toLlmError(live.closeFailure?.error ?? new LlmError(`${liveName} session closed while starting MCP.`, 'LOCAL_AGENT_EXIT'), live)
          throw Object.assign(new LlmError(closedErr.message, closedErr.code, closedErr.status === undefined ? {} : { status: closedErr.status }), {
            [MCP_ROUTE_CLOSED]: true,
          })
        }
        throw error
      } finally {
        if (live.pendingMcp === mcp) live.pendingMcp = undefined
      }
      if (!isLiveOwned() || live.mcp !== undefined) {
        mcp.close()
        const closedErr = toLlmError(live.closeFailure?.error ?? new LlmError(`${liveName} session closed while starting MCP.`, 'LOCAL_AGENT_EXIT'), live)
        throw Object.assign(new LlmError(closedErr.message, closedErr.code, closedErr.status === undefined ? {} : { status: closedErr.status }), {
          [MCP_ROUTE_CLOSED]: true,
        })
      }
      live.mcp = mcp
      return mcp
    })().finally(() => {
      if (live.mcpInitPromise === init) live.mcpInitPromise = undefined
    })
    live.mcpInitPromise = init
    return init
  }

  // ---------------------------------------------------------------------------
  async waitAnyGate(routes, signal) {
    signal?.throwIfAborted()
    const active = routes.filter(r => this.hasRouteGate(r) && !this.isRouteParked(r))
    if (active.length === 0) return
    const waiters = active.map(r => this.gateOfRoute(r))
    if (signal === undefined) {
      await Promise.race(waiters)
      return
    }
    let onAbort
    const abortPromise = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' }))
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      await Promise.race([...waiters, abortPromise])
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  async resolveQuotaRouteWaiting(requestedRoute, { sessionId, exclude = new Set(), warmRoute, ephemeral = false, signal } = {}) {
    if (typeof this.deps.resolveQuotaRoute !== 'function') return undefined
    for (;;) {
      signal?.throwIfAborted()
      const waitPrimaryGateFirst = !ephemeral || this.deps.isConfigGated?.(requestedRoute) === true
      if (waitPrimaryGateFirst
        && requestedRoute !== undefined
        && !exclude.has(requestedRoute)
        && this.hasRouteGate(requestedRoute)
        && !this.isRouteParked(requestedRoute)) {
        await this.waitAnyGate([requestedRoute], signal)
        continue
      }
      const requestedSpec = requestedRoute === undefined ? undefined : this.specOf(requestedRoute)
      if (requestedSpec?.enabled === false) {
        throw new LlmError(`${requestedSpec.name} is disabled. Enable it in Settings → Local agents or choose another account.`, 'LOCAL_AGENT_MISSING')
      }
      const resolution = this.deps.resolveQuotaRoute(requestedRoute, {
        sessionId,
        exclude,
        ...(warmRoute !== undefined ? { warmRoute } : {}),
        ...(ephemeral ? { ephemeral: true } : {}),
      })
      if (resolution?.route == null && Array.isArray(resolution?.gatedRoutes) && resolution.gatedRoutes.length > 0) {
        const active = resolution.gatedRoutes.filter(gated => this.hasRouteGate(gated) && !this.isRouteParked(gated))
        if (active.length > 0) {
          await this.waitAnyGate(active, signal)
          continue
        }
      }
      if (resolution?.parkedPrimary === true) {
        throw this.parkedRouteError(requestedRoute)
      }
      if (resolution?.route == null
        && Array.isArray(resolution?.parkedRoutes)
        && resolution.parkedRoutes.length > 0
        && resolution.fromCooldown == null
        && resolution.earliestResetAt == null) {
        throw this.parkedRouteError(requestedRoute)
      }
      return resolution
    }
  }

  async *stream(options) {
    if (this.disposed) throw new LlmError('the local agents adapter is disposed', 'NO_ADAPTER')
    if (options.purpose === 'session-title') {
      const first = (options.messages ?? []).find(message => message.role === 'user')
      yield* titleChunk(extractSessionTitle(textOf(first?.content)))
      return
    }
    if (options.purpose === 'compaction') {
      yield* digestChunks(options.messages)
      return
    }
    // A part-switch handoff note degrades to the same one-shot digest rather than ever
    // opening a turn on the live CLI session it would freeze behind.
    if (options.purpose === 'handoff') {
      yield* digestChunks(options.messages)
      return
    }
    // The steward needs a JSON decision a digest can never be; local parts ask their
    // CLI through a one-off session instead, so a steward request reaching the live
    // adapter is a routing bug worth failing loudly.
    if (options.purpose === 'steward') {
      throw new LlmError('steward decisions must not run on a live local-agent session', 'INVALID_REQUEST')
    }
    if (options.purpose === 'aside') {
      throw new LlmError('aside requests must not run on a live local-agent session', 'INVALID_REQUEST')
    }
    // Auto review asks the Session's route to judge an action its live CLI is
    // waiting on; that request would queue behind the very turn it reviews.
    if (options.purpose === 'auto-review') {
      throw new LlmError('Auto review needs a model API; a local agent cannot review its own actions', 'INVALID_REQUEST')
    }
    const sessionId = options.sessionId
    if (sessionId === undefined) throw new LlmError('a local agent request needs a session', 'INVALID_REQUEST')
    const requestedRoute = options.provider
    const triedRoutes = options[FAILOVER_TRIED] ?? new Set()
    while (requestedRoute !== undefined && !triedRoutes.has(requestedRoute) && this.hasRouteGate(requestedRoute) && !this.isRouteParked(requestedRoute)) {
      await this.waitAnyGate([requestedRoute], options.signal)
      options.signal?.throwIfAborted()
    }
    const requestedSpec = requestedRoute === undefined ? undefined : this.specOf(requestedRoute)
    if (requestedSpec?.enabled === false) {
      throw new LlmError(`${requestedSpec.name} is disabled. Enable it in Settings → Local agents or choose another account.`, 'LOCAL_AGENT_MISSING')
    }
    let effectiveRoute = options[FAILOVER_ROUTE] ?? requestedRoute
    let resolution
    if (options[FAILOVER_ROUTE] === undefined && typeof this.deps.resolveQuotaRoute === 'function') {
      const existingLive = this.live.get(String(sessionId))
      const storedRecord = existingLive === undefined ? this.deps.record?.(sessionId) : undefined
      const warmRoute = existingLive !== undefined && !existingLive.dead && existingLive.engineSession !== undefined
        ? existingLive.route
        : (storedRecord?.forkedRoute === true && storedRecord.route !== undefined && storedRecord.route !== requestedRoute && typeof storedRecord.cliSessionId === 'string' && storedRecord.cliSessionId !== ''
          ? storedRecord.route
          : undefined)
      resolution = await this.resolveQuotaRouteWaiting(requestedRoute, {
        sessionId: String(sessionId),
        exclude: triedRoutes,
        warmRoute,
        signal: options.signal,
      })
      if (resolution?.route && resolution.route !== requestedRoute) {
        effectiveRoute = resolution.route
        if (resolution.switched === true && resolution.sticky !== true) {
          this.deps.onQuotaFailover?.({
            sessionId: String(sessionId),
            requestedRoute,
            fromRoute: requestedRoute,
            toRoute: effectiveRoute,
            fromCooldown: resolution.fromCooldown,
            reason: resolution.reason,
            proactive: true,
          })
        }
      }
    }
    // Fail fast when every signed-in account of the same-engine pool is cooling down:
    // there is nothing healthy to run on, so starting a CLI against the very account
    // that just proved rate-limited only burns quota telemetry and delays the answer.
    // The error names the earliest known recovery moment. A route outside any
    // multi-account pool (custom/ACP/unknown) never reaches this branch: its
    // resolution is not `route: null` but its own name or nothing at all.
    if (resolution?.route == null && resolution?.signInRequired === true) {
      const name = this.specOf(requestedRoute)?.name ?? requestedRoute ?? 'This local agent'
      throw new LlmError(`${name} is not signed in. Sign in in Settings → Local agents.`, 'LOCAL_AGENT_SIGNIN')
    }
    if (resolution?.route == null && resolution?.allExhausted === true) {
      throw new LlmError(this.allExhaustedMessage(requestedRoute, resolution, triedRoutes), 'LOCAL_AGENT_QUOTA')
    }
    const effectiveOptions = effectiveRoute === options.provider
      ? options
      : { ...options, provider: effectiveRoute, [FAILOVER_REQUESTED]: requestedRoute }
    // The cooldown generation of the route this attempt runs on, noted before any CLI
    // traffic starts. When the turn ends successfully much later, the healthy report
    // may only clear the cooldown if no fresher exhaustion evidence landed meanwhile —
    // otherwise a slow healthy turn finishing after a concurrent failure would erase
    // the very cooldown that proves the account is rate-limited.
    const quotaEpoch = typeof this.deps.quotaEpochOf === 'function' ? this.deps.quotaEpochOf(effectiveRoute) : undefined
    let claimedLive
    let live
    let yieldedFromDrain = false
    const consumedPending = new Map()
    const deferredInterruptPending = []
    const settleDeferredInterruptPending = (reason = 'interrupted by user') => {
      if (deferredInterruptPending.length === 0) return false
      for (const entry of deferredInterruptPending.splice(0)) {
        entry.pending.resolve({ text: reason, isError: true })
      }
      return true
    }
    const releaseClaim = () => {
      if (claimedLive !== undefined) {
        claimedLive.activeStreams = Math.max(0, claimedLive.activeStreams - 1)
        claimedLive = undefined
      }
    }
    try {
      try {
        live = await this.liveFor(effectiveOptions, undefined, {
          checkTools: true,
          onClaim: (target) => {
            target.activeStreams += 1
            claimedLive = target
          },
        })
      } catch (err) {
        if (err?.code === 'LOCAL_AGENT_REROUTE') {
          releaseClaim()
          const nextTried = new Set(triedRoutes)
          if (err.disqualifiedRoute) nextTried.add(err.disqualifiedRoute)
          yield* this.stream({ ...options, [FAILOVER_ROUTE]: undefined, [FAILOVER_TRIED]: nextTried })
          return
        }
        throw err
      }
    const checkBeforeOpenSync = ({ ignoreDead = false } = {}) => {
      options.signal?.throwIfAborted()
      const effectiveSpecNow = this.specOf(effectiveRoute)
      if (effectiveRoute !== requestedRoute) {
        const requestedSpecNow = this.specOf(requestedRoute)
        if (requestedSpecNow === undefined || requestedSpecNow.enabled === false) {
          return {
            action: 'missing',
            message: requestedSpecNow === undefined
              ? `Unknown local agent ${requestedRoute}`
              : `${requestedSpecNow.name} is disabled. Enable it in Settings → Local agents or choose another account.`,
          }
        }
        if (effectiveSpecNow === undefined
          || effectiveSpecNow.enabled === false
          || effectiveSpecNow.autoFailover === false
          || requestedSpecNow.autoFailover === false
          || live.configInvalidated === true
          || (!ignoreDead && (live.dead || live.closeFailure !== undefined))
          || this.hasRouteGate(effectiveRoute)
          || this.hasRouteGate(requestedRoute)) {
          const disqualified = effectiveSpecNow === undefined
            || effectiveSpecNow.enabled === false
            || effectiveSpecNow.autoFailover === false
          const nextTried = new Set(triedRoutes)
          if (disqualified) nextTried.add(effectiveRoute)
          return {
            action: 'reroute',
            closeLive: disqualified || requestedSpecNow.autoFailover === false,
            nextTried,
          }
        }
        return { action: 'ok' }
      }
      if (effectiveSpecNow === undefined || effectiveSpecNow.enabled === false) {
        return {
          action: 'missing',
          message: effectiveSpecNow === undefined
            ? `Unknown local agent ${effectiveRoute}`
            : `${effectiveSpecNow.name} is disabled. Enable it in Settings → Local agents or choose another account.`,
        }
      }
      if (live.configInvalidated === true || (!ignoreDead && (live.dead || live.closeFailure !== undefined)) || this.hasRouteGate(effectiveRoute)) {
        return { action: 'reroute', closeLive: false, nextTried: new Set(triedRoutes) }
      }
      return { action: 'ok' }
    }
    const handlePreOpenCheck = async (verdict) => {
      if (verdict.action === 'missing') {
        releaseClaim()
        await this.closeLive(live)
        throw new LlmError(verdict.message, 'LOCAL_AGENT_MISSING')
      }
      if (verdict.action === 'reroute') {
        releaseClaim()
        if (verdict.closeLive) await this.closeLive(live, { idle: true }).catch(() => {})
        return verdict.nextTried
      }
      return null
    }
    const rerouteOptions = (nextTried, carriedContext) => ({
      ...options,
      [FAILOVER_ROUTE]: undefined,
      [FAILOVER_TRIED]: nextTried,
      ...(consumedPending.size > 0 ? { [EXIT_ORPHANED]: consumedPending } : {}),
      ...(Array.isArray(carriedContext) && carriedContext.length > 0 ? { [RETRY_CONTEXT]: carriedContext } : {}),
    })
    // Re-check BOTH requestedRoute and effectiveRoute synchronously right after
    // `await liveFor()` resumes — BEFORE consuming any `live.pending` tool/user
    // callbacks — so a route gate or disable arriving between `liveFor` returning
    // and `stream` resuming never delivers a user reply into a superseded CLI.
    const afterLiveVerdict = checkBeforeOpenSync()
    if (afterLiveVerdict.action !== 'ok') {
      const nextTried = await handlePreOpenCheck(afterLiveVerdict)
      yield* this.stream(rerouteOptions(nextTried))
      return
    }
    const hadWarmEngineSession = live.engineSession !== undefined

    // What the request carries past the last handed message. When the marker is
    // gone the CLI session is stale or new: it gets a replay instead of a delta.
    const messages = effectiveOptions.messages ?? []
    const queuedDelivery = live.queue.at(-1)?.delivery
    const handed = queuedDelivery?.id ?? live.handed
    const at = handed === undefined ? -1 : messages.findIndex(message => message.id === handed)
    const fresh = at === -1
    // The persisted handoff cursor can point at a filtered message from an older host.
    const delta = fresh ? [] : messages.slice(at + 1).filter(keepCliMessage)

    // Time snapshots, memory context messages, and silent Bot notices
    // are context, not input: keep the latest snapshot per source, fold them into the
    // next real prompt or settled continuation, never start a standalone CLI turn on
    // their own, and never hijack an open ask_user / bridged MCP call.
    const contextMessages = delta.filter(isContextOnlyMessage)
    if (!fresh && contextMessages.length > 0) stagePendingContext(live, contextMessages)
    const users = delta.filter(message => message.role === 'user' && !isContextOnlyMessage(message))

    // Results of the calls the last step emitted answer the suspended CLI calls.
    // A user message never resolves an approve_agent_action pending: only that
    // tool's own result may. User text may answer a pending bridged MCP call
    // whose DSH tool concluded the turn (a question-type card).
    const settled = []
    const resolvedPending = []
    const extraOrphaned = effectiveOptions[EXIT_ORPHANED]
    const settledToolCallIds = new Set()
    const toolScanSource = fresh && extraOrphaned !== undefined && extraOrphaned.size > 0
      ? messages.filter(keepCliMessage)
      : delta
    for (const message of toolScanSource) {
      if (message.role !== 'tool') continue
      if (!fresh) {
        const pending = live.pending.get(message.toolCallId)
        if (pending !== undefined) {
          live.pending.delete(message.toolCallId)
          consumedPending.set(message.toolCallId, { name: pending.name })
          const text = textOf(message.content) || (message.isError ? 'the call failed' : '')
          const entry = { toolCallId: message.toolCallId, pending, name: pending.name, text, isError: message.isError === true }
          resolvedPending.push(entry)
          settled.push(entry)
          settledToolCallIds.add(message.toolCallId)
          continue
        }
      }
      const orphaned = (!fresh ? live.orphanedPending?.get(message.toolCallId) : undefined) ?? extraOrphaned?.get(message.toolCallId)
      if (orphaned === undefined) continue
      if (!fresh) live.orphanedPending?.delete(message.toolCallId)
      extraOrphaned?.delete(message.toolCallId)
      consumedPending.set(message.toolCallId, { name: orphaned.name })
      const text = textOf(message.content) || (message.isError ? 'the call failed' : '')
      settled.push({ name: orphaned.name, text, isError: message.isError === true })
      settledToolCallIds.add(message.toolCallId)
    }
    // When a turn-concluding card tool's placeholder result ("card is on screen...")
    // and its matching card answer arrive in the same delta, fold each card answer
    // directly into its own bridged tool result BEFORE falling back to `openCall`
    // so an unrelated still-open MCP call can never steal another card's answer.
    // Unmatched messages and plain human steers stay in `unmatchedUsers` so
    // non-concluding tool calls keep immediate steer/cancel behavior.
    const unmatchedUsers = []
    if (users.length > 0 && resolvedPending.length > 0) {
      const claimed = new Set()
      for (const message of users) {
        const target = matchCardAnswerTarget(message, resolvedPending, claimed)
        const piece = target === undefined ? '' : textOf(message.content)
        if (target !== undefined && piece !== '') {
          claimed.add(target)
          const heading = 'Update — the user has already responded:'
          target.text = target.text === '' ? `${heading}\n\n${piece}` : `${target.text}\n\n${heading}\n\n${piece}`
        } else {
          unmatchedUsers.push(message)
        }
      }
    } else {
      unmatchedUsers.push(...users)
    }

    // The first open bridged call that is not an approval may take the user's
    // next message as its answer (when no conclusion tool result arrived in the
    // step); never feed an unmatched card answer to an unrelated tool, and never
    // swallow a plain human ACP steer while the CLI is suspended.
    const openCall = [...live.pending.entries()].find(([, entry]) => entry.name !== APPROVE_TOOL)
    const remaining = []
    let answered = openCall === undefined
    for (const message of unmatchedUsers) {
      const receiptIds = receiptCallIds(message.source)
      const cardTools = allowedCardToolsFor(message.source)
      const isCardAnswer = cardTools !== undefined
      const cardAnswerMatchesOpen = isCardAnswer
        && openCall !== undefined
        && receiptIds.includes(openCall[0])
        && cardTools.has(openCall[1].name)
      const acpHumanSteer = live.spec.kind === 'acp'
        && live.state !== 'idle'
        && message.source?.kind === 'user'
        && (resolvedPending.length > 0 || (openCall !== undefined && !OPEN_TEXT_ANSWER_TOOLS.has(openCall[1].name)))
      if (!answered && openCall !== undefined && (!isCardAnswer || cardAnswerMatchesOpen) && !acpHumanSteer) {
        const [id, pending] = openCall
        live.pending.delete(id)
        const answer = textOf(message.content)
        pending.resolve({ text: answer })
        // The CLI may have finished while this call waited; the answer is then a
        // settled result the turn below has to carry, like a tool result (#1513).
        settled.push({ name: openCall[1].name, text: answer, isError: false })
        answered = true
      } else {
        remaining.push(message)
      }
    }

    const willInterruptAcp = live.spec.kind === 'acp'
      && live.state !== 'idle'
      && live.engineSession !== undefined
      && live.engine.canSteer?.(live.engineSession) !== false
      && remaining.some(message => message.role === 'user' && message.source?.kind === 'user')
      && !settled.some(entry => entry.name === APPROVE_TOOL)
    for (const entry of resolvedPending) {
      if (willInterruptAcp) {
        // Defer waking the suspended ACP call until sendInput() cancels the turn
        // synchronously after async prompt/image rendering finishes; resolving it
        // early lets the child resume and emit stale output before session/cancel.
        deferredInterruptPending.push(entry)
      } else {
        entry.pending.resolve({ text: entry.text, isError: entry.isError })
      }
    }

    // Idle context-only steps (e.g. periodic clock updates or silent notices with no
    // user input or settled call) never open or wake the CLI on their own; they ride
    // along with the next real user input.
    if (!fresh && remaining.length === 0 && settled.length === 0 && live.state === 'idle' && live.queue.length === 0) {
      const last = messages.at(-1)
      if (last !== undefined && live.closeFailure === undefined) this.markHanded(live, last.id, live.promptHash)
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }

    const canRetrySecrets = error => (
      error?.secretsStaleRetry === true
      && !yieldedFromDrain
      && live.pending.size === 0
      && (live.closeFailure === undefined || live.closeFailure.error?.secretsStaleRetry === true)
      && !options.signal?.aborted
      && !this.closingRoutes.has(effectiveRoute)
      && (options[SECRETS_RETRIED] ?? 0) < 2
    )
    const hasMemoryDelta = messages.some(message => message.source?.kind === OWN_MEMORY_SOURCE || message.source?.kind === MEMORY_UPDATE_SOURCE || message.source?.kind === GROUP_MEMORY_SOURCE)
    let flushedContext
    let handedFlushedContext = false
    let switchOnResumeLost = false
    let needsReplay = false
    const verifyCanSendOn = (targetLive) => {
      const effRoute = targetLive.route
      const effSpec = this.specOf(effRoute)
      if (effRoute !== requestedRoute) {
        const reqSpec = this.specOf(requestedRoute)
        if (reqSpec === undefined || reqSpec.enabled === false) {
          throw new LlmError(
            reqSpec === undefined
              ? `Unknown local agent ${requestedRoute}`
              : `${reqSpec.name} is disabled. Enable it in Settings → Local agents or choose another account.`,
            'LOCAL_AGENT_MISSING',
          )
        }
        const disqualified = effSpec === undefined || effSpec.enabled === false || effSpec.autoFailover === false
        if (disqualified
          || reqSpec.autoFailover === false
          || targetLive.configInvalidated === true
          || specConfigChanged(targetLive.spec, effSpec)) {
          throw Object.assign(
            new LlmError(`${effSpec?.name ?? effRoute} is unavailable for failover`, 'LOCAL_AGENT_EXIT'),
            {
              [PRE_SEND_REROUTE]: true,
              ...(disqualified ? { [PRE_SEND_EXCLUDE]: effRoute } : {}),
              [PRE_SEND_CLOSE_LIVE]: true,
            },
          )
        }
        if (this.hasRouteGate(effRoute) || this.hasRouteGate(requestedRoute)) {
          if (this.isRouteParked(requestedRoute)) throw this.parkedRouteError(requestedRoute)
          if (this.isRouteParked(effRoute)) {
            throw Object.assign(
              new LlmError(`${effSpec.name} is unavailable for failover`, 'LOCAL_AGENT_EXIT'),
              {
                [PRE_SEND_REROUTE]: true,
                [PRE_SEND_EXCLUDE]: effRoute,
                [PRE_SEND_CLOSE_LIVE]: true,
              },
            )
          }
          const gated = [effRoute, requestedRoute].filter(route => this.hasRouteGate(route))
          throw Object.assign(
            new LlmError(`${effSpec.name} is temporarily gated for an account update`, 'LOCAL_AGENT_EXIT'),
            { [PRE_SEND_GATE_RETRY]: true, [PRE_SEND_GATE_ROUTES]: gated },
          )
        }
        return
      }
      if (effSpec === undefined || effSpec.enabled === false) {
        throw new LlmError(
          effSpec === undefined
            ? `Unknown local agent ${effRoute}`
            : `${effSpec.name} is disabled. Enable it in Settings → Local agents or choose another account.`,
          'LOCAL_AGENT_MISSING',
        )
      }
      if (targetLive.configInvalidated === true || specConfigChanged(targetLive.spec, effSpec)) {
        throw Object.assign(
          new LlmError(`${effSpec.name} configuration changed before its prompt was sent`, 'LOCAL_AGENT_EXIT'),
          { [PRE_SEND_REROUTE]: true, [PRE_SEND_CLOSE_LIVE]: true },
        )
      }
      if (this.hasRouteGate(effRoute)) {
        if (this.isRouteParked(effRoute)) throw this.parkedRouteError(effRoute)
        throw Object.assign(
          new LlmError(`${effSpec.name} is temporarily gated for an account update`, 'LOCAL_AGENT_EXIT'),
          { [PRE_SEND_GATE_RETRY]: true, [PRE_SEND_GATE_ROUTES]: [effRoute] },
        )
      }
    }
    try {
      const opened = await this.openLiveSession(live, sessionId, effectiveOptions, {
        allowFork: true,
        beforeOpen: checkBeforeOpenSync,
        signal: live.spec.kind === 'acp' && live.spec.sessionPerProcess === true ? options.signal : undefined,
        // When starting a fresh CLI session that replays history with memory changes
        // (including Claude's post-resumeMissing retry), refresh the authorized memory
        // snapshot before open() so deleted entries never resurrect from an old prompt.
        refreshMemoryBeforeOpen: (fresh || options[RESUME_RETRIED] === true) && (options[RESUME_RETRIED] === true || hasMemoryDelta),
      })
      const { freshCli, resumeDropped, system, instructions, promptHash, freshMemory, appliedMemory } = opened
      switchOnResumeLost = opened.switchOnResumeLost
      const forkFallback = live.applyForkFallback === true && typeof live.forkFallbackContext === 'string' && live.forkFallbackContext !== ''
        ? live.forkFallbackContext
        : undefined

      const startedFreshCli = freshCli || resumeDropped
      needsReplay = fresh || resumeDropped
      const canSteer = live.engine.canSteer?.(live.engineSession) !== false
      const settledNeedsNewTurn = settled.length > 0 && (!canSteer || live.state === 'idle')
      const willDispatchNow = needsReplay || remaining.length > 0 || settledNeedsNewTurn
      const supportsImages = live.spec.kind !== 'acp' || live.engine.supportsImages?.(live.engineSession) !== false
      // Whether a reply already follows each message anywhere in this request's
      // full history decides the offloaded-image wording (#2976); replay and delta
      // rendering hand the message through so the placeholder matches its position.
      const repliedMessages = assistantAnsweredMessages(messages)
      const resolveImage = (block, message) => this.resolveImageBlock(block, { supportsImages, signal: options.signal, deliveredEarlier: repliedMessages.get(message) === true })
      let contextText = ''
      const retryContext = options[RETRY_CONTEXT]
      if (needsReplay) {
        live.pendingContext.length = 0
      } else if (willDispatchNow) {
        const staged = live.pendingContext.splice(0)
        flushedContext = Array.isArray(retryContext) && retryContext.length > 0
          ? [...retryContext, ...staged]
          : staged
        contextText = flushedContext.map(entry => entry.text).join('\n')
      }
      const replayMessages = settledToolCallIds.size > 0
        ? messages.filter(message => keepCliMessage(message) && !(message.role === 'tool' && settledToolCallIds.has(message.toolCallId)))
        : messages.filter(keepCliMessage)
      let promptBlocks = needsReplay
        ? await renderReplay(replayMessages, system, resolveImage, {
            preserve: remaining,
            freshMemory,
            memoryNote: appliedMemory.note,
            // Codex receives instructions via developer config and Claude via
            // --append-system-prompt(-file); only ACP needs system instructions in
            // the replay prompt itself.
            includeSystem: live.spec.kind === 'acp',
          })
        : await renderDelta(contextText, remaining, resolveImage)
      const effectiveForkFallback = forkFallback
        ?? (resumeDropped && typeof live.forkFallbackContext === 'string' && live.forkFallbackContext !== ''
          ? live.forkFallbackContext
          : undefined)
      if (effectiveForkFallback !== undefined) {
        // Keep `applyForkFallback` and `forkFallbackContext` until the CLI actually
        // accepts/confirms the turn so a pre-send gate retry or reroute still
        // delivers the parent summary on the retry.
        live.applyForkFallback = true
        promptBlocks = mergeTextBlocks([{ type: 'text', text: effectiveForkFallback }, ...promptBlocks])
      }
      let sentInstructions = live.spec.kind !== 'acp' && startedFreshCli && instructions !== undefined
      let nextPromptHash = live.promptHash
      const expectedPromptHash = live.queue.findLast(entry => entry.delivery?.promptHash !== undefined)?.delivery.promptHash ?? live.promptHash
      // A new CLI session gets its instructions in the open args or the replay;
      // the "updated" line is only for a session that saw older ones.
      if (instructions !== undefined && !startedFreshCli && expectedPromptHash !== promptHash) {
        if (live.dead || this.hasStaleSecrets(live)) {
          if (!live.dead) live.secretsStale = true
          throw toLlmError(live.closeFailure?.error ?? Object.assign(new LlmError('secret access changed before prompt dispatch', 'LOCAL_AGENT_EXIT'), { secretsStaleRetry: true }), live)
        }
        const updated = `Updated team instructions (replace earlier ones):\n\n${instructions}`
        if (live.spec.kind === 'codex') {
          // Re-verify binding, route eligibility, and gates before sending any RPC
          // (`thread/inject_items`) to the CLI after async image/replay prep.
          const preInstructVerdict = checkBeforeOpenSync({ ignoreDead: live.dead })
          if (preInstructVerdict.action !== 'ok') {
            throw Object.assign(new Error('local agent pre-open check failed'), {
              code: 'LOCAL_AGENT_PREOPEN',
              verdict: preInstructVerdict,
            })
          }
          if (live.dead) {
            throw toLlmError(live.closeFailure?.error ?? new LlmError(`the ${live.spec.name} session closed before its prompt was sent`, 'LOCAL_AGENT_EXIT'), live)
          }
          const result = await live.engine.instruct?.(live.engineSession, updated)
          if (result?.ok === true) {
            sentInstructions = true
            nextPromptHash = promptHash
          } else if (result?.unsupported === true && promptBlocks.length > 0) {
            promptBlocks = mergeTextBlocks([{ type: 'text', text: updated }, ...promptBlocks])
            sentInstructions = true
          } else {
            this.deps.rt?.warn?.('local-agents: codex thread/inject_items failed for %s; will retry instructions on next turn', sessionId)
          }
        } else if (promptBlocks.length > 0 || (willDispatchNow && (live.spec.kind === 'acp' || live.spec.kind === 'claude'))) {
          promptBlocks = mergeTextBlocks([{ type: 'text', text: updated }, ...promptBlocks])
          sentInstructions = true
        }
      }
      const preSendVerdict = checkBeforeOpenSync({ ignoreDead: live.dead })
      if (preSendVerdict.action !== 'ok') {
        throw Object.assign(new Error('local agent pre-open check failed'), {
          code: 'LOCAL_AGENT_PREOPEN',
          verdict: preSendVerdict,
        })
      }
      if (live.dead) {
        throw toLlmError(live.closeFailure?.error ?? new LlmError(`the ${live.spec.name} session closed before its prompt was sent`, 'LOCAL_AGENT_EXIT'), live)
      }
      live.beforeSend = () => verifyCanSendOn(live)
      // A card can outlive the CLI's turn: the CLI finished — often by timing out on the
      // call it bridged out — while the user was still deciding. The answer then has to
      // start a turn of its own, or the user's decision never reaches the agent and the
      // stream ends by reading the finished turn's old reply (#1513).
      let settledText = ''
      if (settled.length > 0) {
        const answer = settled.map(entry => `${entry.name} → ${entry.text === '' ? (entry.isError ? 'failed' : 'no result') : entry.text}`).join('\n')
        settledText = `The calls that were waiting on the user are settled:\n\n${answer}\n\nContinue from where the turn stopped.`
      }
      if (live.turnConfirmed === true && live.state === 'idle') {
        delete live.handedBefore
        delete live.promptHashBefore
      }
      if (settledText !== '' && settledNeedsNewTurn) {
        // The turn this answer belongs to is over: it needs a turn of its own, in the same
        // prompt as whatever else this call brought — runtime context, a further user
        // message — because context alone would carry the turn without the decision.
        settleDeferredInterruptPending('interrupted by user')
        const blocks = mergeTextBlocks([{ type: 'text', text: settledText }, ...promptBlocks])
        this.discardTurnOutput(live)
        if (sentInstructions) nextPromptHash = promptHash
        promptBlocks = []
        if (flushedContext !== undefined && flushedContext.length > 0) {
          live.flushedContext = flushedContext
          handedFlushedContext = true
        }
        await this.startTurn(live, blocks, options.signal, options.reasoningEffort, { preserveReadOnlyRetry: live.readOnlyContinued === true })
      } else if (settledText !== '') {
        // The turn still looks alive; keep any staged context in `live.pendingContext`
        // until either the fallback continuation actually starts in drain() or a later
        // prompt/steer carries it, so normal tool-continuation replies never drop it.
        live.continuation = settledText
        if (remaining.length === 0) {
          promptBlocks = []
          if (live.spec.kind === 'acp' && live.events.length === 0) live.turnConfirmed = false
        }
      }
      const hasUserSteer = remaining.some(message => message.role === 'user' && message.source?.kind === 'user')
        && !settled.some(entry => entry.name === APPROVE_TOOL)
      if (promptBlocks.length > 0) {
        handedFlushedContext = true
        await this.sendInput(live, promptBlocks, options.signal, options.reasoningEffort, settledText, flushedContext, {
          interruptAcp: hasUserSteer,
          onInterruptPending: deferredInterruptPending.length > 0 ? settleDeferredInterruptPending : undefined,
        })
        if (sentInstructions) nextPromptHash = promptHash
        // ACP only counts instructions once they reach the agent with a prompt.
        if (live.spec.kind === 'acp' && (startedFreshCli || sentInstructions)) nextPromptHash = promptHash
      } else if (deferredInterruptPending.length > 0) {
        for (const entry of deferredInterruptPending.splice(0)) {
          entry.pending.resolve({ text: entry.text, isError: entry.isError })
        }
      }
      if (live.spec.kind === 'acp' && startedFreshCli && promptBlocks.length === 0 && instructions !== undefined) {
        await this.sendInput(live, `Follow these instructions from the user's team for everything you do here. They sit on top of your own; when they conflict, these win.\n\n${instructions}`, options.signal, options.reasoningEffort)
        nextPromptHash = promptHash
      }

      if (live.dead && !options.signal?.aborted) {
        throw toLlmError(live.closeFailure?.error ?? new LlmError(`the ${live.spec.name} session closed before its prompt was sent`, 'LOCAL_AGENT_EXIT'), live)
      }

      // A queued ACP/Claude input is not handed until drain sends its prompt.
      const last = messages.at(-1)
      const queued = live.queue.at(-1)
      if (queued !== undefined) {
        if (last !== undefined) queued.delivery = { id: last.id, promptHash: sentInstructions ? nextPromptHash : undefined }
      } else {
        const prevPromptHash = live.promptHash
        live.promptHash = nextPromptHash
        const handedOnWire = hasWireAttempt(live) || live.turnConfirmed
        if (last !== undefined && live.closeFailure === undefined && live.sendBlocked !== true && (!options.signal?.aborted || handedOnWire)) {
          this.markHanded(live, last.id, nextPromptHash ?? promptHash, prevPromptHash)
        }
      }
    } catch (error) {
      if (error?.code === 'LOCAL_AGENT_PREOPEN' && error.verdict !== undefined) {
        const nextTried = await handlePreOpenCheck(error.verdict)
        yield* this.stream(rerouteOptions(nextTried, flushedContext))
        return
      }
      if (!handedFlushedContext && flushedContext !== undefined && flushedContext.length > 0) {
        this.stashQueuedContext(sessionId, [{ flushedContext }], live)
      }
      if (canRetrySecrets(error)) {
        releaseClaim()
        await (live._closeLivePromise ?? this.closeLive(live, { idle: true, releaseMcp: true, retainOnUnloadFailure: false })).catch(() => {})
        yield* this.stream({
          ...options,
          ...(effectiveRoute === requestedRoute ? {} : { [FAILOVER_ROUTE]: effectiveRoute }),
          [SECRETS_RETRIED]: (options[SECRETS_RETRIED] ?? 0) + 1,
          ...(consumedPending.size > 0 ? { [EXIT_ORPHANED]: consumedPending } : {}),
        })
        return
      }
      throw error
    }

    if (settled.length > 0 || remaining.length > 0 || needsReplay) live.orphanedPending = undefined

    try {
      if (settled.length > 0 && live.state === 'suspended' && live.pending.size === 0) {
        live.state = 'running'
        live.scheduleIdle()
      }
      for await (const chunk of this.drain(live, effectiveOptions, {
        onReplaceLive: (nextLive) => {
          releaseClaim()
          nextLive.activeStreams += 1
          nextLive.beforeSend = () => verifyCanSendOn(nextLive)
          claimedLive = nextLive
          live = nextLive
        },
      })) {
        yieldedFromDrain = true
        yield chunk
      }
      if (!effectiveOptions.signal?.aborted) this.deps.onQuotaHealthy?.(effectiveRoute, { generation: quotaEpoch })
    } catch (error) {
      // The caller sees the failure now: a start that died before accepting its
      // prompt must not count as delivered, in case the host retries or restarts next.
      this.rollbackUnread(live, sessionId)
      if (canRetrySecrets(error)) {
        releaseClaim()
        await (live._closeLivePromise ?? this.closeLive(live, { idle: true, releaseMcp: true, retainOnUnloadFailure: false })).catch(() => {})
        yield* this.stream({
          ...options,
          ...(effectiveRoute === requestedRoute ? {} : { [FAILOVER_ROUTE]: effectiveRoute }),
          [SECRETS_RETRIED]: (options[SECRETS_RETRIED] ?? 0) + 1,
          ...(consumedPending.size > 0 ? { [EXIT_ORPHANED]: consumedPending } : {}),
        })
        return
      }
      if (
        (error?.[PRE_SEND_GATE_RETRY] === true || error?.[PRE_SEND_REROUTE] === true)
        && live.state === 'idle'
        && !yieldedFromDrain
        && !live.turnConfirmed
        && !live.dispatched
        && live.pending.size === 0
        && !options.signal?.aborted
      ) {
        live.sendBlocked = false
        const carried = Array.isArray(flushedContext) && flushedContext.length > 0
          ? flushedContext
          : (Array.isArray(live.flushedContext) && live.flushedContext.length > 0 ? live.flushedContext : undefined)
        live.flushedContext = undefined
        if (Array.isArray(carried) && carried.length > 0 && Array.isArray(live.pendingContext) && live.pendingContext.length > 0) {
          const carriedSet = new Set(carried)
          const carriedIds = new Set(carried.map(entry => entry?.id).filter(Boolean))
          live.pendingContext = live.pendingContext.filter(entry => !carriedSet.has(entry) && (entry?.id === undefined || !carriedIds.has(entry.id)))
        }
        releaseClaim()
        if (error[PRE_SEND_GATE_RETRY] === true) {
          const gateRoutes = Array.isArray(error[PRE_SEND_GATE_ROUTES]) && error[PRE_SEND_GATE_ROUTES].length > 0
            ? error[PRE_SEND_GATE_ROUTES]
            : [effectiveRoute]
          await this.waitAnyGate(gateRoutes, options.signal)
          options.signal?.throwIfAborted()
          yield* this.stream(rerouteOptions(new Set(triedRoutes), carried))
          return
        }
        if (error[PRE_SEND_CLOSE_LIVE] === true) {
          await this.closeLive(live, { idle: true }).catch(() => {})
        }
        const nextTried = new Set(triedRoutes)
        if (typeof error[PRE_SEND_EXCLUDE] === 'string') nextTried.add(error[PRE_SEND_EXCLUDE])
        yield* this.stream(rerouteOptions(nextTried, carried))
        return
      }
      if (
        (live.spec.kind === 'acp' || error?.cancelRecovery === true)
        && hadWarmEngineSession
        && !yieldedFromDrain
        && live.pending.size === 0
        && live.handedRolledBack === true
        && live.closeFailure === undefined
        && live.promptFileRetry !== true
        && live.cliFlagRetry !== true
        && live.forkFallbackRetry !== true
        && live.resumeLost !== true
        && options[EXIT_RETRIED] !== true
        && !options.signal?.aborted
        && toLlmError(error, live).code === 'LOCAL_AGENT_EXIT'
      ) {
        this.deps.rt?.warn?.('local-agents: %s exited before confirming turn on %s (%s); reconnecting once', live.spec.name, sessionId, error?.message ?? error)
        releaseClaim()
        await this.closeLive(live, { idle: true })
        yield* this.stream({
          ...options,
          ...(effectiveRoute === requestedRoute ? {} : { [FAILOVER_ROUTE]: effectiveRoute }),
          [EXIT_RETRIED]: true,
          ...(consumedPending.size > 0 ? { [EXIT_ORPHANED]: consumedPending } : {}),
        })
        return
      }
      if (live.closeFailure === undefined && live.promptFileRetry === true) {
        live.promptFileRetry = false
        releaseClaim()
        yield* this.stream({ ...options, ...(effectiveRoute === requestedRoute ? {} : { [FAILOVER_ROUTE]: effectiveRoute }) })
        return
      }
      if (live.closeFailure === undefined && live.cliFlagRetry === true) {
        live.cliFlagRetry = false
        releaseClaim()
        yield* this.stream({ ...options, ...(effectiveRoute === requestedRoute ? {} : { [FAILOVER_ROUTE]: effectiveRoute }) })
        return
      }
      if (live.closeFailure === undefined && live.forkFallbackRetry === true) {
        live.forkFallbackRetry = false
        releaseClaim()
        yield* this.stream({ ...options, ...(effectiveRoute === requestedRoute ? {} : { [FAILOVER_ROUTE]: effectiveRoute }) })
        return
      }
      // The saved conversation is gone: inside DS Bot, escalate to a formal
      // `runtime-lost` part switch; in standalone adapter usage, retry once with replay.
      if (live.closeFailure === undefined && live.resumeLost === true) {
        live.resumeLost = false
        if (switchOnResumeLost) {
          releaseClaim()
          await this.closeLive(live)
          throw new LlmError(`${live.spec.name} no longer has this conversation`, 'LOCAL_AGENT_SESSION_LOST')
        }
        if (options[RESUME_RETRIED] !== true) {
          releaseClaim()
          yield* this.stream({ ...options, ...(effectiveRoute === requestedRoute ? {} : { [FAILOVER_ROUTE]: effectiveRoute }), [RESUME_RETRIED]: true })
          return
        }
      }
      throw error
    }
    } catch (error) {
      const llmError = toLlmError(error, live ?? { spec: this.specOf(effectiveRoute), route: effectiveRoute })
      const isQuotaError = llmError?.code === 'LOCAL_AGENT_QUOTA'
      const isSignInError = llmError?.code === 'LOCAL_AGENT_SIGNIN'
      if (isQuotaError || isSignInError) {
        if (isQuotaError && llmError[QUOTA_REPORTED] !== true) {
          llmError[QUOTA_REPORTED] = true
          this.deps.onQuotaExhausted?.(effectiveRoute, { error: llmError })
        } else if (isSignInError && llmError[SIGNIN_REPORTED] !== true) {
          llmError[SIGNIN_REPORTED] = true
          this.deps.onSignInRequired?.(effectiveRoute, { error: llmError })
        }
        const failoverReason = isSignInError ? 'sign-in' : 'quota'
        if (
          !yieldedFromDrain
          && (live?.pending?.size ?? 0) === 0
          && live?.closeFailure === undefined
          && !options.signal?.aborted
          && typeof this.deps.resolveQuotaRoute === 'function'
        ) {
          const nextTried = new Set([...triedRoutes, effectiveRoute])
          const next = await this.resolveQuotaRouteWaiting(requestedRoute, {
            sessionId: String(sessionId),
            exclude: nextTried,
            signal: options.signal,
          })
          if (next?.route && !nextTried.has(next.route)) {
            releaseClaim()
            if (live !== undefined) await this.closeLive(live, { idle: true })
            this.deps.onQuotaFailover?.({
              sessionId: String(sessionId),
              requestedRoute,
              fromRoute: effectiveRoute,
              toRoute: next.route,
              error: llmError,
              fromCooldown: isSignInError ? null : next.fromCooldown,
              reason: failoverReason,
              proactive: false,
            })
            yield* this.stream({
              ...options,
              [FAILOVER_ROUTE]: next.route,
              [FAILOVER_TRIED]: nextTried,
              ...(consumedPending.size > 0 ? { [EXIT_ORPHANED]: consumedPending } : {}),
            })
            return
          }
          if (isQuotaError && nextTried.size > 1 && typeof this.deps.formatQuotaExhausted === 'function') {
            const enriched = this.deps.formatQuotaExhausted(requestedRoute, {
              triedRoutes: nextTried,
              error: llmError,
            })
            if (typeof enriched === 'string' && enriched !== '') {
              throw new LlmError(enriched, 'LOCAL_AGENT_QUOTA', llmError.status === undefined ? {} : { status: llmError.status })
            }
          }
        } else if (yieldedFromDrain && !options.signal?.aborted && typeof this.deps.resolveQuotaRoute === 'function') {
          let standby = this.deps.resolveQuotaRoute(requestedRoute, {
            sessionId: String(sessionId),
            exclude: new Set([effectiveRoute]),
          })
          // Wait only for transient config/update gates on standby siblings (never
          // parked gates) so a brief alias save on backup B does not falsely emit a
          // Bot-blocking failure for queued works after partial output.
          while (standby?.route == null && Array.isArray(standby?.gatedRoutes) && standby.gatedRoutes.length > 0) {
            const active = standby.gatedRoutes.filter(gated => this.hasRouteGate(gated) && !this.isRouteParked(gated))
            if (active.length === 0) break
            try {
              await this.waitAnyGate(active, options.signal)
            } catch {
              break
            }
            standby = this.deps.resolveQuotaRoute(requestedRoute, {
              sessionId: String(sessionId),
              exclude: new Set([effectiveRoute]),
            })
          }
          if (standby?.route && standby.route !== effectiveRoute) {
            this.deps.onQuotaFailover?.({
              sessionId: String(sessionId),
              requestedRoute,
              fromRoute: effectiveRoute,
              toRoute: standby.route,
              error: llmError,
              reason: failoverReason,
              armedForNextTurn: true,
            })
            // This turn already streamed partial output so it cannot be replayed,
            // but a healthy backup account is armed for the next turn. Emit a
            // non-blocking code so the scheduler does not block the Bot or fail
            // its other queued background works.
            const armedError = new LlmError(llmError.message, 'LOCAL_AGENT_FAILOVER_ARMED')
            armedError.causeCode = llmError.code
            throw armedError
          }
        }
      }
      throw error
    } finally {
      if (deferredInterruptPending.length > 0) {
        if (live !== undefined && !live.dead && live.state !== 'idle') {
          this.stopTurn(live, 'the turn was stopped')
        }
        settleDeferredInterruptPending('the turn was stopped')
      }
      releaseClaim()
    }
  }

  markHanded(live, id, promptHash, prevPromptHash = live.promptHash) {
    if (!this.isLiveCurrent(live)) return
    live.handedBefore = live.handed
    live.promptHashBefore = prevPromptHash
    live.handedRolledBack = false
    live.handed = id
    this.persistLiveRecord(live, { promptHash })
  }

  // Input for the CLI: a fresh prompt while it is idle; while a turn runs or
  // waits on a bridged call, steering for Codex and Claude, or a queued prompt
  // for ACP (it speaks one prompt at a time; the drain sends it when the turn
  // ends, inside the same stream). The prompt request itself stays open for
  // the whole turn (ACP session/prompt ends when the agent's turn does), so it
  // is sent but not awaited; a send failure lands in the queue as an error.
  // Resolves once the input is settled: the CLI took the steer, a turn of its own
  // started, or the prompt is away. The caller waits for it before reading the CLI,
  // so a steer that fails after the finished turn's `done` arrived still gets a turn
  // of its own instead of being read as this turn's end (#1513).
  sendInput(live, input, signal, effort, settled, flushedContext, { onDispatch, interruptAcp = false, onInterruptPending, fromDrain = false, delivery, queuedPromptHash, recoveryBlocks } = {}) {
    if (live.dead || signal?.aborted) return Promise.resolve({ started: false, queued: false })
    const blocks = typeof input === 'string' ? [{ type: 'text', text: input }] : input
    const steerInput = typeof input === 'string' ? input : blocks
    live.mute = false
    // A settled answer rides with the input: if this input cannot land as a steer, the
    // turn that replaces it must still carry what the user decided (#1513).
    const body = settled === undefined || settled === ''
      ? blocks
      : mergeTextBlocks([{ type: 'text', text: settled }, ...blocks])
    if (live.state !== 'idle') {
      if (live.spec.kind === 'acp') {
        if (interruptAcp) {
          if (live.dead || signal?.aborted) return Promise.resolve({ started: false, queued: false })
          // A human user steered while this ACP turn was suspended on a bridged
          // tool call: cancel the stale turn now and start the steered prompt
          // immediately (folding any earlier queued items ahead of it) instead
          // of hiding it in `live.queue` until the old turn finishes.
          live.continuation = undefined
          const prior = live.queue.splice(0)
          const priorBlocks = prior.flatMap(entry => entry.blocks ?? [])
          const priorContext = prior.flatMap(entry => entry.flushedContext ?? [])
          const combinedBlocks = priorBlocks.length > 0 ? mergeTextBlocks([...priorBlocks, ...body]) : body
          const combinedContext = [...priorContext, ...(flushedContext ?? [])]
          // Pause loopback admission BEFORE anything else: the CLI learns its
          // tool result before it notices session/cancel (the result travels on
          // the MCP channel, the cancel on the ACP channel), so without the
          // gate it can fire a fresh tools/call in between that the replacement
          // turn would read as its own work. The gate lifts only when the
          // replacement prompt is actually sent (the old prompt is confirmed
          // over by then) or the wedged session is swapped out on the cancel-ack
          // timeout recovery path.
          this.gateLoopbackCalls(live, 'interrupted by user')
          if (live.sessionId !== undefined) this.approvalDecisions.delete(String(live.sessionId))
          this.clearCancelledEvents(live)
          live.engine.cancel?.(live.engineSession)
          // Settle the suspended calls only after session/cancel is on the wire.
          live.mcp?.failAll(new Error('interrupted by user'))
          if (live.pending.size > 0) {
            for (const pending of live.pending.values()) pending.resolve({ text: 'interrupted by user', isError: true })
            live.pending.clear()
          }
          onInterruptPending?.('interrupted by user')
          if (combinedContext.length > 0) live.flushedContext = combinedContext
          return this.startTurn(live, combinedBlocks, signal, effort, { onDispatch, fromDrain, delivery, recoveryBlocks })
        }
        live.queue.push({
          blocks,
          ...(flushedContext !== undefined && flushedContext.length > 0 ? { flushedContext } : {}),
          ...(delivery !== undefined ? { delivery } : {}),
          ...(queuedPromptHash !== undefined ? { promptHash: queuedPromptHash } : {}),
        })
        return Promise.resolve({ started: false, queued: true })
      }
      // A CLI blocked on a tool_result never reads stdin, so a steer written in
      // that window is silently lost (#1170). Queue the input instead; the drain
      // sends it as the next prompt when the turn closes, inside the same step —
      // the design's own fallback for a CLI that cannot take the steer.
      if (this.hasStaleSecrets(live) || live.engine.steerDropsInput?.(live.engineSession) === true) {
        if (this.hasStaleSecrets(live)) live.secretsStale = true
        live.queue.push({
          blocks,
          ...(flushedContext !== undefined && flushedContext.length > 0 ? { flushedContext } : {}),
          ...(delivery !== undefined ? { delivery } : {}),
          ...(queuedPromptHash !== undefined ? { promptHash: queuedPromptHash } : {}),
        })
        return Promise.resolve({ started: false, queued: true })
      }
      if (flushedContext !== undefined && flushedContext.length > 0) live.flushedContext = flushedContext
      // Steering lands on a turn that is still running. When the CLI finished the
      // turn behind a card — the usual case for an answer that arrives late — the
      // steer has nothing to land on, and dropping it leaves the user's answer
      // without a turn at all. Start a turn of its own instead, without the events
      // the finished turn left behind: they would answer this one with the old reply.
      if (live.engine.canSteer?.(live.engineSession) === false) {
        this.discardTurnOutput(live)
        live.continuation = undefined
        return this.startTurn(live, body, signal, effort, { onDispatch, fromDrain, delivery, recoveryBlocks })
      }
      // The turn's id has to be known before the stream reads the CLI, or the finished
      // turn's own `done` would be read as this turn's end.
      const recover = () => {
        this.discardTurnOutput(live)
        live.continuation = undefined
        return this.startTurn(live, body, signal, effort, { onDispatch, fromDrain, delivery, recoveryBlocks })
      }
      const steerPreDispatch = new AbortController()
      live.steerPreDispatchAbort = steerPreDispatch
      const steerSignal = signal === undefined ? steerPreDispatch.signal : AbortSignal.any([signal, steerPreDispatch.signal])
      const prevTurnConfirmed = live.turnConfirmed
      const prevDispatched = live.dispatched
      const clearSteerPreDispatch = () => {
        if (live.steerPreDispatchAbort === steerPreDispatch) live.steerPreDispatchAbort = undefined
      }
      const beforeDispatch = (commit = false) => {
        if (this.disposed) {
          throw new LlmError('the local agents adapter is disposed', 'NO_ADAPTER')
        }
        if (this.closingRoutes.has(live.route)) {
          throw live.closeFailure?.error ?? new LlmError(`${live.spec.name} stopped: the local agent configuration changed.`, 'LOCAL_AGENT_EXIT')
        }
        if (this.specOf(live.route) === undefined) {
          throw live.closeFailure?.error ?? new LlmError(`${live.spec.name} is no longer configured.`, 'LOCAL_AGENT_MISSING')
        }
        if (live.dead) {
          throw live.closeFailure?.error ?? new LlmError(`${live.spec.name} session closed before its prompt was sent`, 'LOCAL_AGENT_EXIT')
        }
        if (this.hasStaleSecrets(live)) {
          live.secretsStale = true
          throw Object.assign(
            new LlmError('secret access changed before prompt dispatch', 'LOCAL_AGENT_EXIT'),
            { secretsStaleRetry: true },
          )
        }
        if (commit) clearSteerPreDispatch()
      }
      const handleSteerFailure = (error) => {
        clearSteerPreDispatch()
        const staleAbort = steerPreDispatch.signal.aborted
          || error?.secretsStaleRetry === true
          || this.hasStaleSecrets(live)
        if (staleAbort && !live.dead && !signal?.aborted) {
          live.secretsStale = true
          live.turnConfirmed = prevTurnConfirmed
          live.dispatched = prevDispatched
          live.flushedContext = undefined
          live.queue.push({
            blocks: recoveryBlocks ?? blocks,
            ...(flushedContext !== undefined && flushedContext.length > 0 ? { flushedContext } : {}),
            ...(delivery !== undefined ? { delivery } : {}),
            ...(queuedPromptHash !== undefined ? { promptHash: queuedPromptHash } : {}),
          })
          return Promise.resolve({ started: false, queued: true })
        }
        if (live.dead || signal?.aborted || this.disposed || this.closingRoutes.has(live.route)) {
          return Promise.resolve({ started: false, queued: false })
        }
        return recover()
      }
      const checkBeforeSend = () => {
        try {
          live.beforeSend?.()
        } catch (err) {
          live.sendBlocked = true
          throw err
        }
      }
      try {
        checkBeforeSend()
      } catch (error) {
        live.push({ type: 'error', error })
        return Promise.resolve()
      }
      try {
        live.turnConfirmed = false
        live.dispatched = false
        return Promise.resolve(live.engine.steer?.(live.engineSession, steerInput, { signal: steerSignal, beforeDispatch, beforeSend: checkBeforeSend }))
          .then(() => {
            clearSteerPreDispatch()
            if (!this.isLiveCurrent(live)) return { started: false, queued: false }
            live.dispatched = true
            onDispatch?.()
            const hadFlushed = live.flushedContext !== undefined
            const hadForkMeta = live.forkedRoute === true || live.applyForkFallback === true || live.forkFallbackContext !== undefined
            live.turnConfirmed = true
            delete live.handedBefore
            delete live.promptHashBefore
            live.flushedContext = undefined
            live.forkedRoute = false
            live.applyForkFallback = false
            live.forkFallbackContext = undefined
            if (hadFlushed || hadForkMeta) {
              this.persistLiveRecord(live)
            }
            return { started: true, queued: false }
          }, (error) => {
            if (live.sendBlocked === true) {
              clearSteerPreDispatch()
              if (!signal?.aborted) live.push({ type: 'error', error })
              return { started: false, queued: false }
            }
            return handleSteerFailure(error)
          })
      } catch (error) {
        if (live.sendBlocked === true) {
          clearSteerPreDispatch()
          if (!signal?.aborted) live.push({ type: 'error', error })
          return Promise.resolve({ started: false, queued: false })
        }
        return handleSteerFailure(error)
      }
    }
    const hadDeferred = onInterruptPending?.('interrupted by user') === true
    if (hadDeferred) {
      live.continuation = undefined
      this.clearCancelledEvents(live)
    }
    if (flushedContext !== undefined && flushedContext.length > 0) live.flushedContext = flushedContext
    return this.startTurn(live, hadDeferred ? body : blocks, signal, effort, { onDispatch, fromDrain, delivery, recoveryBlocks })
  }

  discardTurnOutput(live) {
    // Requests retain their reply callbacks until surfaced and answered.
    live.events = live.events.filter(event => event.type === 'permission' || event.type === 'call')
  }

  // Codex resolves on acceptance; ACP resolves only when the entire turn ends.
  startTurn(live, input, signal, effort, { preserveReadOnlyRetry = false, onDispatch, fromDrain = false, delivery, recoveryBlocks } = {}) {
    if (live.dead || signal?.aborted) return Promise.resolve({ started: false, queued: false })
    live.sendBlocked = false
    const blocks = typeof input === 'string' ? [{ type: 'text', text: input }] : input
    const attemptBlocks = recoveryBlocks ?? blocks
    if (this.disposed || this.closingRoutes.has(live.route)) {
      live.push({
        type: 'error',
        error: live.closeFailure?.error ?? new LlmError(`${live.spec.name} stopped: the local agent configuration changed.`, 'LOCAL_AGENT_EXIT'),
      })
      return Promise.resolve({ started: false, queued: false })
    }
    if (this.hasStaleSecrets(live)) {
      live.secretsStale = true
      live.state = 'running'
      live.turnConfirmed = false
      live.dispatched = false
      live.pendingAttempt = { blocks: attemptBlocks, flushedContext: live.flushedContext, preserveReadOnlyRetry, fromDrain, delivery }
      live.push({
        type: 'error',
        error: Object.assign(new LlmError('secret access changed before prompt dispatch', 'LOCAL_AGENT_EXIT'), { secretsStaleRetry: true }),
      })
      return Promise.resolve({ started: false, queued: false })
    }
    if (live.stopped) {
      this.discardTurnOutput(live)
      live.stopped = false
    }
    const prevState = live.state
    live.state = 'running'
    live.turnConfirmed = false
    live.dispatched = false
    delete live.handedBefore
    delete live.promptHashBefore
    live.startPromptSeq = live.engineSession?.promptSeq ?? 0
    if (!preserveReadOnlyRetry) {
      live.autoRefused = []
      live.textAfterAutoRefusal = false
      live.readOnlyContinued = false
    }
    live.scheduleIdle()
    // The turn an engine names is the one this stream reads: a finished turn's late
    // events carry another id and are dropped instead of answering this one (#1513).
    live.turnTag = undefined
    const turnToken = Symbol('turn')
    live.activeTurnToken = turnToken
    const preDispatch = new AbortController()
    live.preDispatchAbort = preDispatch
    live.staleRecovery = undefined
    const attempt = { blocks: attemptBlocks, flushedContext: live.flushedContext, preserveReadOnlyRetry, fromDrain, delivery }
    live.pendingAttempt = attempt
    const promptSignal = signal === undefined ? preDispatch.signal : AbortSignal.any([signal, preDispatch.signal])
    const beforeDispatch = (commit = false) => {
      if (this.disposed) {
        throw new LlmError('the local agents adapter is disposed', 'NO_ADAPTER')
      }
      if (this.closingRoutes.has(live.route)) {
        throw live.closeFailure?.error ?? new LlmError(`${live.spec.name} stopped: the local agent configuration changed.`, 'LOCAL_AGENT_EXIT')
      }
      if (this.specOf(live.route) === undefined) {
        throw live.closeFailure?.error ?? new LlmError(`${live.spec.name} is no longer configured.`, 'LOCAL_AGENT_MISSING')
      }
      if (live.dead) {
        throw live.closeFailure?.error ?? new LlmError(`${live.spec.name} session closed before its prompt was sent`, 'LOCAL_AGENT_EXIT')
      }
      if (this.hasStaleSecrets(live)) {
        live.secretsStale = true
        throw Object.assign(
          new LlmError('secret access changed before prompt dispatch', 'LOCAL_AGENT_EXIT'),
          { secretsStaleRetry: true },
        )
      }
      if (commit) {
        if (live.preDispatchAbort === preDispatch) live.preDispatchAbort = undefined
        if (live.pendingAttempt === attempt) live.pendingAttempt = undefined
      }
    }
    try {
      const checkBeforeSend = () => {
        try {
          live.beforeSend?.()
        } catch (err) {
          live.sendBlocked = true
          throw err
        }
      }
      checkBeforeSend()
      const openBeforeSend = () => {
        if (live.dead || live.stopped || signal?.aborted || live.activeTurnToken !== turnToken) return
        // The cancelled prompt is confirmed over (the engine waited for it
        // before sending) and we are synchronously about to write the
        // replacement prompt to stdin, so open a fresh loopback admission epoch
        // now — before stdin.write — so fast tool calls from this turn are
        // admitted even before stdin.write's async callback fires, while
        // pre-cancel in-flight HTTP requests stay invalid.
        this.openLoopbackCalls(live)
      }
      const markDispatched = () => {
        if (live.dead || live.stopped || signal?.aborted || live.activeTurnToken !== turnToken) return
        if (live.preDispatchAbort === preDispatch) live.preDispatchAbort = undefined
        if (live.pendingAttempt === attempt) live.pendingAttempt = undefined
        live.dispatched = true
        onDispatch?.()
      }
      const promptOpts = {
        signal: promptSignal,
        effort,
        onProgress: live.scheduleIdle,
        onBeforeSend: openBeforeSend,
        onDispatch: markDispatched,
        beforeSend: checkBeforeSend,
        beforeDispatch,
      }
      let startRejected = false
      const started = Promise.resolve(live.engine.prompt(live.engineSession, blocks, promptOpts))
        .then((turnId) => {
          if (live.preDispatchAbort === preDispatch) live.preDispatchAbort = undefined
          if (live.pendingAttempt === attempt) live.pendingAttempt = undefined
          if (!this.isLiveCurrent(live)) return
          if (live.spec.kind === 'codex') {
            if (live.dead || live.stopped || signal?.aborted || live.activeTurnToken !== turnToken) return
            const hadFlushed = live.flushedContext !== undefined
            const hadForkMeta = live.forkedRoute === true || live.applyForkFallback === true || live.forkFallbackContext !== undefined
            live.turnConfirmed = true
            delete live.handedBefore
            delete live.promptHashBefore
            live.dispatched = true
            live.flushedContext = undefined
            live.forkedRoute = false
            live.applyForkFallback = false
            live.forkFallbackContext = undefined
            if (turnId !== undefined) live.turnTag = turnId
            if (hadFlushed || hadForkMeta) {
              this.persistLiveRecord(live)
            }
          } else if (live.spec.kind === 'claude') {
            if (live.dead || live.stopped || signal?.aborted || live.activeTurnToken !== turnToken) return
            live.dispatched = true
            // Do not clear forkFallbackContext while a `--fork-session` attempt
            // is still awaiting confirmation (it may reject `--fork-session`
            // after stdin write and need the fallback for its fresh retry).
            if (live.forkFrom !== true && live.engineSession?.dead !== true) {
              const hadForkMeta = live.forkedRoute === true || live.applyForkFallback === true || live.forkFallbackContext !== undefined
              if (hadForkMeta) {
                live.forkedRoute = false
                live.applyForkFallback = false
                live.forkFallbackContext = undefined
                this.persistLiveRecord(live)
              }
            }
          }
        })
        .catch((error) => {
          startRejected = true
          if (live.preDispatchAbort === preDispatch) live.preDispatchAbort = undefined
          if (error?.[PRE_SEND_GATE_RETRY] === true || error?.[PRE_SEND_REROUTE] === true) live.state = prevState
          if (signal?.aborted) return
          if (preDispatch.signal.aborted && !hasWireAttempt(live)) {
            const staleError = preDispatch.signal.reason instanceof Error
              ? preDispatch.signal.reason
              : Object.assign(new LlmError('secret access changed before prompt dispatch', 'LOCAL_AGENT_EXIT'), { secretsStaleRetry: true })
            live.push({ type: 'error', error: staleError })
            return
          }
          if (error?.secretsStaleRetry !== true) live.pendingAttempt = undefined
          live.push({ type: 'error', error })
        })
      return live.spec.kind === 'acp'
        ? Promise.resolve({ started: true, queued: false })
        : started.then(() => ({ started: !startRejected, queued: false }))
    } catch (error) {
      if (live.preDispatchAbort === preDispatch) live.preDispatchAbort = undefined
      if (error?.[PRE_SEND_GATE_RETRY] === true || error?.[PRE_SEND_REROUTE] === true) live.state = prevState
      if (error?.secretsStaleRetry !== true) live.pendingAttempt = undefined
      live.push({ type: 'error', error })
      return Promise.resolve({ started: false, queued: false })
    }
  }

  async resolveImageBlock(block, { supportsImages, signal, deliveredEarlier = false }) {
    const ref = block?.attachment
    if (ref === undefined) return { type: 'text', text: '[image unavailable]' }
    const attachments = this.deps.attachments ?? this.deps.rt?.ctx?.get?.('attachments')
    const fsService = this.deps.fs ?? this.deps.rt?.ctx?.get?.('fs')
    let access
    if (attachments !== undefined) {
      try {
        const mapHostPath = path => (fsService?.processPathFromHostPath ? fsService.processPathFromHostPath(path) : path)
        access = resolveImageAttachmentAccess(attachments, mapHostPath, ref)
      } catch {}
    }
    // Same wording Bot sessions get (#2976), with the inspection hint a local
    // agent can act on: its own file/image tools, not the team's read_image.
    if (block.offloaded === true) {
      return formatOffloadedImageBlock(block, { deliveredEarlier, readonlyPath: access?.readonlyPath, inspectTool: 'your file or image reading tools' })
    }
    if (!supportsImages) {
      const base = textOnlyImageText(ref)
      return { type: 'text', text: access?.readonlyPath ? `${base} (file: ${access.readonlyPath})` : base }
    }
    if (attachments === undefined || typeof attachments.readImage !== 'function') {
      this.deps.rt?.warn?.('local-agents: attachments service unavailable; cannot forward image')
      const base = textOnlyImageText(ref)
      return { type: 'text', text: access?.readonlyPath ? `${base} (file: ${access.readonlyPath})` : base }
    }
    try {
      const got = await attachments.readImage(ref, signal)
      return {
        type: 'image',
        mediaType: got.ref?.mediaType ?? ref.mediaType ?? 'image/png',
        data: Buffer.from(got.data).toString('base64'),
      }
    } catch (error) {
      if (signal?.aborted) throw error
      this.deps.rt?.warn?.(`local-agents: failed to read image ${ref.attachmentId ?? ''}: ${error?.message ?? error}`)
      const base = textOnlyImageText(ref)
      return { type: 'text', text: access?.readonlyPath ? `${base} (file: ${access.readonlyPath})` : base }
    }
  }

  // Re-opens a fresh CLI session with updated secrets to execute queued or
  // continuation prompts after a running turn finished on a secretsStale process.
  async reopenStaleLive(sessionId, options, queuedItems, { onReplaceLive, preserveReadOnlyRetry = false, retriesLeft = 2, onStaleRetry } = {}) {
    const clearIdleDispatch = (target) => {
      if (target?.state === 'idle') {
        target.dispatched = false
        target.turnConfirmed = false
      }
    }
    for (let retriesUsed = 0; ; ) {
      let freshLive
      let sendAttempted = false
      let enqueuedRest = false
      const [, ...rest] = queuedItems
      try {
        options.signal?.throwIfAborted()
        freshLive = await this.liveFor(options, undefined, { checkTools: true, onClaim: target => onReplaceLive?.(target) })
        clearIdleDispatch(freshLive)
        options.signal?.throwIfAborted()
        const { freshCli, resumeDropped, instructions, promptHash } = await this.openLiveSession(freshLive, sessionId, options, {
          signal: options.signal,
          resumeDroppedLog: 'local-agents: %s did not resume session %s for %s (opened %s); continuing queued input on fresh session',
        })
        if (options.signal?.aborted) {
          clearIdleDispatch(freshLive)
          this.stashQueuedContext(sessionId, queuedItems, freshLive)
          if (freshLive.secretsStale) {
            this.stashCarriedState(freshLive)
            await this.closeLive(freshLive, { idle: true, releaseMcp: true, retainOnUnloadFailure: false }).catch(() => {})
          }
          return freshLive
        }
        if (freshLive.dead) {
          throw toLlmError(freshLive.closeFailure?.error ?? new LlmError(`the ${freshLive.spec.name} session closed before its prompt was sent`, 'LOCAL_AGENT_EXIT'), freshLive)
        }
        const [first] = queuedItems
        let firstBlocks = first.blocks
        let sentInstructions = false
        const queuedPromptHashHint = freshLive.queue.findLast(entry => (entry.delivery?.promptHash ?? entry.promptHash) !== undefined)
        const expectedPromptHash = queuedPromptHashHint?.delivery?.promptHash ?? queuedPromptHashHint?.promptHash ?? freshLive.promptHash
        if (freshLive.spec.kind === 'acp' && instructions !== undefined && (freshCli || resumeDropped || expectedPromptHash !== promptHash)) {
          const prefix = freshCli || resumeDropped || expectedPromptHash === undefined
            ? `Follow these instructions from the user's team for everything you do here. They sit on top of your own; when they conflict, these win.\n\n${instructions}`
            : `Updated team instructions (replace earlier ones):\n\n${instructions}`
          firstBlocks = mergeTextBlocks([{ type: 'text', text: prefix }, ...firstBlocks])
          sentInstructions = true
        }
        const deliveryPromptHash = sentInstructions && promptHash !== undefined
          ? (first.delivery?.promptHash ?? promptHash)
          : first.delivery?.promptHash
        const effectiveDelivery = first.delivery !== undefined
          ? { ...first.delivery, ...(deliveryPromptHash === undefined ? {} : { promptHash: deliveryPromptHash }) }
          : undefined
        const queuedPromptHash = first.delivery === undefined && sentInstructions ? promptHash : undefined
        const persistInstructionsHash = () => {
          if (!sentInstructions || promptHash === undefined || freshLive.dead || freshLive.secretsStale) return
          freshLive.promptHash = promptHash
          this.deps.saveRecord(freshLive.sessionId, this.recordOf(freshLive))
        }
        if (preserveReadOnlyRetry) freshLive.readOnlyContinued = true
        // Enqueue `rest` before awaiting sendInput() so a concurrent secretsChanged()
        // firing before wire dispatch captures `rest` inside `staleRecovery.queue`
        // instead of dropping remaining queued prompts.
        enqueuedRest = freshLive.state === 'idle' && rest.length > 0
        if (enqueuedRest) freshLive.queue.push(...rest)
        sendAttempted = true
        const sendOutcome = await this.sendInput(freshLive, firstBlocks, options.signal, options.reasoningEffort, undefined, first.flushedContext, {
          fromDrain: true,
          delivery: effectiveDelivery,
          queuedPromptHash,
          recoveryBlocks: first.blocks,
          onDispatch: first.delivery === undefined && sentInstructions ? persistInstructionsHash : undefined,
        })
        const handedOnWire = hasWireAttempt(freshLive) || freshLive.turnConfirmed
        const startedTurn = sendOutcome?.started === true
          && freshLive.state === 'running'
          && (!freshLive.secretsStale || handedOnWire)
          && freshLive.closeFailure === undefined
          && freshLive.staleRecovery === undefined
          && freshLive.pendingStaleCloseError === undefined
          && (!options.signal?.aborted || handedOnWire)
        const queuedBehindTurn = sendOutcome?.queued === true
        const queuedForStaleRetry = freshLive.staleRecovery !== undefined
          || freshLive.pendingStaleCloseError !== undefined
          || ((freshLive.secretsStale || freshLive.closeFailure?.error?.secretsStaleRetry === true) && !handedOnWire && freshLive.pendingAttempt?.fromDrain === true)
        if (queuedBehindTurn) {
          if (!enqueuedRest && rest.length > 0) freshLive.queue.push(...rest)
        } else if (startedTurn) {
          if (!enqueuedRest && rest.length > 0) freshLive.queue.push(...rest)
          if (effectiveDelivery !== undefined) {
            const prevPromptHash = freshLive.promptHash
            freshLive.promptHash = effectiveDelivery.promptHash ?? freshLive.promptHash
            this.markHanded(freshLive, effectiveDelivery.id, freshLive.promptHash, prevPromptHash)
          }
        } else if (queuedForStaleRetry && !options.signal?.aborted && !this.closingRoutes.has(freshLive.route)) {
          if (!enqueuedRest && rest.length > 0) {
            if (freshLive.staleRecovery !== undefined) freshLive.staleRecovery.queue.push(...rest)
            else freshLive.queue.push(...rest)
          }
          clearIdleDispatch(freshLive)
          freshLive.flushedContext = undefined
        } else {
          if (enqueuedRest && !freshLive.dead && freshLive.staleRecovery === undefined) {
            for (const item of rest) {
              const idx = freshLive.queue.indexOf(item)
              if (idx !== -1) freshLive.queue.splice(idx, 1)
            }
          }
          clearIdleDispatch(freshLive)
          freshLive.flushedContext = undefined
          this.stashQueuedContext(sessionId, queuedItems, freshLive)
        }
        return freshLive
      } catch (error) {
        if (options.signal?.aborted) {
          if (freshLive !== undefined) {
            clearIdleDispatch(freshLive)
            if (!sendAttempted) this.stashQueuedContext(sessionId, queuedItems, freshLive)
            this.stashCarriedState(freshLive)
            // Synchronously marks freshLive dead and registers closingSessions
            // without blocking user abort on a slow/unresponsive openAttempt.
            void this.closeLive(freshLive, { idle: true, releaseMcp: true, retainOnUnloadFailure: false }).catch(() => {})
          } else {
            this.stashQueuedContext(sessionId, queuedItems)
          }
          return freshLive
        }
        if (
          !sendAttempted
          && error?.secretsStaleRetry === true
          && !this.disposed
          && !this.closingRoutes.has(freshLive?.route ?? options.provider)
          && retriesUsed < retriesLeft
        ) {
          retriesUsed += 1
          onStaleRetry?.()
          if (freshLive !== undefined) {
            clearIdleDispatch(freshLive)
            await (freshLive._closeLivePromise ?? this.closeLive(freshLive, { idle: true, releaseMcp: true, retainOnUnloadFailure: false })).catch(() => {})
          }
          continue
        }
        if (!sendAttempted) this.stashQueuedContext(sessionId, queuedItems, freshLive)
        throw error
      }
    }
  }

  // Consume the CLI's events until the turn ends or a bridged call suspends it.
  async *drain(live, options, { onReplaceLive } = {}) {
    let index = 0
    let textBuf = ''
    let textIndex = -1
    let thinkBuf = ''
    let thinkIndex = -1
    // DSH keeps the last usage chunk of a request, and a CLI may report each of its
    // model calls (Codex) or queue prompts in one drain (ACP): carry both the running
    // billed token sum and the accumulated internal call count.
    let usage
    const addUsage = (more) => {
      usage = mergeUsage(usage, more)
      return { type: 'usage', usage }
    }
    // Open text and reasoning stay open in parallel; each closes when it has to.
    const closeBlocks = function* () {
      if (textIndex !== -1) { yield { type: 'block-end', index: textIndex, block: { type: 'text', text: textBuf } }; textIndex = -1; textBuf = '' }
      if (thinkIndex !== -1) { yield { type: 'block-end', index: thinkIndex, block: { type: 'reasoning', text: thinkBuf } }; thinkIndex = -1; thinkBuf = '' }
    }
    const declaredTools = new Set((options.tools ?? []).map(tool => tool?.name).filter(Boolean))
    // Under a PTC root (`PtcExecutor` or code-only code mode), `options.tools`
    // exposes only `run_code` and direct calls to any other tool are rejected with
    // ToolNotFoundError: wrap bridged calls inside a minimal `run_code` program
    // targeting `tools[name](args)` matching the active PTC runtime flavor (#2553).
    const wrapCall = (call) => {
      if (!declaredTools.has('run_code') || declaredTools.has(call.name)) {
        return { name: call.name, argsJson: JSON.stringify(call.args ?? {}) }
      }
      const ptcRuntime = this.deps.ptcRuntime?.()
      const language = ptcRuntime?.language ?? 'typescript'
      const format = ptcRuntime?.programFormat ?? 'function-body'
      const encodedArgs = JSON.stringify(call.args ?? {}).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
      // The output contract is the active PTC root's, not the runtime's alone:
      // the older PtcExecutor renders a program's completion value, while the
      // DSH 0.2.3 PTC registry runs every program with `discardCompletion: true`
      // and renders only captured output — an `inspect(...)` call or console
      // text — so the completion alone never reaches the CLI there (#2624 P1).
      // Emitting both covers both contracts: on the old contract `inspect` is
      // not a runtime global and the completion carries the result as before;
      // on the new one the discarded completion is free and `inspect` captures
      // it, so exactly one channel renders in either case.
      const name = JSON.stringify(call.name)
      const callExpr = `await tools[${name}](${encodedArgs})`
      const tsBody = `const __dsbResult = ${callExpr};\n`
        + 'if (typeof inspect === \'function\') inspect(__dsbResult);\n'
        + 'return __dsbResult;'
      const code = language === 'python'
        ? (format === 'function-body'
          ? `import json\nreturn await tools[${name}](json.loads(${JSON.stringify(encodedArgs)}))`
          : `import json\nawait tools[${name}](json.loads(${JSON.stringify(encodedArgs)}))`)
        : (format === 'function-body'
          ? tsBody
          // REPL/scoped-repl programs reject a top-level `return` and complete
          // with their final expression: an IIFE is one expression that carries
          // the result, valid whether or not the completion is rendered.
          : `await (async () => {\n${tsBody}\n})()`)
      return {
        name: 'run_code',
        argsJson: JSON.stringify({
          description: `Run bridged tool ${call.name}`,
          code,
        }),
      }
    }
    const emitCalls = (calls) => {
      const chunks = []
      calls.forEach((call, offset) => {
        const at = index + offset
        const { name, argsJson } = wrapCall(call)
        chunks.push(
          { type: 'block-start', index: at, blockType: 'tool-call' },
          { type: 'tool-call-delta', index: at, id: call.dshCallId, name, argumentsDelta: argsJson },
          { type: 'block-end', index: at, block: { type: 'tool-call', id: call.dshCallId, name, arguments: argsJson } },
        )
      })
      index += calls.length
      return chunks
    }
    // One abort promise for the whole drain: the earlier version added a
    // listener per event and never removed it.
    let abortReject
    const abortPromise = new Promise((_, reject) => { abortReject = reject })
    const onAbort = () => abortReject(options.signal?.reason ?? new Error('aborted'))
    if (options.signal?.aborted) onAbort()
    else options.signal?.addEventListener('abort', onAbort)
    const report = payload => this.deps.rt?.noteLocalAgentEvent?.(live.sessionId, payload)
    const reopenOrAbort = async (queuedItems, opts) => {
      if (options.signal?.aborted) {
        this.stashQueuedContext(live.sessionId, queuedItems)
        return false
      }
      const reopened = await this.reopenStaleLive(live.sessionId, options, queuedItems, {
        ...opts,
        retriesLeft: Math.max(0, 2 - staleReopenRetries),
        onStaleRetry: () => { staleReopenRetries += 1 },
      })
      if (reopened !== undefined) live = reopened
      if (reopened === undefined || options.signal?.aborted) {
        if (reopened !== undefined && !reopened.dead) {
          reopened.autoRefused = []
          reopened.textAfterAutoRefusal = false
          reopened.readOnlyContinued = false
          const wireAttempted = hasWireAttempt(reopened)
          if (!wireAttempted && !reopened.turnConfirmed) this.rollbackUnread(reopened, reopened.sessionId)
          if (reopened.state !== 'idle' || reopened.queue.length > 0 || reopened.pending.size > 0) {
            this.stopTurn(reopened, 'the turn was stopped')
          }
          if (reopened.secretsStale) {
            await this.closeLive(reopened, { idle: true, releaseMcp: true, retainOnUnloadFailure: false }).catch(() => {})
          }
        }
        return false
      }
      return true
    }
    let staleReopenRetries = 0
    try {
    for (;;) {
      const next = this.take(live)
      const event = await Promise.race([next.event, abortPromise])
        .catch(error => ({ type: 'abort', error }))
        .finally(() => next.drop())
      if (event.type === 'abort') {
        live.autoRefused = []
        live.textAfterAutoRefusal = false
        live.readOnlyContinued = false
        const wireAttempted = hasWireAttempt(live)
        if (!wireAttempted && !live.turnConfirmed) this.rollbackUnread(live, live.sessionId)
        this.stopTurn(live, 'the turn was stopped')
        if (live.secretsStale) {
          await this.closeLive(live, { idle: true, releaseMcp: true, retainOnUnloadFailure: false }).catch(() => {})
        }
        yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'the turn was stopped' } } }
        return
      }
      // A finished turn's leftovers must not answer the turn this stream reads.
      if (event.type !== 'permission' && event.type !== 'call' && event.turnId !== undefined && live.turnTag !== undefined && event.turnId !== live.turnTag) continue
      switch (event.type) {
        case 'text': {
          report(event)
          if (event.text.trim() !== '' && live.autoRefused?.length > 0) live.textAfterAutoRefusal = true
          if (textIndex === -1) {
            if (thinkIndex !== -1) { yield { type: 'block-end', index: thinkIndex, block: { type: 'reasoning', text: thinkBuf } }; thinkIndex = -1; thinkBuf = '' }
            yield { type: 'block-start', index: index++, blockType: 'text' }
            textIndex = index - 1
          }
          textBuf += event.text
          yield { type: 'text-delta', index: textIndex, text: event.text }
          break
        }
        case 'thought':
        case 'activity': {
          report(event)
          // A team tool the CLI runs through DS Bot's own server already lands in
          // the stream as a real tool call (the loopback 'call' event); writing its
          // activity line into the reasoning too shows it twice, once raw. The name
          // fallback covers a CLI that reports the call without the team marker.
          const isTeam = event.type === 'activity' && (event.team === true || (event.team !== false && localTeamCall(String(event.text ?? '').replace(/^\s*▸\s*/, ''))))
          if (!isTeam) {
            // An activity line stands on its own line of the reasoning, which is
            // how the chat tells it from the thought around it.
            const text = event.type === 'activity' ? `${thinkBuf === '' || thinkBuf.endsWith('\n') ? '' : '\n'}${event.text}\n` : event.text
            if (thinkIndex === -1) {
              if (textIndex !== -1) {
                report({ type: 'text-block', index: textIndex, text: textBuf, cwd: live.cwd })
                yield { type: 'block-end', index: textIndex, block: { type: 'text', text: textBuf } }
                textIndex = -1
                textBuf = ''
              }
              yield { type: 'block-start', index: index++, blockType: 'reasoning' }
              thinkIndex = index - 1
            }
            thinkBuf += text
            yield { type: 'reasoning-delta', index: thinkIndex, text }
          }
          break
        }
        case 'status':
        case 'idle':
          report(event)
          break
        case 'usage': yield addUsage(event.usage); break
        case 'call': {
          const batch = [{ name: event.name, args: event.args, dshCallId: event.dshCallId }]
          const drainQueuedCalls = () => {
            let i = 0
            while (i < live.events.length) {
              if (live.events[i]?.type === 'call') {
                const [extra] = live.events.splice(i, 1)
                batch.push({ name: extra.name, args: extra.args, dshCallId: extra.dshCallId })
              } else {
                i += 1
              }
            }
          }
          drainQueuedCalls()
          const batchWindowMs = Number.isFinite(this.deps.callBatchWindowMs) && this.deps.callBatchWindowMs >= 0
            ? this.deps.callBatchWindowMs
            : CALL_BATCH_WINDOW_MS
          if (!live.dead && !options.signal?.aborted && batchWindowMs > 0) {
            await new Promise((resolve) => {
              const onEarlyAbort = () => {
                clearTimeout(timer)
                resolve()
              }
              const timer = setTimeout(() => {
                options.signal?.removeEventListener('abort', onEarlyAbort)
                resolve()
              }, batchWindowMs)
              options.signal?.addEventListener('abort', onEarlyAbort, { once: true })
            })
            if (options.signal?.aborted) {
              this.stopTurn(live, 'the turn was stopped')
              if (live.secretsStale) {
                await this.closeLive(live, { idle: true, releaseMcp: true, retainOnUnloadFailure: false }).catch(() => {})
              }
              yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'the turn was stopped' } } }
              return
            }
            drainQueuedCalls()
          }
          yield* closeBlocks()
          live.state = 'suspended'
          this.flushContext(live)
          // Team tools the CLI invoked over the loopback MCP server (coalesced into
          // one DSH tool-calls step when parallel requests arrive together).
          for (const chunk of emitCalls(batch)) yield chunk
          if (live.secretsStale) {
            this.stashCarriedState(live)
            this.stopTurn(live, 'secret access changed for this conversation')
            await this.closeLive(live, { idle: true, releaseMcp: true, retainOnUnloadFailure: false }).catch(() => {})
          }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        case 'permission': {
          // The preset answers what it already decides, also on an agent with no
          // matching mode of its own: full access allows, read-only refuses a change.
          const preset = this.deps.presetFor(live.sessionId)
          const answer = this.deps.reviewFor?.(live.sessionId) && preset !== 'read-only' ? undefined : presetAnswer(preset, event)
          if (answer !== undefined) {
            if (preset === 'read-only' && event.changes === true) {
              const action = String(event.action || event.detail || 'action').trim()
              const note = `▸ Blocked in read-only mode: ${action}`
              report({ type: 'activity', text: note, failed: true })
              const line = `${thinkBuf === '' || thinkBuf.endsWith('\n') ? '' : '\n'}${note}\n`
              if (thinkIndex === -1) {
                if (textIndex !== -1) {
                  report({ type: 'text-block', index: textIndex, text: textBuf, cwd: live.cwd })
                  yield { type: 'block-end', index: textIndex, block: { type: 'text', text: textBuf } }
                  textIndex = -1
                  textBuf = ''
                }
                yield { type: 'block-start', index: index++, blockType: 'reasoning' }
                thinkIndex = index - 1
              }
              thinkBuf += line
              yield { type: 'reasoning-delta', index: thinkIndex, text: line }
              live.autoRefused ??= []
              if (!live.autoRefused.includes(action)) live.autoRefused.push(action)
              live.textAfterAutoRefusal = false
            }
            event.reply(answer)
            break
          }
          // Without a single-use grant, Allow once would be reported to the user but
          // cancelled at the CLI. Fail closed instead of converting it to a saved grant.
          if (!event.options?.some(option => option.kind === 'allow_once')) {
            event.reply(optionOf(event.options, 'reject') ?? null)
            break
          }
          yield* closeBlocks()
          live.state = 'suspended'
          this.flushContext(live)
          // The CLI's own permission prompt, bridged as an approval tool call.
          const call = { name: APPROVE_TOOL, args: { action: event.action, ...(event.detail ? { detail: event.detail } : {}), ...(event.evidence ? { evidence: event.evidence } : {}) }, dshCallId: event.id }
          live.pending.set(event.id, {
            name: APPROVE_TOOL,
            approvalEvidence: { kind: 'external-agent', cwd: event.cwd, action: call.args },
            // The Session may have turned read-only while this waited: a change it no longer allows is refused.
            // A refusal is null when the CLI lists no reject option; only undefined defers to the answer.
            resolve: (result) => {
              const refusal = presetAnswer(this.deps.presetFor(live.sessionId) === 'read-only' ? 'read-only' : undefined, event)
              const decision = this.consumeApprovalDecision(live.sessionId, event.id)
              event.reply(refusal !== undefined ? refusal : pickAllowOption(event.options, result, decision))
            },
          })
          for (const chunk of emitCalls([call])) yield chunk
          if (live.secretsStale) {
            this.stashCarriedState(live)
            this.stopTurn(live, 'secret access changed for this conversation')
            await this.closeLive(live, { idle: true, releaseMcp: true, retainOnUnloadFailure: false }).catch(() => {})
          }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        case 'done': {
          // The answer resolved a call this turn never read — it ended while the user
          // was still deciding. Nothing was said after that answer, so start the turn
          // that carries it instead of ending on the finished turn's old reply (#1513).
          if (live.continuation !== undefined && index === 0) {
            const continuation = live.continuation
            live.continuation = undefined
            const staged = live.pendingContext.splice(0)
            const stagedText = staged.map(entry => entry.text).join('\n')
            const body = stagedText !== '' ? `${stagedText}\n\n${continuation}` : continuation
            if (live.secretsStale) {
              const queuedItems = [
                { blocks: [{ type: 'text', text: body }], ...(staged.length > 0 ? { flushedContext: staged } : {}) },
                ...live.queue.splice(0),
              ]
              const preserveReadOnlyRetry = live.readOnlyContinued === true
              live.state = 'idle'
              this.flushContext(live)
              this.stashCarriedState(live)
              await this.closeLive(live, { idle: true, releaseMcp: true, retainOnUnloadFailure: false }).catch(() => {})
              if (!(await reopenOrAbort(queuedItems, { onReplaceLive, preserveReadOnlyRetry }))) {
                yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'the turn was stopped' } } }
                return
              }
              break
            }
            if (staged.length > 0) live.flushedContext = staged
            this.discardTurnOutput(live)
            await this.startTurn(live, body, options.signal, options.reasoningEffort, { preserveReadOnlyRetry: live.readOnlyContinued === true, fromDrain: true })
            break
          }
          live.continuation = undefined
          const refused = live.autoRefused ?? []
          const silentAfterRefusal = refused.length > 0 && !live.textAfterAutoRefusal
          if (silentAfterRefusal && !live.readOnlyContinued && live.queue.length === 0 && !live.dead && !options.signal?.aborted) {
            yield* closeBlocks()
            if (event.usage !== undefined) yield addUsage(event.usage)
            this.flushContext(live)
            const staged = live.pendingContext.splice(0)
            const stagedText = staged.map(entry => entry.text).join('\n')
            const actions = refused.slice(0, 3).join('; ')
            const more = refused.length > 3 ? ` (+${refused.length - 3} more)` : ''
            const continuation = `Read-only mode blocked these actions: ${actions}${more}. Do not run commands or modify files. Continue the user's request using information already read or read-only tools within the working directory, and give a direct answer explaining any limitations.`
            const body = stagedText !== '' ? `${stagedText}\n\n${continuation}` : continuation
            if (live.secretsStale) {
              const queuedItems = [{ blocks: [{ type: 'text', text: body }], ...(staged.length > 0 ? { flushedContext: staged } : {}) }]
              live.state = 'idle'
              this.stashCarriedState(live)
              await this.closeLive(live, { idle: true, releaseMcp: true, retainOnUnloadFailure: false }).catch(() => {})
              if (!(await reopenOrAbort(queuedItems, { onReplaceLive, preserveReadOnlyRetry: true }))) {
                yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'the turn was stopped' } } }
                return
              }
              break
            }
            if (staged.length > 0) live.flushedContext = staged
            this.discardTurnOutput(live)
            live.readOnlyContinued = true
            live.textAfterAutoRefusal = false
            await this.startTurn(live, body, options.signal, options.reasoningEffort, { preserveReadOnlyRetry: true, fromDrain: true })
            break
          }
          live.autoRefused = []
          live.textAfterAutoRefusal = false
          live.readOnlyContinued = false
          if (silentAfterRefusal && live.queue.length === 0) {
            const shown = refused.slice(0, 3).join('; ')
            const more = refused.length > 3 ? ` (+${refused.length - 3} more)` : ''
            const fallback = `Blocked in read-only mode (${shown}${more}); the local agent ended the turn without replying.`
            if (thinkIndex !== -1) {
              yield { type: 'block-end', index: thinkIndex, block: { type: 'reasoning', text: thinkBuf } }
              thinkIndex = -1
              thinkBuf = ''
            }
            if (textIndex === -1) {
              yield { type: 'block-start', index: index++, blockType: 'text' }
              textIndex = index - 1
            }
            textBuf += fallback
            yield { type: 'text-delta', index: textIndex, text: fallback }
            report({ type: 'text', text: fallback })
            report({ type: 'text-block', index: textIndex, text: textBuf, cwd: live.cwd })
          }
          yield* closeBlocks()
          if (event.usage !== undefined) yield addUsage(event.usage)
          live.state = 'idle'
          this.flushContext(live)
          if (live.secretsStale) {
            if (live.pending.size > 0) {
              this.stashCarriedState(live)
              this.stopTurn(live, 'secret access changed for this conversation')
              await this.closeLive(live, { idle: true, releaseMcp: true, retainOnUnloadFailure: false }).catch(() => {})
              yield { type: 'finish', reason: { kind: 'stop' } }
              return
            }
            if (live.queue.length === 0) {
              await this.closeLive(live, { idle: true, releaseMcp: true, retainOnUnloadFailure: false }).catch(() => {})
              yield { type: 'finish', reason: { kind: 'stop' } }
              return
            }
            const queuedItems = live.queue.splice(0)
            this.stashCarriedState(live)
            await this.closeLive(live, { idle: true, releaseMcp: true, retainOnUnloadFailure: false }).catch(() => {})
            if (!(await reopenOrAbort(queuedItems, { onReplaceLive }))) {
              yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'the turn was stopped' } } }
              return
            }
            break
          }
          // Input queued while this turn ran goes out as the next prompt
          // inside the same drain (ACP takes one prompt at a time). Re-verify
          // bound/effective route eligibility and gates before dispatching or
          // advancing the delivered cursor.
          const next = live.queue[0]
          if (next !== undefined) {
            for (;;) {
              try {
                live.beforeSend?.()
                break
              } catch (gateErr) {
                if (gateErr?.[PRE_SEND_GATE_RETRY] !== true || options.signal?.aborted) throw gateErr
                const gateRoutes = Array.isArray(gateErr[PRE_SEND_GATE_ROUTES]) && gateErr[PRE_SEND_GATE_ROUTES].length > 0
                  ? gateErr[PRE_SEND_GATE_ROUTES]
                  : [live.route]
                await this.waitAnyGate(gateRoutes, options.signal)
                options.signal?.throwIfAborted()
                if (live.dead) {
                  throw toLlmError(live.closeFailure?.error ?? new LlmError(`${live.spec.name} session closed before its prompt was sent`, 'LOCAL_AGENT_EXIT'), live)
                }
              }
            }
            live.queue.shift()
            const nextPromptHash = next.delivery?.promptHash ?? next.promptHash
            await this.sendInput(live, next.blocks, options.signal, options.reasoningEffort, undefined, next.flushedContext, {
              fromDrain: true,
              delivery: next.delivery,
              onDispatch: next.delivery === undefined && nextPromptHash !== undefined
                ? () => {
                    if (live.dead || live.secretsStale) return
                    live.promptHash = nextPromptHash
                    this.deps.saveRecord(live.sessionId, this.recordOf(live))
                  }
                : undefined,
            })
            if (next.delivery !== undefined && live.sendBlocked !== true) {
              const prevPromptHash = live.promptHash
              live.promptHash = nextPromptHash ?? live.promptHash
              this.markHanded(live, next.delivery.id, live.promptHash, prevPromptHash)
            }
            break
          }
          live.scheduleIdle?.()
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        case 'error': {
          const isPreSendRetry = event.error?.[PRE_SEND_GATE_RETRY] === true || event.error?.[PRE_SEND_REROUTE] === true
          if (!isPreSendRetry) live.state = 'idle'
          live.autoRefused = []
          live.textAfterAutoRefusal = false
          live.readOnlyContinued = false
          const llmError = toLlmError(event.error, live)
          if (event.error?.cancelRecovery === true) llmError.cancelRecovery = true
          if (event.error?.[PRE_SEND_GATE_RETRY] === true) {
            llmError[PRE_SEND_GATE_RETRY] = true
            llmError[PRE_SEND_GATE_ROUTES] = event.error[PRE_SEND_GATE_ROUTES]
          }
          if (event.error?.[PRE_SEND_REROUTE] === true) {
            llmError[PRE_SEND_REROUTE] = true
            if (typeof event.error[PRE_SEND_EXCLUDE] === 'string') llmError[PRE_SEND_EXCLUDE] = event.error[PRE_SEND_EXCLUDE]
            if (event.error[PRE_SEND_CLOSE_LIVE] === true) llmError[PRE_SEND_CLOSE_LIVE] = true
          }
          if (llmError.code === 'LOCAL_AGENT_QUOTA' && llmError[QUOTA_REPORTED] !== true) {
            llmError[QUOTA_REPORTED] = true
            this.deps.onQuotaExhausted?.(live.route, { error: llmError })
          }
          const staleAttempt = live.staleRecovery?.attempt ?? (live.pendingAttempt?.fromDrain === true ? live.pendingAttempt : undefined)
          const stashedStaleQueue = live.staleRecovery?.queue
          live.staleRecovery = undefined
          live.pendingAttempt = undefined
          if (
            llmError.secretsStaleRetry === true
            && !hasWireAttempt(live)
            && staleAttempt !== undefined
            && (live.closeFailure === undefined || live.closeFailure.error?.secretsStaleRetry === true)
            && !options.signal?.aborted
            && !this.closingRoutes.has(live.route)
            && staleReopenRetries < 2
          ) {
            staleReopenRetries += 1
            live.flushedContext = undefined
            this.rollbackUnread(live, live.sessionId)
            this.stashCarriedState(live)
            const queuedItems = [
              {
                blocks: staleAttempt.blocks,
                ...(staleAttempt.flushedContext !== undefined && staleAttempt.flushedContext.length > 0 ? { flushedContext: staleAttempt.flushedContext } : {}),
                ...(staleAttempt.delivery !== undefined ? { delivery: staleAttempt.delivery } : {}),
              },
              ...(stashedStaleQueue ?? []),
              ...live.queue.splice(0),
            ]
            await (live._closeLivePromise ?? this.closeLive(live, { idle: true, releaseMcp: true, retainOnUnloadFailure: false })).catch(() => {})
            if (!(await reopenOrAbort(queuedItems, { onReplaceLive, preserveReadOnlyRetry: staleAttempt.preserveReadOnlyRetry === true }))) {
              yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'the turn was stopped' } } }
              return
            }
            break
          }
          if (stashedStaleQueue !== undefined && stashedStaleQueue.length > 0) {
            live.queue.unshift(...stashedStaleQueue)
          }
          if (live.secretsStale) {
            this.stashQueuedContext(live.sessionId, [...(staleAttempt !== undefined ? [staleAttempt] : []), ...(stashedStaleQueue ?? [])], live)
            this.rollbackUnread(live, live.sessionId)
            this.stashCarriedState(live)
            if (live.pending.size > 0) {
              this.stopTurn(live, 'secret access changed for this conversation')
            }
            await (live._closeLivePromise ?? this.closeLive(live, { idle: true, releaseMcp: true, retainOnUnloadFailure: false })).catch(() => {})
          } else {
            live.scheduleIdle?.()
          }
          throw llmError
        }
        default: break
      }
    }
    } finally {
      report({ type: 'idle' })
      options.signal?.removeEventListener('abort', onAbort)
    }
  }

  // ---------------------------------------------------------------------------
  // Requests DS Bot makes of a CLI for itself. None of them reaches the conversation.

  // The CLI's own compaction of a Session's CLI session: 'done', or 'unsupported'
  // when the CLI offers no way to ask for one (it then condenses only on its own).
  async compact(sessionId, signal) {
    return this.maintain(sessionId, signal, async (live, effectiveSignal) => {
      effectiveSignal?.throwIfAborted()
      if (this.hasStaleSecrets(live)) {
        live.secretsStale = true
        throw Object.assign(
          new LlmError('secret access changed before prompt dispatch', 'LOCAL_AGENT_EXIT'),
          { secretsStaleRetry: true },
        )
      }
      live.state = 'running'
      live.dispatched = false
      live.turnConfirmed = false
      live.startPromptSeq = live.engineSession?.promptSeq ?? 0
      // Devin says "Context compacted" after the compaction ends, when no prompt runs.
      live.mute = true
      const beforeSend = typeof live.beforeSend === 'function' ? live.beforeSend : undefined
      const preDispatch = new AbortController()
      live.preDispatchAbort = preDispatch
      const compactSignal = effectiveSignal === undefined
        ? preDispatch.signal
        : AbortSignal.any([effectiveSignal, preDispatch.signal])
      const beforeDispatch = (commit = false) => {
        if (this.disposed) {
          throw new LlmError('the local agents adapter is disposed', 'NO_ADAPTER')
        }
        if (this.closingRoutes.has(live.route)) {
          throw live.closeFailure?.error ?? new LlmError(`${live.spec.name} stopped: the local agent configuration changed.`, 'LOCAL_AGENT_EXIT')
        }
        if (this.specOf(live.route) === undefined) {
          throw live.closeFailure?.error ?? new LlmError(`${live.spec.name} is no longer configured.`, 'LOCAL_AGENT_MISSING')
        }
        if (live.dead) {
          throw live.closeFailure?.error ?? new LlmError(`${live.spec.name} session closed before its prompt was sent`, 'LOCAL_AGENT_EXIT')
        }
        if (this.hasStaleSecrets(live)) {
          live.secretsStale = true
          throw Object.assign(
            new LlmError('secret access changed before prompt dispatch', 'LOCAL_AGENT_EXIT'),
            { secretsStaleRetry: true },
          )
        }
        if (commit && live.preDispatchAbort === preDispatch) {
          live.preDispatchAbort = undefined
        }
      }
      const onDispatch = () => {
        if (live.preDispatchAbort === preDispatch) live.preDispatchAbort = undefined
        live.dispatched = true
      }
      try {
        const sent = live.engine.compact?.(live.engineSession, {
          signal: compactSignal,
          beforeSend,
          beforeDispatch,
          onDispatch,
        }) === true
        if (!sent) {
          if (live.preDispatchAbort === preDispatch) live.preDispatchAbort = undefined
          live.state = 'idle'
          return 'unsupported'
        }
        live.scheduleIdle()
        this.meter(live, await this.collect(live, () => this.take(live), effectiveSignal, { compaction: true }))
        return 'done'
      } finally {
        if (live.preDispatchAbort === preDispatch) live.preDispatchAbort = undefined
      }
    })
  }

  // One prompt in a Session's own CLI session, which has the whole conversation in
  // context, answered with text and no tools: the handoff note.
  async note(sessionId, text, signal, { interruptSuspended = false } = {}) {
    let promptDispatched = false
    try {
      const live = interruptSuspended ? this.live.get(String(sessionId)) : undefined
      if (live?.spec.kind === 'codex' && live.state === 'suspended') {
        signal?.throwIfAborted()
        // The host rejected the step that would have answered the bridged call.
        // Interrupt that turn and wait for its completion before sending the note.
        const stopped = this.stopTurn(live, 'the conversation is moving to a new folder')
        if (stopped !== undefined) {
          const timeout = AbortSignal.timeout(HANDOFF_INTERRUPT_MS)
          await awaitPromiseOrAbort(Promise.resolve(stopped), signal ? AbortSignal.any([signal, timeout]) : timeout)
        }
      }
      return await this.maintain(sessionId, signal, async (live, effectiveSignal) => {
        effectiveSignal?.throwIfAborted()
        await this.sendInput(live, text, effectiveSignal, undefined, undefined, undefined, {
          onDispatch: () => { promptDispatched = true },
        })
        effectiveSignal?.throwIfAborted()
        return this.meter(live, await this.collect(live, () => this.take(live), effectiveSignal)).text
      })
    } catch (error) {
      if (error && typeof error === 'object') error.reachedCli = promptDispatched
      throw error
    }
  }

  // Runs `work` on a Session's CLI session while no turn uses it. A CLI session the
  // Session has no process for is opened for it and let go of after, so the next turn
  // opens it again with its own tools and instructions.
  async maintain(sessionId, signal, work, { retryCliFlags = 2 } = {}) {
    const key = String(sessionId)
    let queue = this.maintainingSessions.get(key)
    if (queue === undefined) this.maintainingSessions.set(key, queue = [])
    const predecessors = [...queue]
    const controller = new AbortController()
    const effectiveSignal = signal === undefined
      ? controller.signal
      : AbortSignal.any([controller.signal, signal])
    const entry = {
      promise: undefined,
      route: this.live.get(key)?.route ?? this.deps.record(key)?.route,
      isolated: false,
      controller,
      cancelError: undefined,
      cancel(error) {
        if (this.cancelError === undefined) this.cancelError = error
        if (!this.controller.signal.aborted) this.controller.abort(this.cancelError)
      },
    }
    const throwIfCancelled = () => {
      if (this.disposed) throw new LlmError('the local agents adapter is disposed', 'NO_ADAPTER')
      if (entry.cancelError !== undefined) throw entry.cancelError
      effectiveSignal.throwIfAborted()
    }
    queue.push(entry)
    const run = (async () => {
      if (predecessors.length > 0) {
        await awaitAllSettledOrAbort(predecessors.map(item => item.promise), effectiveSignal)
        throwIfCancelled()
      }

      for (let retriesLeft = retryCliFlags; ; retriesLeft -= 1) {
        for (;;) {
          await this.waitForSessionBarriers(key, effectiveSignal, { skipMaintainBarrier: true })
          throwIfCancelled()
          const currentRoute = this.live.get(key)?.route ?? this.deps.record(key)?.route
          if (currentRoute !== undefined) entry.route = currentRoute
          const closingRoute = currentRoute === undefined ? undefined : this.closingRoutes.get(currentRoute)
          if (closingRoute !== undefined) {
            await awaitAllSettledOrAbort([closingRoute], effectiveSignal)
            throwIfCancelled()
            continue
          }
          if (!this.hasSessionBarriers(key, { skipMaintainBarrier: true })) break
        }
        throwIfCancelled()

        let live = this.live.get(key)
        let latestRecord = this.deps.record(key)
        let effectiveCliSessionId = nonEmptyString(live?.cliSessionId)
          ? live.cliSessionId
          : nonEmptyString(latestRecord?.cliSessionId)
            ? latestRecord.cliSessionId
            : undefined
        if (live === undefined && effectiveCliSessionId === undefined) {
          throw new LlmError('this conversation has no session of its local agent yet', 'LOCAL_AGENT_ERROR')
        }
        if (live !== undefined && (live.state !== 'idle' || live.pending.size > 0 || live.activeStreams > 0)) {
          throw new LlmError('the local agent is in the middle of a turn', 'LOCAL_AGENT_BUSY')
        }
        let coldSharedAcpPrepared = false
        if (live === undefined) {
          const coldRoute = latestRecord?.route
          const coldSpec = coldRoute === undefined ? undefined : this.specOf(coldRoute)
          if (coldSpec?.kind === 'acp' && !coldSpec.sessionPerProcess && supportsSecretEnv(coldSpec)) {
            if (this.deps.prepareSecretEnvForSession !== undefined) {
              await this.deps.prepareSecretEnvForSession(key, effectiveSignal)
              throwIfCancelled()
              if (this.hasSessionBarriers(key, { skipMaintainBarrier: true }) || this.closingRoutes.has(coldRoute)) {
                retriesLeft += 1
                continue
              }
            }
            live = this.live.get(key)
            latestRecord = this.deps.record(key)
            effectiveCliSessionId = nonEmptyString(live?.cliSessionId)
              ? live.cliSessionId
              : nonEmptyString(latestRecord?.cliSessionId)
                ? latestRecord.cliSessionId
                : undefined
            if (live === undefined && effectiveCliSessionId === undefined) {
              throw new LlmError('this conversation has no session of its local agent yet', 'LOCAL_AGENT_ERROR')
            }
            if (live !== undefined && (live.state !== 'idle' || live.pending.size > 0 || live.activeStreams > 0)) {
              throw new LlmError('the local agent is in the middle of a turn', 'LOCAL_AGENT_BUSY')
            }
            const nextRoute = live?.route ?? latestRecord?.route
            const nextSpec = nextRoute === undefined ? undefined : this.specOf(nextRoute)
            if (live === undefined && nextSpec?.kind === 'acp' && !nextSpec.sessionPerProcess && supportsSecretEnv(nextSpec) && hasSecretEnv(this.deps.secretEnvForSession?.(key))) {
              coldSharedAcpPrepared = true
              live = await this.liveFor({ sessionId: key, provider: nextRoute, model: latestRecord?.model, signal: effectiveSignal }, undefined, { skipMaintainBarrier: true })
              throwIfCancelled()
              if (live.state !== 'idle' || live.pending.size > 0 || live.activeStreams > 0) {
                throw new LlmError('the local agent is in the middle of a turn', 'LOCAL_AGENT_BUSY')
              }
            }
          }
        }
        if (!coldSharedAcpPrepared && live !== undefined && supportsSecretEnv(live.spec) && live.state === 'idle' && live.pending.size === 0) {
          const maintainPreset = live.spec.kind === 'codex' ? undefined : live.preset
          live = await this.liveFor({ sessionId: key, provider: live.route, model: live.model, signal: effectiveSignal }, maintainPreset, { skipMaintainBarrier: true })
          throwIfCancelled()
        }

        const route = live?.route ?? latestRecord?.route
        entry.route = route
        entry.boundRoute = this.deps.boundRouteFor?.(key)
        const verifyMaintainRouteSync = ({ skipAffinity = false } = {}) => {
          if (route === undefined) {
            throw new LlmError('this conversation has no session of its local agent yet', 'LOCAL_AGENT_ERROR')
          }
          const boundRoute = this.deps.boundRouteFor?.(key)
          entry.boundRoute = boundRoute
          if (boundRoute === null) {
            throw new LlmError('this Bot no longer uses a local agent', 'LOCAL_AGENT_MISSING')
          }
          const specNow = this.specOf(route)
          if (boundRoute !== undefined && boundRoute !== route) {
            const boundSpec = this.specOf(boundRoute)
            if (boundSpec === undefined || boundSpec.enabled === false) {
              throw new LlmError(
                boundSpec === undefined
                  ? `Unknown local agent ${boundRoute}`
                  : `${boundSpec.name} is disabled. Enable it in Settings → Local agents or choose another account.`,
                'LOCAL_AGENT_MISSING',
              )
            }
            if (this.isRouteParked(boundRoute)) throw this.parkedRouteError(boundRoute)
            if (specNow === undefined || specNow.enabled === false) {
              throw new LlmError(
                specNow === undefined
                  ? `Unknown local agent ${route}`
                  : `${specNow.name} is disabled. Enable it in Settings → Local agents or choose another account.`,
                'LOCAL_AGENT_MISSING',
              )
            }
            if (this.isRouteParked(route)) throw this.parkedRouteError(route)
            const sourceBase = specNow.baseRoute ?? route
            const boundBase = boundSpec.baseRoute ?? boundRoute
            if (sourceBase !== boundBase) {
              throw new LlmError('the Bot switched to a different local agent engine', 'LOCAL_AGENT_EXIT')
            }
            if (boundSpec.autoFailover === false || specNow.autoFailover === false) {
              throw new LlmError(`${specNow.name} is unavailable for failover`, 'LOCAL_AGENT_EXIT')
            }
            if (!skipAffinity && !this.isValidFailoverRouteForBound(key, route, boundRoute)) {
              throw new LlmError('the Bot switched to a different local agent account', 'LOCAL_AGENT_EXIT')
            }
            return { specNow, boundRoute }
          }
          if (specNow === undefined || specNow.enabled === false) {
            throw new LlmError(
              specNow === undefined
                ? `Unknown local agent ${route}`
                : `${specNow.name} is disabled. Enable it in Settings → Local agents or choose another account.`,
              'LOCAL_AGENT_MISSING',
            )
          }
          if (this.isRouteParked(route)) throw this.parkedRouteError(route)
          return { specNow, boundRoute }
        }
        const assertMaintainCanDispatchSync = () => {
          throwIfCancelled()
          const { specNow, boundRoute } = verifyMaintainRouteSync()
          if (this.hasRouteGate(route)) {
            throw new LlmError(`${specNow.name} is temporarily gated for an account update`, 'LOCAL_AGENT_EXIT')
          }
          if (boundRoute !== undefined && boundRoute !== route && this.hasRouteGate(boundRoute)) {
            throw new LlmError(`${specNow.name} is unavailable while its bound account updates`, 'LOCAL_AGENT_EXIT')
          }
          return specNow
        }
        const refreshSessionTarget = () => {
          const liveNow = this.live.get(key)
          if (live !== undefined && (live.dead || liveNow !== live)) live = liveNow
          latestRecord = this.deps.record(key)
          const freshCliId = nonEmptyString(live?.cliSessionId)
            ? live.cliSessionId
            : nonEmptyString(latestRecord?.cliSessionId)
              ? latestRecord.cliSessionId
              : undefined
          if (latestRecord !== undefined && latestRecord.route !== undefined && latestRecord.route !== route) {
            throw new LlmError('the local agent session changed during maintenance', 'LOCAL_AGENT_EXIT')
          }
          if (live !== undefined && live.route !== route) {
            throw new LlmError('the local agent session changed during maintenance', 'LOCAL_AGENT_EXIT')
          }
          if (live === undefined && (latestRecord === undefined || latestRecord.route !== route || !nonEmptyString(latestRecord.cliSessionId))) {
            throw new LlmError('this conversation has no session of its local agent yet', 'LOCAL_AGENT_ERROR')
          }
          if (live === undefined && freshCliId === undefined) {
            throw new LlmError('this conversation has no session of its local agent yet', 'LOCAL_AGENT_ERROR')
          }
          effectiveCliSessionId = freshCliId
        }
        const waitMaintainRouteReady = async () => {
          for (;;) {
            throwIfCancelled()
            const { specNow, boundRoute } = verifyMaintainRouteSync({ skipAffinity: true })
            const gates = []
            if (this.hasRouteGate(route)) gates.push(route)
            if (boundRoute !== undefined && boundRoute !== route && this.hasRouteGate(boundRoute)) gates.push(boundRoute)
            if (gates.length > 0) {
              await this.waitAnyGate(gates, effectiveSignal)
              continue
            }
            verifyMaintainRouteSync()
            refreshSessionTarget()
            return specNow
          }
        }
        let spec = await waitMaintainRouteReady()
        const isSharedAcp = live !== undefined ? usesSharedAcpPeer(live) : (spec?.kind === 'acp' && !spec.sessionPerProcess)
        const isCold = live === undefined || live.engineSession === undefined || live.engineSession.dead === true
        if (isCold && effectiveCliSessionId === undefined) {
          throw new LlmError('this conversation has no session of its local agent yet', 'LOCAL_AGENT_ERROR')
        }

        const buildMaintenanceRecord = (targetCwd) => (live !== undefined
          ? {
              ...latestRecord,
              ...this.recordOf(live),
              cliSessionId: effectiveCliSessionId,
              ...(targetCwd === undefined ? {} : { cwd: targetCwd }),
              model: live.model ?? latestRecord?.model,
            }
          : {
              ...latestRecord,
              cliSessionId: effectiveCliSessionId,
              ...(targetCwd === undefined ? {} : { cwd: targetCwd }),
            })

        let expectedPeer
        let expectedRetainedEntry
        let targetCwd
        let sharedEngine
        let maintenanceRecord
        if (isSharedAcp && isCold) {
          targetCwd = await this.openCwdFor(live ?? { cwd: latestRecord?.cwd }, key, effectiveSignal)
          spec = await waitMaintainRouteReady()
          maintenanceRecord = buildMaintenanceRecord(targetCwd)
          sharedEngine = this.engine(route)
          const pinned = sharedEngine.retainedMcpEntry?.(key, { cwd: targetCwd, cliSessionId: effectiveCliSessionId })
          expectedPeer = pinned?.peer
          expectedRetainedEntry = pinned?.entry
          if (expectedPeer === undefined) {
            if (live !== undefined && (live.engineSession === undefined || live.engineSession.dead === true)) {
              await this.closeLive(live, { idle: true }).catch(() => {})
            }
            spec = await waitMaintainRouteReady()
            maintenanceRecord = buildMaintenanceRecord(targetCwd)
            throwIfCancelled()
            try {
              return await this.maintainIsolatedAcp(key, {
                route,
                spec,
                model: maintenanceRecord.model,
                cwd: targetCwd,
                record: maintenanceRecord,
                sharedEngine,
                signal: effectiveSignal,
                work,
                entry,
                verifyBeforeWork: assertMaintainCanDispatchSync,
              })
            } catch (isoError) {
              throwIfCancelled()
              if (isoError?.secretsStaleRetry === true && entry.cancelError === undefined && !this.disposed && !effectiveSignal.aborted && retriesLeft > 0) {
                entry.isolated = false
                continue
              }
              throw isoError
            }
          }
        }

        let opened = false
        if (live === undefined || live.engineSession === undefined || live.engineSession.dead === true) {
          live ??= await this.liveFor({ sessionId: key, provider: route, model: latestRecord?.model, signal: effectiveSignal }, undefined, { skipMaintainBarrier: true })
          throwIfCancelled()
          refreshSessionTarget()
          if (!nonEmptyString(live.cliSessionId) && effectiveCliSessionId !== undefined) {
            live.cliSessionId = effectiveCliSessionId
          }
          opened = true
          try {
            await this.openFor(live, key, { expectedPeer, expectedRetainedEntry, signal: effectiveSignal })
          } catch (error) {
            await this.closeLive(live, {
              idle: true,
              ...(entry.cancelError !== undefined ? { releaseMcp: true } : {}),
              ...(this.disposed ? { forceCloseMcp: true } : {}),
            }).catch(() => {})
            throwIfCancelled()
            if (error?.secretsStaleRetry === true && entry.cancelError === undefined && !this.disposed && !effectiveSignal.aborted && retriesLeft > 0) {
              continue
            }
            if (error?.secretsStaleRetry !== true
              && (expectedPeer !== undefined || expectedRetainedEntry !== undefined)
              && (error?.code === 'LOCAL_AGENT_PEER_MISMATCH' || error?.code === 'LOCAL_AGENT_EXIT' || expectedPeer?.closeError !== undefined)) {
              spec = await waitMaintainRouteReady()
              maintenanceRecord = buildMaintenanceRecord(targetCwd)
              try {
                return await this.maintainIsolatedAcp(key, {
                  route,
                  spec,
                  model: maintenanceRecord.model,
                  cwd: targetCwd,
                  record: maintenanceRecord,
                  sharedEngine,
                  signal: effectiveSignal,
                  work,
                  entry,
                  verifyBeforeWork: assertMaintainCanDispatchSync,
                })
              } catch (isoError) {
                throwIfCancelled()
                if (isoError?.secretsStaleRetry === true && entry.cancelError === undefined && !this.disposed && !effectiveSignal.aborted && retriesLeft > 0) {
                  entry.isolated = false
                  continue
                }
                throw isoError
              }
            }
            throw error
          }
        }
        if (live.state !== 'idle' || live.pending.size > 0 || live.activeStreams > 0) {
          if (opened) {
            await this.closeLive(live, {
              idle: true,
              ...(entry.cancelError !== undefined ? { releaseMcp: true } : {}),
              ...(this.disposed ? { forceCloseMcp: true } : {}),
            }).catch(() => {})
          }
          throwIfCancelled()
          throw new LlmError('the local agent is in the middle of a turn', 'LOCAL_AGENT_BUSY')
        }
        // What a finished turn left behind is not this request's answer.
        live.events.length = 0
        let retry = false
        const prevBeforeSend = live.beforeSend
        const expectedMaintainCliId = effectiveCliSessionId
        const assertMaintainDispatch = () => {
          assertMaintainCanDispatchSync()
          if (expectedMaintainCliId !== undefined) {
            const recNow = this.deps.record(key)
            if (recNow === undefined || recNow.route !== route || recNow.cliSessionId !== expectedMaintainCliId) {
              throw new LlmError('the local agent session changed after state reload', 'LOCAL_AGENT_EXIT')
            }
          }
        }
        try {
          assertMaintainDispatch()
          live.beforeSend = assertMaintainDispatch
          const result = await work(live, effectiveSignal)
          throwIfCancelled()
          return result
        } catch (error) {
          if (entry.cancelError === undefined && !this.disposed && !effectiveSignal.aborted && retriesLeft > 0
            && (live.engineSession?.cliFlagUnsupported === true || error?.secretsStaleRetry === true)) {
            retry = true
          } else {
            throwIfCancelled()
            throw error
          }
        } finally {
          live.beforeSend = prevBeforeSend
          if (live.state !== 'idle') await this.stopTurn(live, 'the request was stopped')
          live.events.length = 0
          live.mute = true
          if (opened || retry || live.secretsStale) {
            await this.closeLive(live, {
              idle: true,
              ...(entry.cancelError !== undefined || live.secretsStale ? { releaseMcp: true } : {}),
              ...(live.secretsStale ? { retainOnUnloadFailure: false } : {}),
              ...(this.disposed ? { forceCloseMcp: true } : {}),
            })
          }
        }
      }
    })()
    entry.promise = run
    try {
      return await run
    } finally {
      const idx = queue.indexOf(entry)
      if (idx !== -1) queue.splice(idx, 1)
      if (queue.length === 0 && this.maintainingSessions.get(key) === queue) {
        this.maintainingSessions.delete(key)
      }
    }
  }

  // Runs a cold maintenance request (note/compact) for a shared-process ACP
  // session in a short-lived isolated worker closed in `finally`, so it never
  // loads `mcpServers: []` into a warm shared peer whose unload may be unsupported
  // or fail.
  async maintainIsolatedAcp(sessionId, { route, spec, model, cwd, record, sharedEngine, signal, work, entry, verifyBeforeWork }) {
    if (this.disposed) throw new LlmError('the local agents adapter is disposed', 'NO_ADAPTER')
    if (entry.cancelError !== undefined) throw entry.cancelError
    signal?.throwIfAborted()
    const isolatedWorker = sharedEngine.spawnIsolatedWorker(cwd)
    const controller = new AbortController()
    const expectedCliSessionId = record?.cliSessionId
    const request = {
      controller,
      done: Promise.withResolvers(),
      engine: isolatedWorker,
      route,
      spec,
      sessionId: String(sessionId),
      expectedCliSessionId,
      isolated: true,
    }
    this.sideRequests.add(request)
    entry.isolated = true
    if (entry.cancelError !== undefined) controller.abort(entry.cancelError)
    const signals = [controller.signal, entry.controller.signal]
    if (signal !== undefined && signal !== entry.controller.signal) signals.push(signal)
    const effectiveSignal = AbortSignal.any(signals)
    const effectivePreset = this.deps.presetFor?.(sessionId)
    const live = this.createLive({
      sessionId,
      route,
      spec,
      engine: isolatedWorker,
      secrets: {},
      record,
      effectivePreset,
      model,
    })
    live.cwd = cwd
    const assertIsolatedDispatch = () => {
      verifyBeforeWork?.()
      if (expectedCliSessionId !== undefined) {
        const recNow = this.deps.record(sessionId)
        if (recNow === undefined || recNow.route !== route || recNow.cliSessionId !== expectedCliSessionId) {
          throw new LlmError('the local agent session changed after state reload', 'LOCAL_AGENT_EXIT')
        }
      }
    }
    const onAbort = () => {
      if (!live.dead) {
        live.dead = true
        live.closeFailure = { type: 'error', error: toLlmError(effectiveSignal.reason ?? new Error('aborted'), live) }
        this.stopTurn(live, effectiveSignal.reason?.message ?? 'the request was stopped')
        for (const waiter of live.waiters.splice(0)) waiter(live.closeFailure)
      }
    }
    effectiveSignal.addEventListener('abort', onAbort, { once: true })
    try {
      effectiveSignal.throwIfAborted()
      await this.openFor(live, sessionId, { signal: effectiveSignal })
      effectiveSignal.throwIfAborted()
      assertIsolatedDispatch()
      live.beforeSend = assertIsolatedDispatch
      live.events.length = 0
      const result = await work(live, effectiveSignal)
      if (this.disposed) throw new LlmError('the local agents adapter is disposed', 'NO_ADAPTER')
      if (entry.cancelError !== undefined) throw entry.cancelError
      effectiveSignal.throwIfAborted()
      return result
    } finally {
      effectiveSignal.removeEventListener('abort', onAbort)
      this.flushContext(live)
      live.dead = true
      const clearClockTimeout = this.deps.clearTimeout ?? clearTimeout
      clearClockTimeout(live.idle)
      if (live.state !== 'idle') await Promise.resolve(this.stopTurn(live, 'the request was stopped')).catch(() => {})
      live.events.length = 0
      live.mute = true
      for (const waiter of live.waiters.splice(0)) waiter(live.closeFailure ?? { type: 'done', reason: 'stop' })
      const engineSession = live.engineSession
      live.engineSession = undefined
      try {
        if (engineSession !== undefined) {
          await isolatedWorker.closeSession(engineSession).catch(() => {})
        }
      } finally {
        isolatedWorker.forget(sessionId, { expectedSession: engineSession })
        await isolatedWorker.close().catch(() => {})
        this.sideRequests.delete(request)
        request.done.resolve()
      }
    }
  }

  startEventPump(live) {
    // The session's events feed this Session's queue: a call from any engine
    // kind reaches drain() through live.next().
    const session = live.engineSession
    const token = live.pumpToken = {}
    void (async () => {
      while (live.pumpToken === token && !live.dead) {
        const event = await session.next()
        if (live.pumpToken === token && !live.dead) live.push(event)
      }
    })()
    return session
  }

  buildSessionOpenOptions(live, opts) {
    const {
      cwd, extraDirs, mcp, resumeId, forkSession, resumeOnly = false,
      model, codexInstructions, claudeSystem, expectedPeer, expectedRetainedEntry,
    } = opts
    const defaultEffort = Object.hasOwn(opts, 'defaultEffort') ? opts.defaultEffort : live.defaultEffort
    return permissionArgs => ({
      cwd, extraDirs, mcp, resumeId, resumeOnly,
      ...(forkSession === undefined ? {} : { forkSession }),
      ...(expectedPeer === undefined ? {} : { expectedPeer }),
      ...(expectedRetainedEntry === undefined ? {} : { expectedRetainedEntry }),
      ...permissionArgs,
      model, defaultEffort, effort: live.effort,
      // Codex carries the team instructions as developer config on a new
      // thread (including when thread/resume falls back to thread/start, where
      // the callback refreshes memory before thread/start sends startup config;
      // thread/resume itself ignores `instructions`); Claude gets them
      // appended at spawn; ACP reads them in the first prompt.
      ...(codexInstructions !== undefined || claudeSystem !== undefined ? {
        instructions: live.spec.kind === 'codex' ? codexInstructions : undefined,
        system: live.spec.kind === 'claude' ? claudeSystem : undefined,
      } : {}),
    })
  }

  // Prepares cwd, loopback MCP, extraDirs, and scoped system instructions, then
  // opens `live.engineSession` when not already active. Shared by `stream()` and
  // `reopenStaleLive()` so both paths assemble identical open/resume/MCP state.
  async openLiveSession(live, sessionId, options, opts) {
    live.openingCount = (live.openingCount ?? 0) + 1
    try {
      return await this._openLiveSession(live, sessionId, options, opts)
    } finally {
      live.openingCount = Math.max(0, (live.openingCount ?? 0) - 1)
    }
  }

  async _openLiveSession(live, sessionId, options, { allowFork = false, beforeOpen, refreshMemoryBeforeOpen = false, signal, resumeDroppedLog = 'local-agents: %s did not resume session %s for %s (opened %s); replaying conversation history' } = {}) {
    const messages = options.messages ?? []
    const rawSystem = messages.filter(message => message.role === 'system').map(message => textOf(message.content)).join('\n').trim()
    const checkPreOpen = (opts) => {
      if (typeof beforeOpen !== 'function') return
      const verdict = beforeOpen(opts)
      if (verdict !== undefined && verdict.action !== 'ok') {
        throw Object.assign(new Error('local agent pre-open check failed'), {
          code: 'LOCAL_AGENT_PREOPEN',
          verdict,
        })
      }
    }
    const cwd = live.engineSession === undefined
      ? await this.openCwdFor(live, sessionId, signal)
      : live.cwd ?? await this.openCwdFor(live, sessionId, signal)
    live.cwd = cwd
    signal?.throwIfAborted()
    checkPreOpen()
    const hadMcpBefore = live.mcp !== undefined || live.mcpInitPromise !== undefined
    let mcp
    try {
      mcp = await this.ensureMcp(live, () => this.deps.toolsFor(options, sessionId), cwd, options.signal)
    } catch (mcpError) {
      if (options.signal?.aborted) throw mcpError
      if (mcpError?.[MCP_ROUTE_CLOSED] === true) checkPreOpen()
      throw mcpError
    }
    const abortSignal = signal?.aborted ? signal : (options.signal?.aborted ? options.signal : undefined)
    if (abortSignal !== undefined) {
      if (!live.dead && live.engineSession === undefined && live.openPromise === undefined && (live.openAttempts?.size ?? 0) === 0) live.scheduleIdle?.()
      abortSignal.throwIfAborted()
    }
    checkPreOpen()
    if (mcp !== undefined && !hadMcpBefore && live.claimedMcpMeta === undefined && live.mcp === mcp) {
      live.unattachedFreshMcp = mcp
    }
    const releaseFreshMcp = () => {
      if (live.dead || live.openPromise !== undefined || (live.openAttempts?.size ?? 0) > 0) return
      const freshMcp = live.unattachedFreshMcp
      if (freshMcp !== undefined && live.mcp === freshMcp && live.engineSession === undefined && live.pendingAttachMeta === undefined && live.claimedMcpMeta === undefined) {
        live.unattachedFreshMcp = undefined
        live.mcp = undefined
        freshMcp.close()
      }
    }
    if (signal?.aborted) {
      if (!live.dead && live.engineSession === undefined && live.openPromise === undefined && (live.openAttempts?.size ?? 0) === 0) live.scheduleIdle?.()
      signal.throwIfAborted()
    }
    const extraDirs = this.deps.extraDirsFor?.(sessionId) ?? []
    const extraDirsSig = JSON.stringify(extraDirs)
    // Claude Code takes extra workspace roots as `--add-dir` spawn flags, so when a
    // user changes them between turns, recycle an idle process so the next resume
    // picks up the new directories.
    if (live.engineSession !== undefined && live.spec.kind === 'claude' && live.state === 'idle' && live.extraDirsSig !== extraDirsSig) {
      const stale = live.engineSession
      live.engineSession = undefined
      live.pumpToken = undefined
      live.events.length = 0
      await live.engine.closeSession?.(stale).catch(() => {})
      live.engine.forget?.(sessionId)
    }

    if (allowFork && live.engineSession === undefined && live.forkFrom === true && (live.engine.forkSupported === false || this.isForkUnsupported(live.route))) {
      // Another task already discovered this CLI rejects `--fork-session`:
      // convert this staged deferred fork directly to a fresh session with its
      // retained fallbackContext instead of throwing in engine.open().
      live.forkFrom = false
      live.cliSessionId = undefined
      live.handed = undefined
      live.promptHash = undefined
      if (typeof live.forkFallbackContext === 'string' && live.forkFallbackContext !== '') {
        live.applyForkFallback = true
      }
      live.contextDirty = false
      this.deps.saveRecord(sessionId, this.recordOf(live))
    }
    const priorCliId = live.cliSessionId
    const freshCli = priorCliId === undefined
    let freshMemory
    let memoryRefreshed = false
    let appliedMemory = { system: rawSystem, note: '' }
    // The bridge rules join only the instructions an ACP session will read inside
    // its own prompt: every other kind passes the team's words verbatim through
    // its native channel, and the hash below always describes what that channel sent.
    const withScope = text => this.scopeSystem(live, sessionId, text)
    let system = withScope(rawSystem)
    let promptHash = system === '' ? undefined : createHash('sha256').update(system).digest('hex')
    let instructions = system === '' ? undefined : system
    const refreshMemory = () => {
      if (memoryRefreshed) return
      memoryRefreshed = true
      freshMemory = this.deps.freshMemoryView?.(sessionId)
      if (freshMemory === undefined) return
      appliedMemory = applyFreshMemory(rawSystem, freshMemory)
      system = withScope(appliedMemory.system)
      instructions = system === '' ? undefined : system
      promptHash = system === '' ? undefined : createHash('sha256').update(system).digest('hex')
    }
    if (refreshMemoryBeforeOpen) refreshMemory()
    const switchOnResumeLost = this.deps.switchOnResumeLost?.(sessionId) === true
    let resumeDropped = false
    while (live.engineSession === undefined || live.openingSession !== undefined) {
      if (live.openingSession !== undefined) {
        const inflight = live.openingSession
        try {
          await (signal === undefined ? inflight.promise : awaitPromiseOrAbort(inflight.promise, signal))
        } catch (error) {
          signal?.throwIfAborted()
          if (!inflight.callerAborted) throw error
        }
        if (live.dead) {
          throw toLlmError(live.closeFailure?.error ?? new LlmError(`${live.spec.name} session closed while opening.`, 'LOCAL_AGENT_EXIT'), live)
        }
        if (inflight.resumeDropped === true) {
          resumeDropped = true
          refreshMemory()
        }
        continue
      }
      if ((live.openAttempts?.size ?? 0) > 0) {
        const pending = [...live.openAttempts].map(item => item.cleanup ?? item.promise)
        await awaitAllSettledOrAbort(pending, signal)
        signal?.throwIfAborted()
        if (live.dead) {
          throw toLlmError(live.closeFailure?.error ?? new LlmError(`${live.spec.name} session closed while opening.`, 'LOCAL_AGENT_EXIT'), live)
        }
        continue
      }
      const inflight = { promise: undefined, callerAborted: false, resumeDropped: false }
      const isForkOpen = allowFork && live.forkFrom === true && priorCliId !== undefined
      const allowForkFallbackStart = allowFork
        && live.forkedRoute === true
        && priorCliId !== undefined
        && typeof live.forkFallbackContext === 'string'
        && live.forkFallbackContext !== ''
      const opener = (async () => {
        try {
          checkPreOpen()
          await this.openEngineSession(live, sessionId, this.buildSessionOpenOptions(live, {
            cwd, extraDirs, mcp, resumeId: priorCliId, forkSession: isForkOpen,
            resumeOnly: switchOnResumeLost && priorCliId !== undefined && !isForkOpen && !allowForkFallbackStart,
            model: options.model,
            codexInstructions: () => { if (!freshCli) refreshMemory(); return instructions },
            claudeSystem: instructions,
          }), {
            ...(signal === undefined ? {} : { signal }),
            beforeOpen,
            onOpenError: async (error) => {
              if (live.spec.kind === 'codex' || error?.code === 'LOCAL_AGENT_SESSION_LOST') await this.closeLive(live)
              else releaseFreshMcp()
            },
          })
          live.extraDirsSig = extraDirsSig
          if (live.dead || live.engineSession === undefined) {
            throw toLlmError(live.closeFailure?.error ?? new LlmError(`${live.spec.name} session closed while opening.`, 'LOCAL_AGENT_EXIT'), live)
          }
        } catch (error) {
          if (signal?.aborted) inflight.callerAborted = true
          else releaseFreshMcp()
          throw error
        }
        live.claimedMcpMeta = undefined
        live.pendingAttachMeta = undefined
        live.unattachedFreshMcp = undefined
        // A resumed CLI reports its id only with `system/init`: keep the saved one
        // in the meantime, or a resume that fails would erase it. When DS Bot owns
        // the Bot part, a lost CLI session escalates to a formal `runtime-lost` part
        // switch instead of silently replaying inside the same part.
        const reportedId = live.engineSession.acpSessionId ?? live.engineSession.threadId ?? live.engineSession.cliSessionId
        if (!freshCli && !isForkOpen && (live.engineSession.resumed === false || (reportedId !== undefined && reportedId !== priorCliId))) {
          if (switchOnResumeLost && !allowForkFallbackStart) {
            const opened = live.engineSession
            live.engineSession = undefined
            await live.engine.closeSession?.(opened).catch(() => {})
            live.engine.forget?.(sessionId, { expectedSession: opened })
            await this.closeLive(live)
            throw new LlmError('the saved local agent session could not be resumed', 'LOCAL_AGENT_SESSION_LOST')
          }
          resumeDropped = true
          inflight.resumeDropped = true
          if (allowForkFallbackStart) live.applyForkFallback = true
          live.context = live.context?.size === undefined ? undefined : { size: live.context.size }
          live.compactions = 0
          live.promptHash = undefined
          refreshMemory()
          this.deps.onCompaction?.(sessionId, { compactions: 0, kind: live.spec.kind, reason: 'resume-dropped' })
          this.deps.rt?.warn?.(resumeDroppedLog, live.spec.kind, priorCliId, sessionId, reportedId ?? 'new')
        }
        if (reportedId !== undefined) {
          live.cliSessionId = reportedId
          if (isForkOpen) live.forkFrom = false
        }
        if (live.spec.kind === 'acp') {
          if (live.engineSession.defaultEffort !== undefined) live.defaultEffort = live.engineSession.defaultEffort
          live.effort = live.engineSession.effort
        }
        const discovered = live.engine.discoveredModels?.(live.engineSession)
        if (Array.isArray(discovered) && discovered.length > 0) {
          this.recordDiscoveredModels(live.route, discovered, { cwd: live.cwd, liveModel: live.engineSession.liveModel })
        }
        live.started = true
        live.dispatched = false
        const session = this.startEventPump(live)
        if (live.spec.kind === 'claude' && instructions !== undefined) live.promptHash = promptHash
        else if (live.spec.kind === 'codex' && (freshCli || resumeDropped) && instructions !== undefined) live.promptHash = promptHash
        live.contextDirty = false
        this.deps.saveRecord(sessionId, this.recordOf(live, { cwd, model: options.model }))
        // Claude reports its session id with `system/init`, after start() resolved:
        // the record above has no id yet, so persist it when it lands or the next
        // host has nothing to resume and the conversation starts over.
        const pendingId = session.whenSessionId?.()
        if (pendingId !== undefined) {
          void pendingId.then((id) => {
            if (id === undefined || !this.isLiveCurrent(live)) return
            live.turnConfirmed = true
            delete live.handedBefore
            delete live.promptHashBefore
            live.flushedContext = undefined
            live.cliSessionId = id
            live.forkFrom = false
            live.forkedRoute = false
            if (live.dispatched === true || live.applyForkFallback !== true) {
              live.applyForkFallback = false
              live.forkFallbackContext = undefined
            }
            this.persistLiveRecord(live, { cliSessionId: id, cwd, model: options.model })
          })
        }
      })()
      inflight.promise = opener
      live.openingSession = inflight
      try {
        await opener
      } finally {
        if (live.openingSession === inflight) live.openingSession = undefined
      }
      break
    }
    return { freshCli, resumeDropped, system, instructions, promptHash, freshMemory, appliedMemory, switchOnResumeLost }
  }

  // Opens `live.engineSession` with the latest effective permissions and re-checks
  // both `live.dead` and preset/review after `engine.open()` returns so a mid-open
  // downgrade never launches or runs with stale policy.
  async openEngineSession(live, sessionId, buildOpenArgs, { onOpenError, signal, beforeOpen } = {}) {
    const isSharedAcp = usesSharedAcpPeer(live)
    for (let attempt = 0; ; attempt += 1) {
      if (signal?.aborted) {
        if (!live.dead && live.engineSession === undefined && live.openPromise === undefined) live.scheduleIdle?.()
        signal.throwIfAborted()
      }
      if (typeof beforeOpen === 'function') {
        const verdict = beforeOpen()
        if (verdict !== undefined && verdict.action !== 'ok') {
          throw Object.assign(new Error('local agent pre-open check failed'), {
            code: 'LOCAL_AGENT_PREOPEN',
            verdict,
          })
        }
      }
      if (live.dead || this.closingRoutes.has(live.route)) {
        throw toLlmError(live.closeFailure?.error ?? new LlmError(`${live.spec.name} session closed before opening.`, 'LOCAL_AGENT_EXIT'), live)
      }
      if (live.secretsStale || this.hasStaleSecrets(live)) {
        live.secretsStale = true
        throw Object.assign(
          new LlmError('secret access changed before opening session', 'LOCAL_AGENT_EXIT'),
          { secretsStaleRetry: true },
        )
      }
      // Re-read effective permissions right before opening so a downgrade
      // during recycle, ensureMcp, or cwdFor never launches with stale policy.
      const effectivePreset = this.deps.presetFor(sessionId)
      const effectiveReview = this.deps.reviewFor?.(sessionId) === true
      live.preset = effectivePreset
      const openArgs = buildOpenArgs({
        mode: cliMode(live.spec.kind, effectivePreset),
        preset: effectivePreset,
        requiredPreset: () => this.deps.requiredPresetFor?.(sessionId),
        review: effectiveReview,
      })
      if (supportsSecretEnv(live.spec) && live.spec.kind !== 'codex' && hasSecretEnv(live.secrets)) {
        openArgs.env = live.secrets
      }
      if (isSharedAcp && openArgs.mcp !== undefined) {
        const syncClaimedGeneration = (meta) => {
          if (live.claimedMcpMeta !== undefined
            && meta !== undefined
            && live.claimedMcpMeta.peer === meta.peer
            && live.claimedMcpMeta.worker === meta.worker
            && live.claimedMcpMeta.cliSessionId === meta.cliSessionId
            && meta.generation !== undefined) {
            live.claimedMcpMeta = { ...live.claimedMcpMeta, generation: meta.generation }
          }
        }
        openArgs.onGeneration = syncClaimedGeneration
        openArgs.onAttach = (meta, { unloaded = false } = {}) => {
          if (meta === undefined) {
            if (unloaded) live.claimedMcpMeta = undefined
            live.pendingAttachMeta = live.claimedMcpMeta
            return
          }
          syncClaimedGeneration(meta)
          live.pendingAttachMeta = meta
        }
      }
      if (live.spec.kind === 'acp' && signal !== undefined) {
        openArgs.signal = signal
      }
      const clearClockTimeout = this.deps.clearTimeout ?? clearTimeout
      clearClockTimeout(live.idle)
      live.idle = undefined
      const openAttempt = live.engine.open(sessionId, openArgs)
      live.openPromise = openAttempt
      live.openAttempts ??= new Set()
      const attemptRecord = { promise: openAttempt, cleanup: undefined }
      live.openAttempts.add(attemptRecord)
      const finishAttempt = () => {
        if (live.openPromise === openAttempt) live.openPromise = undefined
        live.openAttempts?.delete(attemptRecord)
      }
      let opened
      try {
        opened = signal === undefined
          ? await openAttempt
          : await awaitPromiseOrAbort(openAttempt, signal)
      } catch (error) {
        if (signal?.aborted) {
          const cleanup = openAttempt.then(async (lateSession) => {
            if (lateSession === undefined || live._closeLiveAwaitsOpen) return
            if (!isSharedAcp || live._releaseMcpOnClose !== false) {
              await live.engine.closeSession?.(lateSession).catch(() => {})
            }
            live.engine.forget?.(sessionId, { expectedSession: lateSession })
            if (live.spec.kind === 'codex' && !this.engineInUse(live.engine)) {
              await live.engine.close?.().catch(() => {})
            }
          }, () => {}).finally(finishAttempt)
          attemptRecord.cleanup = cleanup
          void cleanup
          if (!live.dead && live.engineSession === undefined && (live.openingCount ?? 0) <= 1) live.scheduleIdle?.()
          throw error
        }
        finishAttempt()
        if (onOpenError !== undefined) await onOpenError(error)
        if (live.dead && typeof beforeOpen === 'function') {
          const deadVerdict = beforeOpen({ ignoreDead: true })
          if (deadVerdict !== undefined && deadVerdict.action !== 'ok') {
            throw Object.assign(new Error('local agent pre-open check failed'), {
              code: 'LOCAL_AGENT_PREOPEN',
              verdict: deadVerdict,
            })
          }
        }
        if (!live.dead && live.engineSession === undefined && live.openPromise === undefined && (live.openAttempts?.size ?? 0) === 0) live.scheduleIdle?.()
        if (live.dead && live.closeFailure?.error?.secretsStaleRetry === true) {
          throw toLlmError(live.closeFailure.error, live)
        }
        throw toLlmError(error, live)
      }
      finishAttempt()
      if (live.dead || this.closingRoutes.has(live.route)) {
        if (live._closeLiveAwaitsOpen) {
          await live._closeLivePromise?.catch(() => {})
        } else {
          await live.engine.closeSession?.(opened).catch(() => {})
          live.engine.forget?.(sessionId, { expectedSession: opened })
          if (live.spec.kind === 'codex') await live.engine.close?.().catch(() => {})
        }
        if (typeof beforeOpen === 'function') {
          const deadVerdict = beforeOpen({ ignoreDead: true })
          if (deadVerdict !== undefined && deadVerdict.action !== 'ok') {
            throw Object.assign(new Error('local agent pre-open check failed'), {
              code: 'LOCAL_AGENT_PREOPEN',
              verdict: deadVerdict,
            })
          }
        }
        throw toLlmError(live.closeFailure?.error ?? new LlmError(`${live.spec.name} session closed while opening.`, 'LOCAL_AGENT_EXIT'), live)
      }
      if (live.secretsStale || this.hasStaleSecrets(live)) {
        live.secretsStale = true
        const staleError = Object.assign(
          new LlmError('secret access changed while opening session', 'LOCAL_AGENT_EXIT'),
          { secretsStaleRetry: true },
        )
        if (!live._closeLiveAwaitsOpen) {
          await live.engine.closeSession?.(opened).catch(() => {})
          live.engine.forget?.(sessionId, { expectedSession: opened })
          if (live.spec.kind === 'codex') await live.engine.close?.().catch(() => {})
        }
        throw staleError
      }
      if (signal?.aborted) {
        if (!live._closeLiveAwaitsOpen) {
          if (!isSharedAcp || live._releaseMcpOnClose !== false) {
            await live.engine.closeSession?.(opened).catch(() => {})
          }
          live.engine.forget?.(sessionId, { expectedSession: opened })
          if (live.spec.kind === 'codex') await live.engine.close?.().catch(() => {})
        }
        if (!live.dead && live.engineSession === undefined) live.scheduleIdle?.()
        throw signal.reason ?? new Error('aborted')
      }
      live.engineSession = opened
      if (signal?.aborted) throw signal.reason ?? new Error('aborted')
      const postOpenVerdict = typeof beforeOpen === 'function' ? beforeOpen() : undefined
      if (live.mcpGate !== undefined && live.mcpGate.session !== opened) {
        this.openLoopbackCalls(live)
      }
      live.scheduleIdle?.()
      const latestPreset = this.deps.presetFor(sessionId)
      const latestReview = this.deps.reviewFor?.(sessionId) === true
      if ((postOpenVerdict === undefined || postOpenVerdict.action === 'ok')
        && latestPreset === effectivePreset
        && latestReview === effectiveReview) {
        return live.engineSession
      }
      const openedSession = live.engineSession
      live.engineSession = undefined
      const teardown = (async () => {
        const unloaded = await live.engine.closeSession?.(openedSession).catch(() => false) === true
        if (unloaded) {
          live.claimedMcpMeta = undefined
          live.pendingAttachMeta = undefined
        }
        live.engine.forget?.(sessionId, { expectedSession: openedSession })
        if (live.spec.kind === 'codex') await live.engine.close?.().catch(() => {})
      })()
      const teardownWait = teardown.then(() => undefined)
      live.openPromise = teardownWait
      try {
        await teardown
      } finally {
        if (live.openPromise === teardownWait) live.openPromise = undefined
      }
      if (postOpenVerdict !== undefined && postOpenVerdict.action !== 'ok') {
        throw Object.assign(new Error('local agent pre-open check failed'), {
          code: 'LOCAL_AGENT_PREOPEN',
          verdict: postOpenVerdict,
        })
      }
      if (attempt >= 2) {
        await this.closeLive(live, { idle: true }).catch(() => {})
        throw new LlmError(`${live.spec.name} permission mode changed repeatedly while opening.`, 'LOCAL_AGENT_EXIT')
      }
    }
  }

  async openFor(live, sessionId, { expectedPeer, expectedRetainedEntry, signal } = {}) {
    live.openingCount = (live.openingCount ?? 0) + 1
    try {
      signal?.throwIfAborted()
      const priorCliId = nonEmptyString(live.cliSessionId) ? live.cliSessionId : undefined
      if (priorCliId === undefined) {
        throw new LlmError('this conversation has no session of its local agent yet', 'LOCAL_AGENT_ERROR')
      }
      const cwd = await this.openCwdFor(live, sessionId, signal)
      signal?.throwIfAborted()
      live.cwd = cwd
      const extraDirs = this.deps.extraDirsFor?.(sessionId) ?? []
      const extraDirsSig = JSON.stringify(extraDirs)
      await this.openEngineSession(live, sessionId, this.buildSessionOpenOptions(live, {
        cwd, extraDirs, mcp: undefined, resumeId: priorCliId, resumeOnly: true,
        expectedPeer, expectedRetainedEntry, model: live.model,
        defaultEffort: live.record === undefined || live.record.model === live.model ? live.defaultEffort : undefined,
      }), { signal })
      signal?.throwIfAborted()
      live.extraDirsSig = extraDirsSig
      if (live.dead || live.engineSession === undefined) {
        throw toLlmError(live.closeFailure?.error ?? new LlmError(`${live.spec.name} session closed while opening.`, 'LOCAL_AGENT_EXIT'), live)
      }
      const reportedId = live.engineSession.acpSessionId ?? live.engineSession.threadId ?? live.engineSession.cliSessionId
      if (live.engineSession.resumed === false || (reportedId !== undefined && reportedId !== priorCliId)) {
        const opened = live.engineSession
        live.engineSession = undefined
        await live.engine.closeSession?.(opened).catch(() => {})
        live.engine.forget?.(sessionId, { expectedSession: opened })
        throw new LlmError('the saved local agent session could not be resumed for maintenance', 'LOCAL_AGENT_SESSION_LOST')
      }
      if (live.spec.kind === 'acp') {
        if (live.engineSession.defaultEffort !== undefined) live.defaultEffort = live.engineSession.defaultEffort
        live.effort = live.engineSession.effort
      }
      this.startEventPump(live)
    } finally {
      live.openingCount = Math.max(0, (live.openingCount ?? 0) - 1)
    }
  }

  // The next event of a live session, as a wait that can be given up: a wait left
  // behind would take the first event of the next turn.
  take(live) {
    if (live.closeFailure !== undefined) return { event: Promise.resolve(live.closeFailure), drop: () => {} }
    if (live.dead) return { event: Promise.resolve({ type: 'done', reason: 'stop' }), drop: () => {} }
    if (live.events.length > 0) return { event: Promise.resolve(live.events.shift()), drop: () => {} }
    let resolver
    const event = new Promise((resolve) => { resolver = resolve; live.waiters.push(resolve) })
    return { event, drop: () => { const at = live.waiters.indexOf(resolver); if (at !== -1) live.waiters.splice(at, 1) } }
  }

  // Reads a request's events to its end. Text is the answer; a tool call the CLI
  // tries is refused and a permission it asks for denied. A compaction ends when the
  // CLI says it condensed, which may come after the prompt itself ended.
  async collect(live, take, signal, { compaction = false, turnId } = {}) {
    let text = ''
    let usage
    const add = (more) => {
      if (more === undefined) return
      usage = mergeUsage(usage, more)
    }
    let ended = false
    let started = false
    let condensed = false
    let abortReject
    const aborted = new Promise((_, reject) => { abortReject = reject })
    aborted.catch(() => {})
    const onAbort = () => abortReject(signal?.reason ?? new Error('aborted'))
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort)
    try {
      for (;;) {
        signal?.throwIfAborted()
        if (ended && (!compaction || condensed)) {
          live.state = 'idle'
          live.scheduleIdle?.()
          this.flushContext(live)
          return { text, usage }
        }
        const next = take()
        const waits = [next.event, aborted]
        // Nothing said it started: the CLI condensed without a word, or not at all.
        let timer
        if (ended && !started) waits.push(new Promise((resolve) => { timer = setTimeout(() => resolve({ type: 'quiet' }), COMPACT_START_MS) }))
        let event
        try {
          event = await Promise.race(waits)
        } finally {
          clearTimeout(timer)
          next.drop()
        }
        signal?.throwIfAborted()
        if (turnId !== undefined && event.turnId !== undefined && event.turnId !== turnId) continue
        switch (event.type) {
          case 'text': text += event.text; break
          case 'call': {
            const pending = live.pending.get(event.dshCallId)
            live.pending.delete(event.dshCallId)
            pending?.resolve({ text: NO_TOOLS, isError: true })
            break
          }
          case 'permission': event.reply(null); break
          case 'compaction':
            if (event.status === 'started') started = true
            else if (event.status === 'completed') condensed = true
            else throw new LlmError('the local agent did not condense its context', 'LOCAL_AGENT_ERROR')
            break
          case 'quiet':
            live.state = 'idle'
            live.scheduleIdle?.()
            this.flushContext(live)
            return { text, usage }
          case 'usage': add(event.usage); break
          case 'done':
            add(event.usage)
            ended = true
            if (!compaction) live.state = 'idle'
            break
          case 'error': {
            live.state = 'idle'
            live.scheduleIdle?.()
            const llmError = toLlmError(event.error, live)
            if (llmError.code === 'LOCAL_AGENT_QUOTA' && llmError[QUOTA_REPORTED] !== true) {
              llmError[QUOTA_REPORTED] = true
              this.deps.onQuotaExhausted?.(live.route, { error: llmError })
            }
            throw llmError
          }
          default: break
        }
      }
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  // What a request DS Bot made for itself spent, on the Session it served.
  meter(live, result, kind = 'compaction') {
    if (result.usage !== undefined) this.deps.recordUsage?.({ sessionId: live.sessionId, kind, provider: live.route, model: live.model, usage: result.usage })
    return result
  }

  // A one-off request on the CLI a Session runs on, in a session of its own with no
  // team tools and read-only access, which is let go of after: the context steward's
  // call, and the memory review's. `route` and `model` name the CLI when the
  // request serves a Bot rather than one of its conversations.
  // The fail-fast error for a same-engine pool whose signed-in accounts all sit in
  // cooldown: names the pool members that are actually usable (signed in), carries
  // the earliest known recovery moment, and falls back to the generic quota wording
  // when the pool data is thin.
  allExhaustedMessage(requestedRoute, resolution, triedRoutes = new Set()) {
    if (typeof this.deps.formatQuotaExhausted === 'function') {
      const poolTried = resolution.signedInPool !== undefined && resolution.signedInPool.length > 0
        ? new Set(resolution.signedInPool)
        : triedRoutes
      const enriched = this.deps.formatQuotaExhausted(requestedRoute, { triedRoutes: poolTried })
      if (typeof enriched === 'string' && enriched !== '') return enriched
    }
    return 'The local agent is out of quota'
  }

  async ask(sessionId, { system, prompt, promptForRoute, signal, route: named, model: namedModel, kind, retryCliFlags = 2, [FAILOVER_TRIED]: triedRoutes, [FAILOVER_ROUTE]: pinnedRoute, [FAILOVER_IDENTITY_CHANGED]: priorIdentityChanged = false, [FAILOVER_ORIGIN_EPOCH]: originEpoch, [FAILOVER_ORIGIN_GATED]: originGated = false } = {}) {
    if (this.disposed) throw new LlmError('the local agents adapter is disposed', 'NO_ADAPTER')
    const sid = String(sessionId)
    const tried = triedRoutes ?? new Set()
    const rawBoundRoute = named !== undefined ? named : this.deps.boundRouteFor?.(sid)
    if (named === undefined && rawBoundRoute === null) {
      throw new LlmError('this Bot no longer uses a local agent', 'LOCAL_AGENT_MISSING')
    }
    const boundRoute = rawBoundRoute
    const record = named !== undefined ? { route: named, model: namedModel } : this.live.get(sid) ?? this.deps.record(sessionId)
    const requestedRoute = named !== undefined ? named : (boundRoute ?? record?.route)
    // Capture the requested route's identity epoch/gate ONCE at top-level ask()
    // entry before quota routing can bypass a gated route or a CLI-flag retry can
    // span an in-place account switch.
    const initialOriginEpoch = originEpoch ?? (requestedRoute === undefined ? 0 : (this.routeIdentityEpochs.get(requestedRoute) ?? 0))
    const initialOriginGated = originGated || (requestedRoute !== undefined && (this.hasRouteGate(requestedRoute) || this.closingRoutes.has(requestedRoute)))
    const boundModel = named === undefined ? this.deps.boundModelFor?.(sid) : undefined
    const sameEngineRecordModel = record?.route !== undefined && boundRoute !== undefined
      && (this.specOf(record.route)?.baseRoute ?? record.route) === (this.specOf(boundRoute)?.baseRoute ?? boundRoute)
      ? record?.model
      : undefined
    const model = named !== undefined
      ? namedModel
      : (boundRoute !== undefined ? (boundModel ?? sameEngineRecordModel) : record?.model)
    const reboundChanged = () => named === undefined && (
      this.deps.boundRouteFor?.(sid) !== boundRoute
      || this.deps.boundModelFor?.(sid) !== boundModel
    )
    const shouldPreWaitRequestedGate = requestedRoute !== undefined
      && !tried.has(requestedRoute)
      && this.hasRouteGate(requestedRoute)
      && !this.isRouteParked(requestedRoute)
      && (this.deps.isConfigGated?.(requestedRoute) === true || typeof this.deps.resolveQuotaRoute !== 'function')
    if (shouldPreWaitRequestedGate) {
      await this.waitAnyGate([requestedRoute], signal)
      signal?.throwIfAborted()
      if (reboundChanged()) {
        return await this.ask(sessionId, { system, prompt, promptForRoute, signal, kind, retryCliFlags })
      }
    }
    const requestedSpec = requestedRoute === undefined ? undefined : this.specOf(requestedRoute)
    if (requestedSpec?.enabled === false) {
      throw new LlmError(`${requestedSpec.name} is disabled. Enable it in Settings → Local agents or choose another account.`, 'LOCAL_AGENT_MISSING')
    }
    let route = pinnedRoute ?? requestedRoute
    let resolution
    if (pinnedRoute === undefined && route !== undefined && typeof this.deps.resolveQuotaRoute === 'function') {
      try {
        resolution = await this.resolveQuotaRouteWaiting(requestedRoute, {
          sessionId: sid,
          exclude: tried,
          ephemeral: true,
          signal,
        })
      } catch (resolveErr) {
        if (!signal?.aborted && reboundChanged()) {
          return await this.ask(sessionId, { system, prompt, promptForRoute, signal, kind, retryCliFlags })
        }
        throw resolveErr
      }
      if (reboundChanged()) {
        return await this.ask(sessionId, { system, prompt, promptForRoute, signal, kind, retryCliFlags })
      }
      if (resolution?.route) route = resolution.route
    }
    if (resolution?.route == null && resolution?.signInRequired === true) {
      const name = this.specOf(requestedRoute)?.name ?? requestedRoute ?? 'This local agent'
      throw new LlmError(`${name} is not signed in. Sign in in Settings → Local agents.`, 'LOCAL_AGENT_SIGNIN')
    }
    if (resolution?.route == null && resolution?.allExhausted === true) {
      throw new LlmError(this.allExhaustedMessage(requestedRoute, resolution, tried), 'LOCAL_AGENT_QUOTA')
    }
    const hadGateOrClosing = route !== undefined && (this.hasRouteGate(route) || this.closingRoutes.has(route))
    const identityEpochBefore = route === undefined ? 0 : (this.routeIdentityEpochs.get(route) ?? 0)
    // Wait until both the selected route and the bound route are simultaneously
    // ungated (and not closing), then re-verify the bound route first so a
    // disabled/opted-out sibling B reroutes cleanly to healthy sibling C instead
    // of hard-failing.
    for (;;) {
      if (reboundChanged()) {
        return await this.ask(sessionId, { system, prompt, promptForRoute, signal, kind, retryCliFlags })
      }
      const bCheck = named !== undefined ? named : this.deps.boundRouteFor?.(sid)
      if (bCheck === null) {
        throw new LlmError('this Bot no longer uses a local agent', 'LOCAL_AGENT_MISSING')
      }
      if (bCheck !== undefined && this.isRouteParked(bCheck)) {
        throw this.parkedRouteError(bCheck)
      }
      if (route !== undefined && this.isRouteParked(route)) {
        if (bCheck !== undefined && bCheck !== route) {
          const nextTried = new Set(tried)
          nextTried.add(route)
          return await this.ask(sessionId, {
            system, prompt, promptForRoute, signal, route: named, model: namedModel, kind, retryCliFlags,
            [FAILOVER_TRIED]: nextTried,
            [FAILOVER_ORIGIN_EPOCH]: initialOriginEpoch,
            [FAILOVER_ORIGIN_GATED]: initialOriginGated,
          })
        }
        throw this.parkedRouteError(route)
      }
      const gates = []
      if (route !== undefined && this.hasRouteGate(route)) gates.push(route)
      const waitBoundGate = bCheck !== undefined
        && bCheck !== route
        && this.hasRouteGate(bCheck)
        && (named === undefined || this.deps.isConfigGated?.(bCheck) === true)
      if (waitBoundGate) gates.push(bCheck)
      const closing = route === undefined ? undefined : this.closingRoutes.get(route)
      if (gates.length === 0 && closing === undefined) break
      if (gates.length > 0) await this.waitAnyGate(gates, signal)
      if (closing !== undefined) await awaitAllSettledOrAbort([closing], signal)
      signal?.throwIfAborted()
      if (this.disposed) throw new LlmError('the local agents adapter is disposed', 'NO_ADAPTER')
    }
    const boundRouteAfter = named !== undefined ? named : this.deps.boundRouteFor?.(sid)
    if (named === undefined && boundRouteAfter !== boundRoute) {
      // Bot binding changed while waiting on a route gate: discard stale route/model/tried
      // state and re-resolve cleanly from the new binding.
      return await this.ask(sessionId, { system, prompt, promptForRoute, signal, kind, retryCliFlags })
    }
    const spec = route === undefined ? undefined : this.specOf(route)
    if (boundRouteAfter != null && route !== boundRouteAfter) {
      const boundSpecAfter = this.specOf(boundRouteAfter)
      if (boundSpecAfter === undefined || boundSpecAfter.enabled === false) {
        throw new LlmError(
          boundSpecAfter === undefined
            ? `Unknown local agent ${boundRouteAfter}`
            : `${boundSpecAfter.name} is disabled. Enable it in Settings → Local agents or choose another account.`,
          'LOCAL_AGENT_MISSING',
        )
      }
      if (spec === undefined || spec.enabled === false || spec.autoFailover === false || boundSpecAfter.autoFailover === false) {
        const nextTried = new Set(tried)
        if (spec === undefined || spec.enabled === false || spec.autoFailover === false) nextTried.add(route)
        return await this.ask(sessionId, {
          system, prompt, promptForRoute, signal, route: named, model: namedModel, kind, retryCliFlags,
          [FAILOVER_TRIED]: nextTried,
          [FAILOVER_ORIGIN_EPOCH]: initialOriginEpoch,
          [FAILOVER_ORIGIN_GATED]: initialOriginGated,
        })
      }
    } else {
      if (spec === undefined) throw new LlmError('this conversation has no local agent', 'LOCAL_AGENT_MISSING')
      if (spec.enabled === false) {
        throw new LlmError(`${spec.name} is disabled. Enable it in Settings → Local agents or choose another account.`, 'LOCAL_AGENT_MISSING')
      }
    }
    const routeEpochNow = route === undefined ? 0 : (this.routeIdentityEpochs.get(route) ?? 0)
    const originChanged = route === requestedRoute && (initialOriginGated || routeEpochNow !== initialOriginEpoch)
    const identityChanged = priorIdentityChanged || hadGateOrClosing || originChanged || routeEpochNow !== identityEpochBefore
    // Resolve route-scoped prompt AFTER waiting behind any identity-change gate so
    // quota failover OR an in-place account switch on the same route name cannot
    // carry reference material authorized only for the prior account (or throw early
    // if cross-account fallback is forbidden).
    const effectivePrompt = typeof promptForRoute === 'function'
      ? promptForRoute(identityChanged ? undefined : route)
      : prompt
    // Same generation contract as the streaming path: an auxiliary ask that ends
    // successfully may only clear a cooldown when none fresher was written since
    // this attempt started.
    const quotaEpoch = typeof this.deps.quotaEpochOf === 'function' ? this.deps.quotaEpochOf(route) : undefined
    const isolated = spec.kind === 'codex'
    const engine = isolated ? this.deps.spawnEngine(spec.kind, route, spec) : this.engine(route)
    const request = { controller: new AbortController(), done: Promise.withResolvers(), engine, isolated, route, spec }
    this.sideRequests.add(request)
    const effectiveSignal = AbortSignal.any([request.controller.signal, ...(signal === undefined ? [] : [signal])])
    const sideId = `dsbot-side-${randomUUID()}`
    let session
    let probeDir
    let retry = false
    let failoverNext
    let reboundRetry = false
    let policyReroute = null
    let policyError = null
    try {
      signal?.throwIfAborted()
      effectiveSignal.throwIfAborted()
      probeDir = this.deps.probeCwd()
      let openError
      try {
        session = await engine.open(sideId, {
          cwd: probeDir, mcp: undefined, mode: cliMode(spec.kind, 'read-only'), preset: 'read-only', model, ephemeral: true,
          ...(spec.kind === 'acp' && spec.sessionPerProcess === true ? { signal: effectiveSignal } : {}),
          instructions: spec.kind === 'codex' ? system : undefined,
          system: spec.kind === 'claude' ? system : undefined,
        })
      } catch (error) {
        openError = error
      }
      signal?.throwIfAborted()
      // Re-verify binding, route gates, and failover eligibility synchronously
      // after engine.open() settles and before sending any prompt. Distinguish
      // caller abort (`signal`) from internal route invalidation (`request.controller`
      // aborted by `closeRoute`) so a failover sibling B disabled mid-open reroutes
      // cleanly to healthy sibling C instead of surfacing LOCAL_AGENT_EXIT.
      const routeInvalidatedPrePrompt = request.controller.signal.aborted
      if (openError !== undefined && !routeInvalidatedPrePrompt) {
        throw toLlmError(openError, { spec, route })
      }
      const askPreSendAbort = new Error('ask pre-send policy changed')
      const checkAskSendPolicy = () => {
        if (reboundChanged()) {
          reboundRetry = true
          throw askPreSendAbort
        }
        const boundNow = named !== undefined ? named : this.deps.boundRouteFor?.(sid)
        const specNow = this.specOf(route)
        const configChangedNow = specConfigChanged(spec, specNow)
        const invalidatedNow = request.controller.signal.aborted && signal?.aborted !== true
        if (boundNow != null && route !== boundNow) {
          const boundSpecNow = this.specOf(boundNow)
          if (boundSpecNow === undefined || boundSpecNow.enabled === false) {
            policyError = new LlmError(
              boundSpecNow === undefined
                ? `Unknown local agent ${boundNow}`
                : `${boundSpecNow.name} is disabled. Enable it in Settings → Local agents or choose another account.`,
              'LOCAL_AGENT_MISSING',
            )
            throw policyError
          }
          const boundGateBlocks = this.hasRouteGate(boundNow) && (named === undefined || this.deps.isConfigGated?.(boundNow) === true)
          if (invalidatedNow
            || configChangedNow
            || specNow === undefined
            || specNow.enabled === false
            || specNow.autoFailover === false
            || boundSpecNow.autoFailover === false
            || this.hasRouteGate(route)
            || boundGateBlocks) {
            const nextTried = new Set(tried)
            if (specNow === undefined || specNow.enabled === false || specNow.autoFailover === false) nextTried.add(route)
            policyReroute = nextTried
            throw askPreSendAbort
          }
          return
        }
        if (specNow === undefined) {
          policyError = new LlmError('this conversation has no local agent', 'LOCAL_AGENT_MISSING')
          throw policyError
        }
        if (specNow.enabled === false) {
          policyError = new LlmError(`${specNow.name} is disabled. Enable it in Settings → Local agents or choose another account.`, 'LOCAL_AGENT_MISSING')
          throw policyError
        }
        if (configChangedNow || this.hasRouteGate(route)) {
          policyReroute = new Set(tried)
          throw askPreSendAbort
        }
        if (invalidatedNow) {
          throw toLlmError(openError ?? request.controller.signal.reason ?? new LlmError(`${spec.name} closed before prompt was sent`, 'LOCAL_AGENT_EXIT'), { spec, route })
        }
      }
      checkAskSendPolicy()
      effectiveSignal.throwIfAborted()
      const side = { state: 'running', pending: new Map(), spec, route }
      // A decision needs no long thinking: the least the model offers, when it lists any.
      const efforts = (this.modelCache.get(route) ?? []).find(entry => entry.id === model)?.reasoning?.efforts ?? []
      const effort = efforts.some(entry => entry.id === 'off') ? 'off' : efforts[0]?.id
      // An ACP prompt resolves only when its turn ends, and its events wait in the
      // queue; a prompt the CLI refuses ends the request at once.
      const refused = Promise.resolve().then(() => engine.prompt(
        session,
        [{ type: 'text', text: spec.kind === 'acp' ? `${system}\n\n${effectivePrompt}` : effectivePrompt }],
        { signal: effectiveSignal, effort, beforeSend: checkAskSendPolicy },
      )).then(() => new Promise(() => {}), error => ({ type: 'error', error }))
      const result = await this.collect(side, () => ({ event: Promise.race([session.next(), refused]), drop: () => {} }), effectiveSignal)
      this.deps.onQuotaHealthy?.(route, { generation: quotaEpoch })
      return this.meter({ sessionId, route, model }, result, kind).text
    } catch (error) {
      if (reboundRetry || policyReroute !== null || policyError !== null) {
        // Policy or binding changed before wire dispatch: let finally close the
        // ephemeral session, then rethrow policyError or reroute cleanly below.
      } else {
      const llmError = toLlmError(error, { spec, route })
      const isQuotaError = llmError?.code === 'LOCAL_AGENT_QUOTA'
      const isSignInError = llmError?.code === 'LOCAL_AGENT_SIGNIN'
      if (isQuotaError || isSignInError) {
        if (isQuotaError && llmError[QUOTA_REPORTED] !== true) {
          llmError[QUOTA_REPORTED] = true
          this.deps.onQuotaExhausted?.(route, { error: llmError })
        } else if (isSignInError && llmError[SIGNIN_REPORTED] !== true) {
          llmError[SIGNIN_REPORTED] = true
          this.deps.onSignInRequired?.(route, { error: llmError })
        }
        if (!effectiveSignal.aborted && typeof this.deps.resolveQuotaRoute === 'function') {
          const nextTried = new Set([...tried, route])
          let next
          let resolveError
          try {
            next = await this.resolveQuotaRouteWaiting(requestedRoute, {
              sessionId: String(sessionId),
              exclude: nextTried,
              ephemeral: true,
              signal: effectiveSignal,
            })
          } catch (err) {
            resolveError = err
          }
          if (!effectiveSignal.aborted && reboundChanged()) {
            // Bot binding changed while waiting on failover: clean up this
            // request in `finally` and re-resolve cleanly from the new binding
            // instead of surfacing the stale engine's error.
            reboundRetry = true
          } else if (resolveError !== undefined) {
            throw resolveError
          } else if (next?.route && !nextTried.has(next.route)) {
            failoverNext = { route: next.route, tried: nextTried }
          } else if (isQuotaError && nextTried.size > 1 && typeof this.deps.formatQuotaExhausted === 'function') {
            const enriched = this.deps.formatQuotaExhausted(requestedRoute, { triedRoutes: nextTried, error: llmError })
            if (typeof enriched === 'string' && enriched !== '') {
              throw new LlmError(enriched, 'LOCAL_AGENT_QUOTA', llmError.status === undefined ? {} : { status: llmError.status })
            }
          }
        }
      }
      if (!reboundRetry && failoverNext === undefined) {
        if (retryCliFlags > 0 && session?.cliFlagUnsupported === true) {
          retry = true
        } else {
          throw error
        }
      }
      }
    } finally {
      try {
        if (session !== undefined) {
          if (effectiveSignal.aborted) await engine.cancel?.(session)
          await engine.closeSession?.(session)
        }
      } finally {
        engine.forget?.(sideId)
        if (isolated || !this.engineInUse(engine, request)) await engine.close?.().catch(() => {})
        await cleanupProbeDir(probeDir)
        this.sideRequests.delete(request)
        request.done.resolve()
      }
    }
    if (policyError !== null) {
      throw policyError
    }
    if (reboundRetry) {
      return await this.ask(sessionId, { system, prompt, promptForRoute, signal, kind, retryCliFlags })
    }
    if (policyReroute !== null) {
      return await this.ask(sessionId, {
        system, prompt, promptForRoute, signal, route: named, model: namedModel, kind, retryCliFlags,
        [FAILOVER_TRIED]: policyReroute,
        [FAILOVER_ORIGIN_EPOCH]: initialOriginEpoch,
        [FAILOVER_ORIGIN_GATED]: initialOriginGated,
      })
    }
    if (failoverNext !== undefined) {
      if (reboundChanged()) {
        return await this.ask(sessionId, { system, prompt, promptForRoute, signal, kind, retryCliFlags })
      }
      return await this.ask(sessionId, {
        system, prompt, promptForRoute, signal, route: named, model: namedModel, kind, retryCliFlags,
        [FAILOVER_ROUTE]: failoverNext.route,
        [FAILOVER_TRIED]: failoverNext.tried,
        [FAILOVER_ORIGIN_EPOCH]: initialOriginEpoch,
        [FAILOVER_ORIGIN_GATED]: initialOriginGated,
      })
    }
    if (retry) {
      if (reboundChanged()) {
        return await this.ask(sessionId, { system, prompt, promptForRoute, signal, kind, retryCliFlags: retryCliFlags - 1 })
      }
      return await this.ask(sessionId, {
        system, prompt, promptForRoute, signal, route: named, model: namedModel, kind, retryCliFlags: retryCliFlags - 1,
        [FAILOVER_ROUTE]: route,
        [FAILOVER_TRIED]: tried,
        [FAILOVER_IDENTITY_CHANGED]: identityChanged,
        [FAILOVER_ORIGIN_EPOCH]: initialOriginEpoch,
        [FAILOVER_ORIGIN_GATED]: initialOriginGated,
      })
    }
  }

  async dispose() {
    this.disposed = true
    // Identity-change gates never outlive the adapter: nothing will lift them
    // once the account manager is gone, and a liveFor waiting on one would
    // hang the shutdown.
    for (const waiters of this.routeGates.values()) {
      for (const entry of waiters) entry.release?.()
    }
    this.routeGates.clear()
    const disposeError = new LlmError('the local agents adapter is disposed', 'NO_ADAPTER')
    for (const queue of this.maintainingSessions.values()) {
      for (const item of queue) item.cancel(disposeError)
    }
    const requests = [...this.sideRequests]
    for (const request of requests) request.controller.abort(disposeError)
    await Promise.all([...new Set(requests.map(request => request.engine))].map(engine => engine.close?.().catch(() => {})))
    await Promise.all(requests.map(request => request.done.promise))
    for (const live of Array.from(this.live.values())) await this.closeLive(live, { forceCloseMcp: true })
    for (const engine of Array.from(this.engines.values())) await engine.close?.().catch(() => {})
    this.engines.clear()
    this.engineSpecs.clear()
    this.carriedSessionState.clear()
  }
}

// The result DSH gives approve_agent_action decides the agent's option: only
// the structured {"decision":"allow"} the tool returns on approval counts;
// free text, a parse failure, an error or a denial rejects the action.
function pickAllowOption(options, result, structuredDecision) {
  if (result.isError === true) return null
  let decision = structuredDecision
  if (decision === undefined) {
    try { decision = JSON.parse(result.text ?? '')?.decision } catch { decision = undefined }
  }
  if (decision !== 'allow') return null
  return (options ?? []).find(entry => entry.kind === 'allow_once')?.optionId ?? null
}

// The agent's one-time option of a kind ('allow' or 'reject'), else any of it.
// A one-time allow leaves the agent's own saved rules as they were.
const optionOf = (options, kind) => ((options ?? []).find(entry => entry.kind === `${kind}_once`)
  ?? (options ?? []).find(entry => (entry.kind ?? '').startsWith(kind)))?.optionId

// What the preset answers without asking: an option id, null to refuse, or
// undefined to ask the user.
function presetAnswer(preset, event) {
  if (preset === 'danger-full-access') return optionOf(event.options, 'allow')
  if (preset === 'read-only' && event.changes === true) return optionOf(event.options, 'reject') ?? null
  return undefined
}

// Collapse consecutive text blocks with paragraph breaks while keeping non-text blocks in place.
function mergeTextBlocks(blocks) {
  const out = []
  for (const block of blocks) {
    if (block.type === 'text') {
      if (block.text === '') continue
      const prev = out.at(-1)
      if (prev?.type === 'text') prev.text = `${prev.text}\n\n${block.text}`
      else out.push({ type: 'text', text: block.text })
    } else {
      out.push(block)
    }
  }
  return out
}

const REPLAY_ARG_KEYS = ['path', 'file_path', 'file', 'command', 'cmd', 'query', 'pattern', 'url', 'to', 'task', 'topic']

function briefToolCall(block) {
  const name = typeof block?.name === 'string' ? block.name : 'tool'
  let args = block?.arguments ?? block?.input
  if (typeof args === 'string') {
    try { args = JSON.parse(args) } catch { args = undefined }
  }
  if (args !== null && typeof args === 'object') {
    for (const key of REPLAY_ARG_KEYS) {
      const value = args[key]
      if (typeof value === 'string' && value.trim() !== '') {
        const clean = value.replace(/\s+/g, ' ').trim()
        return `[tool: ${name}(${clean.length > 100 ? `${clean.slice(0, 100)}…` : clean})]`
      }
    }
  }
  return `[tool: ${name}]`
}

async function blocksOfMessage(message, { maxBytes, maxText, resolveImage, includeToolCalls = false }) {
  const raw = Array.isArray(message.content) ? message.content : []
  const out = []
  let textParts = []
  const byteCap = maxBytes ?? maxText ?? Infinity
  let bytesLeft = byteCap
  const flushText = () => {
    const text = textParts.join('\n').trim()
    textParts = []
    if (text !== '') out.push({ type: 'text', text })
  }
  for (const block of raw) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      const piece = bytesLeft === Infinity ? block.text : truncateUtf8Bytes(block.text, bytesLeft, '')
      if (bytesLeft !== Infinity) bytesLeft = Math.max(0, bytesLeft - utf8Bytes(piece))
      textParts.push(piece)
    } else if (includeToolCalls && block?.type === 'tool-call') {
      const note = briefToolCall(block)
      const piece = bytesLeft === Infinity ? note : truncateUtf8Bytes(note, bytesLeft, '')
      if (bytesLeft !== Infinity) bytesLeft = Math.max(0, bytesLeft - utf8Bytes(piece))
      if (piece !== '') textParts.push(piece)
    } else if (block?.type === 'image') {
      flushText()
      out.push(await resolveImage(block, message))
    }
  }
  flushText()
  return out
}

// Stages context-only delta messages on `live.pendingContext`: snapshot-style
// context (clock updates, group memory snapshots) keeps only the latest entry per
// source kind, while notices and incremental updates stay ordered.
function stagePendingContext(live, messages) {
  live.pendingContext ??= []
  for (const message of messages) {
    const text = textOf(message.content)
    if (text === '') continue
    const id = message.id
    const kind = message.source?.kind
    if (isSnapshotContextSource(message.source)) {
      const key = kind ?? 'snapshot'
      live.pendingContext = live.pendingContext.filter(entry => entry.key !== key && (id === undefined || entry.id !== id))
      live.pendingContext.push({ ...(id === undefined ? {} : { id }), key, ...(kind === undefined ? {} : { kind }), text })
    } else {
      if (id !== undefined && live.pendingContext.some(entry => entry.id === id)) continue
      live.pendingContext.push({ ...(id === undefined ? {} : { id }), ...(kind === undefined ? {} : { kind }), text })
    }
  }
}

async function renderDelta(contextText, remaining, resolveImage) {
  const parts = []
  if (contextText !== '') parts.push({ type: 'text', text: contextText })
  for (const message of remaining) {
    parts.push(...await blocksOfMessage(message, { resolveImage }))
  }
  return mergeTextBlocks(parts)
}

function applyFreshMemory(system, freshMemory) {
  if (freshMemory === undefined) return { system, note: '' }
  if (freshMemory.previous !== undefined && system.includes(freshMemory.previous)) {
    const updated = system.replace(freshMemory.previous, () => freshMemory.own)
    return {
      system: updated,
      note: updated === system ? '' : 'Note: The "# Your memory" section above reflects current memory and supersedes any earlier memory snapshot or updates.',
    }
  }
  if (!system.includes(OWN_HEADING)) {
    // Dynamic resident memory lives in part-opening snapshot messages rather than
    // the system prompt; renderReplay places freshMemory.own directly in the replay.
    return { system, note: '' }
  }
  if (system.includes(freshMemory.own)) return { system, note: '' }
  return {
    system,
    note: `Current memory (supersedes any earlier memory section or updates):\n${freshMemory.own}`,
  }
}

// The replay a fresh CLI session stands up on: optional team instructions (for ACP),
// then the recent messages rendered as text and images, newest first, always keeping
// the current unread input, the latest memory snapshots, and the latest handoff word
// for word while bounding historical messages and incremental memory updates.
async function renderReplay(messages, system, resolveImage, { preserve = [], freshMemory, memoryNote = '', includeSystem = true } = {}) {
  return buildReplayPack({
    messages,
    system,
    resolveImage,
    blocksOfMessage,
    mergeTextBlocks,
    preserve,
    freshMemory,
    memoryNote,
    includeSystem,
    isClockSource,
    ownMemorySource: OWN_MEMORY_SOURCE,
    groupMemorySource: GROUP_MEMORY_SOURCE,
    memoryUpdateSource: MEMORY_UPDATE_SOURCE,
    ownHeading: OWN_HEADING,
    limits: {
      messages: REPLAY_MESSAGES,
      totalMax: REPLAY_TOTAL_MAX,
      bytes: REPLAY_BYTES,
      lineMax: REPLAY_LINE_MAX,
      memoryUpdateMax: MEMORY_UPDATE_REPLAY_MAX,
      memoryUpdateBytes: MEMORY_UPDATE_REPLAY_BYTES,
    },
  })
}

// Process exits, missing CLIs, quota and sign-in failures get typed codes so DS
// Bot's repair card can act on them.
function toLlmError(error, live) {
  if (error instanceof LlmError) return error
  const upstream = [error?.data?.error, error?.data].filter(value => value !== null && typeof value === 'object' && !Array.isArray(value))
  const text = [...new Set([errorText(error), ...upstream.flatMap(value => [value.message, value.detail]).filter(nonEmptyString)])].join('\n')
  const upstreamCode = upstream.map(value => value?.code).find(nonEmptyString)
  const upstreamType = upstream.map(value => value?.type).find(nonEmptyString) ?? (nonEmptyString(error?.type) ? error.type : undefined)
  const status = upstream.map(value => httpStatusOfError(value, '')).find(value => Number.isInteger(value) && value >= 100 && value <= 599)
    ?? httpStatusOfError(error, text)
  // Classify auth and explicit rate-limit/quota (including TPM "too many tokens per minute")
  // BEFORE context-window overflow so rate limits never trigger an unnecessary part switch.
  const rateLimitOrQuota = status === 429
    || /\brate[\s_-]?limit\b|too many requests|tokens per minute|\btpm\b|\brpm\b|requests per minute|\bquota\b|usage limit|resource[\s_-]?exhausted|exhausted your capacity|insufficient[\s_-]?balance|credit balance|\bbilling\b/i.test(text)
    || isQuotaExceededError(text)
  // Reuse DSH's canonical overflow matcher without the ambiguous "too many tokens" clause.
  const overflow = !isOutputConfigLimitMessage(text) && (isContextWindowExceededError(text)
    || /prompt is too long|context.?(?:window|length).?(?:exceeded|is full)|context_length_exceeded|exceeds the (?:model's )?(?:maximum )?context/i.test(text))
  const overload = isOverloadFailure({
    message: text,
    ...(status === undefined ? {} : { status }),
    error: error?.data?.error ?? error?.error,
  })
  const localFailure = normalizeFailureCode({
    code: 'LOCAL_AGENT_ERROR', message: text, status,
    data: error?.data,
    providerCode: upstreamCode ?? error?.code, errorCode: error?.errorCode,
    type: upstreamType,
    error: error?.data?.error ?? error?.error,
  })
  const inputBlocked = !rateLimitOrQuota && !overflow && localFailure === INPUT_CONTENT_BLOCKED
  const code = error?.code === 'NO_ADAPTER' ? 'LOCAL_AGENT_MISSING'
    : upstreamCode !== undefined ? repairCode(upstreamCode, inputBlocked) ?? upstreamCode
      : repairCode(upstreamType, inputBlocked)
        ?? repairCode(error?.code, inputBlocked)
        ?? (
          status === 401 ? 'LOCAL_AGENT_SIGNIN'
            : /not signed in|not logged in|login required|unauthorized|unauthenticated|re-?authenticate|token (?:has )?expired|authentication|auth failed/i.test(text) ? 'LOCAL_AGENT_SIGNIN'
              : rateLimitOrQuota ? 'LOCAL_AGENT_QUOTA'
                : overflow ? 'CONTEXT_WINDOW_EXCEEDED'
                  : overload ? 'LOCAL_AGENT_BUSY'
                    : /exited|spawn|ENOENT/i.test(text) ? 'LOCAL_AGENT_EXIT'
                      : nonEmptyString(error?.code) ? error.code : 'LOCAL_AGENT_ERROR')
  const genericRequest = /^(?:invalid_request(?:_error)?|bad_request|http_400)$/i.test(code)
  const normalized = code === 'LOCAL_AGENT_ERROR' && localFailure === 'LOCAL_AGENT_BUSY' ? localFailure
    : inputBlocked && (code === 'LOCAL_AGENT_ERROR' || genericRequest) ? INPUT_CONTENT_BLOCKED : code
  const hint = normalized === 'LOCAL_AGENT_SIGNIN' ? ` Sign in with: ${signInFor(live?.spec, live?.engine?.bin) ?? `${live?.spec?.command ?? 'the CLI'} login`}.` : ''
  const rpcCode = normalized === 'LOCAL_AGENT_ERROR' && typeof error?.code === 'number' ? ` (JSON-RPC ${error.code})` : ''
  const retryAfterMs = error?.providerRetryAfterMs ?? error?.retryAfterMs
  const llmError = new LlmError(`${text}${rpcCode}${hint}`, normalized, status === undefined ? {} : { status })
  if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    llmError.providerRetryAfterMs = retryAfterMs
  }
  if (error?.secretsStaleRetry === true) llmError.secretsStaleRetry = true
  return llmError
}

function repairCode(code, inputBlocked) {
  if (inputBlocked && isLocalAgentInputBlockCode(code)) return INPUT_CONTENT_BLOCKED
  switch (typeof code === 'string' ? code.toLowerCase().replace(/-/g, '_') : undefined) {
    case 'auth_failed':
    case 'auth_error':
    case 'auth_required':
    case 'unauthorized':
    case 'unauthenticated':
    case 'authentication_failed':
    case 'authentication_error':
    case 'invalid_api_key':
    case 'invalid_token':
    case 'invalid_auth':
    case 'invalid_credentials':
    case 'token_expired':
    case 'expired_token':
    case 'credentials_expired':
    case 'session_expired':
    case 'login_required':
    case 'not_logged_in':
    case 'not_signed_in':
    case 'http_401':
      return 'LOCAL_AGENT_SIGNIN'
    case 'rate_limit':
    case 'rate_limit_exceeded':
    case 'too_many_requests':
    case 'quota_exceeded':
    case 'insufficient_quota':
    case 'usage_limit_exceeded':
    case 'resource_exhausted':
      return 'LOCAL_AGENT_QUOTA'
    case 'overloaded':
    case 'overloaded_error':
    case 'service_unavailable':
      return 'LOCAL_AGENT_BUSY'
    case 'context_length_exceeded':
    case 'context_window_exceeded':
      return 'CONTEXT_WINDOW_EXCEEDED'
    case 'local_agent_session_lost':
      return 'LOCAL_AGENT_SESSION_LOST'
    default:
      return undefined
  }
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

async function awaitPromiseOrAbort(promise, signal) {
  if (signal === undefined) return await promise
  signal.throwIfAborted()
  let onAbort
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        onAbort = () => reject(signal.reason ?? new Error('aborted'))
        signal.addEventListener('abort', onAbort, { once: true })
      }),
    ])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

async function awaitAllSettledOrAbort(promises, signal) {
  if (promises.length === 0) return
  if (signal === undefined) {
    await Promise.allSettled(promises)
    return
  }
  signal.throwIfAborted()
  let onAbort
  try {
    await Promise.race([
      Promise.allSettled(promises),
      new Promise((_, reject) => {
        onAbort = () => reject(signal.reason ?? new Error('aborted'))
        signal.addEventListener('abort', onAbort, { once: true })
      }),
    ])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

// JSON-RPC errors carry numeric codes and may arrive as plain objects; LlmError
// needs a non-empty string message and code, or it throws and hides the cause.
function errorText(error) {
  const message = error?.message
  if (typeof message === 'string' && message !== '') return message
  if (typeof error === 'string' && error !== '') return error
  if (message !== undefined && message !== null && typeof message !== 'string') return safeJson(message)
  if (error !== null && typeof error === 'object' && !(error instanceof Error)) return safeJson(error)
  if (error !== undefined && error !== null && typeof error !== 'object' && error !== '') return String(error)
  return 'The local agent failed without an error message.'
}

function safeJson(value) {
  try { return JSON.stringify(value) || String(value) } catch { return String(value) }
}

const USAGE_ADDITIVE_KEYS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']
const usageCallCount = usage => (Number.isSafeInteger(usage?.calls) && usage.calls > 0 ? usage.calls : 1)

// Sums billed token fields and internal model call counts across multiple usage
// chunks in one DSH step (Codex multi-step turns, ACP queued prompts). Single-call
// records omit `calls` so existing single-step consumers see the exact same shape.
export function mergeUsage(prev, more) {
  if (more === undefined || more === null) return prev
  if (prev === undefined || prev === null) {
    const calls = usageCallCount(more)
    const next = { ...more }
    if (calls <= 1) delete next.calls
    else next.calls = calls
    return next
  }
  const next = {}
  for (const key of USAGE_ADDITIVE_KEYS) {
    if (prev[key] !== undefined || more[key] !== undefined) next[key] = (prev[key] ?? 0) + (more[key] ?? 0)
  }
  if (prev.totalTokens !== undefined && more.totalTokens !== undefined) next.totalTokens = prev.totalTokens + more.totalTokens
  const calls = usageCallCount(prev) + usageCallCount(more)
  if (calls > 1) next.calls = calls
  return next
}
