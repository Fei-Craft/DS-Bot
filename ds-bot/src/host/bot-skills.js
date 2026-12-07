import { createScope, scopeParentOf } from '@deepseek-ai/dsh-scope'
import { isDshSkillName } from '../shared/dsh-skills.js'
import { serviceOf } from './services.js'
import { ownChatSessions } from './threads.js'

const BUILTIN_PROVIDERS = new Set(['ds-bot-office', 'ds-bot-goal', 'ds-bot-maintenance', 'ds-bot-manual'])
const POLICY_PROVIDER = 'ds-bot-inherited-skill-selection'
const inherited = skill => !BUILTIN_PROVIDERS.has(skill.provider)

export function botSkillRoutes(rt) {
  return {
    'bot-skill-catalog': {
      readOnly: true,
      handler: async ({ body, signal }) => await rt.botSkillCatalog(String(body.botId ?? ''), signal),
    },
  }
}

export function cleanDshSkills(value) {
  if (value === null || value === undefined) return value
  const names = Array.isArray(value) ? [...new Set(value)] : null
  if (!names?.every(isDshSkillName)) {
    throw new Error('Choose DSH Skills by their lowercase, hyphen-separated names.')
  }
  return names.sort()
}

export function botSkillSelection(rt, permanentSkillsOf) {
  const { ctx } = rt
  const mounts = new Map()
  const liveAgent = id => serviceOf(ctx, 'agents')?.get?.(id)
  const presets = () => serviceOf(ctx, 'agentPresets')
  const registryFor = agent => presets()?.serviceFor?.(agent, 'skills') ?? serviceOf(agent.ctx, 'skills') ?? serviceOf(ctx, 'skills')

  const drop = agent => {
    const mount = mounts.get(agent)
    if (mount) {
      mounts.delete(agent)
      mount.dispose()
    }
  }
  function sync(agent, bot) {
    const selection = bot?.dshSkills
    if (!Array.isArray(selection)) return drop(agent)
    const parent = scopeParentOf(agent)
    const old = mounts.get(agent)
    if (old && old.parent === parent) {
      const key = JSON.stringify(selection)
      if (old.key !== key) {
        old.key = key
        old.allowed = new Set(selection)
        old.control.invalidate()
      }
      return
    }
    drop(agent)
    const registry = registryFor(agent)
    if (!registry) return // This composition has no skill tool or catalog.
    const scoped = agent.ctx.reflect.trace(registry)
    const mount = { parent, key: JSON.stringify(selection), allowed: new Set(selection) }
    mount.dispose = scoped.registerProvider(control => {
      mount.control = control
      return {
        name: POLICY_PROVIDER,
        async list({ cwd, signal }) {
          // Read only ancestors to avoid seeing our own masks. DSH invalidates this
          // view with its providers and resolves project skills against the lookup cwd.
          const { skills, complete } = await registry.snapshot({ cwd, signal, scope: scopeParentOf(agent) })
          const candidates = skills.filter(skill => inherited(skill) && !mount.allowed.has(skill.name)).map(skill => ({
            name: skill.name, description: skill.description, provider: POLICY_PROVIDER, source: 'runtime',
            // Precedence within the Agent layer: an explicit team grant (including
            // a loaded Feature Pack) must win its name over an inherited mask.
            rank: Number.MAX_SAFE_INTEGER, locator: skill.name,
            invocation: { modelInvocable: false, userInvocable: false },
          }))
          return { candidates, complete }
        },
        async get(candidate) { return { ...candidate, content: '' } },
      }
    })
    mounts.set(agent, mount)
  }

  async function sessionCatalog(bot, id, signal, readPreset = (cwd, presetId) => presetCatalog(bot, cwd, presetId, signal)) {
    const agent = liveAgent(id)
    if (agent) {
      const registry = registryFor(agent)
      if (!registry) throw new Error('The DSH skill registry is unavailable in this agent preset.')
      let cwd
      try {
        cwd = await serviceOf(ctx, 'workingDirectory')?.ensure?.(agent, signal) ?? rt.sessionFolder(agent.session)
      } catch (error) {
        signal?.throwIfAborted()
        if (error?.code !== 'WORKING_DIRECTORY_UNAVAILABLE') throw error
        // A removed project contributes no project skills. Its preset still applies.
      }
      return registry.snapshot({ cwd, signal, scope: scopeParentOf(agent) })
    }
    let cwd = rt.sessionFolder({ id })
    let presetId
    const query = serviceOf(ctx, 'sessionQuery')
    if (query?.observeSession) {
      let observation
      try {
        observation = await query.observeSession(id, signal ? { signal } : undefined)
        cwd = observation.projections?.values.workingDirectory ?? observation.header?.cwd ?? cwd
        presetId = observation.projections?.values.agentPreset ?? undefined
      } catch (error) {
        if (error?.code !== 'SESSION_QUERY_SESSION_NOT_FOUND') throw error
      } finally {
        observation?.[Symbol.dispose]?.()
      }
    }
    return readPreset(cwd, presetId)
  }

  async function presetCatalog(bot, cwd, presetId, signal) {
    const catalog = presets()
    let lease
    if (catalog?.acquireScope) {
      const target = presetId ?? (await rt.botPresetOf(bot))?.id
      try {
        lease = await catalog.acquireScope(target)
      } catch {
        signal?.throwIfAborted()
        // An unknown or unusable preset falls back to the global registry,
        // matching DSH's SessionSkillCatalog.scopeFor().
      }
    }
    let reader
    try {
      // An isolated preset can own its registry. Join a read-only scope beneath its
      // retained revision for serviceFor(), without activating a conversation Agent.
      if (lease && catalog.serviceFor) reader = createScope(ctx, {}, { parent: lease.key })
      const registry = (reader && catalog.serviceFor(reader, 'skills')) ?? serviceOf(ctx, 'skills')
      if (!registry) throw new Error('The DSH skill registry is unavailable in this agent preset.')
      return await registry.snapshot({ cwd, signal, scope: lease?.key })
    } finally {
      try { await reader?.dispose() } finally { await lease?.[Symbol.asyncDispose]?.() }
    }
  }
  async function catalogForBot(id, signal) {
    await rt.load()
    const bot = rt.botOf(id)
    if (!bot) throw new Error('Unknown Bot')
    const names = new Map()
    function add({ skills, complete }) {
      if (!complete) throw new Error('DSH skill discovery is incomplete. Try again after the providers are ready.')
      for (const skill of skills) {
        if (inherited(skill) && (skill.invocation.modelInvocable || skill.invocation.userInvocable) && !names.has(skill.name)) {
          names.set(skill.name, { name: skill.name, description: skill.description })
        }
      }
    }
    // A running part keeps its cwd and preset until it can hand off. Settings
    // should already offer the skills that the Bot's next part will inherit.
    const defaultPreset = (await rt.botPresetOf(bot))?.id
    const cold = new Map()
    function readPreset(cwd, presetId) {
      const target = presetId ?? defaultPreset
      const key = JSON.stringify([cwd, target])
      if (!cold.has(key)) cold.set(key, presetCatalog(bot, cwd, target, signal))
      return cold.get(key)
    }
    const folders = new Set([rt.workDirOf({ botId: id }) ?? rt.teamFolder()])
    for (const room of rt.roomsOf(id)) {
      folders.add(rt.workDirOf({ botId: id, roomId: room.id }) ?? rt.teamFolder())
    }
    for (const folder of folders) add(await readPreset(folder))
    const sessions = new Set([rt.chatOf(id), ...ownChatSessions(bot), ...rt.groupSessionsOf(id)].filter(Boolean))
    for (const sid of sessions) add(await sessionCatalog(bot, sid, signal, readPreset))
    return [...names.values()].sort((a, b) => a.name.localeCompare(b.name))
  }
  // DSH's user-facing slash catalog can be read while a conversation is cold,
  // before there is an Agent on which to mount the selection.
  async function coldSlashSkills(bot, id, signal) {
    const { skills } = await sessionCatalog(bot, id, signal)
    const selected = Array.isArray(bot.dshSkills) ? new Set(bot.dshSkills) : undefined
    const entries = new Map()
    for (const skill of skills) {
      if (!skill.invocation.userInvocable || (selected && inherited(skill) && !selected.has(skill.name))) continue
      entries.set(skill.name, {
        name: skill.name, description: skill.description, modelInvocable: skill.invocation.modelInvocable,
        ...(skill.path !== undefined && { path: skill.path }), ...(skill.whenToUse !== undefined && { whenToUse: skill.whenToUse }),
      })
    }
    // Permanent team grants live in the Agent layer and shadow even a selected
    // inherited skill with the same name. On-demand packs start unloaded.
    for (const item of permanentSkillsOf(bot)) {
      entries.set(item.name, { name: item.name, description: item.description, modelInvocable: true })
    }
    return [...entries.keys()].sort().map(name => entries.get(name))
  }
  return { sync, drop, dispose: () => { for (const agent of mounts.keys()) drop(agent) }, catalogForBot, coldSlashSkills }
}
