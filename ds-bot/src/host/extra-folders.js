// Extra folders: a Bot, or every member of a group, works in more folders than the one
// its Session was made in. When DSH supports per-session writable roots, DS Bot registers
// each validated extra folder on `ctx.sandboxPolicy` so file tools work on the first try
// under `workspace-write` (POSIX shells also inherit them; Windows process confinement
// keeps file tools only). On older hosts without `registerWritableRoot`, DS Bot falls back
// to auto-approving file-tool escalations for these folders.
import { realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, relative } from 'node:path'
import { within } from './folders.js'
import { toolSchemasByName, toolSchemasOf } from './tools.js'
import { unquote } from './text.js'
import { fileTargetsOf as targetsOf, patchParserAvailable } from './native-targets.js'

export const MAX_EXTRA_DIRS = 8

// The reason dsh-sandbox gives an escalation, up to the model's justification.
export const ESCALATION = 'escalate sandbox to danger-full-access:'

export function install(rt) {
  const { ctx } = rt

  // A group with a folder of its own holds every member to the group's folders; in one
  // without, a member keeps its own extra folders and adds the group's.
  const extraDirsOf = ({ botId, roomId } = {}) => {
    const room = rt.roomOf(roomId)
    const own = room?.workDir !== undefined ? [] : rt.botOf(botId)?.extraDirs ?? []
    return [...new Set([...own, ...(room?.extraDirs ?? [])])]
  }
  // A Bot on a local agent CLI manages its own file permissions through the CLI rather
  // than DSH's sandbox escalation, so DS Bot's auto-approval and "Always allow" grants
  // apply only to model-backed Sessions, while extra folders still reach the CLI prompt,
  // Claude's `--add-dir`, and the workspace right panel.
  const onLocalAgent = bot => !['model', undefined].includes(rt.engineOfBot?.(bot))
  // A group's own Session only relays and has none.
  const extraDirsOfSession = (sessionId) => {
    const botId = sessionId === undefined ? undefined : rt.selfOf(sessionId)
    if (botId === undefined) return []
    return extraDirsOf({ botId, roomId: rt.groupOwners.get(sessionId)?.roomId ?? rt.taskOwners?.get(sessionId)?.roomId })
  }

  // Saved as real paths, in the order given, without repeats. The team workspace may be one.
  async function cleanExtraDirs(input) {
    const items = Array.isArray(input) ? input : typeof input === 'string' ? input.split(/\r?\n/) : []
    const paths = []
    for (const item of items) {
      const text = unquote(String(item ?? ''))
      if (text === '') continue
      const team = rt.teamFolder()
      const path = await rt.cleanWorkDir(text) ?? (team === undefined ? undefined : await rt.real(team))
      if (path !== undefined && !paths.includes(path)) paths.push(path)
    }
    if (paths.length > MAX_EXTRA_DIRS) throw new Error(`A Bot or a group can have at most ${MAX_EXTRA_DIRS} extra folders`)
    return paths
  }

  // A Bot that adds folders asks for each new one, as it does for a working folder.
  async function approveExtraDirs(exec, { paths, before = [], who, ...places }) {
    for (const path of paths) {
      if (!before.includes(path)) await rt.approveFolder(exec, { path, ...places, who })
    }
  }

  // Validate a configured extra folder against the same physical-directory rule enforced
  // by `@deepseek-ai/dsh-sandbox`'s `additionalRoot`: absolute, no NUL, existing directory,
  // and not a symlink alias (preventing `SANDBOX_INVALID_ROOT` poisoning and symlink swaps).
  const physicalWritableDir = (dir) => {
    if (typeof dir !== 'string' || !isAbsolute(dir) || dir.includes('\0')) return undefined
    try {
      const physical = realpathSync.native(dir)
      if (!statSync(physical).isDirectory()) return undefined
      if (relative(dir, physical) !== '') return undefined
      return physical
    } catch {
      return undefined
    }
  }

  let syncActiveWritableRoots

  const attachWritableRoots = (scope) => {
    const svc = scope.get?.('sandboxPolicy') ?? scope.sandboxPolicy
    if (typeof svc?.registerWritableRoot !== 'function') return
    let disposed = false
    const trackedSessions = new Map()
    const sessionGens = new WeakMap()
    const syncStates = new Map()
    const disposedSessions = new WeakSet()

    const safeDispose = (dispose) => {
      try {
        dispose?.()
      } catch (error) {
        rt.warn?.('ds-bot: releasing extra folder writable root failed: %s', error)
      }
    }

    const releaseSessionRoots = (session) => {
      const entry = trackedSessions.get(session)
      if (entry === undefined) return
      trackedSessions.delete(session)
      for (const dispose of entry.handles.values()) safeDispose(dispose)
      entry.handles.clear()
    }

    const invalidateSession = (session) => {
      const state = syncStates.get(session)
      if (state !== undefined) {
        state.dirty = false
        syncStates.delete(session)
      }
      sessionGens.set(session, (sessionGens.get(session) ?? 0) + 1)
      releaseSessionRoots(session)
    }

    const clearWritableRoots = (agent) => {
      const session = agent?.session
      if (!session) return
      disposedSessions.add(session)
      invalidateSession(session)
    }

    const clearAllWritableRoots = () => {
      const sessions = new Set([...trackedSessions.keys(), ...syncStates.keys()])
      for (const session of sessions) invalidateSession(session)
    }

    const releaseBySessionId = (releasedId, { agent } = {}) => {
      if (disposed) return
      const matched = new Set()
      if (agent?.session) matched.add(agent.session)
      if (typeof releasedId === 'string' && releasedId !== '') {
        for (const session of trackedSessions.keys()) {
          if (session?.id === releasedId) matched.add(session)
        }
        for (const session of syncStates.keys()) {
          if (session?.id === releasedId) matched.add(session)
        }
      }
      for (const session of matched) invalidateSession(session)
    }

    const isStale = (session, gen) => disposed || disposedSessions.has(session) || sessionGens.get(session) !== gen

    const syncWritableRootsOnce = async (agent, session, sessionId, gen) => {
      if (!rt.hasLoaded?.()) {
        await rt.load()
        if (isStale(session, gen)) return
      }
      const groupOwner = rt.groupOwners.get(sessionId)
      const taskOwner = rt.taskOwners?.get(sessionId)
      const botId = rt.chatOwners.get(sessionId) ?? groupOwner?.botId ?? taskOwner?.botId
      const bot = botId === undefined ? undefined : rt.botOf(botId)
      if (bot === undefined || bot.private === true || onLocalAgent(bot)) {
        releaseSessionRoots(session)
        return
      }
      const roomId = groupOwner?.roomId ?? taskOwner?.roomId
      const room = rt.roomOf(roomId)
      if (roomId !== undefined && room === undefined) {
        releaseSessionRoots(session)
        return
      }
      const rawExtras = extraDirsOf({ botId, roomId })
      if (rawExtras.length === 0) {
        releaseSessionRoots(session)
        return
      }

      const physicalCandidates = []
      const physicalSet = new Set()
      for (const dir of rawExtras) {
        const physical = physicalWritableDir(dir)
        if (physical !== undefined && !physicalSet.has(physical)) {
          physicalSet.add(physical)
          physicalCandidates.push(physical)
        }
      }

      // Prune removed, narrowed, or vanished/swapped roots synchronously before any await
      // so revocations and disk deletions take effect immediately without poisoning writes.
      const existing = trackedSessions.get(session)
      if (existing !== undefined) {
        for (const [dir, dispose] of existing.handles) {
          if (!physicalSet.has(dir)) {
            existing.handles.delete(dir)
            safeDispose(dispose)
          }
        }
        if (existing.handles.size === 0) trackedSessions.delete(session)
      }
      if (physicalCandidates.length === 0) return

      const clashOpts = room?.workDir !== undefined ? {} : { except: botId }
      const allowed = []
      for (const physical of physicalCandidates) {
        const guarded = await rt.guarded(physical)
        if (isStale(session, gen)) return
        if (guarded) continue
        const clashed = await rt.privateClash?.(physical, clashOpts)
        if (isStale(session, gen)) return
        if (clashed) continue
        if (physicalWritableDir(physical) !== physical) continue
        allowed.push(physical)
      }
      if (isStale(session, gen)) return

      const allowedSet = new Set(allowed)
      let entry = trackedSessions.get(session)
      if (entry !== undefined) {
        for (const [dir, dispose] of entry.handles) {
          if (!allowedSet.has(dir)) {
            entry.handles.delete(dir)
            safeDispose(dispose)
          }
        }
      }
      if (allowed.length === 0) {
        if (entry !== undefined && entry.handles.size === 0) trackedSessions.delete(session)
        return
      }
      if (entry === undefined) {
        entry = { agent, handles: new Map() }
        trackedSessions.set(session, entry)
      } else {
        entry.agent = agent
      }
      for (const dir of allowed) {
        if (entry.handles.has(dir)) continue
        try {
          const dispose = svc.registerWritableRoot(session, dir)
          if (typeof dispose === 'function') entry.handles.set(dir, dispose)
        } catch (error) {
          rt.warn?.('ds-bot: registering extra folder writable root %s failed: %s', dir, error)
        }
      }
      if (entry.handles.size === 0) trackedSessions.delete(session)
    }

    const syncWritableRoots = (agent) => {
      const session = agent?.session
      const sessionId = session?.id ?? agent?.id
      if (!session || sessionId === undefined || disposed || disposedSessions.has(session)) return Promise.resolve()
      const existing = syncStates.get(session)
      if (existing !== undefined) {
        existing.agent = agent
        existing.dirty = true
        return existing.promise
      }
      const state = { agent, dirty: false, promise: undefined }
      const run = async () => {
        try {
          do {
            state.dirty = false
            const currentAgent = state.agent
            const currentSessionId = session.id ?? currentAgent?.id
            if (currentSessionId === undefined || disposed || disposedSessions.has(session)) return
            const gen = (sessionGens.get(session) ?? 0) + 1
            sessionGens.set(session, gen)
            await syncWritableRootsOnce(currentAgent, session, currentSessionId, gen)
            if (isStale(session, gen)) return
          } while (state.dirty)
        } finally {
          if (syncStates.get(session) === state) syncStates.delete(session)
        }
      }
      state.promise = run()
      syncStates.set(session, state)
      return state.promise
    }

    const syncAllLiveAgents = () => {
      if (rt.hasLoaded?.() === false) return
      const seen = new Set()
      const targets = []
      for (const { agent } of trackedSessions.values()) {
        if (agent?.session && !seen.has(agent.session)) {
          seen.add(agent.session)
          targets.push(agent)
        }
      }
      const liveAgents = ctx.get?.('agents')?.list?.() ?? []
      for (const agent of liveAgents) {
        if (agent?.session && !seen.has(agent.session)) {
          seen.add(agent.session)
          targets.push(agent)
        }
      }
      for (const agent of targets) {
        void syncWritableRoots(agent).catch(error => rt.warn?.('ds-bot: syncing extra folder writable roots failed: %s', error))
      }
    }

    syncActiveWritableRoots = syncWritableRoots
    scope.on('agent/created', async ({ agent }) => {
      await syncWritableRoots(agent)
    })
    scope.on('agent/pre-step', async ({ agent }, next) => {
      await syncWritableRoots(agent)
      return next()
    })
    scope.on('agent/disposed', ({ agent }) => {
      clearWritableRoots(agent)
    })
    const offSaved = rt.onSaved?.(() => {
      syncAllLiveAgents()
    })
    const offReleased = rt.onSessionReleased?.((releasedId, info) => {
      releaseBySessionId(releasedId, info)
    })
    scope.effect(() => () => {
      disposed = true
      if (syncActiveWritableRoots === syncWritableRoots) syncActiveWritableRoots = undefined
      offSaved?.()
      offReleased?.()
      clearAllWritableRoots()
    }, 'ds-bot: extra folder writable roots')
    syncAllLiveAgents()
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['sandboxPolicy'], scope => attachWritableRoots(scope))
  } else if (typeof ctx.get?.('sandboxPolicy')?.registerWritableRoot === 'function') {
    attachWritableRoots(ctx)
  }

  // The file tool calls that ask for an escalation, while they run, by Session and call.
  const escalating = new Map()
  const callKey = (sessionId, callId) => `${sessionId}\n${callId}`
  ctx.on('tools/execute', async (exec, next) => {
    await syncActiveWritableRoots?.(exec.agent)
    const sessionId = exec.agent?.session?.id ?? exec.agent?.id
    if (exec.arguments?.sandbox_permissions === undefined || exec.callId === undefined || sessionId === undefined) return next()
    const targets = targetsOf(exec.name, exec.arguments)
    if (targets.length === 0) return next()
    const key = callKey(sessionId, exec.callId)
    escalating.set(key, { targets, session: exec.agent.session })
    try {
      return await next()
    } finally {
      escalating.delete(key)
    }
  })

  // Whether every path the call changes lies in the Session's own folder or in one of its
  // extra folders. Only a Session that may write its own folder writes the others too.
  async function covered(call, sessionId) {
    const botId = sessionId === undefined ? undefined : rt.selfOf(sessionId)
    if (botId !== undefined && onLocalAgent(rt.botOf(botId))) return false
    const extras = extraDirsOfSession(sessionId)
    const policy = ctx.get?.('sandboxPolicy')?.resolve?.({ session: call.session })
    const base = rt.sessionFolder(call.session)
    const fs = ctx.get?.('fs')
    if (extras.length === 0 || policy?.mode !== 'workspace-write' || base === undefined) return false
    if (typeof fs?.resolve !== 'function' || typeof fs.processPath !== 'function' || typeof fs.processPathFromHostPath !== 'function') return false
    const dirs = [policy.workspaceRoot ?? call.session?.header?.cwd, ...extras].filter(Boolean)
    const roots = (await Promise.all(dirs.map(async dir => (await rt.isFolder(dir) ? rt.real(dir) : undefined)))).filter(Boolean)
    for (const target of call.targets) {
      // Resolve as the file tool does, including ~ and physical symlink/.. traversal.
      const path = fs.processPath(await fs.resolve(target, { cwd: base }))
      if (fs.processPathFromHostPath(path) !== path || !roots.some(root => within(path, root)) || await rt.guarded(path)) return false
    }
    return true
  }

  // Ahead of approvals.js, which would show the user a card for it.
  ctx.on('approval/request', async (request, next) => {
    const sessionId = request.agent?.session?.id ?? request.agent?.id
    const call = request.callId === undefined ? undefined : escalating.get(callKey(sessionId, request.callId))
    if (call === undefined || !String(request.reason ?? '').startsWith(ESCALATION)) return next()
    await rt.load()
    return (await covered(call, sessionId)) ? 'allowed-once' : next()
  }, { prepend: true })

  const hasWorkingDirectoryTool = (agent) => {
    if (agent === undefined) return true
    const listed = toolSchemasOf(ctx, agent)
    if (listed !== undefined) return listed.some(schema => schema.name === 'working_directory')
    const probed = toolSchemasByName(ctx, agent, ['working_directory'])
    if (probed !== undefined) return probed.length > 0
    return true
  }

  const sectionFor = (sessionId, agent) => {
    const extras = extraDirsOfSession(sessionId)
    if (extras.length === 0) return ''
    const bot = sessionId === undefined ? undefined : rt.botOf(rt.selfOf(sessionId))
    if (bot !== undefined && onLocalAgent(bot)) {
      const cap = rt.localAgentCapability?.(bot)
      const note = cap?.engineKind === 'claude'
        ? 'Use full paths for files there. These folders are also passed to your CLI workspace via --add-dir.'
        : 'Use full paths for files there. Your local agent CLI applies its own file permissions when working in these folders.'
      return [
        '## Your extra folders',
        `Besides your working folder, you also work in ${extras.length === 1 ? 'this folder' : 'these folders'}:`,
        ...extras.map(dir => `- ${dir}`),
        note,
      ].join('\n')
    }
    const fileTools = patchParserAvailable ? 'write, edit or apply_patch' : 'write or edit'
    const workingDirHint = hasWorkingDirectoryTool(agent) ? ' working_directory can take this conversation into one of these folders.' : ''
    if (syncActiveWritableRoots !== undefined) {
      return [
        '## Your extra folders',
        `Besides your working folder, you also work in ${extras.length === 1 ? 'this folder' : 'these folders'}:`,
        ...extras.map(dir => `- ${dir}`),
        `Use full paths for files there. File tools (${fileTools}) can edit files there directly under workspace-write. On Windows, sandboxed shell commands (such as PowerShell) do not inherit extra folders, so prefer file tools for changes there; a shell command that writes outside its sandbox asks the user.${workingDirHint}`,
      ].join('\n')
    }
    return [
      '## Your extra folders',
      `Besides your working folder, you also work in ${extras.length === 1 ? 'this folder' : 'these folders'}:`,
      ...extras.map(dir => `- ${dir}`),
      `Use full paths for files there. When the sandbox denies a ${fileTools} there, retry that exact call once with sandbox_permissions "danger-full-access" and a justification: DS Bot approves it for these folders without asking the user. A shell command that changes files there asks the user, so change those files with the file tools.${workingDirHint}`,
      ...(patchParserAvailable ? [] : ['This DSH version has no public patch parser, so apply_patch escalations still ask the user.']),
    ].join('\n')
  }

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'bot-extra-folders',
    order: 10315,
    interpolate: false,
    text: context => sectionFor(context?.agent?.id, context?.agent),
  }), 'ds-bot: extra folders section')

  const normCase = path => (process.platform === 'win32' ? path.toLowerCase() : path)
  const containsPath = (inner, outer) => within(normCase(inner), normCase(outer))

  // Permanent "Always allow" grants must never target a filesystem root (e.g. /, C:\, D:\),
  // the user's home directory, or any ancestor above homedir() (e.g. /Users, /home, C:\Users),
  // even when DSH_HOME is isolated outside $HOME.
  async function isRootOrHome(realDir) {
    if (typeof realDir !== 'string' || realDir === '' || dirname(realDir) === realDir) return true
    const home = await rt.real(homedir())
    if (containsPath(home, realDir)) return true
    return false
  }

  // Resolves the minimal existing parent directories named by the request that would need to be
  // added to extraDirs so future calls of this file tool on the same target(s) proceed without
  // re-asking. Never walks upward past a non-existent directory, and rejects roots, homedir and
  // its ancestors, guarded data folders, private clashes, stale saved entries, private Bots,
  // local agents, and > MAX_EXTRA_DIRS.
  async function resolvableExtraDirs({ session, botId, roomId, name, args }) {
    const bot = rt.botOf(botId)
    if (bot === undefined || bot.private === true || onLocalAgent(bot)) return []
    const room = rt.roomOf(roomId)
    if (roomId !== undefined && room === undefined) return []
    const targets = targetsOf(name, args)
    if (targets.length === 0) return []
    const policy = ctx.get?.('sandboxPolicy')?.resolve?.({ session })
    const base = rt.sessionFolder(session)
    const fs = ctx.get?.('fs')
    if (policy?.mode !== 'workspace-write' || base === undefined) return []
    if (typeof fs?.resolve !== 'function' || typeof fs.processPath !== 'function' || typeof fs.processPathFromHostPath !== 'function') return []
    const holderIsRoom = room?.workDir !== undefined
    const clashOpts = holderIsRoom ? {} : { except: botId }
    const holder = holderIsRoom ? room : bot
    const baseList = Array.isArray(holder.extraDirs) ? holder.extraDirs : []
    for (const dir of baseList) {
      if (!(await rt.isFolder(dir))) return []
    }
    const currentExtras = extraDirsOf({ botId, roomId })
    const existingDirs = [policy.workspaceRoot ?? session?.header?.cwd, ...currentExtras].filter(Boolean)
    const roots = (await Promise.all(existingDirs.map(async dir => (await rt.isFolder(dir) ? rt.real(dir) : undefined)))).filter(Boolean)
    const needed = []
    for (const target of targets) {
      const resolved = fs.processPath(await fs.resolve(target, { cwd: base }))
      if (fs.processPathFromHostPath(resolved) !== resolved || await rt.guarded(resolved)) return []
      if (roots.some(root => within(resolved, root))) continue
      const parentDir = dirname(resolved)
      if (parentDir === resolved || !(await rt.isFolder(parentDir))) return []
      const realDir = await rt.real(parentDir)
      if (await isRootOrHome(realDir) || await rt.guarded(realDir)) return []
      if (await rt.privateClash?.(realDir, clashOpts)) return []
      if (!needed.includes(realDir)) needed.push(realDir)
    }
    if (needed.length === 0) return []
    const combined = [...new Set([...baseList, ...needed])]
    if (combined.length > MAX_EXTRA_DIRS) return []
    return needed
  }

  const refused = () => Object.assign(new Error('Always allow is not available for this request'), { code: 'bot/refused' })

  // Phase 1 of "Always allow": validates bot/room eligibility, scope match (preventing TOCTOU
  // if `room.workDir` was toggled while the approval was open), incoming & existing folders,
  // MAX_EXTRA_DIRS, root/home/ancestor guards, and privacy clashes without mutating
  // `holder.extraDirs` or saving state. Call `verifySync()` + `commit()` only after settling.
  async function prepareGrantExtraDirs({ botId, roomId, dirs, scope } = {}) {
    await rt.load()
    const bot = rt.botOf(botId)
    if (bot === undefined || bot.private === true || onLocalAgent(bot)) throw refused()
    const room = rt.roomOf(roomId)
    if (roomId !== undefined && room === undefined) throw refused()
    const holderIsRoom = room?.workDir !== undefined
    if (scope !== undefined && holderIsRoom !== (scope === 'group')) throw refused()
    const holder = holderIsRoom ? room : bot
    const clashOpts = holderIsRoom ? {} : { except: botId }
    const incoming = Array.isArray(dirs) ? dirs : []
    if (incoming.length === 0) throw refused()
    for (const raw of incoming) {
      if (!(await rt.isFolder(raw))) throw refused()
      const realDir = await rt.real(raw)
      if (await isRootOrHome(realDir) || await rt.guarded(realDir)) throw refused()
      if (await rt.privateClash?.(realDir, clashOpts)) throw refused()
    }
    const current = Array.isArray(holder.extraDirs) ? [...holder.extraDirs] : []
    const cleaned = await cleanExtraDirs([...current, ...incoming])
    for (const dir of cleaned) {
      if (await rt.privateClash?.(dir, clashOpts)) throw refused()
    }
    const snapshot = JSON.stringify(current)
    const verifySync = () => {
      const latestBot = rt.botOf(botId)
      if (latestBot === undefined || latestBot.private === true || onLocalAgent(latestBot)) return false
      const latestRoom = rt.roomOf(roomId)
      if (roomId !== undefined && latestRoom === undefined) return false
      const latestIsRoom = latestRoom?.workDir !== undefined
      if (latestIsRoom !== holderIsRoom) return false
      const latestHolder = latestIsRoom ? latestRoom : latestBot
      if (latestHolder !== holder) return false
      const latestCurrent = Array.isArray(latestHolder.extraDirs) ? latestHolder.extraDirs : []
      return JSON.stringify(latestCurrent) === snapshot
    }
    const commit = async () => {
      const prev = holder.extraDirs
      holder.extraDirs = cleaned
      try {
        await rt.save()
      } catch (error) {
        if (holder.extraDirs === cleaned) holder.extraDirs = prev
        throw error
      }
      return cleaned
    }
    return { cleaned, verifySync, commit }
  }

  // Persists extra directories granted via "Always allow" onto the owning room (when the room
  // pins its own working folder) or Bot, enforcing the exact same root/home, folder, and privacy guards.
  async function grantExtraDirs(options) {
    const prepared = await prepareGrantExtraDirs(options)
    return prepared.commit()
  }

  Object.assign(rt, { extraDirsOf, extraDirsOfSession, cleanExtraDirs, approveExtraDirs, onLocalAgent, resolvableExtraDirs, prepareGrantExtraDirs, grantExtraDirs })
}
