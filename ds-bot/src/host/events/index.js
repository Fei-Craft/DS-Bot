// Unified Event-Driven Watch Engine host module (`ds-bot/src/host/events/`).
//
// Combines:
//   - Canonical EventEnvelope with explicit trust boundaries (`internal` | `external_untrusted`)
//   - Monthly sharded event ledger (`events-YYYY-MM` + `events-priv-<botId>-YYYY-MM`)
//   - Unified persistent Watch store (`watches.json`) + Fast Path guardrails + DLQ replay
//   - External polling engines (`github`, `http`/RSS, `folder`, `mail`)
//   - Internal zero-token watchers (`session`, `work`, `room`, `watchdog`)
//   - Bot native tools (`watch`, `unwatch`, `list_watches`, `read_event`)
//   - Silent next-turn `agent/pre-step` context injection (`mode: 'context'`)
//   - Frozen local channel endpoints + `POST /v1/events` ingestor (`rt.eventsIngest`)
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { normalizeTrust } from './envelope.js'
import { createInternalWatchRunner, INTERNAL_WATCH_KINDS } from './internal.js'
import { createEventLedger } from './ledger.js'
import { createProbeRunner, EXTERNAL_WATCH_KINDS } from './probes.js'
import { createEventRouter, WATCH_KIND_SET } from './router.js'
import { registerWatchTools } from './tools.js'

const LOCK_SYNC_MS = 5_000
const PAUSE_ALERTS_MAX = 40
const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })

export function install(rt) {
  const { ctx } = rt
  const eventLedger = createEventLedger(rt)
  const pauseAlerts = []

  const pushPauseAlert = async (watch, reason) => {
    const label = watch?.name || watch?.id || 'watch'
    const botId = watch?.target?.kind === 'bot' ? watch.target.botId : undefined
    const roomId = watch?.target?.kind === 'room' ? watch.target.roomId : undefined
    pauseAlerts.unshift({
      kind: 'event-alert',
      group: 'fix',
      ref: watch?.id ?? `alert:${Date.now()}`,
      at: Date.now(),
      ...(botId ? { botId, sessionId: rt.chatOf?.(botId) } : {}),
      ...(roomId ? { roomId, sessionId: rt.roomOf?.(roomId) ? rt.sessionOfRoom?.(rt.roomOf(roomId)) : undefined } : {}),
      text: `Watch "${label}" paused: ${reason}`,
    })
    if (pauseAlerts.length > PAUSE_ALERTS_MAX) pauseAlerts.length = PAUSE_ALERTS_MAX
    rt.inboxChanged?.()
    if (rt.readOnly?.() === undefined) {
      const privateBotId = privateBotIdForTarget(watch?.target, watch?.createdBy)
      await eventLedger.recordEvent({
        watchId: watch?.id ?? null,
        source: { kind: 'host', id: watch?.id ?? 'events', name: label },
        trust: 'internal',
        eventType: 'events.probe_paused',
        threadKey: `watch:${watch?.id ?? 'unknown'}`,
        entityKey: `watch:${watch?.id ?? 'unknown'}`,
        title: `Watch "${label}" paused`,
        summary: `Watch "${label}" paused: ${reason}`,
        body: String(reason),
        target: watch?.target ?? null,
      }, { privateBotId }).catch(() => {})
    }
  }

  let probes = null
  let internal = null

  const router = createEventRouter(rt, eventLedger, {
    onCircuitBreak: async (watch, _event, reason) => {
      await pushPauseAlert(watch, reason)
    },
    onWatchChanged: (watch, action) => {
      probes?.onWatchChanged(watch, action)
      internal?.onWatchChanged(watch, action)
    },
    onWatchResume: (watch) => {
      probes?.onWatchResume(watch)
    },
  })

  function privateBotIdForTarget(target, createdBy) {
    if (target?.kind === 'bot' && rt.botOf?.(target.botId)?.private === true) {
      return target.botId
    }
    if (createdBy && createdBy !== 'user' && rt.botOf?.(createdBy)?.private === true) {
      return createdBy
    }
    return undefined
  }

  function apiInvalid(message) {
    return Object.assign(new Error(message), { status: 400, code: 'api/invalid' })
  }

  function resolveRoomAccess(principal, roomId) {
    if (typeof principal?.canAccessRoom === 'function') return principal.canAccessRoom(roomId)
    if (typeof principal?.canAccessGroup === 'function') return principal.canAccessGroup(roomId)
    return true
  }

  function canPrincipalAccessTarget(principal, target, canAccessTarget) {
    if (!target) return true
    if (typeof canAccessTarget === 'function' && !canAccessTarget(target)) return false
    if (!principal) return true
    if (target.kind === 'bot' && typeof principal.canAccessBot === 'function') return principal.canAccessBot(target.botId)
    if (target.kind === 'room') return resolveRoomAccess(principal, target.roomId)
    return true
  }

  function assertPrincipalCanAccessTarget(principal, target, canAccessTarget) {
    if (!target) return
    if (canPrincipalAccessTarget(principal, target, canAccessTarget)) return
    if (target.kind === 'bot') {
      const bot = rt.botOf?.(target.botId)
      if (!bot || bot.private === true) {
        throw Object.assign(new Error('Bot not found'), { status: 404, code: 'bot/not-found' })
      }
      throw Object.assign(new Error('Token is not authorized to deliver events to this Bot'), { status: 403, code: 'api/target-forbidden' })
    }
    throw Object.assign(new Error('Token is not authorized to deliver events to this group chat'), { status: 403, code: 'api/target-forbidden' })
  }

  async function acceptEvent(input, { watch, directTarget, principal, canAccessTarget, privateBotId: explicitPrivateBotId, nowMs = Date.now() } = {}) {
    if (rt.readOnly?.() !== undefined) {
      throw Object.assign(new Error(rt.readOnly()), { code: 'bot/read-only' })
    }
    const target = directTarget ?? watch?.target ?? input.target ?? null
    if (target) assertPrincipalCanAccessTarget(principal, target, canAccessTarget)

    const sourceKind = String(input.source?.kind ?? watch?.kind ?? 'external')
    const trust = normalizeTrust(input.trust, sourceKind)
    const privateBotId = explicitPrivateBotId ?? privateBotIdForTarget(target, watch?.createdBy)

    const guardRes = await eventLedger.withDedupeGuard(input.dedupeKey, { privateBotId, nowMs }, async () => {
      const record = await eventLedger.recordEvent({
        ...input,
        watchId: input.watchId ?? watch?.id ?? null,
        trust,
        target,
      }, { privateBotId, nowMs })

      if (input.dryRun === true) {
        await eventLedger.recordDecision({
          eventId: record.id,
          ...(watch?.id ? { watchId: watch.id } : {}),
          outcome: 'dry_run',
        }, { privateBotId, nowMs })
        return { eventId: record.id, record, decisions: [{ outcome: 'dry_run' }] }
      }

      const decisions = []
      const handledTargets = new Set()

      if (watch) {
        const res = await router.deliverToWatch(record, watch, { privateBotId, nowMs })
        decisions.push({ watchId: watch.id, ...res })
        if (watch.target) handledTargets.add(router.targetKey(watch.target))
      }

      // Also route through matching `push` watches (for API/push events or fan-out subscriptions).
      const routed = await router.routeEvent(record, {
        privateBotId,
        canAccessTarget: t => canPrincipalAccessTarget(principal, t, canAccessTarget) && !handledTargets.has(router.targetKey(t)),
        nowMs,
      })
      decisions.push(...routed.results)
      for (const k of routed.handledTargets) handledTargets.add(k)

      // Direct push target delivery if not already delivered by a matching `push` watch.
      if (!watch && directTarget && !handledTargets.has(router.targetKey(directTarget))) {
        const virtualWatch = {
          id: `direct:${record.source.id || 'api'}:${router.targetKey(directTarget)}`,
          name: record.source.name || 'Direct event',
          kind: 'push',
          enabled: true,
          persistent: true,
          mode: input.mode ?? 'wake',
          target: directTarget,
          config: {
            fastPath: { maxPerHour: 60, coalesceMs: 0 },
            mandate: { scope: '', createdBy: 'api' },
          },
        }
        const directRes = await router.deliverToVirtual(record, virtualWatch, { privateBotId, nowMs })
        decisions.push({ watchId: virtualWatch.id, subId: virtualWatch.id, ...directRes })
      }

      return { eventId: record.id, record, decisions }
    })

    if (guardRes.deduplicated) {
      return { status: 'duplicate', ledgerEventId: guardRes.eventId, decisions: [], matchedSubscriptions: [] }
    }
    const matchedSubscriptions = (guardRes.decisions ?? [])
      .filter(d => typeof d.subId === 'string' && !d.subId.startsWith('direct:'))
      .map(d => d.subId)
    return {
      status: input.dryRun === true ? 'dry_run' : 'accepted',
      ledgerEventId: guardRes.eventId,
      event: guardRes.record,
      decisions: guardRes.decisions,
      matchedSubscriptions,
    }
  }

  probes = createProbeRunner(rt, router, {
    onEvent: async (ev, watchObj, opts) => {
      await acceptEvent(ev, { watch: watchObj, nowMs: opts?.nowMs })
    },
    onPauseAlert: async (watchObj, reason) => {
      await pushPauseAlert(watchObj, reason)
    },
  })

  internal = createInternalWatchRunner(rt, router, {
    onEvent: async (ev, watchObj, opts) => {
      await acceptEvent(ev, { watch: watchObj, nowMs: opts?.nowMs })
    },
  })

  async function saveWatch(input, { isUser = true, callerBotId } = {}) {
    if (!input || typeof input !== 'object') throw invalid('Watch payload must be an object')
    const existing = input.id ? router.getWatch(input.id) : null
    const kind = String(input.kind ?? existing?.kind ?? '').trim()
    if (!WATCH_KIND_SET.has(kind)) throw invalid(`Unsupported watch kind "${kind}"`)

    const rawConfig = input.config !== undefined ? input.config : (existing?.config ?? {})
    const rawTarget = input.target !== undefined ? input.target : existing?.target
    const rawInterval = input.intervalSec ?? input.interval_sec ?? existing?.intervalSec

    let validatedConfig = rawConfig
    let validatedInterval = rawInterval
    if (EXTERNAL_WATCH_KINDS.has(kind)) {
      const v = await probes.validateConfig(kind, rawConfig, {
        isUser,
        callerBotId,
        target: rawTarget,
        intervalSec: rawInterval,
        existing,
      })
      validatedConfig = v.config
      validatedInterval = v.intervalSec
    } else if (INTERNAL_WATCH_KINDS.has(kind)) {
      const v = internal.validateConfig(kind, rawConfig, {
        isUser,
        callerBotId,
        target: rawTarget,
        intervalSec: rawInterval,
        existing,
      })
      validatedConfig = v.config
      validatedInterval = v.intervalSec
    }

    const saved = router.saveWatch({
      ...input,
      kind,
      config: validatedConfig,
      intervalSec: validatedInterval,
    }, { isUser, callerBotId })

    // Reset runtime cursor when the external watch source identity changed.
    if (existing && EXTERNAL_WATCH_KINDS.has(kind)) {
      const sourceChanged = (kind === 'github' && (existing.config?.repo !== saved.config?.repo || existing.config?.apiBase !== saved.config?.apiBase))
        || (kind === 'http' && existing.config?.url !== saved.config?.url)
        || (kind === 'folder' && existing.config?.path !== saved.config?.path)
        || (kind === 'mail' && (existing.config?.folder !== saved.config?.folder || existing.config?.account !== saved.config?.account))
      if (sourceChanged) probes.clearRuntime(saved.id)
      else if (!existing.enabled && saved.enabled) probes.onWatchResume(saved)
    }

    return saved
  }

  function deleteWatch(id, opts) {
    return router.deleteWatch(id, opts)
  }

  async function pollWatch(id, opts = {}) {
    const watch = router.getWatch(id)
    if (!watch) throw invalid(`Unknown watch "${id}"`)
    if (EXTERNAL_WATCH_KINDS.has(watch.kind)) return await probes.pollWatch(id, opts)
    if (INTERNAL_WATCH_KINDS.has(watch.kind)) return await internal.pollWatch(id, opts)
    router.recordWatchCheck(id, { nowMs: opts.nowMs ?? Date.now() })
    return { ok: true, emitted: 0, watch: router.getWatch(id) }
  }

  // --- External HTTP API ingestor (`POST /v1/events`) ---
  async function eventsIngest(payload, { keyId, tokenName, principal } = {}) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw invalid('Event body must be a JSON object')
    }
    const sourceId = String(payload.sourceId ?? payload.source ?? '').trim().slice(0, 120)
    if (sourceId === '') throw invalid('sourceId is required')
    const eventType = String(payload.eventType ?? payload.type ?? 'event').trim().slice(0, 120)
    if (eventType === '') throw invalid('eventType is required')
    const summary = String(payload.summary ?? payload.title ?? '').trim().slice(0, 500)
    if (summary === '') throw invalid('summary is required')

    const body = typeof payload.body === 'string'
      ? payload.body.slice(0, 200_000)
      : (payload.body !== undefined ? JSON.stringify(payload.body).slice(0, 200_000) : '')
    const threadKey = String(payload.threadKey ?? '').trim().slice(0, 200)
    const entityKey = String(payload.entityKey ?? threadKey).trim().slice(0, 200)
    const eventId = typeof payload.eventId === 'string' && payload.eventId.trim() !== ''
      ? payload.eventId.trim().slice(0, 200)
      : ''
    const dedupeKey = eventId !== '' ? `api:${sourceId}:${eventId}` : ''
    const dryRun = payload.dryRun === true

    const hasTargetObj = payload.target !== undefined && payload.target !== null
    const hasBotField = payload.botId !== undefined && payload.botId !== null && String(payload.botId).trim() !== ''
    const hasGroupField = payload.groupId !== undefined && payload.groupId !== null && String(payload.groupId).trim() !== ''
    const hasRoomField = payload.roomId !== undefined && payload.roomId !== null && String(payload.roomId).trim() !== ''
    const specifiedCount = (hasTargetObj ? 1 : 0) + (hasBotField ? 1 : 0) + (hasGroupField ? 1 : 0) + (hasRoomField ? 1 : 0)
    if (specifiedCount > 1) {
      throw apiInvalid('Specify at most one direct target: target, botId, groupId, or roomId')
    }

    let directTarget = null
    if (hasTargetObj) {
      if (typeof payload.target !== 'object' || Array.isArray(payload.target)) {
        throw apiInvalid('target must be an object with { kind, id }')
      }
      const kind = String(payload.target.kind ?? '').trim()
      if (kind === 'bot') {
        const rawBot = String(payload.target.botId ?? payload.target.id ?? '').trim()
        if (!rawBot) throw apiInvalid('target.botId is required')
        const bot = rt.botOf(rawBot) ?? rt.findBot?.(rawBot)
        if (!bot) throw Object.assign(new Error('Bot not found'), { status: 404, code: 'bot/not-found' })
        directTarget = { kind: 'bot', botId: bot.id }
      } else if (kind === 'room' || kind === 'group') {
        const rawRoom = String(payload.target.roomId ?? payload.target.groupId ?? payload.target.id ?? '').trim()
        if (!rawRoom) throw apiInvalid('target.roomId is required')
        const room = rt.roomOf(rawRoom) ?? rt.findRooms?.(rawRoom)?.[0]
        if (!room) throw Object.assign(new Error('Group chat not found'), { status: 404, code: 'bot/not-found' })
        directTarget = { kind: 'room', roomId: room.id }
      } else {
        throw apiInvalid('target.kind must be "bot" or "group"')
      }
    } else if (hasBotField) {
      const rawBot = String(payload.botId).trim()
      const bot = rt.botOf(rawBot) ?? rt.findBot?.(rawBot)
      if (!bot) throw Object.assign(new Error('Bot not found'), { status: 404, code: 'bot/not-found' })
      directTarget = { kind: 'bot', botId: bot.id }
    } else if (hasGroupField || hasRoomField) {
      const rawGroupId = String(hasGroupField ? payload.groupId : payload.roomId).trim()
      const room = rt.roomOf(rawGroupId) ?? rt.findRooms?.(rawGroupId)?.[0]
      if (!room) throw Object.assign(new Error('Group chat not found'), { status: 404, code: 'bot/not-found' })
      directTarget = { kind: 'room', roomId: room.id }
    }

    return await acceptEvent({
      source: {
        kind: 'api',
        id: sourceId,
        name: String(payload.sourceName ?? tokenName ?? sourceId).slice(0, 100),
        actor: String(payload.actor ?? tokenName ?? keyId ?? '').slice(0, 100),
        actorTrusted: false,
      },
      trust: 'external_untrusted',
      eventType,
      threadKey,
      entityKey: entityKey || threadKey || sourceId,
      dedupeKey,
      title: String(payload.title ?? summary).slice(0, 240),
      summary,
      body,
      meta: {
        ...(payload.url ? { url: String(payload.url).slice(0, 500) } : {}),
        ...(keyId ? { keyId } : {}),
      },
      dryRun,
    }, { directTarget, principal })
  }

  // --- Silent next-turn context injection (`mode: 'context'`) ---
  // Consume the pending context queue BEFORE calling next(): downstream
  // `agent/pre-step` gates (parts.js part-switch forwarding, groups room
  // hand-over, task guards) may answer `{kind:'reject'}` — e.g. an earlier
  // part handing its input to a fresh part. Context consumed only after
  // `await next()` would be lost on a reject (the step never runs with the
  // injected messages, yet the queue entries are already dropped) and,
  // worse, appending to a step that inner gates already claimed/replayed
  // can duplicate prompts across the switch. Staging the items and only
  // appending them when the inner decision actually proceeds keeps both
  // the reject path (items re-queued for the successor part's next step)
  // and the proceed path (items ride this step) correct.
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    let staged = []
    try {
      staged = router.consumeContextForSession(agent?.id)
    } catch {
      staged = []
    }
    const restoreStaged = () => {
      try { router.restoreContext(staged) } catch { /* best effort */ }
      staged = []
    }
    let decision
    try {
      decision = await next()
    } catch (error) {
      restoreStaged()
      throw error
    }
    if (decision?.kind === 'reject' || signal?.aborted || !Array.isArray(decision?.messages)) {
      restoreStaged()
      return decision
    }
    if (staged.length === 0) return decision
    const injected = staged.map(item => createUserMessage({
      content: [
        { type: 'text', text: item.text },
        ...(Array.isArray(item.files) ? item.files.map(attachment => ({ type: 'file', attachment })) : []),
      ],
      source: item.sourceMeta,
    }))
    return {
      ...decision,
      messages: [...decision.messages, ...injected],
    }
  })

  // --- Internal session / stream / status hooks ---
  ctx.on('session/event', (session, event) => {
    internal.onSessionEvent({ session, event })
  })
  ctx.on('agent/status', ({ agent, status } = {}) => {
    internal.onAgentStatus({ agent, status })
  })
  ctx.on('agent/assistant-stream', ({ agent } = {}) => {
    internal.onAssistantStream({ agent })
  })

  rt.onSaved?.(() => {
    void internal.onStateSaved().catch(err => rt.warn?.('ds-bot: state watch diff failed: %s', err))
  })
  rt.onBotDelete?.(id => router.handleTargetRemoved('bot', id))
  rt.onRoomDelete?.(id => router.handleTargetRemoved('room', id))
  rt.addInboxSource?.(() => [...pauseAlerts, ...router.inboxItems()])

  // --- Register Bot native tools (`watch`, `unwatch`, `list_watches`, `read_event`) ---
  registerWatchTools(rt, { saveWatch, deleteWatch, router, eventLedger })

  // --- Frozen Local Channel Endpoints (via `rt.registerChannelRoutes`) ---
  const requireLocal = (remote) => {
    if (remote) {
      throw Object.assign(new Error('Events management is available on the host desktop only'), { code: 'bot/refused' })
    }
  }

  const eventsRoutes = () => ({
    // 1. Canonical Unified Watch API (frozen frontend contract)
    'events-watches-list': {
      readOnly: true,
      handler: ({ body, remote }) => {
        requireLocal(remote)
        const data = body ?? {}
        let targetKeyFilter = typeof data.targetKey === 'string' && data.targetKey !== '' ? data.targetKey : undefined
        if (!targetKeyFilter && data.target) {
          if (typeof data.target === 'string') targetKeyFilter = data.target
          else if (typeof data.target === 'object') {
            if (data.target.kind === 'bot' && data.target.botId) targetKeyFilter = `bot:${data.target.botId}`
            else if (data.target.kind === 'room' && data.target.roomId) targetKeyFilter = `room:${data.target.roomId}`
            else if (data.target.kind === 'user') targetKeyFilter = 'user'
          }
        }
        const watches = router.listWatches({
          isUser: true,
          kind: data.kind,
          status: data.status,
          targetKey: targetKeyFilter,
        })
        return { watches, summary: router.summarizeWatches(watches) }
      },
    },
    'events-watch-save': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        requireLocal(remote)
        await rt.load?.()
        const payload = body?.watch && typeof body.watch === 'object' && !Array.isArray(body.watch)
          ? body.watch
          : (body ?? {})
        const watch = await saveWatch(payload, { isUser: true })
        return { watch }
      },
    },
    'events-watch-toggle': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        requireLocal(remote)
        await rt.load?.()
        const watch = router.toggleWatch(String(body?.id ?? ''), Boolean(body?.enabled), { isUser: true })
        return { watch }
      },
    },
    'events-watch-resume': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        requireLocal(remote)
        await rt.load?.()
        const watch = router.resumeWatch(String(body?.id ?? ''), { isUser: true })
        return { watch }
      },
    },
    'events-watch-delete': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        requireLocal(remote)
        await rt.load?.()
        return deleteWatch(String(body?.id ?? ''), { isUser: true })
      },
    },
    'events-watch-poll': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        requireLocal(remote)
        await rt.load?.()
        return await pollWatch(String(body?.id ?? ''), { manual: true })
      },
    },
    'events-list': {
      readOnly: true,
      handler: ({ body, remote }) => {
        requireLocal(remote)
        const data = body ?? {}
        const events = eventLedger.listEvents({
          limit: data.limit,
          kind: data.kind,
          watchId: data.watchId,
          sourceId: typeof data.sourceId === 'string' && data.sourceId !== '' ? data.sourceId : undefined,
          threadKey: typeof data.threadKey === 'string' && data.threadKey !== '' ? data.threadKey : undefined,
          eventType: typeof data.eventType === 'string' && data.eventType !== '' ? data.eventType : undefined,
          privateBotId: typeof data.privateBotId === 'string' && data.privateBotId !== '' ? data.privateBotId : undefined,
          includeShared: data.includeShared !== false,
        })
        return { events }
      },
    },
    'events-read': {
      readOnly: true,
      handler: ({ body, remote }) => {
        requireLocal(remote)
        const id = String(body?.id ?? '').trim()
        if (!id) throw invalid('Event id is required')
        const event = eventLedger.readEvent(id, {
          privateBotId: typeof body?.privateBotId === 'string' && body.privateBotId !== '' ? body.privateBotId : undefined,
          includeShared: body?.includeShared !== false,
        })
        if (!event) throw Object.assign(new Error('Event not found'), { code: 'bot/not-found' })
        return { event }
      },
    },
    'events-dlq-list': {
      readOnly: true,
      handler: ({ body, remote }) => {
        requireLocal(remote)
        const items = router.listDeadLetters({ limit: body?.limit })
        return { items }
      },
    },
    'events-dlq-replay': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        requireLocal(remote)
        await rt.load?.()
        const res = await router.replayDeadLetter(String(body?.id ?? ''))
        const replayed = res.outcome === 'delivered' || res.outcome === 'context_queued' || res.outcome === 'notified'
        return { ok: true, replayed, outcome: res.outcome }
      },
    },

    // 2. Legacy compatibility aliases (`events-probes-*`, `events-subs-*`)
    'events-probes-list': {
      readOnly: true,
      handler: ({ remote }) => {
        requireLocal(remote)
        return router.listWatches({ isUser: true })
          .filter(w => EXTERNAL_WATCH_KINDS.has(w.kind))
          .map(w => ({ ...w, runtime: probes.readRuntime(w.id) }))
      },
    },
    'events-probe-save': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        requireLocal(remote)
        await rt.load?.()
        const watch = await saveWatch(body ?? {}, { isUser: true })
        return { ...watch, runtime: probes.readRuntime(watch.id) }
      },
    },
    'events-probe-toggle': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        requireLocal(remote)
        await rt.load?.()
        const watch = router.toggleWatch(String(body?.id ?? ''), Boolean(body?.enabled), { isUser: true })
        return { ...watch, runtime: probes.readRuntime(watch.id) }
      },
    },
    'events-probe-delete': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        requireLocal(remote)
        await rt.load?.()
        deleteWatch(String(body?.id ?? ''), { isUser: true })
        return { ok: true, id: String(body?.id ?? '') }
      },
    },
    'events-probe-poll': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        requireLocal(remote)
        await rt.load?.()
        const res = await pollWatch(String(body?.id ?? ''), { manual: true })
        return { ...res, eventsEmitted: res.emitted ?? 0 }
      },
    },
    'events-subs-list': {
      readOnly: true,
      handler: ({ remote }) => {
        requireLocal(remote)
        return router.listSubscriptions({ isUser: true })
      },
    },
    'events-sub-save': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        requireLocal(remote)
        await rt.load?.()
        return router.saveSubscription(body ?? {}, { isUser: true })
      },
    },
    'events-sub-delete': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        requireLocal(remote)
        await rt.load?.()
        return router.deleteSubscription(String(body?.id ?? ''), { isUser: true })
      },
    },
  })

  rt.registerChannelRoutes?.('events', eventsRoutes())
  if (typeof rt.imProactiveRoutes === 'function') {
    rt.registerChannelRoutes?.('im-proactive', rt.imProactiveRoutes())
  }

  // --- Host lock lifecycle effect ---
  ctx.effect(() => {
    let lastWritable = rt.readOnly?.() === undefined
    const sync = () => {
      const writable = rt.readOnly?.() === undefined
      if (writable !== lastWritable || writable) {
        lastWritable = writable
        probes.reconcile()
        internal.reconcile()
      }
    }
    const timer = setInterval(sync, LOCK_SYNC_MS)
    timer.unref?.()
    if (lastWritable) {
      probes.reconcile()
      internal.reconcile()
    }
    return () => {
      clearInterval(timer)
      probes.dispose()
      internal.dispose()
      router.dispose()
    }
  }, 'ds-bot: events')

  Object.assign(rt, {
    eventsIngest,
    eventsOnSessionSignal: signal => internal.onSessionSignal(signal),
    eventsOnRoomSignal: signal => internal.onRoomSignal(signal),
    events: {
      ledger: eventLedger,
      router,
      probes,
      internal,
      acceptEvent,
      saveWatch,
      deleteWatch,
      pollWatch,
      pauseAlerts,
      isReadOnly: () => rt.readOnly?.() !== undefined,
    },
  })
}
