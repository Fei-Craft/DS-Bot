// The DSH Agent: a team's one plain dsh entry, listed beside the Bots but not one of
// them. Its Sessions are ordinary root Sessions in the DS Bot workspace, so they get
// the whole dsh conversation surface and none of the team tools.
import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { AGENT_NAME, AGENT_SESSION_TITLE_MAX } from './constants.js'
import { serviceOf } from './services.js'

export function install(rt) {
  const { ctx, state } = rt

  /** @type {Map<string, string>} Session id -> DSH Agent record id. */
  const sessionIndex = new Map()
  /** @type {Map<string, string>} DSH Agent record id -> display name. */
  const agentNames = new Map()
  // Re-indexes DSH Agent sessions whenever store.js re-indexes team ownership.
  rt.indexAgents = () => {
    let changed = false
    const nextSessions = new Map()
    const nextNames = new Map()
    for (const agent of Object.values(state.agents ?? {})) {
      if (agent === null || typeof agent !== 'object' || typeof agent.id !== 'string' || agent.id === '') continue
      const name = typeof agent.name === 'string' ? agent.name : ''
      nextNames.set(agent.id, name)
      if (agentNames.get(agent.id) !== name) changed = true
      for (const sessionId of agent.sessions ?? []) {
        nextSessions.set(sessionId, agent.id)
        if (sessionIndex.get(sessionId) !== agent.id) changed = true
      }
    }
    if (nextSessions.size !== sessionIndex.size || nextNames.size !== agentNames.size) changed = true
    if (changed) {
      sessionIndex.clear()
      for (const [sessionId, agentId] of nextSessions) sessionIndex.set(sessionId, agentId)
      agentNames.clear()
      for (const [agentId, name] of nextNames) agentNames.set(agentId, name)
      rt.bumpOwnershipRevision?.()
    }
  }
  rt.onSessionsIndexed?.(() => rt.indexAgents())
  // The DSH Agent a Session belongs to; Bot and group Sessions get undefined.
  const agentOf = sessionId => state.agents[sessionIndex.get(sessionId)]
  // A DSH Agent by id, for the windows that page its Sessions.
  const agentById = agentId => rt.own(state.agents, agentId)

  const writeCheck = () => {
    const readOnly = rt.readOnly()
    if (readOnly !== undefined) throw new Error(readOnly)
  }
  const removing = new WeakSet()
  const record = (agentId) => {
    const agent = rt.own(state.agents, agentId)
    if (agent === undefined || removing.has(agent)) throw new Error('Unknown DSH Agent')
    return agent
  }

  function waitWithSignal(promise, signal) {
    if (signal === undefined) return promise
    if (signal.aborted) return Promise.reject(signal.reason)
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(signal.reason)
      const finish = (complete, value) => {
        signal.removeEventListener('abort', onAbort)
        complete(value)
      }
      signal.addEventListener('abort', onAbort, { once: true })
      promise.then(value => finish(resolve, value), error => finish(reject, error))
    })
  }

  async function resolveTargetWorkspace(workspaceId, workDir) {
    if (typeof workDir === 'string') {
      const cleaned = workDir.trim() === '' ? undefined : await rt.cleanWorkDir(workDir)
      if (cleaned !== undefined) {
        const ws = await ctx.workspaceRegistry.resolveByPath(cleaned)
          ?? await ctx.workspaceRegistry.create(cleaned, basename(cleaned) || 'DS Bot')
        return ws.id
      }
      return rt.ensureWorkspace()
    }
    return typeof workspaceId === 'string' && ctx.workspaceRegistry.get(workspaceId)
      ? workspaceId
      : rt.ensureWorkspace()
  }

  const creating = new Map()
  async function createAgentSessionInternal(agentId, workspaceId, agentPreset, workDir, signal, { kind = 'session', reuseOpenReplacement = false } = {}) {
    writeCheck()
    const agent = record(agentId)
    const isCurrent = () => state.agents[agentId] === agent && !removing.has(agent)
    // A known workspace id or explicit working directory wins; anything else gets the team's own.
    const target = await resolveTargetWorkspace(workspaceId, workDir)
    const preset = typeof agentPreset === 'string' && agentPreset.trim() !== '' && agentPreset.trim().length <= 128
      ? agentPreset.trim()
      : undefined
    while (true) {
      signal?.throwIfAborted()
      if (!isCurrent()) throw new Error('Unknown DSH Agent')
      const existing = creating.get(agentId)
      if (existing === undefined) break
      const canReuse = reuseOpenReplacement
        && existing.kind === 'open-replacement'
        && preset === undefined
        && workDir === undefined
        && (workspaceId === undefined || target === existing.target)
      try {
        const outcome = await waitWithSignal(existing.promise, signal)
        if (canReuse && outcome !== undefined) return outcome
        if (kind === 'open-replacement') return undefined
      } catch {
        signal?.throwIfAborted()
        // If an earlier open-replacement aborted or failed, let the caller retry cleanly.
        if (kind === 'open-replacement') return undefined
      }
    }
    signal?.throwIfAborted()
    if (!isCurrent()) throw new Error('Unknown DSH Agent')
    const entry = { kind, target, promise: null }
    entry.promise = (async () => {
      const { sessionId } = await (rt.createManagedSession ?? ctx.sessionController.create.bind(ctx.sessionController))({
        workspaceId: target,
        ...(preset ? { agentPreset: preset } : {}),
      })
      if (signal?.aborted || !isCurrent()) {
        await Promise.resolve().then(() => ctx.workspaceRegistry?.archiveSession?.(sessionId)).catch((error) => {
          ctx.logger?.warn?.('[ds-bot] could not archive cancelled DSH Agent session', error)
        })
        signal?.throwIfAborted()
        throw new Error('Unknown DSH Agent')
      }
      agent.sessions.push(sessionId)
      await rt.save()
      // A removal started during save already owns this Session in its snapshot.
      if (!isCurrent()) throw new Error('Unknown DSH Agent')
      return sessionId
    })().finally(() => {
      if (creating.get(agentId) === entry) creating.delete(agentId)
    })
    creating.set(agentId, entry)
    return waitWithSignal(entry.promise, signal)
  }

  function createAgentSession(agentId, workspaceId, agentPreset, workDir, signal) {
    return createAgentSessionInternal(agentId, workspaceId, agentPreset, workDir, signal, {
      kind: 'session',
      reuseOpenReplacement: true,
    })
  }

  const opening = new Map()
  async function openAgentSession(agentId, preferredId, signal) {
    signal?.throwIfAborted()
    while (true) {
      let task = opening.get(agentId)
      if (task !== undefined && task.controller.signal.aborted) {
        // Wait for the aborted attempt (e.g. an uncancellable create) to settle
        // before starting a fresh lookup, so retries cannot leak a second session.
        await waitWithSignal(task.promise.catch(() => {}), signal)
        signal?.throwIfAborted()
        continue
      }
      if (task === undefined) {
        const controller = new AbortController()
        const pending = { controller, callers: 0, preferredId, promise: null }
        pending.promise = selectAgentSession(agentId, pending, controller.signal).finally(() => {
          if (opening.get(agentId) === pending) opening.delete(agentId)
        })
        opening.set(agentId, pending)
        task = pending
      } else if (typeof preferredId === 'string' && preferredId !== '' && preferredId !== task.preferredId) {
        task.preferredId = preferredId
      }
      task.callers += 1
      if (signal === undefined) return task.promise
      return new Promise((resolve, reject) => {
        const onAbort = () => {
          reject(signal.reason)
          task.callers -= 1
          if (task.callers === 0) task.controller.abort(signal.reason)
        }
        const finish = (complete, value) => {
          signal.removeEventListener('abort', onAbort)
          complete(value)
        }
        signal.addEventListener('abort', onAbort, { once: true })
        task.promise.then(value => finish(resolve, value), error => finish(reject, error))
      })
    }
  }

  // A DSH Agent session archived from the native sidebar (or another plugin) stays live
  // and keeps its stored log, but it is no longer in the active session list. Treat it
  // as missing so openAgent falls back to a survivor or creates a replacement.
  const isArchivedAgentSession = (sessionId) => {
    if (rt.isSessionUnarchiving?.(sessionId) === true) return false
    try {
      const archived = ctx.workspaceRegistry?.archivedSessionIds
      if (archived === undefined || archived === null) return false
      if (typeof archived.has === 'function') return archived.has(sessionId)
      if (Array.isArray(archived)) return archived.includes(sessionId)
      if (typeof archived[Symbol.iterator] === 'function') {
        for (const item of archived) if (item === sessionId) return true
      }
    } catch {}
    return false
  }

  async function selectAgentSession(agentId, task, signal) {
    const agent = record(agentId)
    const persistence = ctx.get?.('sessionPersistence')
    const sessions = ctx.get?.('sessions')
    const agents = ctx.get?.('agents')
    const missing = new Set()
    const checkedAlive = new Set()
    const failed = new Set()
    const isCurrent = () => rt.own(state.agents, agentId) === agent && !removing.has(agent)
    let sessionId
    let lookupError
    while (true) {
      signal.throwIfAborted()
      const current = rt.own(state.agents, agentId)
      if (!isCurrent()) throw new Error('Unknown DSH Agent')
      const ids = current.sessions.filter(id => !missing.has(id) && !checkedAlive.has(id) && !failed.has(id)).reverse()
      const pref = task.preferredId
      const prefIndex = typeof pref === 'string' && pref !== '' ? ids.indexOf(pref) : -1
      if (prefIndex > 0) ids.unshift(...ids.splice(prefIndex, 1))
      if (ids.length === 0) {
        if (typeof pref === 'string' && pref !== '' && checkedAlive.has(pref) && current.sessions.includes(pref)) {
          sessionId = pref
          break
        }
        if (checkedAlive.size > 0) {
          sessionId = [...current.sessions].reverse().find(id => checkedAlive.has(id))
          if (sessionId !== undefined) break
        }
        if (lookupError !== undefined) throw lookupError
        const replacement = await createAgentSessionInternal(agentId, undefined, undefined, undefined, signal, { kind: 'open-replacement' })
        if (replacement === undefined) continue
        const latest = rt.own(state.agents, agentId)
        if (!signal.aborted && missing.size > 0 && rt.readOnly() === undefined && latest === agent && !removing.has(agent)) {
          try {
            await forgetMissingSessions(latest, missing)
          } catch (error) {
            ctx.logger.warn('[ds-bot] could not remove missing DSH Agent sessions', error)
          }
        }
        if (!isCurrent()) throw new Error('Unknown DSH Agent')
        return { sessionId: replacement, created: true }
      }
      for (const id of ids) {
        signal.throwIfAborted()
        try {
          if (isArchivedAgentSession(id)) {
            missing.add(id)
            continue
          }
          if (sessions?.get?.(id) !== undefined || agents?.get?.(id)?.session !== undefined
            || await storedSessionMayExist(persistence, id, signal)) {
            if (isArchivedAgentSession(id)) {
              missing.add(id)
              continue
            }
            checkedAlive.add(id)
            break
          }
          missing.add(id)
        } catch (error) {
          if (signal.aborted) throw error
          failed.add(id)
          lookupError ??= error
        }
      }
      if (checkedAlive.size > 0) {
        const nowCurrent = rt.own(state.agents, agentId)
        if (!isCurrent()) throw new Error('Unknown DSH Agent')
        const nowPref = task.preferredId
        if (typeof nowPref === 'string' && nowPref !== ''
          && nowCurrent.sessions.includes(nowPref)
          && !missing.has(nowPref) && !failed.has(nowPref) && !checkedAlive.has(nowPref)) {
          // A later caller updated preferredId to an unchecked session; probe it
          // before settling on an older survivor.
          continue
        }
        sessionId = (typeof nowPref === 'string' && checkedAlive.has(nowPref) && nowCurrent.sessions.includes(nowPref))
          ? nowPref
          : [...nowCurrent.sessions].reverse().find(id => checkedAlive.has(id))
        if (sessionId !== undefined) break
      }
    }
    signal.throwIfAborted()
    if (!isCurrent()) throw new Error('Unknown DSH Agent')
    const finalAgent = rt.own(state.agents, agentId)
    if (finalAgent === agent && missing.size > 0 && rt.readOnly() === undefined) {
      try {
        await forgetMissingSessions(finalAgent, missing)
      } catch (error) {
        // The chosen Session is usable even if this host cannot tidy its list.
        ctx.logger.warn('[ds-bot] could not remove missing DSH Agent sessions', error)
      }
    }
    if (!isCurrent()) throw new Error('Unknown DSH Agent')
    return { sessionId }
  }

  async function storedSessionMayExist(persistence, sessionId, signal) {
    // stat is header-only and also sees unflushed creates. JSONL can return
    // undefined for an unreadable header, so confirm misses with a read handle.
    if (typeof persistence?.stat !== 'function' || await persistence.stat(sessionId, { signal }) !== undefined
      || typeof persistence.open !== 'function') return true
    signal.throwIfAborted()
    let handle
    try {
      handle = await persistence.open(sessionId, 'read', { signal })
    } catch (error) {
      if (error?.name === 'SessionPersistenceNotFoundError' && error.sessionId === sessionId) return false
      throw error
    }
    await handle.close()
    return true
  }

  async function forkAgentSession(sessionId, { atSeq } = {}) {
    writeCheck()
    const agent = agentOf(sessionId)
    if (agent === undefined) throw new Error('Session does not belong to the DSH Agent')
    const doFork = rt.forkManagedSession ?? (typeof ctx.sessionController?.fork === 'function' ? req => ctx.sessionController.fork(req) : undefined)
    if (doFork === undefined) throw new Error('Session fork is not available on this host')
    const req = {
      sessionId,
      ...(Number.isSafeInteger(atSeq) && atSeq >= 0 ? { atSeq } : {}),
    }
    const res = await doFork(req)
    const forkedId = typeof res === 'string' ? res : res?.sessionId
    if (typeof forkedId !== 'string' || forkedId === '') {
      throw new Error('Failed to fork session')
    }
    if (!agent.sessions.includes(forkedId)) agent.sessions.push(forkedId)
    await rt.save()
    return { sessionId: forkedId, agentId: agent.id }
  }

  // A root Session the user opened from a DSH Agent page (the hero's workspace
  // picker or a fork) is adopted into the same Agent: it keeps dsh's surface and
  // the team tools stay hidden.
  async function adoptAgentSession(agentId, sessionId) {
    writeCheck()
    const agent = record(agentId)
    if (agent.sessions.includes(sessionId)) return sessionId
    if (rt.readSessionHeader !== undefined && (ctx.get?.('sessionPersistence') !== undefined || ctx.get?.('sessionQuery') !== undefined)) {
      const header = await rt.readSessionHeader(sessionId)
      if (header?.id !== sessionId || header?.cwd === undefined) {
        throw Object.assign(new Error(`session "${sessionId}" not found`), { code: 'session/not-found' })
      }
      if (header.origin === 'subagent') {
        throw Object.assign(new Error(`session "${sessionId}" is a subagent session; use subagent delivery`), { code: 'session/subagent-owned' })
      }
    } else {
      await rt.resolveAgent(sessionId)
    }
    const owned = rt.selfOf(sessionId) !== undefined || rt.botOf(sessionId) !== undefined
      || rt.roomOf(sessionId) !== undefined || agentOf(sessionId) !== undefined
    if (owned) throw new Error('Session already belongs to the team')
    agent.sessions.push(sessionId)
    await rt.save()
    return sessionId
  }

  async function addAgent(agentPreset) {
    writeCheck()
    if (Object.keys(state.agents).length > 0) throw new Error('The team already has a DSH Agent')
    const agent = { id: randomUUID(), name: AGENT_NAME, sessions: [], createdAt: Date.now() }
    state.agents[agent.id] = agent
    try {
      await createAgentSession(agent.id, undefined, agentPreset)
    } catch (error) {
      // The first Session may already be created and saved: archive it and
      // persist the rollback, or the Agent returns on restart with its team
      // tools never denied.
      const createdSessions = [...agent.sessions]
      delete state.agents[agent.id]
      for (const sessionId of createdSessions) await ctx.workspaceRegistry.archiveSession(sessionId).catch(() => {})
      await rt.save().catch(() => {})
      throw error
    }
    return agent
  }

  // A Session another plugin deleted outright is already gone: archiving it either
  // wrote it before (resolving without a write) or cannot find it at all. Only that
  // definite miss for this exact Session may drop the reference; an active Session, a
  // storage fault, or a miss naming another Session stays a failure, so the reference
  // and its tool restriction stay retryable.
  const alreadyGone = (error, sessionId) => error?.name === 'WorkspaceUnknownSessionError'
    && error?.sessionId === sessionId

  async function archiveAgentSession(agentId, sessionId) {
    writeCheck()
    const agent = record(agentId)
    if (!agent.sessions.includes(sessionId)) throw new Error('Session does not belong to the DSH Agent')
    // Archive first: the Session leaves the Agent only once it is actually gone,
    // so a failed archive stays retryable and keeps its tool restriction.
    try {
      await ctx.workspaceRegistry.archiveSession(sessionId)
    } catch (error) {
      if (!alreadyGone(error, sessionId)) throw error
    }
    agent.sessions = agent.sessions.filter(id => id !== sessionId)
    await rt.save()
    rt.releaseSession?.(sessionId, { reason: 'agent-archived' })
  }

  async function forgetMissingSessions(agent, missing) {
    const before = agent.sessions
    const keep = before.filter(id => !missing.has(id))
    if (keep.length === before.length) return
    agent.sessions = keep
    try {
      await rt.save({ required: true })
    } catch (error) {
      // Save may already have dropped these ids from the ownership index.
      if (state.agents[agent.id] === agent) {
        for (const [position, id] of before.entries()) {
          if (missing.has(id) && !agent.sessions.includes(id)) {
            agent.sessions.splice(Math.min(position, agent.sessions.length), 0, id)
          }
        }
      }
      rt.indexAgents()
      throw error
    }
  }

  // This event reports a finished physical delete. A Session close or unload
  // leaves the stored Session and its Agent ownership intact.
  ctx.on('session-manager/session-deleted', async ({ sessionId } = {}) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    try {
      await rt.load()
      if (rt.readOnly() !== undefined) return
      const agent = Object.values(state.agents).find(item => item.sessions?.includes(sessionId))
      if (agent !== undefined) await forgetMissingSessions(agent, new Set([sessionId]))
    } catch (error) {
      // The emitter need not await us. Keep failed cleanup retryable without rejecting the notification.
      ctx.logger?.warn?.('[ds-bot] could not remove deleted DSH Agent session', error)
    }
  })

  async function renameAgentSession(agentId, sessionId, title) {
    writeCheck()
    const agent = record(agentId)
    if (!agent.sessions.includes(sessionId)) throw new Error('Session does not belong to the DSH Agent')
    const clean = String(title ?? '').trim()
    if (clean === '') throw new Error('A session needs a title')
    await (rt.withSessionLease ?? ((_id, fn) => fn()))(sessionId, async () => {
      const agent_ = await rt.resolveAgent(sessionId)
      const sessionTitle = serviceOf(ctx, 'sessionTitle')
      if (typeof sessionTitle?.rename !== 'function') {
        throw new Error('Session title service is unavailable')
      }
      await sessionTitle.rename(agent_.session, clean.slice(0, AGENT_SESSION_TITLE_MAX))
    })
  }

  async function removeAgent(agentId) {
    writeCheck()
    const agent = record(agentId)
    // A create finishing after the snapshot must archive its own Session.
    removing.add(agent)
    try {
      await archiveAgentSessions(agent)
    } finally {
      removing.delete(agent)
    }
  }

  async function archiveAgentSessions(agent) {
    const sessions = [...agent.sessions]
    const kept = []
    let failure
    for (const sessionId of sessions) {
      try {
        await ctx.workspaceRegistry.archiveSession(sessionId)
      } catch (error) {
        // A Session deleted outside dsh is already gone; it must not keep the
        // whole Agent alive forever.
        if (alreadyGone(error, sessionId)) continue
        failure ??= error
        kept.push(sessionId)
      }
    }
    // What could not be archived stays with the Agent, so it keeps its tool
    // restriction and the removal can be retried from the same place.
    const archivedIds = sessions.filter(id => !kept.includes(id))
    if (kept.length > 0) {
      agent.sessions = kept
      await rt.save()
      for (const sessionId of archivedIds) rt.releaseSession?.(sessionId, { reason: 'agent-archived' })
      throw failure
    }
    delete state.agents[agent.id]
    await rt.save()
    for (const sessionId of archivedIds) rt.releaseSession?.(sessionId, { reason: 'agent-removed' })
  }

  Object.assign(rt, { agentOf, agentById, addAgent, createAgentSession, openAgentSession, adoptAgentSession, archiveAgentSession, renameAgentSession, forkAgentSession, removeAgent })
}
