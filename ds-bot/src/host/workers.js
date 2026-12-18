// Router + Worker Session runtime: keeps a Router Bot's primary thread clean and
// dispatches concrete work to isolated Worker Sessions (DS Bot-specialized DSH Sessions
// or local agent CLI Sessions) with bounded, structured reporting and warm follow-ups.
import { randomBytes } from 'node:crypto'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { HISTORY_TIMEOUT_MS, SOURCE_KIND } from './constants.js'
import { splitRef, stripReasoning, textOf } from './text.js'
import { within } from './folders.js'
import { output } from './tools.js'

export const WORK_MODES = Object.freeze(['direct', 'router'])
export const WORKER_STATUSES = Object.freeze(['running', 'needs_input', 'completed', 'failed', 'stopped'])
export const TERMINAL_WORKER_STATUSES = new Set(['completed', 'failed', 'stopped'])

export const DEFAULT_SYNC_WAIT_SEC = 15
export const MAX_SYNC_WAIT_SEC = 120
export const MAX_SUMMARY_CHARS = 500
export const MAX_ARTIFACT_ITEMS = 20
export const MAX_ARTIFACT_DETAIL_CHARS = 200
export const MAX_VERIFICATION_ITEMS = 12
export const MAX_VERIFICATION_CHARS = 200
export const MAX_OPEN_ISSUES = 10
export const MAX_ENVELOPE_CHARS = 1500
export const MAX_PROFILES = 32
export const MAX_RETAINED_WORKERS_PER_BOT = 40

const PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/

export const ROUTER_ALLOWED_TOOLS = Object.freeze(new Set([
  // Worker orchestration
  'worker_start',
  'worker_send',
  'worker_inspect',
  'worker_stop',
  'worker_list',
  // User UI & secrets (mediated by primary thread only)
  'ask_user',
  'show_view',
  'request_secret',
  'list_secrets',
  // Memory & own history
  'bot_remember',
  'bot_forget',
  'bot_recall',
  'read_own_chat',
  'read_group_chat',
  // Team coordination & roster
  'list_bots',
  'delegate_work',
  'ask_back',
  'answer_work',
  'cancel_work',
  'note_bot',
  'stop_bot',
  'create_bot',
  'update_bot',
  'list_bot_models',
  'create_group',
  'update_group',
  'delete_group',
  'post_to_group',
  'group_todo',
  'group_relay',
  'list_capabilities',
]))

export const ROUTER_ONLY_TOOLS = Object.freeze([
  'worker_start',
  'worker_send',
  'worker_inspect',
  'worker_stop',
  'worker_list',
])

export const WORKER_ONLY_TOOLS = Object.freeze([
  'worker_report',
  'worker_ask_router',
])

export const WORKER_HIDDEN_TEAM_TOOLS = Object.freeze([
  ...ROUTER_ONLY_TOOLS,
  'ask_user',
  'show_view',
  'request_secret',
  'create_bot',
  'update_bot',
  'create_group',
  'update_group',
  'delete_group',
  'delegate_work',
  'ask_back',
  'answer_work',
  'cancel_work',
  'note_bot',
  'stop_bot',
  'post_to_group',
  'group_todo',
  'group_relay',
  'bot_remember',
  'bot_forget',
  'save_capability',
  'delete_capability',
  'attach_capability',
  'detach_capability',
  'prepare_ds_bot_issue',
])

const trimString = (value, max = 500) => {
  if (typeof value !== 'string') return ''
  const clean = value.replace(/\r\n/g, '\n').trim()
  if (clean.length <= max) return clean
  return `${clean.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

export function cleanWorkMode(value) {
  if (value === undefined) return undefined
  if (value === null || value === '' || value === 'direct') return 'direct'
  if (value === 'router') return 'router'
  throw Object.assign(new Error('Choose workMode "direct" or "router"'), { code: 'bot/invalid' })
}

export function normalizeWorkerConfig(raw) {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw Object.assign(new Error('workerConfig must be an object'), { code: 'bot/invalid' })
  }
  const out = {}
  if (typeof raw.defaultModel === 'string' && raw.defaultModel.trim() !== '') {
    out.defaultModel = raw.defaultModel.trim()
  }
  if (typeof raw.defaultEffort === 'string' && raw.defaultEffort.trim() !== '') {
    out.defaultEffort = raw.defaultEffort.trim()
  }
  if (typeof raw.defaultPreset === 'string' && raw.defaultPreset.trim() !== '') {
    out.defaultPreset = raw.defaultPreset.trim()
  }
  if (raw.syncWaitSec !== undefined && raw.syncWaitSec !== null && raw.syncWaitSec !== '') {
    const n = Number(raw.syncWaitSec)
    if (!Number.isFinite(n) || n < 0 || n > MAX_SYNC_WAIT_SEC) {
      throw Object.assign(new Error(`syncWaitSec must be a number from 0 to ${MAX_SYNC_WAIT_SEC}`), { code: 'bot/invalid' })
    }
    out.syncWaitSec = Math.round(n)
  }
  if (raw.profiles !== undefined) {
    if (!Array.isArray(raw.profiles)) {
      throw Object.assign(new Error('workerConfig.profiles must be an array'), { code: 'bot/invalid' })
    }
    if (raw.profiles.length > MAX_PROFILES) {
      throw Object.assign(new Error(`workerConfig.profiles supports at most ${MAX_PROFILES} profiles`), { code: 'bot/invalid' })
    }
    const seen = new Set()
    const profiles = []
    for (const item of raw.profiles) {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) {
        throw Object.assign(new Error('Each worker profile must be an object'), { code: 'bot/invalid' })
      }
      const id = typeof item.id === 'string' ? item.id.trim().toLowerCase() : ''
      if (!PROFILE_ID_RE.test(id)) {
        throw Object.assign(new Error(`Invalid worker profile id "${item.id ?? ''}": use lowercase letters, digits, "-" or "_"`), { code: 'bot/invalid' })
      }
      if (seen.has(id)) {
        throw Object.assign(new Error(`Duplicate worker profile id "${id}"`), { code: 'bot/invalid' })
      }
      seen.add(id)
      const model = typeof item.model === 'string' ? item.model.trim() : ''
      if (model === '') {
        throw Object.assign(new Error(`Worker profile "${id}" must specify a model or local agent ref`), { code: 'bot/invalid' })
      }
      const name = trimString(item.name || id, 48)
      const description = trimString(item.description || '', 160)
      const effort = typeof item.effort === 'string' && item.effort.trim() !== '' ? item.effort.trim() : undefined
      const agentPreset = typeof item.agentPreset === 'string' && item.agentPreset.trim() !== '' ? item.agentPreset.trim() : undefined
      profiles.push({
        id,
        name,
        ...(description ? { description } : {}),
        model,
        ...(effort ? { effort } : {}),
        ...(agentPreset ? { agentPreset } : {}),
      })
    }
    if (profiles.length > 0) out.profiles = profiles
  }
  return out
}

export function normalizeWorkerReport(raw = {}, { structured = true } = {}) {
  const status = ['completed', 'blocked', 'needs_input', 'failed'].includes(raw.status) ? raw.status : 'completed'
  const summary = trimString(raw.summary ?? '', MAX_SUMMARY_CHARS)
  const artifacts = []
  if (Array.isArray(raw.artifacts)) {
    for (const item of raw.artifacts.slice(0, MAX_ARTIFACT_ITEMS)) {
      if (typeof item === 'string') {
        const detail = trimString(item, MAX_ARTIFACT_DETAIL_CHARS)
        if (detail) artifacts.push({ detail })
      } else if (item && typeof item === 'object') {
        const path = typeof item.path === 'string' ? trimString(item.path, 240) : undefined
        const label = typeof item.label === 'string' ? trimString(item.label, 80) : undefined
        const detail = trimString(item.detail ?? item.summary ?? '', MAX_ARTIFACT_DETAIL_CHARS)
        if (path || label || detail) {
          artifacts.push({
            ...(path ? { path } : {}),
            ...(label ? { label } : {}),
            ...(detail ? { detail } : {}),
          })
        }
      }
    }
  }
  const verification = Array.isArray(raw.verification)
    ? raw.verification.slice(0, MAX_VERIFICATION_ITEMS).map(v => trimString(String(v ?? ''), MAX_VERIFICATION_CHARS)).filter(Boolean)
    : typeof raw.verification === 'string' && raw.verification.trim() !== ''
      ? [trimString(raw.verification, MAX_VERIFICATION_CHARS)]
      : []
  const openIssues = Array.isArray(raw.open_issues ?? raw.openIssues)
    ? (raw.open_issues ?? raw.openIssues).slice(0, MAX_OPEN_ISSUES).map(v => trimString(String(v ?? ''), MAX_VERIFICATION_CHARS)).filter(Boolean)
    : []
  const question = trimString(raw.question ?? '', 300)
  return {
    status,
    summary: summary || (status === 'failed' ? 'Worker failed without summary.' : 'Completed.'),
    ...(artifacts.length > 0 ? { artifacts } : {}),
    ...(verification.length > 0 ? { verification } : {}),
    ...(openIssues.length > 0 ? { openIssues } : {}),
    ...(question ? { question } : {}),
    structured,
    updatedAt: Date.now(),
  }
}

export function buildFallbackWorkerReport(rawText, { failed = false, errorMessage = '' } = {}) {
  const cleaned = stripReasoning(String(rawText ?? '')).replace(/```[\s\S]*?```/g, '[code block]').replace(/\s+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  const base = failed
    ? (errorMessage || cleaned || 'Worker turn failed.')
    : (cleaned || 'Worker finished with no text output.')
  const truncated = base.length > MAX_SUMMARY_CHARS
  return {
    ...normalizeWorkerReport({
      status: failed ? 'failed' : 'completed',
      summary: base,
    }, { structured: false }),
    ...(truncated ? { truncated: true } : {}),
  }
}

export function formatWorkerEnvelope(worker) {
  const report = worker.report
  const lines = [
    `[Worker ${worker.id} · ${worker.title} · ${worker.status}]`,
    `Executor: ${worker.model} (${worker.engine === 'local_cli' ? 'local CLI' : 'DSH'})${worker.profileId ? ` [profile:${worker.profileId}]` : ''}`,
  ]
  if (report?.summary) lines.push(`Summary: ${report.summary}`)
  if (report?.artifacts?.length) {
    lines.push('Artifacts:')
    for (const art of report.artifacts.slice(0, 8)) {
      const head = art.path || art.label || ''
      lines.push(`- ${head}${head && art.detail ? ': ' : ''}${art.detail ?? ''}`.trim())
    }
  }
  if (report?.verification?.length) {
    lines.push('Verification:')
    for (const v of report.verification.slice(0, 5)) lines.push(`- ${v}`)
  }
  if (report?.openIssues?.length) {
    lines.push('Open issues:')
    for (const issue of report.openIssues.slice(0, 4)) lines.push(`- ${issue}`)
  }
  if (worker.pendingQuestion?.question || report?.question) {
    lines.push(`Needs input: ${worker.pendingQuestion?.question ?? report.question}`)
    if (worker.pendingQuestion?.options?.length) {
      lines.push(`Options: ${worker.pendingQuestion.options.join(' | ')}`)
    }
  }
  if (worker.error?.message && !report?.summary?.includes(worker.error.message)) {
    lines.push(`Error (${worker.error.code || 'ERROR'}): ${trimString(worker.error.message, 200)}`)
  }
  if (report?.truncated) {
    lines.push(`Note: Full log archived; call worker_inspect(worker_id="${worker.id}", include_transcript=true) only if you need details.`)
  }
  const text = lines.join('\n')
  return text.length <= MAX_ENVELOPE_CHARS ? text : `${text.slice(0, MAX_ENVELOPE_CHARS - 1).trimEnd()}…`
}

export function buildWorkerPrompt({ title, goal, deliverable, context, workDir }) {
  const sections = [
    `# Worker Task: ${title}`,
    `## Goal\n${goal}`,
  ]
  if (deliverable) sections.push(`## Expected Deliverable\n${deliverable}`)
  if (context) sections.push(`## Relevant Context\n${context}`)
  if (workDir) sections.push(`## Working Directory\n${workDir}`)
  sections.push([
    '## Completion Contract',
    '- Execute the task directly and verify your work where applicable.',
    '- When done (or blocked), call `worker_report` with a concise, exact summary (<= 500 chars), concrete artifacts, and verification evidence.',
    '- If you need a user decision or missing information that you cannot determine, call `worker_ask_router` and pause.',
    '- Do not write long prose narratives; keep final output strictly factual and concise.',
  ].join('\n'))
  return sections.join('\n\n')
}

export function isRouterBot(bot) {
  return bot?.workMode === 'router'
}

export function install(rt) {
  const { ctx, state } = rt
  let disposed = false

  // Per-worker live turn waiters: workerId -> Set<{ resolve, timer }>
  const runWaiters = new Map()
  // Track which workers already called worker_report or worker_ask_router in the active turn.
  const reportedInRun = new Map() // workerId -> number (runCount)
  // Track latest assistant text emitted during a worker turn.
  const lastTurnText = new Map() // sessionId -> string

  ctx.effect?.(() => () => {
    disposed = true
    for (const set of runWaiters.values()) {
      for (const waiter of set) {
        clearTimeout(waiter.timer)
        waiter.resolve({ timedOut: true })
      }
    }
    runWaiters.clear()
    reportedInRun.clear()
    lastTurnText.clear()
  }, 'ds-bot: workers cleanup')

  const workersMap = () => {
    state.workers ??= {}
    return state.workers
  }

  const workerById = (workerId) => {
    if (typeof workerId !== 'string' || workerId === '') return undefined
    const map = workersMap()
    return Object.hasOwn(map, workerId) ? map[workerId] : undefined
  }

  const workerBySession = (sessionId) => {
    const owner = rt.workerOwners?.get(sessionId)
    if (owner !== undefined) return workerById(owner.workerId)
    for (const worker of Object.values(workersMap())) {
      if (worker?.sessionId === sessionId) return worker
    }
    return undefined
  }

  const isWorkerSession = (sessionId) => rt.workerOwners?.has(sessionId) === true

  const isRouterPrimarySession = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return false
    if (isWorkerSession(sessionId)) return false
    const bot = rt.botOf?.(rt.selfOf?.(sessionId))
    return isRouterBot(bot)
  }

  const getWorkerConfig = () => {
    try {
      return normalizeWorkerConfig(state.prefs?.workerConfig ?? {}) ?? {}
    } catch {
      return {}
    }
  }

  const workerSyncWaitSec = (explicit) => {
    if (explicit !== undefined && explicit !== null && explicit !== '') {
      const n = Number(explicit)
      if (Number.isFinite(n)) return Math.max(0, Math.min(MAX_SYNC_WAIT_SEC, Math.round(n)))
    }
    const cfg = getWorkerConfig()
    return cfg.syncWaitSec !== undefined ? cfg.syncWaitSec : DEFAULT_SYNC_WAIT_SEC
  }

  const notifyWaiters = (workerId, payload) => {
    const set = runWaiters.get(workerId)
    if (!set || set.size === 0) return
    runWaiters.delete(workerId)
    for (const waiter of set) {
      clearTimeout(waiter.timer)
      waiter.resolve(payload)
    }
  }

  const waitForWorkerSettle = (workerId, waitSec) => {
    if (waitSec <= 0) return Promise.resolve({ timedOut: true })
    const worker = workerById(workerId)
    if (!worker || worker.status !== 'running') return Promise.resolve({ timedOut: false, worker })
    return new Promise((resolve) => {
      const entry = {
        resolve,
        timer: setTimeout(() => {
          const set = runWaiters.get(workerId)
          set?.delete(entry)
          if (set && set.size === 0) runWaiters.delete(workerId)
          resolve({ timedOut: true, worker: workerById(workerId) })
        }, waitSec * 1000),
      }
      entry.timer.unref?.()
      let set = runWaiters.get(workerId)
      if (!set) {
        set = new Set()
        runWaiters.set(workerId, set)
      }
      set.add(entry)
    })
  }

  // Resolve target model/preset/effort from team-wide unified workerConfig + optional overrides.
  async function resolveExecutor({ profileId, model, effort, workDir }) {
    const cfg = getWorkerConfig()
    let matchedProfile
    if (typeof profileId === 'string' && profileId.trim() !== '') {
      const wanted = profileId.trim().toLowerCase()
      matchedProfile = (cfg.profiles ?? []).find(p => p.id === wanted || p.name.toLowerCase() === wanted)
      if (!matchedProfile) {
        const available = (cfg.profiles ?? []).map(p => p.id).join(', ')
        throw new Error(`Unknown worker profile "${profileId}".${available ? ` Available profiles: ${available}` : ' No named worker profiles are configured yet.'}`)
      }
    }
    const rawModel = (typeof model === 'string' && model.trim() !== '')
      ? model.trim()
      : (matchedProfile?.model ?? cfg.defaultModel ?? state.prefs?.defaultBotModel ?? rt.cachedDefault?.())
    if (!rawModel) {
      throw new Error('No model or local agent is configured for Worker Sessions. Configure a default Worker executor in Settings → General → Worker routing.')
    }
    const resolvedModel = await rt.resolveModel(rawModel, { cwd: workDir }).catch(() => rawModel)
    const isLocal = rt.isLocalAgentRef?.(resolvedModel) === true
    const resolvedEffort = effort ?? matchedProfile?.effort ?? cfg.defaultEffort
    const resolvedPreset = isLocal ? undefined : (matchedProfile?.agentPreset ?? cfg.defaultPreset)
    return {
      profileId: matchedProfile?.id,
      model: resolvedModel,
      engine: isLocal ? 'local_cli' : 'dsh',
      ...(resolvedEffort ? { effort: resolvedEffort } : {}),
      ...(resolvedPreset ? { agentPreset: resolvedPreset } : {}),
    }
  }

  async function resolveWorkerDir(bot, roomId, requestedDir) {
    const room = roomId ? rt.roomOf?.(roomId) : undefined
    const baseDir = room?.workDir ?? bot.workDir ?? rt.teamFolder?.()
    if (requestedDir === undefined || requestedDir === null || String(requestedDir).trim() === '') {
      return baseDir
    }
    const cleaned = await rt.cleanWorkDir(String(requestedDir).trim())
    if (!cleaned) return baseDir
    if (bot.private === true && bot.workDir) {
      const realTarget = await rt.real(cleaned)
      const realBase = await rt.real(bot.workDir)
      if (!within(realTarget, realBase)) {
        throw new Error(`${bot.name} is a private Bot; its Worker Sessions must stay inside ${bot.workDir}.`)
      }
    }
    if (room?.workDir) {
      const realTarget = await rt.real(cleaned)
      const realRoom = await rt.real(room.workDir)
      if (!within(realTarget, realRoom)) {
        throw new Error(`Worker Sessions inside group "${room.name}" must stay inside ${room.workDir}.`)
      }
    }
    return cleaned
  }

  function pruneRetainedWorkers(botId) {
    const map = workersMap()
    const terminal = Object.values(map)
      .filter(w => w?.botId === botId && TERMINAL_WORKER_STATUSES.has(w.status))
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    if (terminal.length <= MAX_RETAINED_WORKERS_PER_BOT) return
    for (const stale of terminal.slice(MAX_RETAINED_WORKERS_PER_BOT)) {
      delete map[stale.id]
      if (stale.sessionId) {
        void ctx.workspaceRegistry?.archiveSession?.(stale.sessionId, { stopActivity: true }).catch(() => {})
      }
    }
  }

  async function dispatchToWorkerSession(worker, promptText, { steer = false } = {}) {
    const sessionId = worker.sessionId
    const parsed = splitRef(worker.model)
    if (parsed?.provider && parsed?.model && typeof rt.selectSessionModel === 'function') {
      let reasoningEffort
      if (worker.effort) {
        reasoningEffort = await rt.resolveEffort?.(worker.model, worker.effort, { cwd: worker.workDir }).catch(() => undefined)
      }
      await rt.selectSessionModel(sessionId, {
        provider: parsed.provider,
        model: parsed.model,
        ...(reasoningEffort ? { reasoningEffort } : {}),
      }, { force: false, modelScope: { cwd: worker.workDir } })
    }
    const message = createUserMessage({
      content: [{ type: 'text', text: promptText }],
      source: {
        kind: SOURCE_KIND.BOT,
        workerId: worker.id,
        botId: worker.botId,
        ...(worker.roomId ? { roomId: worker.roomId } : {}),
      },
    })
    const run = async () => {
      const agent = await rt.resolveAgent(sessionId)
      rt.hideBotUnusedTools?.(agent)
      const running = rt.running?.(sessionId) === true
      if (running && steer) {
        if (typeof ctx.sessionController?.steer === 'function') {
          await ctx.sessionController.steer(sessionId, [message])
        } else {
          agent.inject([message])
        }
        return
      }
      if (typeof ctx.sessionController?.prompt === 'function') {
        await ctx.sessionController.prompt(sessionId, [message])
      } else {
        await agent.prompt([message])
      }
    }
    await (rt.withSessionLease ? rt.withSessionLease(sessionId, run) : run())
  }

  async function notifyParentRouter(worker, reason) {
    if (disposed || !worker) return
    const parentSessionId = worker.roomId
      ? (rt.roomOf?.(worker.roomId)?.sessions?.[worker.botId] ?? worker.parentSessionId)
      : (rt.chatOf?.(worker.botId) ?? worker.parentSessionId)
    if (!parentSessionId) return
    const envelope = formatWorkerEnvelope(worker)
    const prefix = reason === 'needs_input'
      ? `[Worker ${worker.id} needs input — reply with worker_send or ask the user first]`
      : `[Worker ${worker.id} finished — synthesize concisely for the user]`
    const body = `${prefix}\n${envelope}`
    if (typeof rt.deliver === 'function') {
      await rt.deliver({
        toId: worker.botId,
        sessionId: parentSessionId,
        ...(worker.roomId ? { roomId: worker.roomId } : {}),
        role: 'worker-report',
        fromName: `Worker ${worker.title}`,
        note: `${worker.title} (${worker.status})`,
        text: body,
        wake: true,
      }).catch(error => rt.warn?.('ds-bot: notifying parent router for worker %s failed: %s', worker.id, error))
      return
    }
    const agent = await rt.resolveAgent(parentSessionId).catch(() => undefined)
    if (!agent) return
    const msg = createUserMessage({
      content: [{ type: 'text', text: body }],
      source: { kind: SOURCE_KIND.BOT, workerId: worker.id },
    })
    if (typeof ctx.sessionController?.prompt === 'function') {
      await ctx.sessionController.prompt(parentSessionId, [msg]).catch(() => {})
    } else {
      await agent.prompt([msg]).catch(() => {})
    }
  }

  async function startWorker({
    botId,
    parentSessionId,
    roomId,
    title,
    goal,
    deliverable,
    context,
    profile,
    model,
    effort,
    workDir,
    waitSec,
  }) {
    const readOnly = rt.readOnly?.()
    if (readOnly !== undefined) throw new Error(readOnly)
    const bot = rt.botOf?.(botId)
    if (!bot) throw new Error('Unknown Bot')
    const cleanTitle = trimString(title || goal || 'Worker', 64)
    const cleanGoal = trimString(goal || '', 4000)
    if (!cleanGoal) throw new Error('Worker goal is required')
    const cleanDeliverable = trimString(deliverable || '', 1200)
    const cleanContext = trimString(context || '', 4000)

    const dir = await resolveWorkerDir(bot, roomId, workDir)
    const executor = await resolveExecutor({ profileId: profile, model, effort, workDir: dir })

    const workerId = `ws_${randomBytes(4).toString('hex')}`
    const sessionTitle = `${bot.name} · ${cleanTitle}`
    const sessionId = await rt.createSession(sessionTitle, {
      dir,
      bot,
      model: executor.model,
      agentPreset: executor.agentPreset,
    })

    const now = Date.now()
    const worker = {
      id: workerId,
      botId: bot.id,
      parentSessionId: parentSessionId ?? rt.chatOf?.(bot.id),
      ...(roomId ? { roomId } : {}),
      sessionId,
      title: cleanTitle,
      goal: cleanGoal,
      ...(cleanDeliverable ? { deliverable: cleanDeliverable } : {}),
      ...(executor.profileId ? { profileId: executor.profileId } : {}),
      model: executor.model,
      engine: executor.engine,
      ...(executor.effort ? { effort: executor.effort } : {}),
      ...(executor.agentPreset ? { agentPreset: executor.agentPreset } : {}),
      ...(dir ? { workDir: dir } : {}),
      status: 'running',
      createdAt: now,
      updatedAt: now,
      runCount: 1,
    }
    workersMap()[workerId] = worker
    rt.reindex?.()
    await rt.save()

    const promptText = buildWorkerPrompt({
      title: cleanTitle,
      goal: cleanGoal,
      deliverable: cleanDeliverable,
      context: cleanContext,
      workDir: dir,
    })

    try {
      await dispatchToWorkerSession(worker, promptText)
    } catch (error) {
      worker.status = 'failed'
      worker.updatedAt = Date.now()
      worker.finishedAt = worker.updatedAt
      worker.error = { code: error?.code ?? 'WORKER_DISPATCH_FAILED', message: trimString(error?.message ?? String(error), 300) }
      worker.report = buildFallbackWorkerReport('', { failed: true, errorMessage: worker.error.message })
      await rt.save()
      return { worker, settled: true, envelope: formatWorkerEnvelope(worker) }
    }

    const syncSec = workerSyncWaitSec(waitSec)
    const outcome = await waitForWorkerSettle(workerId, syncSec)
    const latest = workerById(workerId) ?? worker
    if (!outcome.timedOut && latest.status !== 'running') {
      latest.syncDeliveredRun = latest.runCount
      await rt.save()
      return { worker: latest, settled: true, envelope: formatWorkerEnvelope(latest) }
    }
    return {
      worker: latest,
      settled: false,
      envelope: `[Worker ${latest.id} · ${latest.title} · running]\nExecutor: ${latest.model} (${latest.engine === 'local_cli' ? 'local CLI' : 'DSH'})\nRunning asynchronously. End your turn or dispatch more workers; you will be woken with a concise report when it finishes or needs input.`,
    }
  }

  async function sendWorker({ botId, roomId, workerId, message, waitSec }) {
    const readOnly = rt.readOnly?.()
    if (readOnly !== undefined) throw new Error(readOnly)
    const worker = workerById(workerId)
    if (!worker || (botId && worker.botId !== botId)) {
      throw new Error(`Unknown worker "${workerId}"`)
    }
    if (roomId && worker.roomId && worker.roomId !== roomId) {
      throw new Error(`Worker "${workerId}" belongs to another group chat`)
    }
    const text = trimString(message ?? '', 4000)
    if (!text) throw new Error('Message for worker_send is required')

    const wasRunning = worker.status === 'running'
    delete worker.pendingQuestion
    delete worker.error
    worker.status = 'running'
    worker.runCount = (worker.runCount ?? 1) + 1
    worker.updatedAt = Date.now()
    delete worker.finishedAt
    rt.reindex?.()
    await rt.save()

    const promptText = [
      '# Follow-up from Router',
      text,
      '',
      'Call `worker_report` with your updated concise result when done, or `worker_ask_router` if blocked.',
    ].join('\n')

    try {
      await dispatchToWorkerSession(worker, promptText, { steer: wasRunning })
    } catch (error) {
      worker.status = 'failed'
      worker.updatedAt = Date.now()
      worker.finishedAt = worker.updatedAt
      worker.error = { code: error?.code ?? 'WORKER_SEND_FAILED', message: trimString(error?.message ?? String(error), 300) }
      worker.report = buildFallbackWorkerReport('', { failed: true, errorMessage: worker.error.message })
      await rt.save()
      return { worker, settled: true, envelope: formatWorkerEnvelope(worker) }
    }

    const syncSec = workerSyncWaitSec(waitSec)
    const outcome = await waitForWorkerSettle(worker.id, syncSec)
    const latest = workerById(worker.id) ?? worker
    if (!outcome.timedOut && latest.status !== 'running') {
      latest.syncDeliveredRun = latest.runCount
      await rt.save()
      return { worker: latest, settled: true, envelope: formatWorkerEnvelope(latest) }
    }
    return {
      worker: latest,
      settled: false,
      envelope: `[Worker ${latest.id} · ${latest.title} · running]\nFollow-up delivered (run #${latest.runCount}). You will receive a concise report when it completes.`,
    }
  }

  async function stopWorker({ botId, roomId, workerId, reason = '' }) {
    const readOnly = rt.readOnly?.()
    if (readOnly !== undefined) throw new Error(readOnly)
    const worker = workerById(workerId)
    if (!worker || (botId && worker.botId !== botId)) {
      throw new Error(`Unknown worker "${workerId}"`)
    }
    if (roomId && worker.roomId && worker.roomId !== roomId) {
      throw new Error(`Worker "${workerId}" belongs to another group chat`)
    }
    const sid = worker.sessionId
    worker.status = 'stopped'
    worker.updatedAt = Date.now()
    worker.finishedAt = worker.updatedAt
    delete worker.pendingQuestion
    if (reason) {
      worker.report = normalizeWorkerReport({
        status: 'blocked',
        summary: `Stopped: ${trimString(reason, 200)}`,
      }, { structured: true })
    }
    rt.cancelApprovals?.(sid)
    try {
      if (typeof ctx.sessionController?.abort === 'function') {
        await ctx.sessionController.abort(sid)
      } else {
        const live = rt.liveAgent?.(sid)
        await live?.abort?.()
      }
    } catch {}
    notifyWaiters(worker.id, { timedOut: false, worker })
    await rt.save()
    return worker
  }

  async function readWorkerTranscript(worker, { limit = 30 } = {}) {
    const sid = worker?.sessionId
    if (!sid) return []
    const bounded = Math.max(1, Math.min(80, Number(limit) || 30))
    const rows = []
    const pushEvent = (ev) => {
      if (!ev || typeof ev !== 'object') return
      const type = ev.type
      if (type === 'message' || type === 'message/append' || type === 'message/user' || type === 'message/assistant') {
        const msg = ev.data?.message ?? ev.message ?? ev.data
        const role = msg?.role ?? (type === 'message/user' ? 'user' : 'assistant')
        if (role === 'tool' || role === 'toolResult') {
          const name = msg?.toolName ?? msg?.name ?? 'tool'
          rows.push({ kind: 'tool', name, status: msg?.isError === true ? 'error' : 'done', time: ev.timestamp ?? ev.time })
          return
        }
        const rawContent = typeof msg?.content === 'string' ? msg.content : textOf(msg?.content)
        const text = trimString(stripReasoning(rawContent ?? ''), 600)
        if (text) rows.push({ kind: role, text, time: ev.timestamp ?? ev.time })
        return
      }
      if (type === 'tool/call' || type === 'tool_call') {
        const name = ev.data?.name ?? ev.name ?? 'tool'
        rows.push({ kind: 'tool', name, status: 'call', time: ev.timestamp ?? ev.time })
      } else if (type === 'tool/result' || type === 'tool_result') {
        const name = ev.data?.name ?? ev.name ?? 'tool'
        const isError = ev.data?.isError === true || ev.isError === true
        rows.push({ kind: 'tool', name, status: isError ? 'error' : 'done', time: ev.timestamp ?? ev.time })
      }
    }
    try {
      if (typeof rt.eventsBackwards === 'function' && typeof ctx.sessionController?.page === 'function') {
        const collected = []
        for await (const ev of rt.eventsBackwards(sid, AbortSignal.timeout(HISTORY_TIMEOUT_MS), 3)) {
          collected.push(ev)
          if (collected.length >= bounded * 3) break
        }
        for (const ev of collected.reverse()) {
          pushEvent(ev)
          if (rows.length >= bounded) break
        }
        return rows.slice(-bounded)
      }
      const history = typeof ctx.sessionController?.history === 'function'
        ? await ctx.sessionController.history(sid, { limit: bounded, signal: AbortSignal.timeout(HISTORY_TIMEOUT_MS) })
        : undefined
      const events = Array.isArray(history?.events) ? history.events : (Array.isArray(history) ? history : [])
      for (const ev of events.slice(-bounded)) pushEvent(ev)
      return rows
    } catch {
      return []
    }
  }

  async function readWorkerLog({ botId, workerId, limit = 40 }) {
    const worker = workerById(workerId)
    if (!worker || (botId && worker.botId !== botId)) {
      throw new Error(`Unknown worker "${workerId}"`)
    }
    const entries = await readWorkerTranscript(worker, { limit })
    return {
      worker: projectWorker(worker),
      entries,
    }
  }

  function listWorkers({ botId, roomId, includeFinished = true } = {}) {
    return Object.values(workersMap())
      .filter((w) => {
        if (!w) return false
        if (botId && w.botId !== botId) return false
        if (roomId !== undefined) {
          if ((w.roomId ?? undefined) !== (roomId || undefined)) return false
        }
        if (!includeFinished && TERMINAL_WORKER_STATUSES.has(w.status)) return false
        return true
      })
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  }

  function projectWorker(w) {
    if (!w) return undefined
    return {
      id: w.id,
      botId: w.botId,
      sessionId: w.sessionId,
      ...(w.roomId ? { roomId: w.roomId } : {}),
      title: w.title,
      goal: w.goal,
      ...(w.deliverable ? { deliverable: w.deliverable } : {}),
      ...(w.profileId ? { profileId: w.profileId } : {}),
      model: w.model,
      engine: w.engine,
      ...(w.workDir ? { workDir: w.workDir } : {}),
      status: w.status,
      createdAt: w.createdAt,
      updatedAt: w.updatedAt,
      ...(w.finishedAt ? { finishedAt: w.finishedAt } : {}),
      runCount: w.runCount ?? 1,
      ...(w.report ? { report: w.report } : {}),
      ...(w.pendingQuestion ? { pendingQuestion: w.pendingQuestion } : {}),
      ...(w.error ? { error: w.error } : {}),
    }
  }

  function publicWorkersOf(botId) {
    return listWorkers({ botId, includeFinished: true }).slice(0, 20).map(projectWorker)
  }

  async function cleanupWorkersForBot(botId) {
    const map = workersMap()
    const owned = Object.values(map).filter(w => w?.botId === botId)
    for (const worker of owned) {
      notifyWaiters(worker.id, { timedOut: false, worker })
      rt.cancelApprovals?.(worker.sessionId)
      delete map[worker.id]
      if (worker.sessionId) {
        void ctx.workspaceRegistry?.archiveSession?.(worker.sessionId, { stopActivity: true }).catch(() => {})
      }
    }
    if (owned.length > 0) rt.reindex?.()
  }

  async function cleanupWorkersForRoom(roomId, botId) {
    const map = workersMap()
    const owned = Object.values(map).filter(w => w?.roomId === roomId && (botId === undefined || w.botId === botId))
    for (const worker of owned) {
      notifyWaiters(worker.id, { timedOut: false, worker })
      rt.cancelApprovals?.(worker.sessionId)
      delete map[worker.id]
      if (worker.sessionId) {
        void ctx.workspaceRegistry?.archiveSession?.(worker.sessionId, { stopActivity: true }).catch(() => {})
      }
    }
    if (owned.length > 0) rt.reindex?.()
  }

  // Listen for Worker Session turn lifecycle events to synthesize fallback reports and wake Router.
  ctx.on('session/event', (session, event) => {
    const sid = session?.id
    if (!sid || !isWorkerSession(sid)) return
    const worker = workerBySession(sid)
    if (!worker) return

    if (event.type === 'message' || event.type === 'message/append' || event.type === 'message/assistant') {
      const msg = event.data?.message ?? event.message ?? event.data
      if (msg?.role === 'assistant') {
        const text = typeof msg?.content === 'string' ? msg.content : textOf(msg?.content)
        if (typeof text === 'string' && text.trim() !== '') lastTurnText.set(sid, text)
      }
      return
    }

    if (event.type === 'turn/error') {
      if (worker.status === 'stopped') return
      const err = event.data?.error ?? event.error
      const message = trimString(err?.message ?? String(err ?? 'Worker turn failed'), 300)
      const code = typeof err?.code === 'string' ? err.code : 'WORKER_TURN_ERROR'
      worker.status = 'failed'
      worker.updatedAt = Date.now()
      worker.finishedAt = worker.updatedAt
      worker.error = { code, message }
      if (reportedInRun.get(worker.id) !== worker.runCount) {
        worker.report = buildFallbackWorkerReport(lastTurnText.get(sid) ?? '', { failed: true, errorMessage: message })
      }
      lastTurnText.delete(sid)
      const hadWaiter = (runWaiters.get(worker.id)?.size ?? 0) > 0
      notifyWaiters(worker.id, { timedOut: false, worker })
      pruneRetainedWorkers(worker.botId)
      void rt.save().then(() => {
        if (!hadWaiter && worker.syncDeliveredRun !== worker.runCount) {
          void notifyParentRouter(worker, 'failed')
        }
      }).catch(() => {})
      return
    }

    if (event.type === 'turn/end') {
      if (worker.status === 'stopped') {
        lastTurnText.delete(sid)
        return
      }
      const alreadyReported = reportedInRun.get(worker.id) === worker.runCount
      if (!alreadyReported) {
        const raw = lastTurnText.get(sid) ?? event.data?.text ?? ''
        worker.report = buildFallbackWorkerReport(raw)
        worker.status = 'completed'
        worker.finishedAt = Date.now()
      } else if (worker.status === 'running') {
        worker.status = worker.pendingQuestion ? 'needs_input' : (worker.report?.status === 'failed' ? 'failed' : 'completed')
        if (worker.status !== 'needs_input') worker.finishedAt = Date.now()
      }
      worker.updatedAt = Date.now()
      lastTurnText.delete(sid)
      const hadWaiter = (runWaiters.get(worker.id)?.size ?? 0) > 0
      notifyWaiters(worker.id, { timedOut: false, worker })
      pruneRetainedWorkers(worker.botId)
      void rt.save().then(() => {
        if (!hadWaiter && worker.syncDeliveredRun !== worker.runCount) {
          void notifyParentRouter(worker, worker.status === 'needs_input' ? 'needs_input' : 'completed')
        }
      }).catch(() => {})
    }
  })

  // --- Router & Worker tools ---

  rt.teamTools.push(defineTool({
    name: 'worker_start',
    description: 'Start an isolated Worker Session (DSH or local agent CLI) to execute a task, command, search, or edit. Returns a concise structured report when done (or immediately with worker_id if the task takes longer than the sync wait window).',
    parameters: {
      title: { type: 'string', required: true, description: 'Short task title shown in the Dynamic Island (e.g., "Fix login tests")' },
      goal: { type: 'string', required: true, description: 'Exact objective for the Worker Session to accomplish' },
      deliverable: { type: 'string', description: 'Expected concrete deliverable and verification requirements' },
      context: { type: 'string', description: 'Minimal relevant context (file paths, constraints, prior decisions); never dump raw chat history' },
      profile: { type: 'string', description: 'Optional named worker profile id from the team unified worker configuration' },
      model: { type: 'string', description: 'Optional explicit model or local agent ref (e.g. "provider/model" or "local-codex-cli/default")' },
      work_dir: { type: 'string', description: 'Optional working directory override (absolute path within allowed scope)' },
      wait_sec: { type: 'number', description: `Optional synchronous wait window in seconds (0-${MAX_SYNC_WAIT_SEC}; 0 returns immediately)` },
    },
    output,
    async execute(args, exec) {
      const sid = exec.agent?.session?.id ?? exec.agent?.id
      const botId = rt.selfOf?.(sid)
      const bot = rt.botOf?.(botId)
      if (!bot || !isRouterBot(bot) || isWorkerSession(sid)) {
        throw new Error('worker_start is only available in a Router Bot primary thread')
      }
      const roomId = rt.groupOwners?.get(sid)?.roomId
      const result = await startWorker({
        botId: bot.id,
        parentSessionId: sid,
        roomId,
        title: args.title,
        goal: args.goal,
        deliverable: args.deliverable,
        context: args.context,
        profile: args.profile,
        model: args.model,
        workDir: args.work_dir,
        waitSec: args.wait_sec,
      })
      return result.envelope
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'worker_send',
    description: 'Send a follow-up instruction, revision, or user answer to an existing Worker Session (resuming it transparently even after completion or idle eviction).',
    parameters: {
      worker_id: { type: 'string', required: true, description: 'Target worker id (e.g. ws_a1b2c3d4)' },
      message: { type: 'string', required: true, description: 'Concise follow-up instruction or answer' },
      wait_sec: { type: 'number', description: `Optional synchronous wait window in seconds (0-${MAX_SYNC_WAIT_SEC})` },
    },
    output,
    async execute(args, exec) {
      const sid = exec.agent?.session?.id ?? exec.agent?.id
      const botId = rt.selfOf?.(sid)
      const bot = rt.botOf?.(botId)
      if (!bot || !isRouterBot(bot) || isWorkerSession(sid)) {
        throw new Error('worker_send is only available in a Router Bot primary thread')
      }
      const roomId = rt.groupOwners?.get(sid)?.roomId
      const result = await sendWorker({
        botId: bot.id,
        roomId,
        workerId: args.worker_id,
        message: args.message,
        waitSec: args.wait_sec,
      })
      return result.envelope
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'worker_inspect',
    description: 'Inspect a Worker Session status, latest structured report, and optionally a bounded recent transcript when you need extra evidence.',
    parameters: {
      worker_id: { type: 'string', required: true, description: 'Target worker id' },
      include_transcript: { type: 'boolean', description: 'Include bounded recent steps/messages (default false to keep primary context clean)' },
      limit: { type: 'number', description: 'Maximum transcript entries when include_transcript is true (default 15, max 40)' },
    },
    output,
    async execute(args, exec) {
      const sid = exec.agent?.session?.id ?? exec.agent?.id
      const botId = rt.selfOf?.(sid)
      const worker = workerById(args.worker_id)
      if (!worker || worker.botId !== botId) throw new Error(`Unknown worker "${args.worker_id}"`)
      const lines = [formatWorkerEnvelope(worker)]
      if (args.include_transcript === true) {
        const entries = await readWorkerTranscript(worker, { limit: Math.min(40, Number(args.limit) || 15) })
        if (entries.length > 0) {
          lines.push('', 'Recent steps:')
          for (const row of entries) {
            if (row.kind === 'tool') lines.push(`- [tool:${row.name}] ${row.status}`)
            else lines.push(`- [${row.kind}] ${trimString(row.text, 240)}`)
          }
        }
      }
      return lines.join('\n')
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'worker_stop',
    description: 'Stop a running Worker Session immediately without affecting the primary thread or sibling workers.',
    parameters: {
      worker_id: { type: 'string', required: true, description: 'Target worker id' },
      reason: { type: 'string', description: 'Optional short reason' },
    },
    output,
    async execute(args, exec) {
      const sid = exec.agent?.session?.id ?? exec.agent?.id
      const botId = rt.selfOf?.(sid)
      const roomId = rt.groupOwners?.get(sid)?.roomId
      const stopped = await stopWorker({ botId, roomId, workerId: args.worker_id, reason: args.reason })
      return `Stopped worker ${stopped.id} (${stopped.title}).`
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'worker_list',
    description: 'List active and recent Worker Sessions for this Bot (with status, executor, and concise summary).',
    parameters: {
      include_finished: { type: 'boolean', description: 'Include completed/failed/stopped workers available for follow-up (default true)' },
    },
    output,
    async execute(args, exec) {
      const sid = exec.agent?.session?.id ?? exec.agent?.id
      const botId = rt.selfOf?.(sid)
      const roomId = rt.groupOwners?.get(sid)?.roomId
      const items = listWorkers({ botId, roomId, includeFinished: args.include_finished !== false }).slice(0, 20)
      if (items.length === 0) return 'No Worker Sessions yet.'
      return items.map((w) => {
        const summary = w.report?.summary ? ` — ${trimString(w.report.summary, 140)}` : ''
        return `- ${w.id} [${w.status}] "${w.title}" (${w.model})${summary}`
      }).join('\n')
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'worker_report',
    description: 'Submit your final precise, concise structured report back to the Router primary thread. Call this before finishing your Worker turn.',
    parameters: {
      status: { type: 'string', required: true, description: 'One of: completed, blocked, needs_input, failed' },
      summary: { type: 'string', required: true, description: `Exact, concise outcome summary (<= ${MAX_SUMMARY_CHARS} chars, no fluff)` },
      artifacts: {
        type: 'array',
        description: 'Key concrete artifacts: list of { path?, label?, detail } or short strings',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', description: 'Optional file path or URL' },
            label: { type: 'string', description: 'Optional short label' },
            detail: { type: 'string', description: 'Concise factual detail' },
          },
        },
      },
      verification: {
        type: 'array',
        description: 'Objective verification commands and results (or explicit unverified notes)',
        items: { type: 'string' },
      },
      open_issues: {
        type: 'array',
        description: 'Remaining blockers or caveats, if any',
        items: { type: 'string' },
      },
      question: { type: 'string', description: 'Single concise question if status is needs_input or blocked' },
    },
    output,
    async execute(args, exec) {
      const sid = exec.agent?.session?.id ?? exec.agent?.id
      const worker = workerBySession(sid)
      if (!worker) throw new Error('worker_report is only available inside a Worker Session')
      const report = normalizeWorkerReport(args, { structured: true })
      worker.report = report
      worker.updatedAt = Date.now()
      reportedInRun.set(worker.id, worker.runCount ?? 1)
      if (report.status === 'needs_input') {
        worker.status = 'needs_input'
        worker.pendingQuestion = {
          question: report.question || report.summary,
          askedAt: Date.now(),
        }
      } else if (report.status === 'failed') {
        worker.status = 'failed'
        worker.finishedAt = worker.updatedAt
      } else {
        worker.status = 'completed'
        worker.finishedAt = worker.updatedAt
        delete worker.pendingQuestion
      }
      await rt.save()
      return `Report recorded (${report.status}). End your turn now.`
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'worker_ask_router',
    description: 'Pause this Worker Session and ask the Router primary thread (which may answer directly or ask the user) before continuing.',
    parameters: {
      question: { type: 'string', required: true, description: 'Single precise question needed to proceed' },
      options: { type: 'array', description: 'Optional concise choices (strings)', items: { type: 'string' } },
      context: { type: 'string', description: 'Optional minimal factual context for the decision' },
    },
    output,
    async execute(args, exec) {
      const sid = exec.agent?.session?.id ?? exec.agent?.id
      const worker = workerBySession(sid)
      if (!worker) throw new Error('worker_ask_router is only available inside a Worker Session')
      const question = trimString(args.question ?? '', 300)
      if (!question) throw new Error('question is required')
      const options = Array.isArray(args.options)
        ? args.options.slice(0, 6).map(item => trimString(String(item ?? ''), 80)).filter(Boolean)
        : undefined
      worker.status = 'needs_input'
      worker.updatedAt = Date.now()
      worker.pendingQuestion = {
        question,
        ...(options?.length ? { options } : {}),
        askedAt: worker.updatedAt,
      }
      worker.report = normalizeWorkerReport({
        status: 'needs_input',
        summary: trimString(args.context ? `${question} (${args.context})` : question, MAX_SUMMARY_CHARS),
        question,
      }, { structured: true })
      reportedInRun.set(worker.id, worker.runCount ?? 1)
      await rt.save()
      return 'Question sent to Router. End your turn now and wait for the answer.'
    },
  }))

  // Prompt section helper for unified worker profiles directory visible to Router primary thread.
  function formatWorkerProfilesForPrompt() {
    const cfg = getWorkerConfig()
    const lines = []
    if (cfg.defaultModel) {
      const kind = rt.isLocalAgentRef?.(cfg.defaultModel) ? 'local CLI' : 'DSH'
      lines.push(`- Default worker executor: ${cfg.defaultModel} (${kind})`)
    }
    for (const p of cfg.profiles ?? []) {
      const kind = rt.isLocalAgentRef?.(p.model) ? 'local CLI' : 'DSH'
      lines.push(`- Profile "${p.id}" (${p.name}): ${p.model} (${kind})${p.description ? ` — ${p.description}` : ''}`)
    }
    return lines.join('\n')
  }

  Object.assign(rt, {
    workerById,
    workerBySession,
    isWorkerSession,
    isRouterPrimarySession,
    getWorkerConfig,
    startWorker,
    sendWorker,
    stopWorker,
    listWorkers,
    readWorkerLog,
    publicWorkersOf,
    cleanupWorkersForBot,
    cleanupWorkersForRoom,
    formatWorkerProfilesForPrompt,
  })
}

export function workerRoutes(rt) {
  return {
    'worker-list': {
      readOnly: true,
      handler: async ({ body }) => {
        await rt.load()
        const botId = typeof body?.botId === 'string' && body.botId !== '' ? body.botId : undefined
        const roomId = typeof body?.roomId === 'string' && body.roomId !== '' ? body.roomId : undefined
        if (botId !== undefined && rt.botOf?.(botId) === undefined) {
          throw Object.assign(new Error('Unknown Bot'), { code: 'bot/not-found' })
        }
        return {
          workers: rt.listWorkers({ botId, roomId, includeFinished: body?.includeFinished !== false })
            .slice(0, 30)
            .map(w => ({
              id: w.id,
              botId: w.botId,
              sessionId: w.sessionId,
              ...(w.roomId ? { roomId: w.roomId } : {}),
              title: w.title,
              goal: w.goal,
              ...(w.deliverable ? { deliverable: w.deliverable } : {}),
              ...(w.profileId ? { profileId: w.profileId } : {}),
              model: w.model,
              engine: w.engine,
              ...(w.workDir ? { workDir: w.workDir } : {}),
              status: w.status,
              createdAt: w.createdAt,
              updatedAt: w.updatedAt,
              ...(w.finishedAt ? { finishedAt: w.finishedAt } : {}),
              runCount: w.runCount ?? 1,
              ...(w.report ? { report: w.report } : {}),
              ...(w.pendingQuestion ? { pendingQuestion: w.pendingQuestion } : {}),
              ...(w.error ? { error: w.error } : {}),
            })),
        }
      },
    },
    'worker-read': {
      readOnly: true,
      handler: async ({ body }) => {
        await rt.load()
        const botId = typeof body?.botId === 'string' && body.botId !== '' ? body.botId : undefined
        const workerId = String(body?.workerId ?? '').trim()
        if (!workerId) throw Object.assign(new Error('workerId is required'), { code: 'bot/invalid' })
        return rt.readWorkerLog({ botId, workerId, limit: Number(body?.limit) || 40 })
      },
    },
    'worker-send': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        const botId = typeof body?.botId === 'string' && body.botId !== '' ? body.botId : undefined
        const workerId = String(body?.workerId ?? '').trim()
        const message = String(body?.message ?? '').trim()
        if (!workerId || !message) {
          throw Object.assign(new Error('workerId and message are required'), { code: 'bot/invalid' })
        }
        const res = await rt.sendWorker({
          botId,
          workerId,
          message,
          waitSec: body?.waitSec !== undefined ? Number(body.waitSec) : 0,
        })
        return { worker: res.worker, settled: res.settled }
      },
    },
    'worker-stop': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        const botId = typeof body?.botId === 'string' && body.botId !== '' ? body.botId : undefined
        const workerId = String(body?.workerId ?? '').trim()
        if (!workerId) throw Object.assign(new Error('workerId is required'), { code: 'bot/invalid' })
        const worker = await rt.stopWorker({
          botId,
          workerId,
          reason: typeof body?.reason === 'string' ? body.reason : 'Stopped by user',
        })
        return { worker }
      },
    },
  }
}
