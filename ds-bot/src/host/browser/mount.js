// Registers one browser plugin's tools. ds-bot passes a key function that resolves
// the Bot; a standalone package can pass the Session id instead.
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { openIsolatedBotBrowser } from './worker-client.js'
import { gateScope } from './gate.js'

export const browserOutput = {
  schema: {
    oneOf: [
      { type: 'string' },
      {
        type: 'object',
        properties: {
          text: { type: 'string', required: true },
          image: { type: 'string' },
          attachment: {
            type: 'object',
            properties: {
              attachmentId: { type: 'string', required: true },
              mediaType: { type: 'string', required: true },
              bytes: { type: 'number' },
              width: { type: 'number' },
              height: { type: 'number' },
              name: { type: 'string' },
            },
            additionalProperties: true,
          },
        },
        additionalProperties: false,
      },
    ],
  },
  render(_args, value) {
    if (value && typeof value === 'object') {
      const blocks = [{ type: 'text', text: String(value.text ?? '') }]
      // Image blocks must reference a stored attachment; a raw base64 payload is
      // not a valid content block and breaks the session's transport encoding.
      if (value.attachment) blocks.push({ type: 'image', attachment: value.attachment })
      return blocks
    }
    return [{ type: 'text', text: String(value) }]
  },
}

// Tool bodies return screenshot bytes; the model-facing result must carry the
// stored attachment instead, since content blocks cannot inline image data.
async function saveShot(ctx, value) {
  if (!value || typeof value !== 'object' || typeof value.image !== 'string') return value
  const attachments = ctx.get('attachments')
  if (typeof attachments?.saveImage === 'function') {
    try {
      const attachment = await attachments.saveImage({
        mediaType: 'image/jpeg',
        data: Buffer.from(value.image, 'base64'),
        name: 'Browser screenshot',
      })
      return { text: value.text, attachment }
    } catch (error) {
      ctx.logger?.warn?.('ds-bot: screenshot could not be stored: %s', error?.message ?? error)
    }
  }
  return { text: `${value.text ?? ''} (The screenshot could not be attached.)` }
}

const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60_000
const DEFAULT_MAX_SESSIONS = 4
const DEFAULT_CAP_RECLAIM_DELAY_MS = 30_000

/**
 * @param {any} ctx
 * @param {{ toolDefs: any[], defineTool: Function, keyOf: (exec: any) => Promise<string|undefined>, profileRoot: string, downloadRoot?: string, downloadRoots?: (botId: string) => Promise<string[]>, uploadRoots?: (botId: string) => Promise<string[]>, headless: boolean, preferSystemBrowser?: boolean, resolveDriverOptions?: () => { connect?: Function, headless?: boolean, preferSystemBrowser?: boolean, controlsSidebarPane?: boolean }, playwrightUrl?: string, executablePath?: string, actionTimeout?: number, downloadGraceMs?: number, idleTimeoutMs?: number, maxSessions?: number, capReclaimDelayMs?: number, authorize?: (exec: any, botId: string, action: any) => Promise<void>, canHandoff?: (exec: any) => boolean, completeFor?: (exec: any) => Function, connect?: (botId: string, downloadRoots?: string[]) => Promise<string>, getHold?: (botId: string) => any, onHold?: (botId: string, hold: any) => void, subscribeHolds?: (listener: (botId: string, hold: any) => void) => (() => void) | undefined, setControlling?: (botId: string, active: boolean) => void, onPreStep?: (fn: (payload: { agent: any, signal?: AbortSignal }) => Promise<void>) => (() => void) | undefined, openSession?: typeof openIsolatedBotBrowser, api?: object, register?: (tool: any) => void }} options
 */
export function mountBrowserPlugin(ctx, { toolDefs, defineTool, keyOf, profileRoot, downloadRoot, downloadRoots, uploadRoots, headless, preferSystemBrowser = false, resolveDriverOptions, playwrightUrl, executablePath, actionTimeout, downloadGraceMs, idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS, maxSessions = DEFAULT_MAX_SESSIONS, capReclaimDelayMs = Math.min(idleTimeoutMs || DEFAULT_IDLE_TIMEOUT_MS, DEFAULT_CAP_RECLAIM_DELAY_MS), authorize, canHandoff, completeFor, connect, getHold, onHold, subscribeHolds, setControlling, onPreStep, openSession = openIsolatedBotBrowser, api, register }) {
  const sessions = new Map()
  const closingSessions = new Map()
  const openedSessions = new Map()
  const pendingCalls = new Map()
  const inFlight = new Map()
  // A Bot's turn can think for a while between browser tool calls; keep the pane
  // locked for every Session with an open turn that used this Bot's browser.
  const turnLeases = new Map()
  const controllingBots = new Set()
  const idleTimers = new Map()
  const lastUsed = new Map()
  const lastActiveAt = new Map()
  const overflowProtectedUntil = new Map()
  let capReclaimTimer = null
  let useSeq = 0
  let disposed = false
  let resettingCount = 0
  const names = new Set(toolDefs.map(tool => tool.name))
  const currentDriver = () => {
    const dyn = typeof resolveDriverOptions === 'function' ? resolveDriverOptions() : null
    return {
      connect: dyn && 'connect' in dyn ? dyn.connect : connect,
      headless: dyn && 'headless' in dyn ? dyn.headless : headless,
      preferSystemBrowser: dyn && 'preferSystemBrowser' in dyn ? Boolean(dyn.preferSystemBrowser) : Boolean(preferSystemBrowser),
      controlsSidebarPane: dyn && 'controlsSidebarPane' in dyn ? Boolean(dyn.controlsSidebarPane) : true,
    }
  }
  const isBusy = botId => (inFlight.get(botId) ?? 0) > 0 || pendingCalls.has(botId)
  const isLeased = botId => (turnLeases.get(botId)?.size ?? 0) > 0
  const isHeld = botId => Boolean(getHold ? getHold(botId) : openedSessions.get(botId)?.hold)
  const hasOpenTurn = (session) => {
    if (!session) return false
    const agents = ctx.get?.('agents')
    if (typeof agents?.turnBoundaryOf === 'function') {
      try {
        const boundary = agents.turnBoundaryOf(session)
        return boundary?.openTurnStartSeq !== null && boundary?.openTurnStartSeq !== undefined
      } catch {
        return false
      }
    }
    if (typeof session.eventAt === 'function' && Number.isInteger(session.seq) && session.seq > 0) {
      for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
        const event = session.eventAt(seq)
        if (event?.type === 'turn/start') return true
        if (event?.type === 'turn/end') return false
      }
    }
    return false
  }
  const sessionIdOf = session => session?.header?.id ?? session?.id
  const endSessionLease = (sessionId) => {
    if (sessionId === undefined || sessionId === null) return
    for (const [botId, sessionIds] of [...turnLeases]) {
      if (!sessionIds.delete(sessionId)) continue
      if (sessionIds.size === 0) turnLeases.delete(botId)
      syncControlling(botId)
    }
  }
  const tracksControlling = typeof setControlling === 'function'
  const acquireTurnLease = (botId, exec) => {
    if (!tracksControlling || !currentDriver().controlsSidebarPane) return
    const session = exec?.agent?.session
    if (!hasOpenTurn(session)) return
    const sessionId = sessionIdOf(session)
    if (sessionId === undefined || sessionId === null) return
    let sessionIds = turnLeases.get(botId)
    if (!sessionIds) { sessionIds = new Set(); turnLeases.set(botId, sessionIds) }
    sessionIds.add(sessionId)
  }
  const syncControlling = (botId, forceIdle = false) => {
    if (!tracksControlling) return
    const active = !forceIdle && !disposed && ((currentDriver().controlsSidebarPane && (isBusy(botId) || isLeased(botId))) || (resettingCount > 0 && controllingBots.has(botId))) && !getHold?.(botId)
    if (active) {
      if (!controllingBots.has(botId)) {
        controllingBots.add(botId)
        try { setControlling(botId, true) } catch { /* ignore */ }
      }
    } else if (controllingBots.delete(botId)) {
      try { setControlling(botId, false) } catch { /* ignore */ }
    }
  }
  const clearIdle = botId => {
    const timer = idleTimers.get(botId)
    if (timer !== undefined) {
      clearTimeout(timer)
      idleTimers.delete(botId)
    }
  }
  const clearCapReclaim = () => {
    if (capReclaimTimer !== null) {
      clearTimeout(capReclaimTimer)
      capReclaimTimer = null
    }
  }
  const clearAllIdle = () => {
    for (const timer of idleTimers.values()) clearTimeout(timer)
    idleTimers.clear()
    clearCapReclaim()
  }
  const trackClosing = (botId, entry) => {
    const prev = closingSessions.get(botId) ?? Promise.resolve()
    const done = prev
      .then(() => Promise.resolve(entry).then(s => s.close(), () => {}).catch(() => {}))
      .finally(() => {
        if (closingSessions.get(botId) === done) closingSessions.delete(botId)
      })
    closingSessions.set(botId, done)
    return done
  }
  const evictSession = botId => {
    clearIdle(botId)
    lastUsed.delete(botId)
    lastActiveAt.delete(botId)
    overflowProtectedUntil.delete(botId)
    openedSessions.delete(botId)
    const entry = sessions.get(botId)
    if (entry === undefined) return
    sessions.delete(botId)
    void trackClosing(botId, entry)
  }
  const scheduleIdle = botId => {
    clearIdle(botId)
    if (currentDriver().connect || disposed || !idleTimeoutMs || idleTimeoutMs <= 0 || !sessions.has(botId)) return
    const timer = setTimeout(() => {
      idleTimers.delete(botId)
      if (disposed || !sessions.has(botId)) return
      if (isBusy(botId) || isHeld(botId)) {
        scheduleIdle(botId)
        return
      }
      evictSession(botId)
    }, idleTimeoutMs)
    timer.unref?.()
    idleTimers.set(botId, timer)
  }
  const touch = botId => {
    lastUsed.set(botId, ++useSeq)
    lastActiveAt.set(botId, Date.now())
    if (!isBusy(botId)) scheduleIdle(botId)
  }
  const enforceSessionCap = (protectBotId, targetSize = maxSessions - 1, minIdleMs = 0) => {
    if (currentDriver().connect || !maxSessions || maxSessions <= 0 || sessions.size <= targetSize) return
    const now = Date.now()
    for (const [id, until] of overflowProtectedUntil) {
      if (until <= now) overflowProtectedUntil.delete(id)
    }
    const victims = [...sessions.keys()]
      .filter(id => id !== protectBotId
        && !isBusy(id)
        && !isHeld(id)
        && (overflowProtectedUntil.get(id) ?? 0) <= now
        && (minIdleMs <= 0 || (now - (lastActiveAt.get(id) ?? 0)) >= minIdleMs))
      .sort((a, b) => (lastUsed.get(a) ?? 0) - (lastUsed.get(b) ?? 0))
    for (const victimId of victims) {
      if (sessions.size <= targetSize) break
      evictSession(victimId)
    }
  }
  // When concurrent multi-Bot calls briefly exceed maxSessions, never tear down a
  // just-finished Bot's session (which would invalidate its fresh page snapshot before
  // its next click). Instead, trim excess idle LRU sessions after `capReclaimDelayMs`.
  const scheduleCapReclaim = (delayMs = capReclaimDelayMs) => {
    if (currentDriver().connect || disposed || !maxSessions || maxSessions <= 0 || sessions.size <= maxSessions) {
      clearCapReclaim()
      return
    }
    if (capReclaimTimer !== null) return
    const wait = Math.max(1, delayMs)
    capReclaimTimer = setTimeout(() => {
      capReclaimTimer = null
      if (disposed || sessions.size <= maxSessions) return
      enforceSessionCap(undefined, maxSessions, capReclaimDelayMs)
      if (sessions.size > maxSessions) {
        const now = Date.now()
        let nextWait = capReclaimDelayMs
        for (const id of sessions.keys()) {
          if (isBusy(id) || isHeld(id)) continue
          const idleRemaining = capReclaimDelayMs - (now - (lastActiveAt.get(id) ?? 0))
          const protectRemaining = (overflowProtectedUntil.get(id) ?? 0) - now
          const remaining = Math.max(idleRemaining, protectRemaining)
          if (remaining > 0 && remaining < nextWait) nextWait = remaining
        }
        scheduleCapReclaim(Math.max(1, nextWait))
      }
    }, wait)
    capReclaimTimer.unref?.()
  }
  // Tool results persist their rendered blocks, so changing render() cannot fix
  // old screenshots. Replace only this plugin's malformed image blocks through
  // DSH's public surface API, keeping the original log for the transcript.
  // Track the highest checked seq per Session so subsequent steps skip already-verified nodes.
  // Surface replacements splice higher seqs in place (incrementing replaceGeneration), so the
  // O(1) fast path requires tail stability and unchanged replaceGeneration/contentGeneration.
  const canReplaceInTurn = (session) => {
    if (session === undefined) return false
    const agents = ctx.get?.('agents')
    if (typeof agents?.turnBoundaryOf === 'function') {
      try {
        const boundary = agents.turnBoundaryOf(session)
        return boundary?.openTurnStartSeq !== null && boundary?.openTurnStartSeq !== undefined
      } catch {
        return false
      }
    }
    if (typeof session.eventAt === 'function' && Number.isInteger(session.seq) && session.seq > 0) {
      for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
        const ev = session.eventAt(seq)
        if (ev?.type === 'turn/start') return true
        if (ev?.type === 'turn/end') return false
      }
    }
    return true
  }
  const checkedState = new WeakMap()
  const repairLegacyScreenshots = async ({ agent, signal }) => {
    if (disposed || signal?.aborted) return
    const session = agent?.session
    if (!session) return
    const nodes = session.surface?.nodes ?? []
    if (nodes.length === 0) return
    const prev = checkedState.get(session)
    const replaceGen = session.surface?.replaceGeneration
    const contentGen = session.surface?.contentGeneration
    const lastSeq = nodes.at(-1)
    if (
      prev !== undefined
      && typeof replaceGen === 'number'
      && prev.replaceGen === replaceGen
      && prev.contentGen === contentGen
      && prev.nodesLen === nodes.length
      && prev.lastSeq === lastSeq
    ) return
    const through = prev?.through ?? -1
    let changed = false
    let highest = through
    let initialMax = through
    let skippedUnowned = false
    let abortedOrClosed = false
    const replacedSeqs = new Set()
    const snapshot = nodes.slice()
    for (const seq of snapshot) {
      if (disposed || signal?.aborted) {
        abortedOrClosed = true
        break
      }
      if (seq > initialMax) initialMax = seq
      if (seq <= through) continue
      const event = session.eventAt?.(seq)
      if (!event || event.type !== 'tool/result') {
        if (seq > highest) highest = seq
        continue
      }
      if (!event.sourceEventSeqs?.some(source => names.has(session.eventAt(source)?.data?.name))) {
        if (seq > highest) highest = seq
        continue
      }
      const message = session.deriveEventMessage(event)
      if (!message.content.some(block => block.type === 'image' && !block.attachment && typeof block.data === 'string')) {
        if (seq > highest) highest = seq
        continue
      }
      if (!canReplaceInTurn(session)) {
        abortedOrClosed = true
        break
      }
      if (!await keyOf({ agent })) { skippedUnowned = true; continue }
      if (disposed || signal?.aborted || !canReplaceInTurn(session)) {
        abortedOrClosed = true
        break
      }
      const content = []
      for (const block of message.content) {
        if (block.type !== 'image' || block.attachment || typeof block.data !== 'string') { content.push(block); continue }
        const saved = await saveShot(ctx, { text: '', image: block.data })
        content.push(saved.attachment
          ? { type: 'image', attachment: saved.attachment, ...(block.offloaded ? { offloaded: true } : {}) }
          : { type: 'text', text: saved.text.trim() })
      }
      if (disposed || signal?.aborted || !canReplaceInTurn(session)) {
        abortedOrClosed = true
        break
      }
      const replacement = session.append('tool/result', { ...event.data, message: { ...message, content } }, {
        surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq],
      })
      if (seq > highest) highest = seq
      if (typeof replacement?.seq === 'number') {
        replacedSeqs.add(replacement.seq)
        if (replacement.seq > highest) highest = replacement.seq
      }
      changed = true
    }
    if (!skippedUnowned && !abortedOrClosed) {
      const updated = session.surface?.nodes ?? nodes
      const sawConcurrent = updated.some(seq => seq > initialMax && !replacedSeqs.has(seq))
      if (sawConcurrent) {
        // An unrelated event arrived while awaiting keyOf/saveShot: only mark the initial
        // snapshot as checked and leave the O(1) fast path uncached so the next step inspects it.
        checkedState.set(session, { through: initialMax })
      } else {
        checkedState.set(session, {
          through: highest,
          replaceGen: session.surface?.replaceGeneration,
          contentGen: session.surface?.contentGeneration,
          nodesLen: updated.length,
          lastSeq: updated.at(-1),
        })
      }
    }
    if (changed) await ctx.sessions.flush(session)
  }
  const offPreStep = typeof onPreStep === 'function'
    ? onPreStep(repairLegacyScreenshots)
    : ctx.on?.('agent/pre-step', async ({ agent, signal }, next) => {
      await repairLegacyScreenshots({ agent, signal })
      return next()
    }, { prepend: true })
  let offSessionEvent = null
  let offAgentDisposed = null
  if (tracksControlling) {
    try {
      offSessionEvent = ctx.on?.('session/event', (session, event) => {
        if (event?.type === 'turn/end') endSessionLease(sessionIdOf(session))
      }) ?? null
      offAgentDisposed = ctx.on?.('agent/disposed', (payload) => {
        const agent = payload?.agent ?? payload
        endSessionLease(sessionIdOf(agent?.session) ?? agent?.id)
      }) ?? null
    } catch { /* listener registration is best-effort in minimal test contexts */ }
  }
  const unsubscribeHolds = subscribeHolds?.((botId, hold) => {
    // A released hold resumes controlling right away if tools or the turn lease are still active.
    if (hold != null) {
      if (hold.by === 'user') turnLeases.delete(botId)
      syncControlling(botId, true)
    } else syncControlling(botId)
    if (hold?.by === 'user') {
      // CDP relay detaches the session while leaving the desktop webview open, and headless
      // sessions (including headless-shell fallback when headed was requested) have no
      // user-visible window; only a visible standalone Chromium window must stay open.
      const drv = currentDriver()
      const actualHeadless = openedSessions.get(botId)?.headless ?? (drv.headless !== false)
      if (drv.connect || actualHeadless) {
        evictSession(botId)
      } else {
        clearIdle(botId)
      }
      return
    }
    if (hold == null && sessions.has(botId) && !isBusy(botId)) scheduleIdle(botId)
  })
  let closing = null
  const closeAll = () => {
    if (closing) return closing
    disposed = true
    turnLeases.clear()
    for (const botId of [...controllingBots]) syncControlling(botId, true)
    clearAllIdle()
    lastUsed.clear()
    lastActiveAt.clear()
    overflowProtectedUntil.clear()
    openedSessions.clear()
    closing = (async () => {
      try { offPreStep?.() } catch { /* ignore */ }
      try { offSessionEvent?.() } catch { /* ignore */ }
      try { offAgentDisposed?.() } catch { /* ignore */ }
      try { unsubscribeHolds?.() } catch { /* ignore */ }
      const open = [...sessions.entries()]
      sessions.clear()
      const tracked = open.map(([botId, session]) => trackClosing(botId, session))
      await Promise.all([...new Set([...closingSessions.values(), ...tracked])])
    })()
    return closing
  }
  const offEffect = ctx.effect(() => () => closeAll(), 'ds-bot: browser plugin')

  async function resetSessions() {
    resettingCount += 1
    const leasesAtReset = new Map(turnLeases)
    clearAllIdle()
    lastUsed.clear()
    lastActiveAt.clear()
    overflowProtectedUntil.clear()
    openedSessions.clear()
    const open = [...sessions.entries()]
    sessions.clear()
    const tracked = open.map(([botId, session]) => trackClosing(botId, session))
    try {
      await Promise.allSettled([...new Set([...closingSessions.values(), ...tracked])])
    } finally {
      resettingCount = Math.max(0, resettingCount - 1)
      // Hold sidebar pane control until every closing session has finished disconnecting
      // so user input cannot race with an in-flight session teardown, without wiping
      // leases acquired by newer calls after reset started.
      for (const [botId, lease] of leasesAtReset) {
        if (turnLeases.get(botId) === lease) turnLeases.delete(botId)
      }
      if (resettingCount === 0) {
        for (const botId of [...controllingBots]) syncControlling(botId)
      }
    }
  }

  // Closes a Bot's browser and removes its profile directory; used when the Bot is deleted.
  async function drop(botId) {
    turnLeases.delete(botId)
    syncControlling(botId, true)
    clearIdle(botId)
    lastUsed.delete(botId)
    lastActiveAt.delete(botId)
    overflowProtectedUntil.delete(botId)
    openedSessions.delete(botId)
    const session = sessions.get(botId)
    sessions.delete(botId)
    if (session !== undefined) await trackClosing(botId, session)
    else if (closingSessions.has(botId)) await closingSessions.get(botId)
    await rm(join(profileRoot, botId), { recursive: true, force: true }).catch(() => {})
  }

  const registerTool = register ?? (tool => ctx.tools.register(tool))
  try {
    for (const spec of toolDefs) {
      registerTool(defineTool({
        name: spec.name,
        description: spec.description,
        parameters: spec.parameters ?? {},
        output: browserOutput,
        async execute(args, exec) {
          const botId = await keyOf(exec)
          if (!botId) return 'Only Bots on the team have a browser.'
          exec.signal?.throwIfAborted()
          if (disposed) throw new Error('The browser plugin is closed.')
          if (getHold?.(botId)?.by === 'user') throw new Error('The user has taken over this browser. Wait for them to give it back.')
          const complete = spec.needsComplete ? completeFor?.(exec) : undefined
          if (spec.needsComplete) {
            if (typeof complete !== 'function') throw new Error('browser_task needs a Bot session model')
            complete.validate?.()
          }
          inFlight.set(botId, (inFlight.get(botId) ?? 0) + 1)
          syncControlling(botId)
          clearIdle(botId)
          lastUsed.set(botId, ++useSeq)
          lastActiveAt.set(botId, Date.now())
          try {
            const drv = currentDriver()
            let session = sessions.get(botId)
            if (spec.needsBrowser && session === undefined) {
              // Eagerly evict idle unheld LRU sessions before opening a new one to uphold
              // maxSessions (perf-subsystems.test.js); concurrent-burst overflow is trimmed
              // after `capReclaimDelayMs` so a just-finished Bot keeps its fresh snapshot.
              enforceSessionCap(botId)
              // Store the opening promise before resolving roots so concurrent calls share the launch.
              const opening = Promise.resolve().then(async () => {
                // Wait for any evicted Chromium on this Bot's profile to release its userDataDir lock.
                // Check ownership before AND after each await so a concurrent drop/closeAll
                // that chains this opening into `closingSessions` can never deadlock on itself.
                while (closingSessions.has(botId)) {
                  if (disposed || sessions.get(botId) !== opening) throw new Error('The browser session is closed.')
                  await closingSessions.get(botId)
                }
                if (disposed || sessions.get(botId) !== opening) throw new Error('The browser session is closed.')
                const roots = downloadRoots ? await downloadRoots(botId) : undefined
                if (disposed || sessions.get(botId) !== opening) throw new Error('The browser session is closed.')
                const opened = await openSession({
                  botId,
                  profileRoot,
                  downloadDir: roots === undefined
                    ? join(downloadRoot ?? join(profileRoot, 'browser-downloads'), botId)
                    : async () => (await downloadRoots(botId))[0],
                  headless: drv.headless,
                  preferSystemBrowser: drv.preferSystemBrowser,
                  playwrightUrl,
                  executablePath,
                  actionTimeout,
                  downloadGraceMs,
                  connect: drv.connect ? id => drv.connect(id, roots ?? []) : undefined,
                  getHold: getHold ? () => getHold(botId) : undefined,
                  onHold: hold => onHold?.(botId, hold),
                  subscribeHolds: subscribeHolds
                    ? listener => subscribeHolds((id, nextHold) => { if (id === botId) listener(nextHold ?? null) })
                    : undefined,
                  onActivity: drv.headless === false ? () => { if (sessions.get(botId) === opening && openedSessions.get(botId)?.headless !== true) touch(botId) } : undefined,
                  uploadRoots: uploadRoots ? () => uploadRoots(botId) : undefined,
                  logger: ctx?.logger,
                })
                if (opened.signal?.aborted) {
                  if (sessions.get(botId) === opening) {
                    sessions.delete(botId)
                    openedSessions.delete(botId)
                    clearIdle(botId)
                    lastUsed.delete(botId)
                    lastActiveAt.delete(botId)
                    overflowProtectedUntil.delete(botId)
                    void trackClosing(botId, opened)
                  } else {
                    await Promise.resolve(opened.close()).catch(() => {})
                  }
                  opened.signal.throwIfAborted()
                }
                if (sessions.get(botId) === opening) {
                  const actualHeadless = opened.headless ?? (drv.headless !== false)
                  if (getHold?.(botId)?.by === 'user' && (drv.connect || actualHeadless)) {
                    clearIdle(botId)
                    lastUsed.delete(botId)
                    lastActiveAt.delete(botId)
                    overflowProtectedUntil.delete(botId)
                    openedSessions.delete(botId)
                    sessions.delete(botId)
                    void trackClosing(botId, opened)
                    throw new Error('The user has taken over this browser. Wait for them to give it back.')
                  }
                  openedSessions.set(botId, opened)
                }
                opened.signal?.addEventListener('abort', () => {
                  if (sessions.get(botId) === opening) {
                    sessions.delete(botId)
                    openedSessions.delete(botId)
                    clearIdle(botId)
                    lastUsed.delete(botId)
                    lastActiveAt.delete(botId)
                    overflowProtectedUntil.delete(botId)
                    void trackClosing(botId, opened)
                  }
                }, { once: true })
                return opened
              })
              sessions.set(botId, opening)
              if (sessions.size > maxSessions) scheduleCapReclaim()
              opening.catch(() => {
                if (sessions.get(botId) === opening) {
                  sessions.delete(botId)
                  openedSessions.delete(botId)
                  clearIdle(botId)
                  lastUsed.delete(botId)
                  lastActiveAt.delete(botId)
                  overflowProtectedUntil.delete(botId)
                }
              })
              session = opening
            }
            const sessionEntry = session
            session = await session
            const gate = authorize ? async (action, gateSignal) => {
              const effectiveSignal = gateSignal && exec.signal
                ? AbortSignal.any([exec.signal, gateSignal])
                : (gateSignal ?? exec.signal)
              effectiveSignal?.throwIfAborted()
              await authorize(effectiveSignal ? { ...exec, signal: effectiveSignal } : exec, botId, action)
              effectiveSignal?.throwIfAborted()
            } : undefined
            // A Bot shares one browser across Sessions. Keep its action and any
            // delayed download inside the call that owns the approval context.
            const previous = pendingCalls.get(botId) ?? Promise.resolve()
            const running = previous.catch(() => {}).then(async () => {
              exec.signal?.throwIfAborted()
              if (disposed) throw new Error('The browser plugin is closed.')
              if (getHold?.(botId)?.by === 'user') throw new Error('The user has taken over this browser. Wait for them to give it back.')
              if (sessionEntry !== undefined && sessions.get(botId) !== sessionEntry) throw new Error('The browser session is closed.')
              // Acquire turn lease only after session startup and pre-execution checks succeed
              // so a failed launch or pre-flight error never leaves a stale pane lock behind.
              acquireTurnLease(botId, exec)
              syncControlling(botId)
              return saveShot(ctx, await gateScope.run(gate, () => spec.execute(args ?? {}, {
                botId,
                profileDir: join(profileRoot, botId),
                session,
                complete: complete ?? completeFor?.(exec),
                origin: {
                  ...(exec.callId !== undefined ? { callId: exec.callId } : {}),
                  ...(typeof exec.rootCallId === 'string' && exec.rootCallId !== '' && exec.rootCallId !== exec.callId ? { rootCallId: exec.rootCallId } : {}),
                  ...(exec.agent?.id !== undefined ? { sessionId: exec.agent.id } : {}),
                  ...(canHandoff && !canHandoff(exec) ? { allowHandoff: false } : {}),
                },
                signal: exec.signal,
              })))
            })
            pendingCalls.set(botId, running)
            try {
              return await running
            } finally {
              if (pendingCalls.get(botId) === running) pendingCalls.delete(botId)
            }
          } finally {
            const remaining = (inFlight.get(botId) ?? 1) - 1
            if (remaining <= 0) inFlight.delete(botId)
            else inFlight.set(botId, remaining)
            syncControlling(botId)
            if (sessions.has(botId)) touch(botId)
            if (!isBusy(botId) && sessions.size > maxSessions) {
              if (capReclaimDelayMs > 0) overflowProtectedUntil.set(botId, Date.now() + capReclaimDelayMs)
              scheduleCapReclaim()
            }
          }
        },
      }))
    }
  } catch (error) {
    try { offEffect?.() } catch { /* ignore */ }
    void closeAll()
    throw error
  }

  // An object return would be collected as an effect by cordis, so the api is an out-param.
  if (api) {
    api.drop = drop
    api.resetSessions = resetSessions
    api.frame = async botId => {
      const entry = sessions.get(botId)
      if (!entry) return undefined
      touch(botId)
      return (await entry)?.frame?.()
    }
    api.dispose = async () => {
      try { offEffect?.() } catch { /* ignore */ }
      await closeAll()
    }
  }
}
