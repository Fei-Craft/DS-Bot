// Independent root Sessions live in sidebar groups by engine and do not receive team tools.
import { randomUUID } from 'node:crypto'
import { AGENT_NAME, AGENT_SESSION_TITLE_MAX } from './constants.js'
import { serviceOf } from './services.js'
import { splitRef } from './text.js'
import { ENGINES, ROUTE_PREFIX, isLocalAgentRoute } from './local-agents/engines.js'

export function install(rt) {
  const { ctx, state } = rt

  /** @type {Map<string, string>} Session id -> DSH Agent record id. */
  const sessionIndex = new Map()
  // store.js calls this from indexSessions after every adopt and save.
  rt.indexAgents = () => {
    sessionIndex.clear()
    for (const agent of Object.values(state.agents)) {
      for (const sessionId of agent.sessions ?? []) sessionIndex.set(sessionId, agent.id)
    }
  }
  // The DSH Agent a Session belongs to; Bot and group Sessions get undefined.
  const agentOf = sessionId => state.agents[sessionIndex.get(sessionId)]
  // A DSH Agent by id, for the windows that page its Sessions.
  const agentById = agentId => rt.own(state.agents, agentId)

  const writeCheck = () => {
    const readOnly = rt.readOnly()
    if (readOnly !== undefined) throw new Error(readOnly)
  }
  const record = (agentId) => {
    const agent = rt.own(state.agents, agentId)
    if (agent === undefined) throw new Error('Unknown session group')
    return agent
  }

  let agentChanges = Promise.resolve()
  const changeAgent = (operation) => {
    const result = agentChanges.then(operation)
    agentChanges = result.catch(() => {})
    return result
  }

  const groupEngine = provider => isLocalAgentRoute(provider) ? provider : undefined
  const agentGroupFor = engine => Object.values(state.agents).find(agent => agent.engine === engine)
  const engineName = engine => rt.engineNameOf?.(`${engine}/default`) ?? ENGINES[engine]?.name ?? engine
  const newAgent = (engine, createdAt = Date.now()) => ({
    id: engine === undefined ? randomUUID() : `agent-${engine}`,
    name: engine === undefined ? AGENT_NAME : engineName(engine),
    ...(engine === undefined ? {} : { engine }),
    sessions: [], createdAt,
  })
  const archivedAgentOf = id => Object.values(state.agents).find(agent => Object.hasOwn(agent.archived ?? {}, id))
  const owningGroup = id => agentOf(id) ?? archivedAgentOf(id)
  const agentSessionSource = id => rt.own(owningGroup(id)?.sources, id)
  const agentSessionEngine = id => owningGroup(id)?.engine

  function migrateAgentGroups() {
    const legacy = agentGroupFor(undefined)
    if (legacy?.sources === undefined) return false
    let migrated = false
    const engines = new Set(Object.values(legacy.sources).map(source => source?.localEngine).filter(isLocalAgentRoute))
    for (const engine of engines) {
      const matches = id => legacy.sources?.[id]?.localEngine === engine
      const sessions = (legacy.sessions ?? []).filter(matches)
      const archived = Object.entries(legacy.archived ?? {}).filter(([id]) => matches(id))
      if (sessions.length === 0 && archived.length === 0) continue
      const group = agentGroupFor(engine) ?? newAgent(engine, legacy.createdAt)
      state.agents[group.id] = group
      for (const id of sessions) {
        if (!group.sessions.includes(id)) group.sessions.push(id)
      }
      if (archived.length > 0) group.archived = { ...Object.fromEntries(archived), ...group.archived }
      group.sources ??= {}
      for (const id of [...sessions, ...archived.map(([id]) => id)]) {
        group.sources[id] ??= legacy.sources[id]
        delete legacy.sources[id]
        if (legacy.archived !== undefined) delete legacy.archived[id]
      }
      legacy.sessions = (legacy.sessions ?? []).filter(id => !sessions.includes(id))
      migrated = true
    }
    return migrated
  }

  function checkEngine(engine) {
    if (engine !== undefined && !rt.isLocalAgentAvailable?.(engine)) {
      throw new Error(`${engineName(engine)} is not available on this host`)
    }
  }

  async function selectGroupEngine(sessionId, engine) {
    const modelScope = await rt.sessionModelScope?.(sessionId, {}, `${engine}/default`)
    await rt.selectSessionModel(sessionId, { provider: engine, model: 'default' }, { modelScope })
  }
  // Removed groups keep their archived Sessions and source settings for Settings → Archived Sessions.
  const agentsView = () => Object.values(state.agents).filter(agent => !agent.removed).map(({ sources, ...agent }) => ({
    ...agent,
    ...(sources ? { sourceNames: Object.fromEntries(Object.entries(sources).map(([id, source]) => [id, source.name])) } : {}),
  }))

  async function createAgentSessionFromBot(botId, engine = 'dsh') {
    writeCheck()
    const original = rt.own(state.bots, botId)
    if (original === undefined) throw new Error('Unknown Bot')
    if (original.private === true) throw new Error(`${original.name} is private, so its configuration cannot be copied`)
    if (engine !== 'dsh' && (typeof engine !== 'string' || !engine.startsWith(ROUTE_PREFIX) || !isLocalAgentRoute(engine))) throw new Error('Unknown session engine')
    const localEngine = engine === 'dsh' ? undefined : engine
    checkEngine(localEngine)
    const bot = { ...original }
    const sourceModel = bot.model ?? bot.appliedModel
    if (localEngine !== undefined && splitRef(sourceModel)?.provider !== localEngine) {
      bot.model = `${localEngine}/default`
      delete bot.effort
    } else if (localEngine === undefined && rt.isLocalAgentRef?.(sourceModel)) {
      delete bot.model
      delete bot.appliedModel
      delete bot.effort
      delete bot.agentPreset
    }
    const ref = localEngine === undefined ? await rt.desiredModel(bot) : bot.model ?? sourceModel
    const sessionId = await rt.createSession(undefined, { dir: bot.workDir, bot })
    try {
      if (ref !== undefined) {
        const folder = { cwd: bot.workDir }
        const modelScope = await rt.sessionModelScope?.(sessionId, folder, ref) ?? folder
        const effort = await rt.desiredEffort(bot, ref, modelScope)
        await rt.selectSessionModel(sessionId, { ...splitRef(ref), ...(effort === undefined ? {} : { reasoningEffort: effort }) }, { modelScope })
      }
      await rt.applyPermission(bot, sessionId)
      const source = {
        name: bot.name, role: bot.role, instructions: bot.instructions,
        ...(localEngine === undefined ? { extraDirs: [...(bot.extraDirs ?? [])] } : { localEngine }),
      }
      let agent
      const store = () => {
        agent.sessions.push(sessionId)
        delete agent.removed
        agent.sources ??= {}
        agent.sources[sessionId] = source
        state.agents[agent.id] = agent
      }
      await rt.save({
        required: true,
        stage: () => {
          const previous = agentGroupFor(localEngine)
          agent = previous ?? newAgent(localEngine)
          const sources = agent.sources
          const removed = agent.removed
          store()
          return () => {
            agent.sessions.pop()
            delete agent.sources[sessionId]
            if (sources === undefined) delete agent.sources
            if (removed) agent.removed = removed
            if (previous === undefined) delete state.agents[agent.id]
          }
        },
        commit: store,
      })
      return sessionId
    } catch (error) {
      await ctx.workspaceRegistry.archiveSession(sessionId, { stopActivity: true }).catch(() => {})
      throw error
    }
  }

  async function sessionDefaults(sessionId) {
    if (sessionId === undefined) return {}
    const live = serviceOf(ctx, 'agents')?.get?.(sessionId)
    const session = live?.session ?? serviceOf(ctx, 'sessions')?.get?.(sessionId)
    const values = session === undefined
      ? await rt.observeSession(sessionId, observation => observation.projections?.values, { projectionMode: 'all' })
      : serviceOf(ctx, 'sessionProjections')?.snapshot?.(session, ['modelSelection', 'permissions'])?.values
    const permissions = serviceOf(ctx, 'permissionPresets')
    return {
      model: live?.model?.current?.() ?? values?.modelSelection?.next ?? values?.modelSelection?.lastUsed,
      permission: (session === undefined ? undefined : permissions?.current?.(session)) ?? values?.permissions?.currentValue,
    }
  }

  async function createAgentSession(agentId, workspaceId, agentPreset, sourceSessionId) {
    writeCheck()
    const agent = record(agentId)
    checkEngine(agent.engine)
    // A known workspace id wins (the Agent's latest Session may live outside the
    // team workspace after a workspace switch); anything else gets the team's own.
    const target = typeof workspaceId === 'string' && ctx.workspaceRegistry.get(workspaceId)
      ? workspaceId
      : await rt.ensureWorkspace()
    const preset = agent.engine === undefined && typeof agentPreset === 'string' && agentPreset.trim() !== '' && agentPreset.trim().length <= 128
      ? agentPreset.trim()
      : undefined
    const source = agent.sessions.includes(sourceSessionId) ? sourceSessionId : agent.sessions.at(-1)
    const { model, permission } = preset === undefined ? await sessionDefaults(source) : {}
    const { sessionId } = await (rt.createManagedSession ?? ctx.sessionController.create.bind(ctx.sessionController))({
      workspaceId: target,
      ...(preset ? { agentPreset: preset } : {}),
    })
    const append = () => {
      agent.sessions.push(sessionId)
      delete agent.removed
    }
    try {
      if (model?.provider && model?.model && groupEngine(model.provider) === agent.engine) {
        const ref = `${model.provider}/${model.model}`
        const modelScope = await rt.sessionModelScope?.(sessionId, {}, ref)
        await rt.selectSessionModel(sessionId, model, { modelScope })
      } else if (agent.engine !== undefined) {
        await selectGroupEngine(sessionId, agent.engine)
      }
      if (typeof permission === 'string' && permission !== '') {
        await rt.applyPermission({ permission }, sessionId)
      }
      await rt.save({
        required: true,
        stage: () => {
          const removed = agent.removed
          append()
          return () => {
            agent.sessions.pop()
            if (removed) agent.removed = removed
          }
        },
        commit: append,
      })
    } catch (error) {
      await ctx.workspaceRegistry.archiveSession(sessionId, { stopActivity: true }).catch(() => {})
      throw error
    }
    return sessionId
  }

  // A root Session the user opened from a DSH Agent page (the hero's workspace
  // picker or a fork) is adopted into the same Agent: it keeps dsh's surface and
  // the team tools stay hidden.
  async function adoptAgentSession(agentId, sessionId) {
    writeCheck()
    const target = agentId === undefined ? undefined : record(agentId)
    if (target?.sessions.includes(sessionId)) return sessionId
    let resolved
    if (rt.readSessionHeader !== undefined && (ctx.get?.('sessionPersistence') !== undefined || ctx.get?.('sessionQuery') !== undefined)) {
      const header = await rt.readSessionHeader(sessionId)
      if (header?.id !== sessionId || header?.cwd === undefined) {
        throw Object.assign(new Error(`session "${sessionId}" not found`), { code: 'session/not-found' })
      }
      if (header.origin === 'subagent') {
        throw Object.assign(new Error(`session "${sessionId}" is a subagent session; use subagent delivery`), { code: 'session/subagent-owned' })
      }
    } else {
      resolved = await rt.resolveAgent(sessionId)
    }
    const owned = rt.selfOf(sessionId) !== undefined || rt.botOf(sessionId) !== undefined
      || rt.roomOf(sessionId) !== undefined || owningGroup(sessionId) !== undefined
    if (owned) throw new Error('Session already belongs to the team')
    const { model } = await sessionDefaults(sessionId)
    const provider = model?.provider ?? resolved?.model?.current?.()?.provider
      ?? rt.own(state.localAgents?.sessions, sessionId)?.route
    const engine = groupEngine(provider)
    const previous = target ?? agentGroupFor(engine)
    if (previous === undefined && engine === undefined) return undefined
    const agent = previous ?? newAgent(engine)
    if (agent.engine !== engine) {
      if (engine !== undefined) throw new Error('Session belongs to a different engine')
      checkEngine(agent.engine)
      await selectGroupEngine(sessionId, agent.engine)
    }
    const store = () => {
      agent.sessions.push(sessionId)
      delete agent.removed
      state.agents[agent.id] = agent
    }
    await rt.save({
      required: true,
      stage: () => {
        const removed = agent.removed
        store()
        return () => {
          agent.sessions.pop()
          if (removed) agent.removed = removed
          if (previous === undefined) delete state.agents[agent.id]
        }
      },
      commit: store,
    })
    return sessionId
  }

  async function addAgent(agentPreset) {
    writeCheck()
    const previous = agentGroupFor(undefined)
    if (previous !== undefined && !previous.removed) throw new Error('The team already has a DSH Agent')
    const agent = previous ?? newAgent()
    state.agents[agent.id] = agent
    try {
      await createAgentSession(agent.id, undefined, agentPreset)
    } catch (error) {
      // The first Session may already be created and saved: archive it and
      // persist the rollback, or the Agent returns on restart with its team
      // tools never denied.
      const createdSessions = [...agent.sessions]
      if (previous === undefined) delete state.agents[agent.id]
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

  async function archiveInGroup(agent, sessionId) {
    const title = typeof ctx.sessionTitle?.get === 'function'
      ? await rt.resolveAgent(sessionId).then(agent => ctx.sessionTitle.get(agent.session)?.title, () => undefined)
      : undefined
    let archived = true
    // Archive first: the Session leaves the active list only after DSH admits it,
    // so a failed archive stays retryable and keeps its tool restriction.
    try {
      await ctx.workspaceRegistry.archiveSession(sessionId)
    } catch (error) {
      if (!alreadyGone(error, sessionId)) throw error
      archived = false
    }
    if (archived) {
      agent.archived ??= {}
      agent.archived[sessionId] = title ?? ''
    } else if (agent.sources !== undefined) delete agent.sources[sessionId]
    agent.sessions = agent.sessions.filter(id => id !== sessionId)
  }

  async function archiveAgentSession(agentId, sessionId) {
    writeCheck()
    const agent = record(agentId)
    if (!agent.sessions.includes(sessionId)) throw new Error('Session does not belong to this group')
    await archiveInGroup(agent, sessionId)
    await rt.save()
    rt.releaseSession?.(sessionId, { reason: 'agent-archived' })
  }

  async function restoreAgentSession(agentId, sessionId) {
    writeCheck()
    const agent = record(agentId)
    if (!Object.hasOwn(agent.archived ?? {}, sessionId)) throw new Error('Unknown archived session')
    await ctx.workspaceRegistry.unarchiveSession(sessionId)
    delete agent.archived[sessionId]
    delete agent.removed
    if (!agent.sessions.includes(sessionId)) agent.sessions.push(sessionId)
    await rt.save({ required: true })
  }

  // A permanent delete by another plugin leaves a reference whose Session can never
  // be opened or archived again. The session manager reports a completed physical
  // delete on its own event (not a dsh teardown signal: a plain close or unload is
  // not a deletion), and this window drops the reference so the sidebar loses it
  // too. Without such a plugin the listener never runs; an older dangling reference
  // is still cleared by the archive action above.
  ctx.on('session-manager/session-deleted', ({ sessionId } = {}) => changeAgent(async () => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    await rt.load()
    const agent = Object.values(state.agents).find(item => item.sessions?.includes(sessionId) || Object.hasOwn(item.archived ?? {}, sessionId))
    if (agent === undefined) return
    writeCheck()
    const position = agent.sessions.indexOf(sessionId)
    const archivedTitle = agent.archived?.[sessionId]
    const source = agent.sources?.[sessionId]
    agent.sessions = agent.sessions.filter(id => id !== sessionId)
    if (archivedTitle !== undefined) delete agent.archived[sessionId]
    if (source !== undefined) delete agent.sources[sessionId]
    if (agent.removed && Object.keys(agent.archived ?? {}).length === 0) delete state.agents[agent.id]
    try {
      // The deletion already happened elsewhere, so the reference must not come
      // back after a restart: this write has to land.
      await rt.save({ required: true })
    } catch (error) {
      // The write did not land: keep the reference so the archive action or a
      // later attempt can still clear it, rather than forgetting it in this window.
      // The failed save had already re-indexed the state without this Session, so
      // rebuild the Agent index after putting the reference back: until the next
      // save or adopt, rt.agentOf must still see an owned Agent Session, or every
      // window treats it as a Session no Agent owns.
      if (agent.removed && state.agents[agent.id] === undefined) state.agents[agent.id] = agent
      if (state.agents[agent.id] === agent && !agent.sessions.includes(sessionId)) {
        if (position >= 0) agent.sessions.splice(Math.min(position, agent.sessions.length), 0, sessionId)
        if (archivedTitle !== undefined) agent.archived[sessionId] = archivedTitle
        if (source !== undefined) agent.sources[sessionId] = source
      }
      rt.indexAgents()
      throw error
    }
  }))

  async function renameAgentSession(agentId, sessionId, title) {
    writeCheck()
    const agent = record(agentId)
    if (!agent.sessions.includes(sessionId)) throw new Error('Session does not belong to this group')
    const clean = String(title ?? '').trim()
    if (clean === '') throw new Error('A session needs a title')
    await (rt.withSessionLease ?? ((_id, fn) => fn()))(sessionId, async () => {
      const agent_ = await rt.resolveAgent(sessionId)
      await ctx.sessionTitle.rename(agent_.session, clean.slice(0, AGENT_SESSION_TITLE_MAX))
    })
  }

  async function removeAgent(agentId) {
    writeCheck()
    const agent = record(agentId)
    const sessions = [...agent.sessions]
    const archivedIds = []
    let failure
    for (const sessionId of sessions) {
      try {
        await archiveInGroup(agent, sessionId)
        archivedIds.push(sessionId)
      } catch (error) {
        failure ??= error
      }
    }
    if (agent.sessions.length === 0) {
      if (Object.keys(agent.archived ?? {}).length > 0) agent.removed = true
      else delete state.agents[agentId]
    }
    await rt.save({ required: true })
    for (const sessionId of archivedIds) rt.releaseSession?.(sessionId, { reason: 'agent-archived' })
    if (failure !== undefined) throw failure
  }

  Object.assign(rt, {
    agentOf, agentById, archivedAgentOf, agentsView, agentSessionSource, agentSessionEngine, migrateAgentGroups, renameAgentSession,
    addAgent: preset => changeAgent(() => addAgent(preset)),
    createAgentSessionForDraft: (agentId, workspaceId, sourceSessionId) => changeAgent(async () => {
      if (agentId === undefined) {
        const group = agentGroupFor(undefined)
        if (!group) return (await addAgent()).sessions[0]
        agentId = group.id
      }
      return createAgentSession(agentId, workspaceId, undefined, sourceSessionId)
    }),
    createAgentSession: (...args) => changeAgent(() => createAgentSession(...args)),
    createAgentSessionFromBot: (...args) => changeAgent(() => createAgentSessionFromBot(...args)),
    adoptAgentSession: (agentId, sessionId) => changeAgent(() => {
      if (agentId === undefined) throw new Error('Unknown session group')
      return adoptAgentSession(agentId, sessionId)
    }),
    adoptRestoredAgentSession: sessionId => changeAgent(async () => {
      await adoptAgentSession(undefined, sessionId)
      return agentOf(sessionId)?.id
    }),
    archiveAgentSession: (...args) => changeAgent(() => archiveAgentSession(...args)),
    restoreAgentSession: (...args) => changeAgent(() => restoreAgentSession(...args)),
    removeAgent: agentId => changeAgent(() => removeAgent(agentId)),
  })
}
