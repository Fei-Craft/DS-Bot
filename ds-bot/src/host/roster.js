// Roster: creating, changing, and deleting Bots and group chats, the Main Bot role, and
// the first Main Bot of a new team.
import { foregroundAddress, isMissingSessionError, openSessions, ownChatSessions, retiredTaskSessionIds } from './threads.js'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { agentAvatar } from '../shared/agent-routes.js'
import { cleanAvatarImage } from './avatar.js'
import { mergeCapabilityLibrary } from './catalog-skills.js'
import { replaceFile } from './files.js'
import { ROOM_MAX_MEMBERS, ROOM_MODES, ROOM_NAME_MAX, ROOM_NOTICE_MAX, ROOM_TODO_MAX, ROOM_TODO_TEXT_MAX, ROLE_MAX, SECTION_COLORS, SECTION_NAME_MAX } from './constants.js'
import { serviceOf } from './services.js'
import { currentColor, isColor, normalize, unquote } from './text.js'
import { comparePinOrder, reorderIdList } from '../shared/conversation-order.js'
import { nameProblem } from '../shared/mentions.js'

const BROWSER_GRANT_KINDS = new Set(['post', 'upload', 'download', 'delete', '*'])
export const API_ACTOR = Symbol('external API')
const API_ROOM_FIELDS = new Set(['name', 'notice', 'mode', 'members', 'add', 'remove', 'avatar'])
const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*$/
const TERMINAL_COORD_STATUSES = new Set(['done', 'failed', 'stopped'])

const OWN_RULES = 'Where your instructions say otherwise, follow them.'
const writeIn = language => `Write in ${language ?? 'the user\'s language if known; otherwise Chinese'}.`
// The first Main Bot's greeting when the user wrote before it had a model that works.
const AFTER_USER = 'You were just set up as the user\'s Main Bot. The user wrote to you before your model could answer; their message above has no answer yet. Answer it now, and say in one short sentence that you run their Bot team.'

function cleanRoomAvatar(input) {
  if (input === undefined || input === null) return input
  return { image: cleanAvatarImage(input.image) }
}

function cleanBrowserGrants(input) {
  if (input === null) return null
  if (!Array.isArray(input) || input.length > 50) throw new Error('Browser grants must be an array of at most 50 entries')
  const grants = []
  const seen = new Set()
  for (const entry of input) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('Each browser grant must have a site and kinds')
    }
    const until = entry.until
    if (until !== undefined) {
      if (typeof until !== 'number' || !Number.isFinite(until)) {
        throw new Error('Browser grant until must be a future epoch-millisecond timestamp')
      }
      if (until <= Date.now()) continue
    }
    const site = typeof entry.site === 'string' ? entry.site.trim().toLowerCase() : ''
    if (site !== '*' && !HOSTNAME.test(site)) throw new Error('Browser grant site must be * or a hostname')
    if (!Array.isArray(entry.kinds) || entry.kinds.length === 0
      || entry.kinds.some(kind => typeof kind !== 'string' || !BROWSER_GRANT_KINDS.has(kind))) {
      throw new Error('Browser grant kinds must be a non-empty subset of post, upload, download, delete, *')
    }
    const kinds = [...new Set(entry.kinds)].sort()
    const key = `${site}\0${kinds.join('\0')}\0${until ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    grants.push({ site, kinds, ...(until !== undefined ? { until } : {}) })
  }
  return grants
}

export function install(rt) {
  const { ctx, defaults, state } = rt

  let bootstrapping = null

  // Atomically stops all active coordination-db works/calls/waits for a deleted Bot,
  // deleted group, or removed group member, notifies/wakes upstream callers, and aborts
  // any live DSH execution BEFORE sessions are archived.
  async function stopCoordWorks({ botId, botIds, roomId, reason, by, deletingBotId, deletingBotName } = {}) {
    const db = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (!db || db.readonly || db.isClosed?.()) return { stoppedWorkIds: [], wokenWorkIds: [] }
    const targetBots = botIds !== undefined ? new Set(botIds) : (botId !== undefined ? new Set([botId]) : undefined)
    const stoppedWorkIds = new Set()
    const wokenWorkIds = new Set()
    const settledEvents = []
    try {
      db.transaction(() => {
        const candidateIds = new Set()
        if (targetBots !== undefined && roomId !== undefined) {
          for (const memberId of targetBots) {
            for (const work of db.listWorks({ botId: memberId, roomId, activeOnly: true, limit: 1000 })) {
              candidateIds.add(work.workId)
            }
          }
          for (const call of db.listCalls({ status: 'open', limit: 1000 })) {
            if (call.roomId !== roomId) continue
            if (targetBots.has(call.calleeBotId)) candidateIds.add(call.childWorkId)
            if (targetBots.has(call.callerBotId)) {
              const parent = db.getWork(call.parentWorkId)
              if (parent && parent.roomId === roomId) candidateIds.add(parent.workId)
            }
          }
        } else if (targetBots !== undefined) {
          for (const memberId of targetBots) {
            for (const work of db.listWorks({ botId: memberId, activeOnly: true, limit: 1000 })) {
              candidateIds.add(work.workId)
            }
          }
          for (const call of db.listCalls({ status: 'open', limit: 1000 })) {
            if (targetBots.has(call.calleeBotId)) candidateIds.add(call.childWorkId)
            if (targetBots.has(call.callerBotId)) {
              candidateIds.add(call.parentWorkId)
              candidateIds.add(call.childWorkId)
            }
          }
        } else if (roomId !== undefined) {
          for (const work of db.listWorks({ roomId, activeOnly: true, limit: 1000 })) {
            candidateIds.add(work.workId)
          }
          for (const call of db.listCalls({ status: 'open', limit: 1000 })) {
            if (call.roomId === roomId) candidateIds.add(call.childWorkId)
          }
        }

        for (const workId of candidateIds) {
          const current = db.getWork(workId)
          if (!current || TERMINAL_COORD_STATUSES.has(current.status)) continue
          const deletedName = (state.deletedBots ?? []).find(entry => entry?.id === current.botId)?.name
          const senderName = rt.botOf?.(current.botId)?.name
            ?? (deletingBotId !== undefined && current.botId === deletingBotId ? deletingBotName : undefined)
            ?? (typeof deletedName === 'string' && deletedName !== '' ? deletedName : undefined)
            ?? 'The other Bot'
          const tag = current.workRef ? ` #${current.workRef}` : ''
          const summaryText = reason || `${senderName} was stopped.`
          const { executionSnapshots, ...res } = db.stopWork(workId, {
            reason: summaryText,
            by,
            cascadeChildren: true,
            captureExecution: true,
            ...(deletingBotId !== undefined ? { deletingBotId } : {}),
            summary: summaryText,
            resultMeta: {
              role: 'reply',
              replyTo: current.workId,
              ...(current.workRef ? { workRef: current.workRef } : {}),
              senderName,
              renderedText: `[Work${tag} stopped · ${senderName}]\n${summaryText}`,
              source: {
                replyTo: current.workId,
                ...(current.workRef ? { workRef: current.workRef } : {}),
                senderName,
              },
            },
          })
          if (res.settled) {
            stoppedWorkIds.add(workId)
            settledEvents.push({ res, executionSnapshots })
            for (const childId of res.stoppedChildren ?? []) stoppedWorkIds.add(childId)
            for (const parentId of res.wokenParents ?? []) wokenWorkIds.add(parentId)
            for (const askerId of res.wokenAskers ?? []) wokenWorkIds.add(askerId)
          }
        }
      })
    } catch (error) {
      rt.warn?.('ds-bot: stopping coordination works failed: %s', error?.message ?? error)
      return { stoppedWorkIds: [], wokenWorkIds: [], error }
    }

    for (const { res } of settledEvents) {
      rt.emitWorkSettled?.({ outcome: 'stopped', ...res })
    }

    if (typeof rt.abortWorkExecution === 'function') {
      await Promise.allSettled(settledEvents.map(({ executionSnapshots }) =>
        rt.abortWorkExecution({ executionSnapshots }, { reason, by })))
    }
    if (wokenWorkIds.size > 0) {
      void Promise.resolve(rt.kickScheduler?.()).catch(() => {})
    }
    return { stoppedWorkIds: [...stoppedWorkIds], wokenWorkIds: [...wokenWorkIds] }
  }

  // The team folder is DS Bot's own: deleted, it is made again before a Session needs it.
  async function keepTeamFolder() {
    const team = rt.teamFolder()
    if (team !== undefined) await mkdir(team, { recursive: true }).catch(error => rt.warn('ds-bot: team folder %s not made again: %s', team, error))
    return team
  }

  async function ensureWorkspace() {
    if (state.workspaceId && ctx.workspaceRegistry.get(state.workspaceId)) {
      await keepTeamFolder()
      return state.workspaceId
    }
    const path = rt.defaultTeamFolder()
    await mkdir(path, { recursive: true })
    const workspace = await ctx.workspaceRegistry.resolveByPath(path) ?? await ctx.workspaceRegistry.create(path, 'DS Bot')
    state.workspaceId = workspace.id
    await rt.save()
    return workspace.id
  }

  // Agent presets: the roster the running DSH serves, as the Bot settings list it. A
  // Bot's own pick is checked against it; a Bot without one keeps DS Bot's standard
  // default, and no usable standard leaves the choice to DSH.
  const cleanPreset = (value) => {
    if (value === undefined) return undefined
    if (value === null) return null
    if (typeof value !== 'string') throw new Error('An agent preset must be named by its id')
    const id = value.trim()
    return id === '' ? null : id
  }
  // What a Bot takes care of by itself (initiative.js), from `value` over what it had. Text
  // alone switches it on. Without text it is over, except where the switch is on, as with a
  // field the user cleared: then the Bot asks them what it should be.
  const dutyFrom = (value, before) => {
    if (value === undefined) return before
    const given = typeof value === 'string' ? { text: value } : value
    if (given === null || typeof given !== 'object' || !['string', 'undefined'].includes(typeof given.text) || !['boolean', 'undefined'].includes(typeof given.on)) {
      throw new Error('What a Bot takes care of is a text that is on or off')
    }
    const text = (given.text ?? before?.text ?? '').trim()
    const on = given.on ?? ((given.text !== undefined && text !== '') || (typeof value !== 'string' && before?.on === true))
    return text === '' && !on ? undefined : { text, on }
  }
  const standardPreset = { id: 'standard', name: 'Standard' }
  async function agentPresetRows({ fit = false } = {}) {
    const presets = ctx.get?.('agentPresets')
    if (presets === undefined) return []
    const rows = (await presets.list())
      .filter(row => typeof row?.id === 'string' && row.id !== '')
      .map(row => ({
        id: row.id,
        ...(typeof row.name === 'string' && row.name !== '' ? { name: row.name } : {}),
        ...(typeof row.description === 'string' && row.description !== '' ? { description: row.description } : {}),
        ...(row.broken === undefined ? {} : { broken: String(row.broken) }),
      }))
    return fit ? fitPresetRows(rows, presetFits) : rows
  }
  function fitPresetRows(rows, check) {
    return Promise.all(rows.map(async (row) => {
      if (row.broken !== undefined) return row
      const checked = await check(row.id)
      return checked.fits ? row : { ...row, broken: checked.reason }
    }))
  }
  // A preset DS Bot can run keeps the Bot's own prompt. A composition whose persona is
  // complete replaces every global section — the Bot's identity, its instructions and
  // the Main Bot rules included — so DS Bot does not offer it. The check goes through
  // the public registry and prompt services and reads no declaration; a DSH without
  // them cannot answer, and that baseline is left as it was.
  const BOT_IDENTITY_SECTION = 'bot-identity'
  async function presetFits(id) {
    const presets = ctx.get?.('agentPresets')
    const prompt = ctx.get?.('systemPrompt')
    if (typeof presets?.acquireScope !== 'function' || typeof prompt?.assemble !== 'function') return { fits: true, unverified: true }
    let lease
    try {
      lease = await presets.acquireScope(id)
      const assembly = await prompt.assemble({ scope: lease.key })
      return (assembly?.sections ?? []).some(section => section?.name === BOT_IDENTITY_SECTION)
        ? { fits: true }
        : { fits: false, reason: 'DS Bot needs the Bot\'s own prompt, which this preset replaces' }
    } catch (error) {
      // The probe exists but failed: the preset cannot be verified, so it is refused
      // rather than offered and possibly replacing the Bot's own prompt.
      rt.warn('ds-bot: the agent preset "%s" could not be checked for a Bot: %s', id, error?.message ?? error)
      return { fits: false, reason: 'DS Bot could not verify that it keeps the Bot\'s own prompt' }
    } finally {
      try {
        await lease?.[Symbol.asyncDispose]?.()
      } catch (error) {
        rt.warn('ds-bot: the agent preset scope of "%s" was not released: %s', id, error?.message ?? error)
      }
    }
  }
  async function presetUsability(id, rows, check = presetFits) {
    const row = rows.find(entry => entry.id === id)
    if (row === undefined) return {
      id, usable: false, missing: true,
      reason: 'it is not available in this DeepSeek Harness',
      problem: `The agent preset "${id}" is not available in this DeepSeek Harness. Pick another preset in the Bot's settings.`,
    }
    if (row.broken !== undefined) return {
      id, usable: false, broken: true,
      reason: row.broken,
      problem: `The agent preset "${id}" cannot run: ${row.broken}. Pick another preset in the Bot's settings.`,
    }
    const fit = await check(id)
    return fit.fits
      ? { id, usable: true, unverified: fit.unverified === true }
      : {
        id, usable: false,
        reason: fit.reason,
        problem: `The agent preset "${id}" cannot be used for a Bot: ${fit.reason}. Pick another preset in the Bot's settings.`,
      }
  }

  // The built-in PTC composition is the one Bot Sessions avoid when a native-tool
  // preset is available. Current registries can prove it from the public composition
  // inventory; older ones cannot, so the shipped id shape is the conservative fallback.
  async function ptcPresetIds(rows) {
    const presets = ctx.get?.('agentPresets')
    if (typeof presets?.compositionInventory === 'function') {
      try {
        const inventory = await presets.compositionInventory()
        return new Set((Array.isArray(inventory) ? inventory : [])
          .filter(entry => (entry?.rows ?? []).some(row => row?.enabled !== false
            && (row?.moduleName === '@deepseek-ai/dsh-tool-registry-ptc'
              || row?.moduleName === '@deepseek-ai/dsh-tool-executor-ptc'
              || row?.entryId === 'tool-registry-ptc'
              || row?.entryId === 'tool-executor-ptc')))
          .map(entry => entry.id))
      } catch {
        // The id-shape fallback below still keeps the deterministic order.
      }
    }
    return new Set(rows.map(row => row.id).filter(id => /(?:^|[-_])ptc(?:[-_]|$)/i.test(id)))
  }

  async function resolveDefaultPreset(rows, check) {
    const usabilityChecks = new Map()
    const checkUsable = (id) => {
      if (!usabilityChecks.has(id)) usabilityChecks.set(id, presetUsability(id, rows, check))
      return usabilityChecks.get(id)
    }

    const standard = await checkUsable(standardPreset.id)
    if (standard.usable === true) return { effective: { id: standard.id, usable: true } }
    const fallbackReason = standard.missing === true
      ? 'Standard is not available in this DeepSeek Harness'
      : standard.reason

    const defaultId = ctx.get?.('agentPresets')?.defaultId
    const registryDefault = typeof defaultId === 'string' && defaultId !== '' ? await checkUsable(defaultId) : undefined
    if (registryDefault?.usable === true && registryDefault.unverified !== true) {
      return { effective: { id: registryDefault.id, usable: true }, fallbackReason }
    }

    if (typeof defaultId !== 'string' || defaultId === '') return { fallbackReason }

    // A missing or broken default cannot be left to DSH: it would resolve the same
    // bad id again. In that failure mode a registered row is better than nothing even
    // when an old DSH cannot run the compatibility probe.
    const unverifiedCanFallback = registryDefault?.missing === true || registryDefault?.broken === true
    const usable = []
    for (const row of rows) {
      const candidate = await checkUsable(row.id)
      if (candidate.usable === true && (candidate.unverified !== true || unverifiedCanFallback)) usable.push(candidate)
    }
    if (usable.length > 0) {
      const ptc = await ptcPresetIds(rows)
      const fallback = usable.find(candidate => !ptc.has(candidate.id)) ?? usable[0]
      return { effective: { id: fallback.id, usable: true }, fallbackReason }
    }
    if (registryDefault !== undefined && registryDefault.missing !== true && registryDefault.broken !== true && registryDefault.unverified !== true) {
      return {
        effective: {
          ...registryDefault,
          problem: `The default agent preset "${registryDefault.id}" cannot be used for a Bot: ${registryDefault.reason}. Choose a preset for the Bot in its settings.`,
        },
        fallbackReason,
      }
    }
    return { fallbackReason }
  }

  async function agentPresetCatalog() {
    const rows = await agentPresetRows()
    const probes = new Map()
    const check = (id) => {
      if (!probes.has(id)) probes.set(id, presetFits(id))
      return probes.get(id)
    }
    const [presets, { effective, fallbackReason }] = await Promise.all([
      fitPresetRows(rows, check),
      resolveDefaultPreset(rows, check),
    ])
    return {
      presets,
      dsBotDefault: {
        ...standardPreset,
        effective: effective === undefined ? null : {
          ...effective,
          name: rows.find(row => row.id === effective.id)?.name ?? (effective.id === standardPreset.id ? standardPreset.name : effective.id),
        },
        ...(fallbackReason === undefined ? {} : { fallbackReason }),
      },
    }
  }

  const PRESET_FALLBACK_WARNING_LIMIT = 200
  const warnedPresetFallbacks = new Map()
  function notePresetFallback(configured, fallback) {
    if (configured === undefined) return
    const targetId = fallback ?? 'dsh-default'
    if (warnedPresetFallbacks.get(configured.id) === targetId) return
    warnedPresetFallbacks.delete(configured.id)
    warnedPresetFallbacks.set(configured.id, targetId)
    if (warnedPresetFallbacks.size > PRESET_FALLBACK_WARNING_LIMIT) {
      warnedPresetFallbacks.delete(warnedPresetFallbacks.keys().next().value)
    }
    const target = fallback === undefined ? 'leave the choice to DeepSeek Harness' : `use "${fallback}" instead`
    rt.warn('ds-bot: the configured agent preset "%s" cannot run a Bot here (%s); new Sessions %s. Pick another preset in the Bot\'s settings.', configured.id, configured.reason, target)
  }

  // What a Bot's Sessions run, resolved once for every path: its own pick when that
  // still exists and fits, the standard default when DSH serves it, the registry's own
  // default, then the first usable composition (preferring one outside PTC). A stale
  // saved pick never names a missing preset again: without any usable row the choice is
  // left to DSH instead. `usable: false` is kept for strict user picks, not for this
  // fail-safe resolution.
  async function effectivePreset(wanted) {
    const rows = await agentPresetRows()
    const probes = new Map()
    const check = (id) => {
      if (!probes.has(id)) probes.set(id, presetFits(id))
      return probes.get(id)
    }
    const configured = typeof wanted === 'string' && wanted !== '' ? await presetUsability(wanted, rows, check) : undefined
    if (configured?.usable === true) {
      warnedPresetFallbacks.delete(configured.id)
      return { id: configured.id, usable: true }
    }

    const { effective } = await resolveDefaultPreset(rows, check)
    if (effective?.usable === true) {
      notePresetFallback(configured, effective.id)
      return effective
    }
    if (effective !== undefined) return effective
    notePresetFallback(configured, undefined)
    return undefined
  }

  // A pick must be in the roster, usable, and keep the Bot's own prompt: one that is
  // gone, broken or incompatible is a visible error when the user chooses it, never a
  // silent fall back. The fail-safe fallback above is only for a pick already saved.
  async function checkedPreset(id) {
    const effective = await presetUsability(id, await agentPresetRows())
    if (!effective.usable) {
      throw new Error(effective.problem)
    }
    return effective.id
  }
  // The preset the user chose for new Bots (`prefs.defaultBotPreset`), for a create that
  // names none. It is saved, not picked now, so one that has since gone or broken is
  // skipped with a warning and the Bot starts on DS Bot's own default instead.
  async function newBotPreset(id = state.prefs?.defaultBotPreset) {
    if (typeof id !== 'string' || id === '') return undefined
    const effective = await presetUsability(id, await agentPresetRows())
    if (effective.usable) return effective.id
    rt.warn('ds-bot: the default agent preset for new Bots "%s" cannot be used (%s); the new Bot starts on DS Bot\'s default. Pick another one in DS Bot settings.', id, effective.reason)
    return undefined
  }
  // What a new Session of a Bot runs. Under the PTC preset (DSH Desktop's default) a
  // model may call only run_code, which turns down the group_relay call that a group
  // chat's Session is given; so the standard default is named explicitly when DSH
  // serves it. A Session keeps the preset it is made with.
  async function sessionPreset(wanted) {
    const effective = await effectivePreset(wanted)
    if (effective === undefined) return {}
    if (!effective.usable) throw new Error(effective.problem)
    return { agentPreset: effective.id }
  }
  // What a Bot's live parts are expected to run. An explicit pick resolves strictly
  // here, without the fail-safe fallback that creation, cold resume and fork use: a
  // saved pick that later goes missing or breaks must never be replaced for the
  // conversations already running it — only the user's own choice (a new pick, or a
  // clear that follows the same default creation does) moves a part on. `usable` is
  // false when the pick is gone, broken, or incompatible, so a part is never made on it.
  async function botPresetOf(bot) {
    if (rt.isLocalAgentRef?.(bot?.model ?? bot?.appliedModel) === true) return undefined
    const wanted = typeof bot?.agentPreset === 'string' && bot.agentPreset !== '' ? bot.agentPreset : undefined
    const resolved = wanted !== undefined
      ? await presetUsability(wanted, await agentPresetRows())
      : await effectivePreset(undefined)
    if (resolved?.usable === true && bot?.id !== undefined) clearPresetWarnings(bot.id)
    return resolved === undefined ? undefined : { id: resolved.id, usable: resolved.usable }
  }

  // The fail-safe preset a dormant team Session may resume or fork with when the
  // preset recorded in its log no longer composes. The owning Bot's current rule
  // decides the target; the room relay and ownerless earlier parts use the default
  // rule. Non-team Sessions keep DSH's strict resolution.
  async function resolveOwnedPreset(sessionId, presetId, { reason } = {}) {
    if (!rt.isTeamSession?.(sessionId)) return undefined
    const botId = rt.selfOf?.(sessionId)
    const bot = botId === undefined ? undefined : rt.botOf(botId)
    // A local agent CLI keeps the Bot's saved DSH preset for when it switches back to a
    // model, but never applies it: the Session carrying the CLI is composed with the
    // default, exactly as `createSession` passes no configured pick for one.
    const local = rt.isLocalAgentRef?.(bot?.model ?? bot?.appliedModel) === true
    const wanted = !local && bot !== undefined && typeof bot.agentPreset === 'string' && bot.agentPreset !== '' ? bot.agentPreset : undefined
    const effective = await effectivePreset(wanted)
    if (effective?.usable !== true || effective.id === presetId) return undefined
    const defaultId = ctx.get?.('agentPresets')?.defaultId
    const configuredId = typeof presetId === 'string' && presetId !== ''
      ? presetId
      : (typeof defaultId === 'string' && defaultId !== '' ? defaultId : undefined)
    if (configuredId !== undefined && configuredId !== wanted) {
      notePresetFallback({ id: configuredId, reason: reason ?? 'it is not available in this DeepSeek Harness' }, effective.id)
    }
    return effective.id
  }
  // A pick that cannot make a part is reported once, in the log and through DSH's
  // Session error channel, so the user learns why the Bot keeps its old preset.
  const warnedPresets = new Set()
  function clearPresetWarnings(botId, presetId) {
    if (presetId !== undefined) {
      warnedPresets.delete(`${botId}\0${presetId}`)
      return
    }
    const prefix = `${botId}\0`
    for (const key of warnedPresets) {
      if (key.startsWith(prefix)) warnedPresets.delete(key)
    }
  }
  function presetProblem(bot, id) {
    const key = `${bot.id}\0${id}`
    if (warnedPresets.has(key)) return
    warnedPresets.add(key)
    const why = `The agent preset "${id}" of ${bot.name} cannot run a Bot in this DeepSeek Harness, so it keeps the preset its running conversations were made with. Pick another preset in the Bot's settings.`
    rt.warn('ds-bot: %s', why)
    ctx.emit?.('api-session/error', rt.chatOf(bot.id), why)
  }

  // `dir` is a working folder outside the team workspace. Such a Session is made by cwd
  // alone, so it joins no DSH workspace and the user's own project lists stay as they are —
  // unless the folder is already registered as a workspace, which it then joins (#710).
  // `bot` is the Bot the Session speaks for; its own preset applies. A group's own relay
  // Session names no Bot and keeps the standard default.
  async function createSession(title, { dir, bot, agentPreset } = {}) {
    // A Bot's tools run here too; while another dsh holds the team, a new Session would
    // belong to no saved Bot.
    const readOnly = rt.readOnly()
    if (readOnly !== undefined) throw new Error(readOnly)
    // Checked before anything is made, so a pick that is gone or broken leaves no
    // workspace, folder, or Session behind.
    const local = rt.isLocalAgentRef?.(bot?.model ?? bot?.appliedModel) === true
    const preset = await sessionPreset(local ? undefined : agentPreset !== undefined ? agentPreset : bot?.agentPreset)
    const usable = dir !== undefined && await rt.isFolder(dir)
    if (dir !== undefined && !usable) rt.warn('ds-bot: the working folder %s is gone; %s starts in the team workspace', dir, title)
    const known = usable ? await ctx.workspaceRegistry.resolveByPath(dir) : undefined
    const place = known !== undefined ? { workspaceId: known.id } : usable ? { cwd: dir } : { workspaceId: await ensureWorkspace() }
    const { sessionId } = await (rt.createManagedSession ?? ctx.sessionController.create.bind(ctx.sessionController))({ ...place, ...preset })
    try {
      await (rt.withSessionLease ?? ((_id, fn) => fn()))(sessionId, async () => {
        if (typeof serviceOf(ctx, 'sessionTitle')?.rename !== 'function') return
        const agent = await rt.resolveAgent(sessionId)
        const sessionTitle = serviceOf(ctx, 'sessionTitle')
        if (typeof sessionTitle?.rename !== 'function') return
        await sessionTitle.rename(agent.session, title)
      })
    } catch (error) {
      // The Session is already on disk, but this create never returns its id, so the
      // callers' failure cleanup (buildBot/buildRoom archive when the build fails after
      // the id is known) cannot see it. Archive it here instead of leaving an orphan:
      // a session directory with nothing but a header that no Bot, room, or sidebar
      // entry ever knows about (#1095).
      await ctx.workspaceRegistry.archiveSession(sessionId, { stopActivity: true })
        .catch(archiveError => rt.warn('ds-bot: archiving the half-made Session for %s failed: %s', title, archiveError))
      throw error
    }
    return sessionId
  }

  function cleanAvatar(input, { previousImage, engine } = {}) {
    if (input === null || typeof input !== 'object') return undefined
    const avatar = {}
    if (typeof input.shape === 'string' && /^[a-z][\w-]{0,31}$/.test(input.shape)) avatar.shape = input.shape
    if (input.image != null) {
      // Existing photos may predate raster validation. Keeping the same image isn't an upload.
      const unchanged = typeof input.image === 'string' && input.image === previousImage
      // Compare with the client's fixed badge, not a caller-supplied SVG template.
      const badge = engine !== undefined && typeof input.image === 'string' && input.image.startsWith('data:image/svg+xml;base64,')
        && input.image === agentAvatar(engine)?.image
      avatar.image = unchanged || badge ? input.image : cleanAvatarImage(input.image)
    }
    return Object.keys(avatar).length > 0 ? avatar : undefined
  }

  // A new Bot or group is written only after its Session is made, several awaits after
  // its name was checked. The name is held from the check until the create ends, so a
  // create or rename that runs meanwhile cannot take it too.
  const held = { bot: new Set(), room: new Set() }
  // deleteBot waits for the Bot's memory archive and running turns before removing it
  // from state.bots; while it is on its way out, no group or Bot change treats it as
  // alive, and a second deleteBot does not start.
  const deleting = new Set()
  const deletingArchivePaths = new Map()
  // Rooms on their way out of state.rooms. While a room is here, store.js's
  // restoreCurrent() must not un-archive its Sessions: deleteRoom archives them BEFORE
  // the room record leaves the state, and a concurrent save() — which re-indexes the
  // still-present room — would otherwise resurrect them mid-deletion. The post-delete
  // re-archive pass below finishes the job once restoreCurrent() can no longer fire.
  const deletingRooms = rt.deletingRooms instanceof Set ? rt.deletingRooms : new Set()
  const botDeleteHooks = []
  const botAfterDeleteHooks = []
  const botRestoreHooks = []
  const botUpdateHooks = []
  const roomDeleteHooks = []
  const notifyBotUpdate = async (bot, prev) => {
    await Promise.allSettled([...botUpdateHooks].map(entry => (
      Promise.resolve()
        .then(() => entry.hook({ bot, prev }))
        .catch(error => rt.warn('ds-bot: onBotUpdate hook failed for %s: %s', bot?.name ?? bot?.id, error?.message ?? error))
    )))
  }
  const restoring = new Set()
  const purging = new Set()
  const liveBot = id => (deleting.has(id) || restoring.has(id) ? undefined : rt.botOf(id))
  const isHeld = (kind, name) => held[kind].has(normalize(name))
  async function holdName(kind, name, work) {
    const key = normalize(name)
    if (key === '') return work()
    held[kind].add(key)
    try {
      return await work()
    } finally {
      held[kind].delete(key)
    }
  }
  const botNameTaken = name => rt.findBot(name) !== undefined || isHeld('bot', name)

  const freshName = (base) => {
    const stem = base.slice(0, 34)
    if (!botNameTaken(stem)) return stem
    let index = 2
    while (botNameTaken(`${stem} ${index}`)) index += 1
    return `${stem} ${index}`
  }

  function cleanSectionName(text, selfId) {
    const next = unquote(text).replace(/\s+/g, ' ').slice(0, SECTION_NAME_MAX)
    if (next === '') throw new Error('Enter a section name')
    if ((state.sections ?? []).some(sec => sec.id !== selfId && normalize(sec.name) === normalize(next))) {
      throw new Error(`Another section is already called "${next}"`)
    }
    return next
  }

  function freshSectionName(base = 'New section') {
    const stem = unquote(base).replace(/\s+/g, ' ').slice(0, SECTION_NAME_MAX - 4) || 'New section'
    const taken = name => (state.sections ?? []).some(sec => normalize(sec.name) === normalize(name))
    if (!taken(stem)) return stem
    let index = 2
    while (taken(`${stem} ${index}`)) index += 1
    return `${stem} ${index}`
  }

  // Resolves a section by id (`sectionId`) or by name/id (`section`, creating one when
  // a new name is given); `null` or an empty string clears the entry's section.
  function resolveSectionInput({ section, sectionId }, { allowCreate = true } = {}) {
    if (section === undefined && sectionId === undefined) return undefined
    const raw = section !== undefined ? section : sectionId
    if (raw === null || raw === '' || /^(none|null|无|未分组)$/i.test(String(raw).trim())) return null
    const list = (state.sections ??= [])
    const byId = list.find(sec => sec.id === raw)
    if (byId !== undefined) return byId.id
    if (section === undefined) throw new Error('Unknown section')
    const byName = list.find(sec => normalize(sec.name) === normalize(raw))
    if (byName !== undefined) return byName.id
    const clean = cleanSectionName(raw)
    if (!allowCreate) return clean
    const created = { id: `sec-${randomUUID().slice(0, 8)}`, name: clean }
    list.push(created)
    return created.id
  }

  // `pickModel` leaves the model to the user: the chat opens on a model card, and the
  // greeting waits until a model is chosen. So does a Bot made when no model it can
  // run on is served.
  async function createBot(options, actorId) {
    if (actorId !== undefined && (options.workMode !== undefined || options.workerModel !== undefined)) {
      throw new Error('Only the user can configure Worker execution')
    }
    if (actorId === API_ACTOR) options = { ...options, createdBy: 'api:external', main: false }
    const cleanName = String(options.name ?? '').trim().slice(0, 40)
    const problem = nameProblem(cleanName)
    if (problem !== undefined) throw new Error(problem)
    if (botNameTaken(cleanName)) throw new Error(`A Bot named ${cleanName} already exists`)
    return holdName('bot', cleanName, () => buildBot(cleanName, options))
  }

  async function buildBot(cleanName, { role = '', instructions = '', color, brief = '', createdBy, main = false, avatar, model, effort, workDir, agentPreset, workMode, workerModel, extraDirs, copyOf, duty, forDuty, pickModel = false, section, sectionId, fallbackModels }) {
    if (workMode !== undefined && !['direct', 'router'].includes(workMode)) throw new Error('Unknown Bot work mode')
    // A chosen preset is checked before the Session is made, so an unknown or broken
    // one leaves no half-made Bot behind. A create that names none (not even the
    // default, null) takes the user's preset for new Bots.
    const inherited = agentPreset === undefined
    const givenDuty = dutyFrom(duty)
    let presetId = inherited ? await newBotPreset() : cleanPreset(agentPreset) ?? undefined
    async function cleanFolders() {
      const dir = workDir === undefined || workDir === null ? undefined : await rt.cleanWorkDir(workDir)
      const extras = extraDirs === undefined ? [] : await rt.cleanExtraDirs(extraDirs)
      return { dir, extras }
    }
    const { dir, extras } = await cleanFolders()
    const preparePrivacy = () => rt.checkPrivacyChange({ name: cleanName }, { flag: false, moving: true, workDir: dir, extraDirs: extras, defer: true })
    ;(await preparePrivacy())()
    async function prepareFolderRecheck() {
      const checked = await cleanFolders()
      if (checked.dir !== dir || checked.extras.length !== extras.length || extras.some((path, i) => path !== checked.extras[i])) {
        throw new Error(`The working folders for ${cleanName} changed while creating the Bot. Try again.`)
      }
      return preparePrivacy()
    }
    if (!main && (section !== undefined || sectionId !== undefined)) resolveSectionInput({ section, sectionId }, { allowCreate: false })

    let id
    try {
      if (!model && fallbackModels !== undefined) {
        const served = new Set((await rt.catalog()).filter(entry => entry.needsKey !== true && rt.isLocalAgentRef?.(entry.ref) !== true).map(entry => entry.ref))
        model = fallbackModels.find(ref => ref && served.has(ref))
      }
      const modelScope = { cwd: dir, prepareListingCheck: prepareFolderRecheck }
      // The model is fixed at creation, so a later change of the DSH default leaves it alone.
      const modelRef = model ? await rt.resolveModel(model, modelScope) : pickModel ? undefined : await rt.defaultBotModel()
      if (workMode === 'router' && rt.isLocalAgentRef?.(modelRef)) throw new Error('Choose a model for the Router and use the local agent as its Worker')
      // A create that names no work mode inherits the team default for model Bots;
      // local agents and Bots whose model has not been chosen yet start directly.
      const resolvedWorkMode = workMode ?? (modelRef === undefined || rt.isLocalAgentRef?.(modelRef) === true
        ? 'direct'
        : state.prefs?.defaultWorkMode === 'router' ? 'router' : 'direct')
      const executor = workerModel ? await rt.resolveModel(workerModel, modelScope) : undefined
      const cleanAvatarValue = cleanAvatar(avatar, { engine: model ? rt.localAgentBadge?.(modelRef) : undefined })
      // A thinking level needs a model to resolve against; with none it would be dropped
      // silently, so the create fails before a Session is made.
      if (effort && modelRef === undefined) throw new Error('Pick a model before choosing a thinking level')
      // An explicit level wins; an explicit Default (null) picks the model's own
      // level; an untouched pick inherits the profile default's level.
      const effortId = modelRef === undefined ? undefined
        : effort === null || effort === '' ? undefined
        : (await rt.resolveEffort(modelRef, effort, modelScope)) ?? await rt.defaultEffort(modelRef, modelScope)
      // The preset for new Bots can break while the create runs: it is skipped then too.
      if (inherited && presetId !== undefined && rt.isLocalAgentRef?.(modelRef) !== true) presetId = await newBotPreset(presetId)
      const sessionPresetId = presetId !== undefined && !inherited && rt.isLocalAgentRef?.(modelRef) !== true
        ? await checkedPreset(presetId)
        : presetId
      id = await createSession(cleanName, { dir, bot: { model: modelRef }, agentPreset: sessionPresetId })
      ;(await prepareFolderRecheck())()
      // The record enters the state only after the folder recheck: every privacy
      // census during the build must not count a Bot that does not exist yet, and a
      // creation that fails on the way cleans up instead of half-registering.
      const resolvedSecId = !main ? resolveSectionInput({ section, sectionId }) : undefined
      state.bots[id] = {
        id,
        name: cleanName,
        role: String(role).trim().slice(0, ROLE_MAX),
        // A color is only stored when the user picks one; otherwise the id picks it.
        ...(isColor(currentColor(color)) ? { color: currentColor(color) } : {}),
        ...(cleanAvatarValue ? { avatar: cleanAvatarValue } : {}),
        ...(presetId !== undefined ? { agentPreset: presetId } : {}),
        ...(modelRef ? { model: modelRef } : {}),
        ...(resolvedWorkMode === 'router' ? { workMode: 'router' } : {}),
        ...(executor ? { workerModel: executor } : {}),
        ...(effortId ? { effort: effortId } : {}),
        ...(dir ? { workDir: dir } : {}),
        ...(extras.length > 0 ? { extraDirs: extras } : {}),
        ...(resolvedSecId ? { sectionId: resolvedSecId } : {}),
        ...(givenDuty ? { duty: givenDuty } : {}),
        instructions: String(instructions).trim(),
        createdAt: Date.now(),
        createdBy: createdBy ?? null,
        capabilities: [],
        packs: [],
      }
      if (givenDuty) rt.dutyChanged?.(state.bots[id], { resumed: givenDuty.on })
      if (main) state.mainBotIds.push(id)
      const creator = createdBy === 'api:external' ? { name: 'The external API' } : rt.botOf(createdBy)
      const original = rt.botOf(copyOf)
      const language = rt.uiLanguage?.()
      // The kickoff arrives as a user message, so it outranks the Bot's instructions
      // unless it gives way to them, and it names no tool those instructions may rule out.
      const kickoff = main
        ? `You were just set up as the user's Main Bot. Greet the user in one or two short messages: say you will run their Bot team and that they can come to you for anything that needs a decision. Then ask in one short question what they want the team to help with first. ${writeIn(language)}`
        : original
          ? `The user just made you as a copy of ${original.name}: same job, fresh memory. Greet the user in one short message, then ask in one short question what this copy should focus on.`
          : creator
            ? `${creator.name} just created you for the user.${brief ? ` Why you exist: ${brief}` : ''}\nGreet the user in one short message, then ask in one short question where to start. Keep it brief.`
            : brief
              ? `The user just created you and sent this first message:\n\n${brief}\n\nIntroduce yourself in one short line, then help with it.`
              : 'The user just created you. Greet the user in one short message, then ask in one short question what you should focus on.'
      const opener = `${kickoff}\n${OWN_RULES}`
      const text = !main && language ? `${opener}\nWrite in ${language}.` : opener
      const bot = state.bots[id]
      const greeting = { text, from: createdBy ?? null, ...(main ? { main: true } : {}), ...(forDuty === true ? { forDuty: true } : {}) }
      // The Bot is saved by now; a failure here must not archive it in the catch below.
      const scopeTools = () => (rt.resolveLiveAgent !== undefined
        ? rt.resolveLiveAgent(id).then(agent => { if (agent !== undefined) rt.hideBotUnusedTools?.(agent) })
        : rt.resolveAgent(id))
        .catch(error => rt.warn('ds-bot: scoped tools for %s not applied: %s', cleanName, error))
      if (modelRef === undefined) {
        bot.kickoff = greeting
        await rt.save()
        // The Session was resolved before the Bot existed, so its scoped tools land now.
        await scopeTools()
        return bot
      }
      releasing.add(id)
      await rt.save()
      await scopeTools()
      // The greeting runs on the Bot's own model, once its provider is registered.
      // Reading the model catalog can throw: the greeting then goes out on the model
      // the Bot has, as a released greeting does. Nothing awaits this chain, so an
      // uncaught rejection here would end the host.
      void rt.waitForModel(bot)
        .then(
          () => rt.applyModel(bot).catch(error => rt.warn('ds-bot: model for %s not applied: %s', cleanName, error)),
          error => rt.warn('ds-bot: model for %s not ready, greeting on its current model: %s', cleanName, error),
        )
        .then(() => sendKickoff(bot, greeting))
        .catch(error => rt.warn('ds-bot: greeting for %s not sent: %s', cleanName, error))
        .finally(() => releasing.delete(id))
      return bot
    } catch (error) {
      if (id === undefined) {
        // Model errors can include the probed folder's catalog.
        ;(await prepareFolderRecheck())()
        throw error
      }
      // The Bot's Session was already made: archive it instead of leaving an orphan.
      releasing.delete(id)
      delete state.bots[id]
      state.mainBotIds = state.mainBotIds.filter(other => other !== id)
      rt.chatOwners.delete(id)
      // A save that another change queued meanwhile still carries this Bot; a later
      // one writes the team without it.
      void rt.save().catch(() => {})
      await ctx.workspaceRegistry.archiveSession(id)
        .catch(archiveError => rt.warn('ds-bot: archiving the Session for %s failed: %s', cleanName, archiveError))
      throw error
    }
  }

  // Greetings sent, by Bot: one whose turn a key, a sign-in or a balance stops is held
  // again (turns.js), to go out once the user has fixed that.
  const sentKickoffs = new Map()
  function sendKickoff(bot, greeting) {
    // A greeting waiting for its model may still be waiting when the host goes away.
    if (rt.hostClosing?.() === true) return
    if (bot.sessionMissing === rt.chatOf(bot.id)) {
      sentKickoffs.set(bot.id, greeting)
      holdKickoffAgain(bot.id)
      return
    }
    sentKickoffs.set(bot.id, greeting)
    const text = greeting.afterUser ? `${AFTER_USER} ${writeIn(rt.uiLanguage?.())}\n${OWN_RULES}` : greeting.text
    void rt.deliver({ fromId: greeting.from ?? undefined, ...(greeting.from === 'api:external' ? { fromName: 'External API' } : {}), toId: bot.id, text, role: 'kickoff', ...(greeting.forDuty === true ? { forDuty: true } : {}) })
      .catch((error) => {
        if (isMissingSessionError(error)) {
          const missingId = rt.chatOf(bot.id)
          if (missingId !== undefined && bot.sessionMissing !== missingId) bot.sessionMissing = missingId
          holdKickoffAgain(bot.id)
        }
        rt.warn('ds-bot: kickoff failed: %s', error)
      })
  }

  // A held greeting goes out once its Bot has a model, on that model once its provider
  // is registered. False while the Bot has none or its current Session is missing.
  const releasing = new Set()
  async function releaseKickoff(bot) {
    const greeting = bot.kickoff
    if (greeting === undefined || !bot.model) return false
    if (bot.sessionMissing === rt.chatOf(bot.id)) return false
    delete bot.kickoff
    releasing.add(bot.id)
    await rt.save().catch((error) => { releasing.delete(bot.id); throw error })
    const send = () => { releasing.delete(bot.id); sendKickoff(bot, greeting) }
    void rt.waitForModel(bot).then(send, send)
    return true
  }

  // A greeting on its way to a Bot: released and waiting for its model, or sent to its
  // chat and not yet taken up by a turn there (resume.js notes what no turn took up).
  const greetingOut = botId => releasing.has(botId)
    || (rt.unreadOf?.(rt.chatOf(botId)) ?? []).some(args => args.role === 'kickoff')

  function holdKickoffAgain(botId) {
    const bot = rt.botOf(botId)
    const greeting = sentKickoffs.get(botId)
    sentKickoffs.delete(botId)
    if (bot === undefined || greeting === undefined || bot.kickoff !== undefined) return
    // "You are the Main Bot" must not go out after a demotion.
    if (greeting.main && !rt.isMain(botId)) return
    bot.kickoff = greeting
    void rt.save().catch(() => {})
  }

  function clearSentKickoff(botId) {
    sentKickoffs.delete(botId)
  }

  // The user wrote in a Bot's own chat, so a held greeting would only interrupt. The
  // first Main Bot's stays while that Bot has no model it can run on, and a Bot that a
  // key, a sign-in or a balance blocks has none: once it has one, it answers the message
  // first, unless a turn answered it meanwhile (userAnswered). Read from the catalog as
  // last listed, so it is marked before that turn can end.
  function userWrote(botId) {
    const bot = rt.botOf(botId)
    const greeting = bot?.kickoff
    if (greeting === undefined || greeting.afterUser) return
    if (greeting.main && (bot.blocked != null || !rt.isUsable(bot.model))) greeting.afterUser = true
    else delete bot.kickoff
    void rt.save().catch(() => {})
  }

  // A turn that answered the user in a Bot's own chat leaves nothing for a greeting held
  // for that message to answer.
  function userAnswered(botId) {
    sentKickoffs.delete(botId)
    const bot = rt.botOf(botId)
    if (bot?.kickoff?.afterUser !== true) return
    delete bot.kickoff
    void rt.save().catch(() => {})
  }

  async function duplicateBot(id) {
    const bot = liveBot(id)
    if (bot === undefined) throw new Error('Unknown Bot')
    if (bot.private === true) throw new Error(`${bot.name} is private, so it cannot be copied`)
    const served = (await rt.catalog()).some(entry => entry.ref === bot.model)
    const model = served ? bot.model : undefined
    // A folder that went away since leaves the copy in the team workspace.
    const workDir = bot.workDir !== undefined && await rt.isFolder(bot.workDir) ? bot.workDir : undefined
    const extraDirs = (await Promise.all((bot.extraDirs ?? []).map(async dir => (await rt.isFolder(dir) ? dir : undefined)))).filter(Boolean)
    let avatar
    try {
      avatar = cleanAvatar(bot.avatar, { engine: rt.localAgentBadge?.(model) })
    } catch {
      // A legacy photo can stay on its original Bot but can't be added to a new one.
      avatar = { shape: bot.avatar?.shape }
    }
    // No await from here to createBot's check, so two copies at once get different names.
    return createBot({
      name: freshName(`${bot.name} copy`),
      role: bot.role,
      instructions: bot.instructions,
      color: bot.color,
      avatar,
      model,
      // A copy of a Bot on the model's own default stays on it (null marks the
      // explicit Default pick); else the create would inherit the profile level.
      effort: served ? (bot.effort ?? null) : undefined,
      // A preset that is gone or broken since fails the copy with a visible error,
      // rather than starting the copy on some other composition. A copy of a Bot on
      // the default stays on it, not on the preset for new Bots.
      agentPreset: bot.agentPreset ?? null,
      // A copy keeps the source Bot's work mode rather than inheriting the default for new Bots.
      workMode: bot.workMode ?? 'direct',
      workerModel: bot.workerModel,
      // Two Bots would do the same work, so the copy starts with it switched off.
      duty: bot.duty?.text ? { text: bot.duty.text, on: false } : undefined,
      workDir,
      extraDirs,
      sectionId: bot.sectionId,
      copyOf: bot.id,
    })
  }

  const switchingModes = new Map()
  rt.isSwitchingWorkMode = id => switchingModes.has(id)
  rt.workModeTransition = id => switchingModes.get(id)

  let bulkWorkModeSeq = 0
  let bulkWorkModeTail = Promise.resolve()

  async function setAllWorkMode(workMode, { changeWorkMode = false } = {}) {
    if (!['direct', 'router'].includes(workMode)) throw new Error('Unknown Bot work mode')
    if (changeWorkMode !== true) throw new Error('Confirm the work mode change in Settings')
    const initialReadOnly = rt.readOnly?.()
    if (initialReadOnly !== undefined) throw Object.assign(new Error(initialReadOnly), { code: 'bot/read-only' })
    const seq = ++bulkWorkModeSeq
    const prev = bulkWorkModeTail
    let release
    bulkWorkModeTail = new Promise((resolve) => { release = resolve })
    try {
      await prev
      const readOnlyReason = rt.readOnly?.()
      if (readOnlyReason !== undefined) throw Object.assign(new Error(readOnlyReason), { code: 'bot/read-only' })
      const ids = Object.values(state.bots).map(bot => bot.id)
      const switched = []
      const skipped = []
      let unchanged = 0
      for (const id of ids) {
        if (seq !== bulkWorkModeSeq) break
        const inFlight = switchingModes.get(id)
        if (inFlight !== undefined) await inFlight
        if (seq !== bulkWorkModeSeq) break
        const loopReadOnly = rt.readOnly?.()
        if (loopReadOnly !== undefined) throw Object.assign(new Error(loopReadOnly), { code: 'bot/read-only' })
        const bot = liveBot(id)
        if (bot === undefined) continue
        const ref = bot.model ?? bot.appliedModel
        if (rt.isLocalAgentRef?.(ref) === true) continue
        if (workMode === 'router' && !ref) continue
        const current = bot.workMode === 'router' ? 'router' : 'direct'
        if (current === workMode) {
          unchanged += 1
          continue
        }
        try {
          await updateBot(id, { workMode, changeWorkMode: true })
          switched.push({ id: bot.id, name: bot.name })
        } catch (error) {
          const catchReadOnly = rt.readOnly?.()
          if (catchReadOnly !== undefined) throw Object.assign(new Error(catchReadOnly), { code: 'bot/read-only' })
          skipped.push({ id: bot.id, name: bot.name, reason: error?.message ?? String(error) })
        }
      }
      return {
        workMode,
        switched,
        skipped,
        unchanged,
        ...(seq !== bulkWorkModeSeq ? { superseded: true } : {}),
      }
    } finally {
      release()
    }
  }

  async function updateBot(id, patch, actorId, fromSessionId, assertApiAccess) {
    // Keep new Worker orders out between the all-session idle check and the
    // mode commit, including concurrent follow-ups from another window.
    if (switchingModes.has(id)) throw new Error('Work mode change already in progress')
    if (patch.workMode === undefined || patch.workMode === (rt.botOf(id)?.workMode ?? 'direct')) {
      return applyBotUpdate(id, patch, actorId, fromSessionId, assertApiAccess)
    }
    // Part moves publish independently. Hold incoming messages until all
    // conversations agree on the mode and the installed tool scopes.
    const { promise, resolve } = Promise.withResolvers()
    switchingModes.set(id, promise)
    try {
      return await applyBotUpdate(id, patch, actorId, fromSessionId, assertApiAccess)
    } finally {
      switchingModes.delete(id)
      resolve()
    }
  }

  async function applyBotUpdate(id, patch, actorId, fromSessionId, assertApiAccess) {
    const bot = liveBot(id)
    if (bot === undefined) throw new Error('Unknown Bot')
    const checkAccess = () => {
      if (actorId === API_ACTOR) assertApiAccess()
      else rt.checkBotSettingsAccess?.(bot, actorId)
    }
    if (patch.permission !== undefined && actorId !== undefined) throw new Error('Only the user can change approval and sandbox settings')
    if ((patch.workMode !== undefined || patch.workerModel !== undefined) && actorId !== undefined) throw new Error('Only the user can configure Worker execution')
    if (patch.workMode !== undefined && !['direct', 'router'].includes(patch.workMode)) throw new Error('Unknown Bot work mode')
    const changeMode = patch.workMode !== undefined && patch.workMode !== (bot.workMode ?? 'direct')
    if (changeMode && patch.changeWorkMode !== true) throw new Error('Confirm the work mode change in Bot settings')
    // A part rotation cannot be rolled back if a separate rename, permission
    // or privacy update fails. Only the prevalidated Worker route may travel with it.
    if (changeMode && Object.keys(patch).some(key => patch[key] !== undefined
      && !['id', 'workMode', 'changeWorkMode', 'workerModel'].includes(key))) {
      throw new Error('Save other Bot settings separately before changing work mode')
    }
    if (patch.autoApprove !== undefined) throw new Error('Choose the review permission mode instead of autoApprove')
    if (patch.browserGrants !== undefined && actorId !== undefined) {
      throw new Error(`Only the user can set what ${bot.name} may do in the browser`)
    }
    if (patch.private !== undefined && actorId !== undefined) {
      throw new Error(`Only the user can make ${bot.name} private or open`)
    }
    // The preset belongs to the user alone: no Bot may choose it for itself or another
    // one through update_bot.
    if (patch.agentPreset !== undefined && actorId !== undefined) {
      throw new Error(`Only the user can choose the agent preset of ${bot.name}`)
    }
    if (patch.codeMode !== undefined && actorId !== undefined) {
      throw new Error(`Only the user can change code mode for ${bot.name}`)
    }
    dutyFrom(patch.duty, bot.duty)
    const clearCodeMode = patch.codeMode === undefined ? false
      : (patch.codeMode === null || patch.codeMode === '' || patch.codeMode === true || patch.codeMode === 'on'
        || ['layered', 'hybrid', 'script', 'code-only'].includes(patch.codeMode)) ? true
      : (() => { throw new Error('Code Mode is always on per Bot; set config.codeMode.enabled: false in cordis.patch.yml to disable it at the host level') })()
    checkAccess()
    // Checked first, so a pick that is gone or broken leaves everything else unchanged.
    const presetPick = cleanPreset(patch.agentPreset)
    const presetBefore = bot.agentPreset
    if ((patch.section !== undefined || patch.sectionId !== undefined) && actorId !== undefined && !rt.isMain(actorId)) {
      throw new Error(`Only the user or a Main Bot can move ${bot.name} between sidebar sections`)
    }
    if (patch.section !== undefined || patch.sectionId !== undefined) {
      resolveSectionInput({ section: patch.section, sectionId: patch.sectionId }, { allowCreate: false })
    }
    const browserGrants = patch.browserGrants === undefined ? undefined : cleanBrowserGrants(patch.browserGrants)
    // Checked first, so a folder, model or level that does not pass leaves the rest
    // unchanged too.
    const moving = patch.workDir !== undefined
    const workDir = moving ? await rt.cleanWorkDir(patch.workDir ?? '') : undefined
    const extraDirs = patch.extraDirs === undefined ? undefined : await rt.cleanExtraDirs(patch.extraDirs ?? [])
    const flag = patch.private === undefined ? undefined : patch.private === true
    const checkPrivacy = defer => rt.checkPrivacyChange(bot, { flag, moving, workDir, extraDirs, defer })
    await checkPrivacy()
    async function prepareLookupAccess() {
      const verifyPrivacy = moving ? await checkPrivacy(true) : undefined
      return () => {
        verifyPrivacy?.()
        checkAccess()
      }
    }
    async function checkLookup(lookup) {
      try {
        return await lookup()
      } catch (error) {
        // A failed probe can include models or levels the folder now keeps private.
        ;(await prepareLookupAccess())()
        throw error
      }
    }
    const folderScope = { cwd: moving ? workDir ?? rt.teamFolder?.() : bot.workDir }
    const modelScope = moving ? folderScope
      : await rt.sessionModelScope?.(rt.chatOf(id), folderScope, patch.model || bot.model || bot.appliedModel) ?? folderScope
    const lookupScope = { ...modelScope, prepareListingCheck: prepareLookupAccess }
    const modelRef = patch.model === undefined ? undefined
      : patch.model === null || patch.model === '' ? null
      : await checkLookup(() => rt.resolveModel(patch.model, lookupScope))
    const workerModel = patch.workerModel ? await checkLookup(() => rt.resolveModel(patch.workerModel, lookupScope)) : undefined
    const checkRouterModel = () => {
      const nextModel = modelRef === undefined ? bot.model ?? bot.appliedModel : modelRef ?? bot.appliedModel
      if ((patch.workMode ?? bot.workMode) === 'router' && rt.isLocalAgentRef?.(nextModel)) {
        throw new Error('Choose a model for the Router and use the local agent as its Worker')
      }
    }
    checkRouterModel()
    // What a Bot runs on changes only from its settings, after the user confirmed: every
    // conversation of the Bot starts a new part for it. A Bot without a model runs on the
    // one it last ran on, and one that never ran runs on DS Bot's models.
    const engineBefore = rt.engineOf === undefined ? undefined : rt.engineOfBot(bot) ?? 'model'
    if (modelRef === null && engineBefore !== undefined && engineBefore !== 'model') throw new Error(`${bot.name} runs on a local agent and keeps a model of it`)
    const engineChanged = !!modelRef && engineBefore !== undefined && rt.engineOf(modelRef) !== engineBefore
    if (engineChanged && actorId !== undefined) throw new Error(`Only the user can change what ${bot.name} runs on, in the Bot's settings`)
    if (engineChanged && patch.changeEngine !== true) throw new Error(`Changing what ${bot.name} runs on needs a confirmation in the Bot's settings`)
    const avatar = cleanAvatar(patch.avatar, {
      previousImage: bot.avatar?.image,
      engine: engineChanged ? rt.localAgentBadge?.(modelRef) : undefined,
    })
    // A new level resolves against the model the Bot will run on: the new one, the
    // model it keeps, or — the model cleared — the one it last ran on.
    const effortRef = modelRef === undefined ? bot.model ?? bot.appliedModel : modelRef ?? bot.appliedModel
    const presetId = presetPick === undefined || presetPick === null || rt.isLocalAgentRef?.(effortRef) === true
      ? presetPick : await checkedPreset(presetPick)
    let effortId
    if (patch.effort !== undefined) {
      if (patch.effort === null || patch.effort === '') effortId = null
      else {
        if (effortRef === undefined) throw new Error('Pick a model before choosing a thinking level')
        effortId = await checkLookup(() => rt.resolveEffort(effortRef, patch.effort, lookupScope))
      }
    }
    const nextName = patch.name === undefined ? undefined : String(patch.name).trim().slice(0, 40)
    function checkName() {
      if (nextName === undefined) return
      const clash = rt.findBot(nextName)
      const pending = isHeld('bot', nextName) && normalize(nextName) !== normalize(bot.name)
      if (nextName === '' || (clash && clash.id !== id) || pending) throw new Error(`Name ${nextName} is not available`)
      // A name saved before the rule stays usable until it changes.
      const problem = nextName === bot.name ? undefined : nameProblem(nextName)
      if (problem !== undefined) throw new Error(problem)
    }
    checkName()
    if (changeMode) {
      await rt.switchWorkModeParts(bot)
      if (liveBot(id) !== bot) throw new Error('Bot changed during work mode switch')
      checkAccess()
      checkName()
    }
    let renamedSession
    let permission
    let permissionRestarts
    try {
      if (nextName !== undefined && typeof serviceOf(ctx, 'sessionTitle')?.rename === 'function') {
        const agent = await rt.resolveAgent(rt.chatOf(id))
        const sessionTitle = serviceOf(ctx, 'sessionTitle')
        if (typeof sessionTitle?.rename === 'function') {
          await sessionTitle.rename(agent.session, nextName)
          renamedSession = agent.session
        }
      }
      permission = patch.permission === undefined ? undefined : await rt.prepareBotPermission(bot, patch.permission)
      do {
        if (permission !== undefined) await permission.refresh()
        const verifyPrivacy = moving || extraDirs !== undefined || flag !== undefined ? await checkPrivacy(true) : undefined
        if (liveBot(id) !== bot) throw new Error('Unknown Bot')
        checkAccess()
        checkName()
        // A model lookup can start before a concurrent mode switch and
        // return after it. Recheck before applying any prepared changes.
        checkRouterModel()
        if ((patch.section !== undefined || patch.sectionId !== undefined) && id !== state.mainBotIds[0]) {
          resolveSectionInput({ section: patch.section, sectionId: patch.sectionId }, { allowCreate: false })
        }
        verifyPrivacy?.()
        permissionRestarts = permission?.apply()
      } while (permission !== undefined && permissionRestarts === undefined)
    } catch (error) {
      if (renamedSession !== undefined && liveBot(id)) {
        try {
          const sessionTitle = serviceOf(ctx, 'sessionTitle')
          if (typeof sessionTitle?.rename === 'function') {
            await sessionTitle.rename(renamedSession, bot.name)
          }
        } catch (restoreError) {
          rt.warn('ds-bot: title for %s not restored: %s', bot.name, restoreError)
        }
      }
      throw error
    } finally {
      permission?.dispose()
    }
    const nameBefore = bot.name
    const workDirBefore = bot.workDir
    const roleBefore = bot.role
    const instructionsBefore = bot.instructions
    if (nextName !== undefined) {
      if (nextName !== bot.name) bot.mentionNames = [...(bot.mentionNames ?? []), { name: bot.name, until: Date.now() }]
      bot.name = nextName
    }
    if (patch.role !== undefined) bot.role = String(patch.role).trim().slice(0, ROLE_MAX)
    if (patch.instructions !== undefined) bot.instructions = String(patch.instructions).trim()
    let modelChanged = false
    if (patch.color !== undefined) {
      if (patch.color === null) delete bot.color
      else if (isColor(currentColor(patch.color))) bot.color = currentColor(patch.color)
    }
    if (patch.avatar !== undefined) {
      if (avatar) bot.avatar = avatar
      else delete bot.avatar
    }
    if (patch.model !== undefined) {
      const prevModel = bot.model
      // A failure that blocked the Bot was its old model's (turns.js).
      if ((modelRef ?? undefined) !== prevModel) {
        delete bot.blocked
      }
      if (modelRef === null) delete bot.model
      else bot.model = modelRef
      modelChanged = true
    }
    if (patch.effort !== undefined) {
      if (effortId === null) delete bot.effort
      else bot.effort = effortId
      modelChanged = true
      // A thinking level the user just picked by hand owns the route again: the durable
      // refusal record that suppressed `off` for it retires, and the level — even the
      // very `off` it once refused — earns one fresh attempt. A later genuine refusal
      // re-records itself on the next failure (#4057).
      if (effortRef !== undefined) rt.noteUserEffortEdit?.(effortRef)
    }
    if (browserGrants !== undefined) {
      if (browserGrants === null) delete bot.browserGrants
      else bot.browserGrants = browserGrants
    }
    if (flag === true) bot.private = true
    else if (flag === false) delete bot.private
    if (presetId !== undefined) {
      if (presetId === null) {
        delete bot.agentPreset
        // The default is now the user's own choice, not an old team's silence: a switch
        // that fails is retried on the next turn instead of leaving the old preset.
        bot.agentPresetDefault = true
        if (presetBefore !== undefined) bot.agentPresetDefaultPending = [...new Set([
          ...ownChatSessions(bot),
          ...rt.groupSessionsOf(bot.id),
        ].filter(Boolean))]
      } else {
        bot.agentPreset = presetId
        delete bot.agentPresetDefault
        delete bot.agentPresetDefaultPending
      }
    }
    if (patch.section !== undefined || patch.sectionId !== undefined) {
      const prevSec = bot.sectionId ?? null
      const nextSecId = id === state.mainBotIds[0] ? null : resolveSectionInput({ section: patch.section, sectionId: patch.sectionId })
      const nextSec = nextSecId ?? null
      if (nextSec === null) delete bot.sectionId
      else bot.sectionId = nextSec
      if (prevSec !== nextSec && bot.pinned === true) placePinnedInSection(bot, nextSec)
    }
    const moved = moving && workDir !== bot.workDir
    if (moving) {
      if (workDir === undefined) delete bot.workDir
      else bot.workDir = workDir
    }
    // A Session keeps its folder, so new extra folders hold from the Bot's next step on.
    if (extraDirs !== undefined) {
      if (extraDirs.length === 0) delete bot.extraDirs
      else bot.extraDirs = extraDirs
    }
    if (clearCodeMode) {
      delete bot.codeMode
    }
    if (patch.workMode === 'router') bot.workMode = 'router'
    if (patch.workMode === 'direct') delete bot.workMode
    if (patch.workerModel !== undefined) {
      if (workerModel) bot.workerModel = workerModel
      else delete bot.workerModel
    }
    if (changeMode) {
      const sessions = [rt.chatOf(id), ...rt.groupSessionsOf(id)]
      await Promise.all(sessions.map(sid => rt.refreshToolScopeForSession?.(sid)))
    }
    if (patch.duty !== undefined) {
      // Over what it is by now, not what it was before the waits above.
      const duty = dutyFrom(patch.duty, bot.duty)
      const resumed = duty?.on === true && (bot.duty?.on !== true || typeof patch.duty === 'string' || patch.duty.on === true || duty.text !== bot.duty?.text)
      if (duty === undefined) delete bot.duty
      else bot.duty = duty
      rt.dutyChanged?.(bot, { resumed, sessionId: fromSessionId })
    }
    const renamedRooms = nextName === undefined ? [] : [...updateMemberNames(Object.values(state.rooms).filter(room => room.members.includes(id)))]
    // Synchronously arm session-scoped retryModel() barriers before awaiting
    // save/permission/notification hooks so concurrent group wakes or user
    // retries never slip past applyModel() on the old model/route.
    if (modelChanged) {
      for (const sessionId of [...ownChatSessions(bot), ...(rt.groupSessionsOf?.(bot.id) ?? [])]) {
        rt.noteSessionModelRetry?.(bot.id, sessionId, true)
      }
    }
    await rt.save()
    if (permissionRestarts !== undefined) await permissionRestarts
    if (bot.name !== nameBefore || bot.role !== roleBefore || bot.instructions !== instructionsBefore || bot.workDir !== workDirBefore) {
      await notifyBotUpdate(bot, { name: nameBefore, role: roleBefore, instructions: instructionsBefore, workDir: workDirBefore, hidden: bot.hidden === true })
    }
    for (const room of renamedRooms) await retitleRoom(room)
    // The system prompt reads the live profile every turn, but a Session with
    // several rounds behind it follows the old kickoff's pull until a message
    // lands; notify the Bot's chat so the next turn honors the new profile.
    const notes = []
    if (bot.role !== roleBefore) notes.push(`Your role is now "${bot.role || '(none)'}"`)
    if (bot.instructions !== instructionsBefore) notes.push(`Your instructions now read:\n${bot.instructions || '(none)'}`)
    // A held greeting already reads the new profile when the model is picked.
    // A Bot editing itself in its own chat sees the change in the tool result.
    // An edit from a group Session still leaves a note in the own chat.
    const selfEditInChat = actorId === bot.id && fromSessionId === rt.chatOf(bot.id)
    if (notes.length > 0 && bot.kickoff === undefined && !selfEditInChat) {
      void rt.deliver({ toId: bot.id, text: notes.join('\n'), role: 'update', wake: false, logicalAddress: foregroundAddress(bot.id) })
        .catch(error => rt.warn('ds-bot: profile update for %s not delivered: %s', bot.name, error?.message ?? error))
    }
    // A workspace-only model belongs on the new part, not on a Session that
    // cannot run it in its old workspace.
    if (modelChanged) {
      await rt.applyModel(bot, { force: true, modelScope, movingFolder: moved })
    }
    if (engineChanged) void rt.followEngine(bot.id)
    if (moved) void rt.followFolder({ botId: bot.id })
    // A new model lifted what blocked the Bot; a new thinking level alone fixes nothing.
    // releaseKickoff itself leaves when the Bot still lacks a model or holds no greeting.
    if (modelChanged && bot.blocked == null) await releaseKickoff(bot)
    // A Session keeps the preset it was made with, so a new pick moves the Bot's own
    // chat and each of its group Sessions on to a fresh part at their next idle moment;
    // the earlier parts stay readable and input that arrives meanwhile moves along.
    if (presetId !== undefined && presetId !== (presetBefore ?? null)) {
      clearPresetWarnings(bot.id)
      void rt.applyBotPreset?.(bot)
        .catch(error => rt.warn('ds-bot: %s does not move on to a part on its new agent preset: %s', bot.name, error))
    }
    return bot
  }

  // Serialize all sidebar layout mutations (flags, sections, section-order, pin-order)
  // so concurrent requests never interleave read/compute/save and revert a sibling write
  // or resurrect a deleted section.
  let sidebarLock = Promise.resolve()
  const withSidebarLock = (fn) => {
    const run = sidebarLock.then(fn, fn)
    sidebarLock = run.catch(() => {})
    return run
  }

  const liveRoom = (id) => {
    const room = rt.roomOf(id)
    return room !== undefined && !deletingRooms.has(room.id) ? room : undefined
  }

  const allSidebarEntries = () => [
    ...Object.values(state.bots),
    ...Object.values(state.rooms).filter(room => !deletingRooms.has(room.id)),
    ...Object.values(state.agents),
  ]

  // Sections stay occupied by every stored entry that still references them, whether or
  // not the sidebar shows it: hidden and private entries count, and a room record counts
  // until deletion finishes because the archive can still fail and leave it live.
  const sectionEntryCounts = () => {
    const counts = new Map()
    const add = (entry) => {
      if (entry?.sectionId === undefined || entry.id === state.mainBotIds[0]) return
      counts.set(entry.sectionId, (counts.get(entry.sectionId) ?? 0) + 1)
    }
    for (const entry of Object.values(state.bots)) add(entry)
    for (const entry of Object.values(state.rooms)) add(entry)
    for (const entry of Object.values(state.agents)) add(entry)
    return counts
  }

  function placePinnedInSection(entry, targetSec, { at = 'top' } = {}) {
    if (entry.pinned !== true || entry.id === state.mainBotIds[0]) {
      delete entry.pinOrder
      return
    }
    const peerOrders = allSidebarEntries()
      .filter(other => other.id !== entry.id && other.id !== state.mainBotIds[0] && other.pinned === true && (other.sectionId ?? null) === targetSec && typeof other.pinOrder === 'number' && Number.isFinite(other.pinOrder))
      .map(other => other.pinOrder)
    if (peerOrders.length === 0) {
      delete entry.pinOrder
    } else {
      entry.pinOrder = at === 'bottom' ? Math.max(...peerOrders) + 1 : Math.min(...peerOrders) - 1
    }
  }

  const setFlags = (id, flags) => withSidebarLock(async () => {
    const { pinned, hidden, sectionId } = flags
    const entry = rt.botOf(id) ?? liveRoom(id) ?? rt.own(state.agents, id)
    if (entry === undefined) throw new Error('Unknown conversation')
    let nextSec
    if (sectionId !== undefined) {
      if (sectionId === null || sectionId === '' || id === state.mainBotIds[0]) nextSec = null
      else if (typeof sectionId === 'string' && (state.sections ?? []).some(sec => sec.id === sectionId)) nextSec = sectionId
      else throw new Error('Unknown section')
    }
    const wasHidden = entry.hidden === true
    const wasPinned = entry.pinned === true
    const prevSec = entry.sectionId ?? null
    if (typeof pinned === 'boolean') entry.pinned = pinned
    if (typeof hidden === 'boolean') entry.hidden = hidden
    if (nextSec !== undefined) {
      if (nextSec === null) delete entry.sectionId
      else entry.sectionId = nextSec
    }
    const currentSec = entry.sectionId ?? null
    if (entry.pinned !== true) {
      delete entry.pinOrder
    } else if (!wasPinned || currentSec !== prevSec) {
      placePinnedInSection(entry, currentSec)
    }
    await rt.save()
    if (typeof hidden === 'boolean' && entry === rt.botOf(id) && wasHidden !== (entry.hidden === true)) {
      notifyBotUpdate(entry, { name: entry.name, role: entry.role, instructions: entry.instructions, workDir: entry.workDir, hidden: wasHidden })
    }
    return entry
  })

  const saveSection = (options = {}) => withSidebarLock(async () => {
    const { id, name, collapsed, color, items, add, remove } = options
    if (color !== undefined && color !== null && color !== '' && !SECTION_COLORS.includes(color)) {
      throw new Error('Unknown section color')
    }
    const list = (state.sections ??= [])
    let sec
    if (id !== undefined && id !== null && id !== '') {
      sec = list.find(entry => entry.id === id)
      if (sec === undefined) throw new Error('Unknown section')
      if (name !== undefined) sec.name = cleanSectionName(name, sec.id)
      if (typeof collapsed === 'boolean') {
        if (collapsed) sec.collapsed = true
        else delete sec.collapsed
      }
      if (color !== undefined) {
        if (color === null || color === '') delete sec.color
        else sec.color = color
      }
    } else {
      const clean = name !== undefined && String(name).trim() !== '' ? cleanSectionName(name) : freshSectionName()
      sec = {
        id: `sec-${randomUUID().slice(0, 8)}`,
        name: clean,
        ...(collapsed === true ? { collapsed: true } : {}),
        ...(SECTION_COLORS.includes(color) ? { color } : {}),
      }
      list.push(sec)
    }
    const entryOf = entryId => (entryId === state.mainBotIds[0] ? undefined : rt.botOf(entryId) ?? liveRoom(entryId) ?? rt.own(state.agents, entryId))
    const moveEntry = (entry, nextSec) => {
      const prevSec = entry.sectionId ?? null
      if (prevSec === nextSec) return
      if (nextSec === null) delete entry.sectionId
      else entry.sectionId = nextSec
      if (entry.pinned === true) placePinnedInSection(entry, nextSec)
    }
    if (Array.isArray(items)) {
      const keep = new Set(items)
      for (const entry of allSidebarEntries()) {
        if (entry.sectionId === sec.id && !keep.has(entry.id)) moveEntry(entry, null)
      }
      for (const itemId of keep) {
        const entry = entryOf(itemId)
        if (entry !== undefined) moveEntry(entry, sec.id)
      }
    }
    for (const itemId of add ?? []) {
      const entry = entryOf(itemId)
      if (entry !== undefined) moveEntry(entry, sec.id)
    }
    for (const itemId of remove ?? []) {
      const entry = entryOf(itemId)
      if (entry !== undefined && entry.sectionId === sec.id) moveEntry(entry, null)
    }
    await rt.save()
    return sec
  })

  const orderSectionList = (list, ids) => {
    const byId = new Map(list.map(sec => [sec.id, sec]))
    const next = []
    for (const id of ids) {
      const sec = byId.get(id)
      if (sec !== undefined) {
        next.push(sec)
        byId.delete(id)
      }
    }
    for (const sec of byId.values()) next.push(sec)
    return next
  }

  const reorderSections = ids => withSidebarLock(async () => {
    if (!Array.isArray(ids)) throw new Error('Section order must be an array of section ids')
    await rt.save({
      required: true,
      stage: () => {
        const prev = (state.sections ??= [])
        state.sections = orderSectionList(prev, ids)
        return () => { state.sections = prev }
      },
      commit: () => {
        state.sections = orderSectionList(state.sections ?? [], ids)
      },
    })
    return state.sections
  })

  const reorderPinned = input => withSidebarLock(async () => {
    const req = Array.isArray(input) ? { ids: input } : (input && typeof input === 'object' ? input : null)
    if (!req) throw new Error('Pinned order request must specify moveId/targetId/position or ids')
    const isMove = req.moveId !== undefined || req.targetId !== undefined || req.position !== undefined
    if (isMove) {
      if (typeof req.moveId !== 'string' || req.moveId === '' || typeof req.targetId !== 'string' || req.targetId === '') {
        throw new Error('Pinned move requires moveId and targetId')
      }
      if (req.position !== 'before' && req.position !== 'after') {
        throw new Error('Pinned move position must be "before" or "after"')
      }
    } else if (!Array.isArray(req.ids)) {
      throw new Error('Pinned order must specify moveId/targetId/position or an ids array')
    }
    let expectedSec
    if (req.sectionId !== undefined) {
      if (req.sectionId === null || req.sectionId === '') expectedSec = null
      else if (typeof req.sectionId === 'string' && (state.sections ?? []).some(sec => sec.id === req.sectionId)) expectedSec = req.sectionId
      else throw new Error('Unknown section')
    }
    const entryOf = id => (typeof id === 'string' && id !== '' && id !== state.mainBotIds[0]
      ? (rt.botOf(id) ?? liveRoom(id) ?? rt.own(state.agents, id))
      : undefined)
    const baseIndex = Array.isArray(req.baseOrder)
      ? new Map(req.baseOrder.filter(id => typeof id === 'string').map((id, index) => [id, index]))
      : null
    const compareBaseOrder = (aId, bId) => {
      if (!baseIndex) return 0
      const aHas = baseIndex.has(aId)
      const bHas = baseIndex.has(bId)
      if (aHas && bHas) return baseIndex.get(aId) - baseIndex.get(bId)
      if (aHas) return -1
      if (bHas) return 1
      return 0
    }
    const pinnedIn = secId => allSidebarEntries()
      .filter(entry => entry.id !== state.mainBotIds[0] && entry.pinned === true && (entry.sectionId ?? null) === secId)
      .sort((a, b) => comparePinOrder(a.pinOrder, b.pinOrder) || compareBaseOrder(a.id, b.id) || (b.createdAt ?? 0) - (a.createdAt ?? 0))

    // Recompute against live state inside stage and commit so concurrent updateBot/updateRoom
    // section moves never have their new sectionId or pinOrder overwritten with stale values.
    const computePlan = (expectedMoverSec) => {
      let targetSec
      let ordered
      let movingEntry = null
      if (isMove) {
        const mover = entryOf(req.moveId)
        const anchor = entryOf(req.targetId)
        if (mover === undefined || mover.pinned !== true || anchor === undefined || anchor.pinned !== true) return null
        if (expectedMoverSec !== undefined && (mover.sectionId ?? null) !== expectedMoverSec) return null
        targetSec = anchor.sectionId ?? null
        if (expectedSec !== undefined && targetSec !== expectedSec) return null
        const live = pinnedIn(targetSec)
        const nextIds = reorderIdList(live.map(entry => entry.id), mover.id, anchor.id, req.position)
        if (!nextIds) return { ordered: live, targetSec, movingEntry: null, noop: true }
        const byId = new Map(live.map(entry => [entry.id, entry]))
        byId.set(mover.id, mover)
        ordered = nextIds.map(id => byId.get(id)).filter(Boolean)
        movingEntry = mover
      } else {
        targetSec = expectedSec ?? null
        const live = pinnedIn(targetSec)
        const byId = new Map(live.map(entry => [entry.id, entry]))
        const seen = new Set()
        ordered = []
        for (const id of req.ids) {
          if (typeof id !== 'string' || seen.has(id)) continue
          const entry = byId.get(id)
          if (entry === undefined) continue
          seen.add(id)
          ordered.push(entry)
        }
        for (const entry of live) {
          if (!seen.has(entry.id)) ordered.push(entry)
        }
      }
      return { ordered, targetSec, movingEntry, noop: false }
    }

    const initial = computePlan()
    if (!initial) return []
    if (initial.noop) return initial.ordered
    const stagedMoverSec = initial.movingEntry ? (initial.movingEntry.sectionId ?? null) : undefined

    const applyPlan = (plan) => {
      if (!plan || plan.noop) return () => {}
      const snapshots = plan.ordered.map((entry, index) => ({
        entry,
        moveSection: entry === plan.movingEntry,
        prevSectionId: entry.sectionId,
        prevPinOrder: entry.pinOrder,
        nextSectionId: plan.targetSec === null ? undefined : plan.targetSec,
        nextPinOrder: index,
      }))
      for (const step of snapshots) {
        if (step.moveSection) {
          if (step.nextSectionId === undefined) delete step.entry.sectionId
          else step.entry.sectionId = step.nextSectionId
        }
        step.entry.pinOrder = step.nextPinOrder
      }
      return () => {
        for (const step of snapshots) {
          if (step.moveSection) {
            if (step.prevSectionId === undefined) delete step.entry.sectionId
            else step.entry.sectionId = step.prevSectionId
          }
          if (step.prevPinOrder === undefined) delete step.entry.pinOrder
          else step.entry.pinOrder = step.prevPinOrder
        }
      }
    }

    let finalOrdered = initial.ordered
    await rt.save({
      required: true,
      stage: () => applyPlan(computePlan(stagedMoverSec)),
      commit: () => {
        const livePlan = computePlan(stagedMoverSec)
        if (livePlan) {
          applyPlan(livePlan)
          finalOrdered = livePlan.ordered
        } else {
          finalOrdered = []
        }
      },
    })
    return finalOrdered
  })

  const deleteSection = id => withSidebarLock(async () => {
    const list = (state.sections ??= [])
    if (!list.some(sec => sec.id === id)) throw new Error('Unknown section')
    state.sections = list.filter(sec => sec.id !== id)
    const existingUngrouped = allSidebarEntries()
      .filter(entry => entry.id !== state.mainBotIds[0] && entry.pinned === true && !entry.sectionId)
      .sort((a, b) => comparePinOrder(a.pinOrder, b.pinOrder) || (b.createdAt ?? 0) - (a.createdAt ?? 0))
    const movedPinned = []
    for (const entry of allSidebarEntries()) {
      if (entry.sectionId === id) {
        delete entry.sectionId
        if (entry.pinned === true) movedPinned.push(entry)
      }
    }
    movedPinned.sort((a, b) => comparePinOrder(a.pinOrder, b.pinOrder) || (b.createdAt ?? 0) - (a.createdAt ?? 0))
    const hasManualOrder = [...existingUngrouped, ...movedPinned]
      .some(entry => typeof entry.pinOrder === 'number' && Number.isFinite(entry.pinOrder))
    if (hasManualOrder) {
      const merged = [...existingUngrouped, ...movedPinned]
      merged.forEach((entry, index) => { entry.pinOrder = index })
    }
    await rt.save()
  })

  const deleteEmptySection = (id, options = {}) => withSidebarLock(async () => {
    // An explicitly passed actorId, even undefined from an unmapped session, must be
    // authorized. Only omitting the key marks an internal host caller.
    const assertAuthorized = () => {
      if (Object.hasOwn(options, 'actorId') && !rt.isMain(options.actorId)) {
        const error = new Error('Only a Main Bot can delete sidebar sections.')
        error.code = 'SECTION_FORBIDDEN'
        throw error
      }
    }
    assertAuthorized()
    const initial = (state.sections ?? []).find(sec => sec.id === id)
    if (initial === undefined) {
      const error = new Error('Unknown section id. Call list_bots again for the current sidebar sections.')
      error.code = 'SECTION_UNKNOWN'
      throw error
    }
    const notEmpty = () => {
      const count = sectionEntryCounts().get(id) ?? 0
      const error = new Error('Section is not empty')
      error.code = 'SECTION_NOT_EMPTY'
      error.count = count
      return error
    }
    if ((sectionEntryCounts().get(id) ?? 0) !== 0) throw notEmpty()
    const targetName = initial.name
    // Authorization is re-checked at every transaction step: Main Bot status can be
    // revoked while the write waits in the save queue, and a stale grant must not
    // carry the delete through. It also stays ahead of the state checks so an
    // unauthorized caller never learns whether an id exists or how full it is.
    const ensureStillEmpty = () => {
      assertAuthorized()
      const current = (state.sections ?? []).find(sec => sec.id === id)
      if (current === undefined) {
        const error = new Error('Unknown section id. Call list_bots again for the current sidebar sections.')
        error.code = 'SECTION_UNKNOWN'
        throw error
      }
      if ((sectionEntryCounts().get(id) ?? 0) !== 0) throw notEmpty()
    }
    let applied = false
    let committed = false
    let undo
    const revert = () => {
      if (!applied) return
      applied = false
      const rollback = undo
      undo = undefined
      rollback?.()
    }
    const applyNow = () => {
      if (applied) return
      applied = true
      const prev = state.sections ?? []
      state.sections = prev.filter(sec => sec.id !== id)
      undo = () => { state.sections = prev }
    }
    const stage = () => {
      ensureStillEmpty()
      applyNow()
      return revert
    }
    const commit = () => {
      committed = true
      applyNow()
    }
    try {
      await rt.save({
        required: true,
        syncRename: true,
        stage,
        beforeCommit: ensureStillEmpty,
        commit,
      })
    } catch (error) {
      if (!committed) revert()
      throw error
    }
    if (!committed) {
      revert()
      throw Object.assign(new Error('The sidebar section save did not run its transaction commit'), { code: 'SECTION_NO_COMMIT' })
    }
    return { id, name: targetName }
  })

  // ---------------------------------------------------------------------------
  // Group chat settings. The user and every Main Bot may change any group; a group's
  // admin may change its own group but not delete it. Only a member can be admin.

  const roomBusy = id => [...rt.roomProgress.values()].some(round => round.roomId === id)
  const autoRoomName = members => (
    typeof rt.autoRoomName === 'function'
      ? rt.autoRoomName(members)
      : ['You', ...(Array.isArray(members) ? members : []).map(id => rt.botOf(id)?.name).filter(Boolean)].join(', ')
  )
  // A notice past the limit is refused rather than silently cut (#710).
  const cleanNotice = (text) => {
    const notice = String(text ?? '').trim()
    if (notice.length > ROOM_NOTICE_MAX) throw new Error(`A group's notice can hold at most ${ROOM_NOTICE_MAX} characters; this one has ${notice.length}`)
    return notice
  }

  function cleanRoomName(text, selfId) {
    const next = unquote(text).replace(/\s+/g, ' ').slice(0, ROOM_NAME_MAX)
    if (next !== '' && (rt.findRooms(next).some(room => room.id !== selfId) || isHeld('room', next))) throw new Error(`Another group chat is already called "${next}"`)
    return next
  }

  async function retitleRoom(room) {
    try {
      if (typeof serviceOf(ctx, 'sessionTitle')?.rename !== 'function') return
      const agent = await rt.resolveAgent(rt.sessionOfRoom(room))
      if (!agent?.session) return
      const sessionTitle = serviceOf(ctx, 'sessionTitle')
      if (typeof sessionTitle?.rename !== 'function') return
      await sessionTitle.rename(agent.session, room.name)
    } catch (error) {
      rt.warn('ds-bot: group title for %s not updated: %s', room.name, error)
    }
  }

  // Groups without a chosen name are named after their members, so they follow renames.
  function* updateMemberNames(rooms) {
    for (const room of rooms) {
      if (room.named) continue
      const next = autoRoomName(room.members)
      if (next === room.name) continue
      room.name = next
      yield room
    }
  }

  async function followMemberNames(rooms) {
    for (const room of updateMemberNames(rooms)) await retitleRoom(room)
  }

  function checkMembers(members) {
    if (members.length < 2) throw new Error('A group chat needs at least two Bots')
    if (members.length > ROOM_MAX_MEMBERS) throw new Error(`A group chat holds at most ${ROOM_MAX_MEMBERS} Bots`)
    rt.checkNoPrivate(members)
  }

  // A Main Bot leads the groups it makes; a group the user makes is led by a Main Bot
  // member when it has one.
  const defaultAdmin = (members, createdBy) => (members.includes(createdBy) ? createdBy : members.find(rt.isMain) ?? null)

  async function createRoom({ members: memberIds = [], name: roomName, avatar, notice, mode, admin, createdBy, section, sectionId } = {}) {
    const members = [...new Set(memberIds)].filter(id => liveBot(id))
    checkMembers(members)
    const custom = cleanRoomName(roomName ?? '')
    const adminId = admin !== undefined ? admin : defaultAdmin(members, createdBy)
    if (adminId !== null && !members.includes(adminId)) throw new Error('The admin must be a member of the group')
    if (mode !== undefined && !ROOM_MODES.includes(mode)) throw new Error(`Reply mode must be one of ${ROOM_MODES.join(', ')}`)
    if (section !== undefined || sectionId !== undefined) resolveSectionInput({ section, sectionId }, { allowCreate: false })
    const photo = cleanRoomAvatar(avatar)
    return holdName('room', custom, () => buildRoom({ members, custom, avatar: photo, notice, mode, adminId, createdBy, section, sectionId }))
  }

  async function buildRoom({ members, custom, avatar, notice, mode, adminId, createdBy, section, sectionId }) {
    const title = custom || autoRoomName(members)
    // The group's own Session only relays; like a member's it moves to a fresh part
    // in the group's folder once the group has one (parts.js).
    const id = await createSession(title)
    try {
      // A member deleted while the Session was made stays out, and the group is checked
      // again as it is written.
      const live = members.filter(member => liveBot(member))
      checkMembers(live)
      const lead = adminId === null || live.includes(adminId) ? adminId : defaultAdmin(live, createdBy)
      const name = custom || autoRoomName(live)
      const resolvedSecId = resolveSectionInput({ section, sectionId })
      const room = {
        id,
        name,
        ...(custom ? { named: true } : {}),
        ...(avatar ? { avatar } : {}),
        ...(resolvedSecId ? { sectionId: resolvedSecId } : {}),
        members: live,
        admin: lead,
        mode: mode ?? 'admin',
        notice: cleanNotice(notice),
        createdAt: Date.now(),
        createdBy: createdBy ?? null,
      }
      state.rooms[id] = room
      await rt.save()
      // A new Session starts on DSH's default, which may be a model no longer served.
      await rt.selectRoomSession(id, room)
      // The Session was resolved before the group owned it, so its relay tool lands now.
      const roomAgent = await (rt.resolveLiveAgent ?? rt.resolveAgent)(id)
      if (roomAgent !== undefined) rt.hideBotUnusedTools?.(roomAgent)
      if (name !== title) await retitleRoom(room)
      return room
    } catch (error) {
      // The group's Session was already made: archive it instead of leaving an orphan.
      delete state.rooms[id]
      void rt.save().catch(() => {})
      await ctx.workspaceRegistry.archiveSession(id)
        .catch(archiveError => rt.warn('ds-bot: archiving the Session for %s failed: %s', title, archiveError))
      throw error
    }
  }

  // What a change would write to the group as it is now, or why it cannot be made. It
  // reads only the team, so updateRoom runs it to fail fast and again after its last
  // await: another change or a deleted Bot may have come in meanwhile, and `add` and
  // `remove` apply to the members the group has then.
  function planRoomChange(room, patch, actorId) {
    const byApi = actorId === API_ACTOR
    if (byApi && Object.keys(patch).some(field => !API_ROOM_FIELDS.has(field))) throw new Error('The API can only change safe group settings')
    const byMain = actorId === undefined || rt.isMain(actorId)
    const byAdmin = !byMain && rt.isAdminOf(room, actorId)
    if (!byMain && !byAdmin && !byApi) throw new Error(`Only the user, a Main Bot, or the admin of "${room.name}" can change it`)
    let members = Array.isArray(patch.members) ? [...new Set(patch.members)] : [...room.members]
    for (const member of patch.add ?? []) if (!members.includes(member)) members.push(member)
    members = members.filter(member => !(patch.remove ?? []).includes(member) && liveBot(member))
    // A group left with one Bot by a deletion can still change its other settings.
    const current = room.members.filter(member => liveBot(member))
    if (members.length !== current.length || members.some(member => !current.includes(member))) checkMembers(members)
    let admin = room.admin ?? null
    if (patch.admin !== undefined) {
      admin = patch.admin || null
      if (admin === null && byAdmin) throw new Error('Hand the admin role to another member instead of leaving the group without one')
      if (admin !== null && !members.includes(admin)) throw new Error(`${rt.botOf(admin)?.name ?? 'That Bot'} must be a member to be the admin`)
    }
    if (admin !== null && !members.includes(admin)) {
      if (byAdmin && admin === actorId) throw new Error('Hand the admin role to another member before leaving the group')
      admin = null
    }
    if (patch.mode !== undefined && !ROOM_MODES.includes(patch.mode)) throw new Error(`Reply mode must be one of ${ROOM_MODES.join(', ')}`)
    const notice = patch.notice === undefined ? undefined : cleanNotice(patch.notice)
    if ((patch.workDir !== undefined || patch.extraDirs !== undefined) && byAdmin) throw new Error(`Only the user or a Main Bot can set the folder of "${room.name}"`)
    if ((patch.section !== undefined || patch.sectionId !== undefined) && byAdmin) {
      throw new Error(`Only the user or a Main Bot can move "${room.name}" between sidebar sections`)
    }
    if (patch.section !== undefined || patch.sectionId !== undefined) {
      resolveSectionInput({ section: patch.section, sectionId: patch.sectionId }, { allowCreate: false })
    }
    // A Bot's own permissions are the user's to set, so a group's are too.
    if (patch.permission !== undefined && actorId !== undefined) throw new Error(`Only the user can set the permissions of "${room.name}"`)
    if (patch.autoApprove !== undefined) throw new Error('Choose the review permission mode instead of autoApprove')
    const permission = patch.permission === undefined ? undefined : rt.cleanRoomPermission(patch.permission)
    // The second run is the last check before the change is written, so no other change
    // can take the name in between.
    const name = patch.name === undefined ? undefined : cleanRoomName(patch.name, room.id)
    return { members, admin, name, notice, permission }
  }

  // `actorId` is the Bot asking, or undefined for the user. Returns what changed, in words.
  async function updateRoom(id, patch, actorId) {
    const asked = liveRoom(id)
    if (asked === undefined) throw new Error('Unknown group chat')
    planRoomChange(asked, patch, actorId)
    const avatar = cleanRoomAvatar(patch.avatar)
    const moving = patch.workDir !== undefined
    const workDir = moving ? await rt.cleanWorkDir(patch.workDir ?? '') : undefined
    const extraDirs = patch.extraDirs === undefined ? undefined : await rt.cleanExtraDirs(patch.extraDirs ?? [])
    const paths = [...(workDir === undefined ? [] : [workDir]), ...(extraDirs ?? [])]
    const checkFolders = paths.length > 0 ? await rt.prepareRoomFolderCheck(paths) : undefined
    const room = liveRoom(id)
    if (room === undefined) throw new Error('Unknown group chat')
    const { members, admin, name, notice, permission } = planRoomChange(room, patch, actorId)
    // The privacy check and the room write must run in the same turn.
    checkFolders?.()

    const changes = []
    const names = ids => ids.map(member => liveBot(member)?.name).filter(Boolean).join(', ')
    const added = members.filter(member => !room.members.includes(member))
    const removed = room.members.filter(member => !members.includes(member))
    if (added.length > 0) changes.push(`added ${names(added)}`)
    // A deleted Bot still listed goes without a word.
    if (names(removed) !== '') changes.push(`removed ${names(removed)}`)
    // Atomically stop coordination works/calls/waits for removed members and notify upstream
    // BEFORE dropping their group sessions.
    const coordStopPromise = removed.length > 0
      ? stopCoordWorks({
          botIds: removed,
          roomId: room.id,
          reason: 'Member was removed from the group',
          by: typeof actorId === 'string' ? actorId : 'user',
        })
      : undefined
    // A member who leaves and comes back starts from a fresh look at the log.
    const noteCleanups = []
    for (const member of removed) {
      if (rt.retireWorkers) noteCleanups.push(rt.retireWorkers(member, room.id))
      const bot = rt.botOf(member)
      if (bot?.blocked?.roomId === room.id) delete bot.blocked
      if (room.seen) delete room.seen[member]
      if (room.seenGaps !== undefined) {
        delete room.seenGaps[member]
        if (Object.keys(room.seenGaps).length === 0) delete room.seenGaps
      }
      rt.forgetSessionChanges?.(room.sessions?.[member])
      for (const segment of room.segments?.[member] ?? []) rt.forgetSessionChanges?.(segment.sessionId)
      noteCleanups.push(rt.dropGroupSession(room, member))
      rt.cancelMemberTasks?.(room, member, 'Member was removed from the group')
      rt.goalMemberRemoved?.(room, member)
    }
    const prevAdmin = room.admin ?? null
    room.members = members
    if (admin !== prevAdmin) changes.push(admin ? `made ${rt.botOf(admin).name} the admin` : 'removed the admin')
    room.admin = admin
    if (prevAdmin !== null && admin === null) rt.goalAdminCleared?.(room, 'no admin is assigned')
    if (patch.mode !== undefined && patch.mode !== room.mode) {
      room.mode = patch.mode
      changes.push(patch.mode === 'admin' ? 'plain messages now go to the admin first' : 'every member now replies in turn')
    }
    if (notice !== undefined && notice !== (room.notice ?? '')) {
      room.notice = notice
      changes.push(notice ? 'updated the notice' : 'cleared the notice')
    }
    if (avatar !== undefined && avatar?.image !== room.avatar?.image) {
      if (avatar === null) delete room.avatar
      else room.avatar = avatar
      changes.push(avatar === null ? 'removed the avatar' : 'updated the avatar')
    }
    // Members' group conversations move on to the folder at their next turn there;
    // the group's own Session moves the same way, now when it is idle.
    if (moving && workDir !== room.workDir) {
      delete room.folderNotice
      if (workDir === undefined) delete room.workDir
      else room.workDir = workDir
      // A member's own pick for this group gives way to the group's folder, and a
      // cleared one does not bring it back.
      delete room.memberDirs
      changes.push(workDir ? `every member now works in ${workDir} here` : 'every member works in its own folder again')
      void rt.followFolder({ roomId: room.id })
    }
    if (extraDirs !== undefined && extraDirs.join('\n') !== (room.extraDirs ?? []).join('\n')) {
      if (extraDirs.length === 0) delete room.extraDirs
      else room.extraDirs = extraDirs
      changes.push(extraDirs.length > 0 ? `every member also works in ${extraDirs.join(', ')} here` : 'removed the extra folders')
    }
    const before = room.name
    if (name !== undefined) {
      if (name !== '') {
        room.named = true
        room.name = name
      } else {
        delete room.named
      }
    }
    if (!room.named) room.name = autoRoomName(room.members)
    const title = room.name !== before ? room.name : undefined
    let sectionChange
    if (patch.section !== undefined || patch.sectionId !== undefined) {
      const nextSecId = resolveSectionInput({ section: patch.section, sectionId: patch.sectionId })
      if ((nextSecId ?? undefined) !== room.sectionId) {
        if (nextSecId === null || nextSecId === undefined) {
          delete room.sectionId
          sectionChange = 'removed it from its sidebar section'
        } else {
          room.sectionId = nextSecId
          const secName = (state.sections ?? []).find(sec => sec.id === nextSecId)?.name ?? nextSecId
          sectionChange = `moved it to section "${secName}"`
        }
        if (room.pinned === true) placePinnedInSection(room, room.sectionId ?? null)
      }
    }
    // The preset is written before its first await; the members' Sessions follow it.
    const settingPermission = permission === undefined ? undefined : rt.setRoomPermission(room, permission)
    const [changedPermission] = await Promise.all([settingPermission, rt.save()])
    if (changedPermission) {
      changes.push(permission ? `every member now works with the ${permission} permissions here` : 'every member uses its own permissions again')
    }
    if (title !== undefined) {
      changes.push(`renamed it "${title}"`)
      await retitleRoom(room)
    }
    if (sectionChange !== undefined) changes.push(sectionChange)
    if (coordStopPromise !== undefined) await coordStopPromise.catch(() => {})
    if (noteCleanups.length > 0) await Promise.allSettled(noteCleanups)
    for (const member of removed) {
      await rt.stopMemberRoomTasks?.(room.id, member, 'removed from group')
        .catch(error => rt.warn('ds-bot: stopping group tasks for removed member %s in %s failed: %s', member, room.name, error))
      await rt.reconcileStoppedRoomTask?.(room.id, member)
        .catch(error => rt.warn('ds-bot: reconciling group batch for removed member %s in %s failed: %s', member, room.name, error))
    }
    if (added.length > 0 || removed.length > 0) await rt.selectRoomSession?.(rt.sessionOfRoom(room), room)
    return { room, changes }
  }

  async function deleteRoom(id) {
    const room = rt.roomOf(id)
    if (room === undefined) throw new Error('Unknown group chat')
    if (deletingRooms.has(room.id)) throw new Error('Unknown group chat')
    deletingRooms.add(room.id)
    try {
      rt.syncScopedTools?.()
      return await deleteRoomInner(room)
    } finally {
      deletingRooms.delete(room.id)
      if (rt.roomOf(room.id) !== undefined) rt.syncScopedTools?.()
    }
  }

  // Tracks Session ids discovered for a room across failed/retried `deleteRoom` attempts
  // (e.g. a historical member segment removed from `room.segments` by a concurrent
  // `deleteBot` while the first `deleteRoom` failed on an archive EIO). Cleared only
  // once `deleteRoom` durably commits and finishes archiving every Session.
  const pendingDeleteRoomSessions = new Map()
  const rememberDeleteRoomSessions = (roomId, sids) => {
    let remembered = pendingDeleteRoomSessions.get(roomId)
    if (remembered === undefined) {
      remembered = new Set()
      pendingDeleteRoomSessions.set(roomId, remembered)
    }
    for (const sid of sids) {
      if (typeof sid === 'string' && sid !== '') remembered.add(sid)
    }
    return remembered
  }

  async function deleteRoomInner(room) {
    // Fence the deletion with the current team write lease up front: a read-only host
    // or one that lost the state lock must fail before archiving any Session or
    // touching durable state.
    let writeLease
    if (rt.hasLoaded?.() === true && typeof rt.teamWriteLease === 'function' && typeof rt.assertTeamWriteLease === 'function') {
      writeLease = rt.teamWriteLease()
      rt.assertTeamWriteLease(writeLease)
    }
    // Snapshot every Session the room currently names synchronously BEFORE the first
    // `await`, and persist it in `pendingDeleteRoomSessions` across retries: a concurrent
    // `deleteBot` can run `dropGroupSession(room, botId)` while `forgetRoomReports`
    // awaits and strip `room.segments[botId]`; if the first `deleteRoom` then hits an
    // archive EIO, the retry still knows about and archives every historical segment.
    const collectCurrentRoomSessionIds = () => [
      rt.sessionOfRoom(room),
      ...(room.parts ?? []).map(segment => segment?.sessionId),
      ...Object.values(room.sessions ?? {}),
      ...Object.values(room.segments ?? {}).flat().map(segment => segment?.sessionId),
      ...(Array.isArray(room.pendingArchiveSessions) ? room.pendingArchiveSessions : []),
    ].filter(sessionId => typeof sessionId === 'string' && sessionId !== '')
    const rememberedSids = rememberDeleteRoomSessions(room.id, collectCurrentRoomSessionIds())
    const collectRoomSessionIds = () => {
      for (const sid of collectCurrentRoomSessionIds()) rememberedSids.add(sid)
      return new Set(rememberedSids)
    }
    // Settle pending roomReports with their rich deletion notice BEFORE sweeping remaining
    // coordination works so `forgetRoomReports` still finds every open report.
    await rt.forgetRoomReports?.(room).catch(error => rt.warn('ds-bot: settling reports of deleted group %s failed: %s', room.name, error))
    // Atomically stop all coordination works/calls/waits tied to this group and notify upstream.
    await stopCoordWorks({ roomId: room.id, reason: `Group "${room.name}" was deleted before it finished.`, by: 'roster:deleteRoom' })
    for (const member of room.members) await rt.retireWorkers?.(member, room.id)
    await rt.stopRoomTasks?.(room.id, 'group deleted')
      .catch(error => rt.warn('ds-bot: stopping tasks of deleted group %s failed: %s', room.name, error))
    // Archive every Session of the group BEFORE anything is deleted from the state,
    // looping to a fixed point: a concurrent part switch or segment move publishes new
    // Sessions onto the room record while an archive awaits, and a snapshot taken once
    // would commit the deletion without ever archiving them. Archiving with
    // stopActivity drops the armed scheduled tasks a part move can leave on an old
    // Session; doing it only after the room record is gone (or worse, swallowing its
    // failure) orphans those tasks forever: they keep firing into a group nothing can
    // delete anymore, because a retried deleteRoom would report the group unknown. A
    // Session already gone from DSH resolves as archived (the delete stays idempotent);
    // every other failure rejects the deletion here, while the room record is still
    // whole — and its memory still live — so the caller can retry safely. The loop
    // converges: every pass either archives at least one new Session or ends it.
    const archiveIds = new Set()
    const sessionStateMaps = () => [
      state.switching,
      state.questions,
      state.views,
      state.resolvedViews,
      state.closedCards,
      state.closedCardSeqs,
      state.exchangeTurns,
    ].filter(Boolean)
    let committedSids = new Set()
    const removeRoomFromState = (sids = committedSids) => {
      // The canonical id keys the room everywhere: `roomOf` also resolves the group's
      // current Session id, so the raw argument can be a Session id whose `delete` and
      // ledger drop would silently miss the room.
      delete state.rooms[room.id]
      for (const bot of Object.values(state.bots)) {
        if (bot.blocked?.roomId === room.id) delete bot.blocked
      }
      for (const map of sessionStateMaps()) {
        for (const sid of sids) delete map[sid]
      }
    }
    const stageDelete = (currentSids) => {
      committedSids = currentSids
      const savedRoom = Object.hasOwn(state.rooms, room.id) ? state.rooms[room.id] : undefined
      const savedBlocks = Object.values(state.bots).filter(bot => bot.blocked?.roomId === room.id).map(bot => [bot, bot.blocked])
      const savedEntries = []
      for (const map of sessionStateMaps()) {
        for (const sid of committedSids) {
          if (Object.hasOwn(map, sid)) savedEntries.push([map, sid, map[sid]])
        }
      }
      const savedRequests = []
      const now = Date.now()
      for (const requests of Object.values(state.secretRequests ?? {})) {
        if (!Array.isArray(requests)) continue
        for (const request of requests) {
          if (request?.roomId !== room.id || !committedSids.has(request.sessionId)
            || (request.status !== 'pending' && request.answerPending !== true)) continue
          savedRequests.push([
            request,
            request.status,
            request.settledAt,
            Object.hasOwn(request, 'answerPending'),
            request.answerPending,
          ])
          request.status = 'canceled'
          request.settledAt = now
          delete request.answerPending
        }
      }
      removeRoomFromState(committedSids)
      return () => {
        if (savedRoom !== undefined) state.rooms[room.id] = savedRoom
        for (const [bot, blocked] of savedBlocks) {
          if (bot.blocked === undefined) bot.blocked = blocked
        }
        for (const [map, sid, value] of savedEntries) map[sid] = value
        for (const [request, status, settledAt, hadAnswerPending, answerPending] of savedRequests) {
          request.status = status
          if (settledAt === undefined) delete request.settledAt
          else request.settledAt = settledAt
          if (hadAnswerPending) request.answerPending = answerPending
          else delete request.answerPending
        }
      }
    }
    const retryStageError = Object.assign(new Error('New room session appeared before deletion commit'), { retryStage: true })
    let committed = false
    // Combined fixed-point archive + transactional state commit loop:
    // 1. Archive every Session currently named by `room` (rejecting on any archive I/O
    //    error while the room is still intact in memory and on disk).
    // 2. Enter `store.js`'s serialized `writing` queue under `lease: writeLease`. Right
    //    inside `stage` — synchronously at the head of `writing`, AFTER any earlier
    //    queued part-switch commit and BEFORE any disk write — re-verify that every
    //    Session on `room` is already in `archiveIds`. If a concurrent part switch
    //    published a fresh Session while we awaited `writing`, abort the write before
    //    touching disk and loop back to archive the new Session first.
    for (;;) {
      let archiveFailure
      for (;;) {
        const pending = [...collectRoomSessionIds()].filter(sessionId => !archiveIds.has(sessionId))
        if (pending.length === 0) break
        for (const sid of pending) {
          if (writeLease !== undefined) rt.assertTeamWriteLease(writeLease)
          archiveIds.add(sid)
          try {
            await ctx.workspaceRegistry.archiveSession(sid, { stopActivity: true })
          } catch (error) {
            if (error?.name === 'WorkspaceUnknownSessionError') continue
            archiveFailure ??= error
          }
        }
      }
      if (archiveFailure !== undefined) throw archiveFailure
      if (writeLease !== undefined) rt.assertTeamWriteLease(writeLease)
      committedSids = collectRoomSessionIds()
      try {
        const assertNoUnarchivedRoomSessions = () => {
          const currentSids = collectRoomSessionIds()
          for (const sid of currentSids) {
            if (!archiveIds.has(sid)) throw retryStageError
          }
          return currentSids
        }
        await rt.save({
          required: true,
          lease: writeLease,
          beforeCommit: assertNoUnarchivedRoomSessions,
          stage: () => stageDelete(assertNoUnarchivedRoomSessions()),
          commit: () => {
            committed = true
            removeRoomFromState(committedSids)
          },
        })
        break
      } catch (error) {
        if (error === retryStageError) continue
        throw error
      }
    }
    if (!committed) removeRoomFromState(committedSids)

    // The room removal is now durable on disk and committed in memory. Capture what
    // `archiveGroupMemory` needs before `dropGroupSession` empties `room.sessions` and
    // `room.segments`, then tear down runtime state and archive live group memory.
    const allSessionIds = new Set([...committedSids, ...collectRoomSessionIds()])
    const roomForMemory = {
      ...room,
      parts: [...(room.parts ?? [])],
      sessions: { ...room.sessions },
      segments: Object.fromEntries(Object.entries(room.segments ?? {}).map(([botId, segments]) => [botId, [...(segments ?? [])]])),
    }
    const memberSegments = Object.values(room.segments ?? {}).flat().map(segment => segment?.sessionId).filter(Boolean)
    const partIds = (room.parts ?? []).map(segment => segment?.sessionId).filter(Boolean)
    const roomSessions = new Set([rt.sessionOfRoom(room), ...partIds].filter(Boolean))
    const noteCleanups = []
    for (const botId of new Set([...Object.keys(room.sessions ?? {}), ...Object.keys(room.segments ?? {})])) {
      rt.forgetSessionChanges?.(room.sessions?.[botId])
      for (const segment of room.segments?.[botId] ?? []) rt.forgetSessionChanges?.(segment.sessionId)
      noteCleanups.push(rt.dropGroupSession(room, botId))
    }
    if (partIds.length > 0) noteCleanups.push(rt.deleteSegmentNotes?.(partIds))
    if (allSessionIds.size > 0) noteCleanups.push(rt.deleteResolvedViews?.([...allSessionIds]))
    const releaseRetains = [...roomSessions].map(sid => rt.retainLocalAgentSession?.(sid))
    try {
      for (const sid of roomSessions) {
        rt.forgetSessionParts?.(sid, { keepLocalAgentBinding: true })
        rt.forgetSessionTurn?.(sid)
        rt.forgetHeldSteps?.(sid)
        rt.forgetSessionModel?.(sid)
      }
      rt.roomInbox.delete(room.id)
      rt.dropGroupLines(room.id)
      for (const entry of [...roomDeleteHooks]) noteCleanups.push(Promise.resolve().then(() => entry.hook(room.id)))
      await Promise.allSettled(noteCleanups)
      await rt.purgeRemovedRoomTombstones?.().catch(error => rt.warn('ds-bot: could not purge room vault history: %s', error?.code ?? error?.name))
      await rt.archiveGroupMemory(roomForMemory)
      // Drain any `restoreCurrent()` batch that was already in flight before
      // `deleteRoom()` marked the room deleting, so an already-dispatched
      // `unarchiveSession` on a serial registry finishes BEFORE our final re-archive.
      await rt.waitForRestore?.()
      // While the pre-delete archives above awaited, a concurrent save() may have run
      // restoreCurrent() and un-archived one of these Sessions — the room record was
      // still in the state, so it looked current. With the record gone and any prior
      // restore batch drained, this idempotent pass finishes what the race undid.
      for (const sid of allSessionIds) {
        await ctx.workspaceRegistry.archiveSession(sid, { stopActivity: true }).catch((error) => {
          if (error?.name !== 'WorkspaceUnknownSessionError') {
            rt.warn('ds-bot: group chat %s Session %s not re-archived: %s', room.name, sid, error)
          }
        })
      }
      for (const sid of new Set([...roomSessions, ...memberSegments])) {
        rt.releaseSession?.(sid, { reason: 'room-deleted' })
      }
      pendingDeleteRoomSessions.delete(room.id)
    } finally {
      for (const release of releaseRetains) release?.()
    }
  }

  // The shared to-do list of a group lives on the room, so every member reads the same
  // list and deleting the group deletes it with the rest of the room.
  async function addRoomTodo(id, text, by) {
    const room = liveRoom(id)
    if (room === undefined) throw new Error('Unknown group chat')
    const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
    if (clean === '') throw new Error('Write the to-do first.')
    if (clean.length > ROOM_TODO_TEXT_MAX) throw new Error(`Keep a to-do under ${ROOM_TODO_TEXT_MAX} characters.`)
    const todos = room.todos ??= []
    if (todos.length >= ROOM_TODO_MAX) throw new Error(`The shared to-do list is full (${ROOM_TODO_MAX}). Remove one or clear the completed items.`)
    const item = { id: randomUUID(), text: clean, done: false, createdAt: Date.now(), ...(by ? { createdBy: by } : {}) }
    todos.push(item)
    await rt.save()
    return item
  }

  // Without `done` the item flips; ticking twice is not an error, so two members can
  // act on the same row without a race.
  async function setRoomTodoDone(id, todoId, done, by) {
    const room = liveRoom(id)
    if (room === undefined) throw new Error('Unknown group chat')
    const item = (room.todos ?? []).find(entry => entry.id === todoId)
    if (item === undefined) throw new Error('That to-do is no longer on the list.')
    const next = done === undefined ? item.done !== true : done === true
    if (item.done !== next) {
      item.done = next
      if (next) {
        item.doneAt = Date.now()
        if (by) item.doneBy = by
      } else {
        delete item.doneAt
        delete item.doneBy
      }
      await rt.save()
    }
    return item
  }

  async function removeRoomTodo(id, todoId) {
    const room = liveRoom(id)
    if (room === undefined) throw new Error('Unknown group chat')
    const todos = room.todos ?? []
    const index = todos.findIndex(entry => entry.id === todoId)
    if (index === -1) throw new Error('That to-do is no longer on the list.')
    const [item] = todos.splice(index, 1)
    await rt.save()
    return item
  }

  // Open rows stay. A full list is unblocked by dropping the completed ones, or by
  // removing a single row, and nothing is discarded on its own.
  async function clearDoneRoomTodos(id) {
    const room = liveRoom(id)
    if (room === undefined) throw new Error('Unknown group chat')
    const todos = room.todos ?? []
    const removed = []
    let index = 0
    while (index < todos.length) {
      if (todos[index].done === true) removed.push(todos.splice(index, 1)[0])
      else index += 1
    }
    if (removed.length > 0) await rt.save()
    return removed
  }

  // The first Main Bot is the sidebar tile. `replace` gives a Main Bot's place to
  // another Bot in one step, so the team never has none; `primary` moves a Bot to the
  // front and keeps the others.
  async function setMain(id, main, { primary = false, replace } = {}) {
    const bot = liveBot(id)
    if (bot === undefined) throw new Error('Unknown Bot')
    if (main && bot.private === true) throw new Error(`${bot.name} is private, so it cannot be a Main Bot`)
    const others = state.mainBotIds.filter(other => other !== id)
    let next
    if (!main) {
      if (!rt.isMain(id)) return
      if (others.length === 0) throw new Error('The team needs at least one Main Bot')
      next = others
    } else if (replace !== undefined && replace !== id) {
      const at = others.indexOf(replace)
      if (at === -1) throw new Error('Only a Main Bot can be replaced')
      next = others.with(at, id)
    } else if (primary) {
      next = [id, ...others]
    } else {
      next = rt.isMain(id) ? state.mainBotIds : [...others, id]
    }
    // The sidebar shows every Main Bot, so a hidden Bot would vanish again once demoted.
    if (main) delete bot.hidden
    // A held setup greeting says "you are the Main Bot"; it must not go out after demotion.
    for (const other of state.mainBotIds.filter(other => !next.includes(other))) {
      if (rt.botOf(other)?.kickoff?.main) delete rt.botOf(other).kickoff
    }
    state.mainBotIds = next
    if (next[0] && state.bots[next[0]]) {
      delete state.bots[next[0]].sectionId
      delete state.bots[next[0]].pinOrder
    }
    await rt.save()
  }

  async function deleteBot(id) {
    const bot = liveBot(id)
    if (bot === undefined) throw new Error('Unknown Bot')
    if (rt.isMain(id)) throw new Error('A Main Bot cannot be deleted; remove its Main Bot role first')
    const deleteLease = captureWriteLease('roster/delete-bot')
    deleting.add(id)
    let archivePath
    let offloadedAvatarFile
    let committedToDeleted = false
    let deleteHooksRan = false
    try {
      // Archive the Bot's memory FIRST and confirm success before running any teardown
      // (`botDeleteHooks` or state mutations), so an archive failure aborts cleanly and
      // leaves the Bot and all its ancillary data intact in `state.bots`.
      archivePath = await Promise.resolve(rt.archiveBotMemory(id))
      if (bot.private === true && typeof archivePath === 'string' && archivePath !== '') {
        deletingArchivePaths.set(id, archivePath)
      }
      assertWriteLease(deleteLease, 'roster/delete-bot')
      deleteHooksRan = true
      for (const entry of [...botDeleteHooks]) await entry.hook(id)
      assertWriteLease(deleteLease, 'roster/delete-bot')
      const current = rt.chatOf(id)
      const groupSessions = rt.groupSessionsOf(id)
      const knownWorkerParts = (rt.existingCoordDb?.()?.workers?.list(id) ?? [])
        .flatMap(w => [w.sessionId, ...(w.previousSessions ?? [])])
        .filter(Boolean)
      // Questions and exchange turns are kept per Session, so every part of the chat is cleared.
      const parts = new Set([id, current, ...(bot.segments ?? []).map(segment => segment.sessionId), ...openSessions(bot)])
      const extraDirs = Array.isArray(bot.extraDirs)
        ? bot.extraDirs.filter(dir => typeof dir === 'string' && dir !== '')
        : []
      const closedArchive = bot.private === true ? {
        id: bot.id,
        name: bot.name,
        ...(bot.workDir === undefined ? {} : { workDir: bot.workDir }),
        ...(extraDirs.length > 0 ? { extraDirs: [...extraDirs] } : {}),
        sessionIds: [...new Set([...parts, ...knownWorkerParts, ...groupSessions, ...retiredTaskSessionIds(bot)])],
        ...(archivePath === undefined ? {} : { archivePath }),
      } : undefined
      const snapshot = structuredClone(bot)
      const { avatar: deletedAvatar, avatarImageFile } = await offloadDeletedAvatar(bot.id, snapshot.avatar)
      offloadedAvatarFile = avatarImageFile
      assertWriteLease(deleteLease, 'roster/delete-bot')
      if (deletedAvatar === undefined) delete snapshot.avatar
      else snapshot.avatar = deletedAvatar
      const sessionState = captureDeletedSessionState(parts)
      const deletedRecord = {
        ...snapshot,
        id: bot.id,
        name: bot.name,
        role: bot.role ?? '',
        instructions: bot.instructions ?? '',
        deletedAt: Date.now(),
        sessionId: current,
        sessionIds: [...new Set([
          ...parts,
          ...knownWorkerParts,
          ...groupSessions,
          ...retiredTaskSessionIds(bot),
        ].filter(sessionId => typeof sessionId === 'string' && sessionId !== ''))],
        ...(archivePath === undefined ? {} : { archivePath }),
        ...(avatarImageFile === undefined ? {} : { avatarImageFile }),
        ...(sessionState === undefined ? {} : { sessionState }),
      }
      const prevBot = state.bots[id]
      const prevDeletedBots = state.deletedBots
      const prevPrivateArchives = state.privateArchives
      const prevExchanges = state.exchanges
      const prevRoomStates = []
      const touched = []
      const roomDrops = []
      const droppedRoomSids = []
      const pendingRoomCleanups = []
      for (const room of Object.values(state.rooms)) {
        const isMember = room.members.includes(id)
        const hasGroupArtifacts = room.sessions?.[id] !== undefined || room.segments?.[id] !== undefined
        if (!isMember && !hasGroupArtifacts) continue
        const droppedSids = [
          room.sessions?.[id],
          ...(room.segments?.[id] ?? []).map(segment => segment?.sessionId),
        ].filter(sessionId => typeof sessionId === 'string' && sessionId !== '')
        droppedRoomSids.push(...droppedSids)
        const roomSnap = {
          room,
          wasMember: isMember,
          wasAdmin: room.admin === id,
          members: [...room.members],
          admin: room.admin,
          hadPendingArchive: Object.hasOwn(room, 'pendingArchiveSessions'),
          pendingArchiveSessions: Array.isArray(room.pendingArchiveSessions) ? [...room.pendingArchiveSessions] : room.pendingArchiveSessions,
          hadSession: room.sessions !== undefined && Object.hasOwn(room.sessions, id),
          session: room.sessions?.[id],
          hadSegments: room.segments !== undefined && Object.hasOwn(room.segments, id),
          segments: room.segments?.[id],
          hadMemberDir: room.memberDirs !== undefined && Object.hasOwn(room.memberDirs, id),
          memberDir: room.memberDirs?.[id],
          hadCleanFloor: room.cleanFloor !== undefined && Object.hasOwn(room.cleanFloor, id),
          cleanFloor: room.cleanFloor?.[id],
          droppedSids,
        }
        prevRoomStates.push(roomSnap)
        if (deletingRooms.has(room.id) && droppedSids.length > 0) {
          // Persist alongside `deleteBot`'s state.json commit so even a host restart
          // before `deleteRoom` retries still archives every stripped member segment.
          room.pendingArchiveSessions = [...new Set([
            ...(Array.isArray(room.pendingArchiveSessions) ? room.pendingArchiveSessions : []),
            ...droppedSids,
          ])]
        }
        if (isMember) {
          room.members = room.members.filter(member => member !== id)
          if (roomSnap.wasAdmin) room.admin = null
          touched.push(room)
          pendingRoomCleanups.push({ roomId: room.id, ...(roomSnap.wasAdmin ? { wasAdmin: true } : {}) })
        }
        if (roomSnap.hadSession) delete room.sessions[id]
        if (roomSnap.hadSegments) delete room.segments[id]
        if (roomSnap.hadMemberDir) delete room.memberDirs[id]
        if (roomSnap.hadCleanFloor) delete room.cleanFloor[id]
        roomDrops.push(roomSnap)
      }
      const sessionStateMaps = [
        state.questions,
        state.views,
        state.resolvedViews,
        state.closedCards,
        state.closedCardSeqs,
        state.exchangeTurns,
        state.switching,
        ...(bot.private === true ? [state.localAgents?.sessions] : []),
      ].filter(Boolean)
      const preCommitSessionIds = new Set([...parts, ...knownWorkerParts, ...droppedRoomSids])
      const prevSessionEntries = []
      for (const map of sessionStateMaps) {
        for (const sid of preCommitSessionIds) {
          if (Object.hasOwn(map, sid)) {
            prevSessionEntries.push([map, sid, map[sid]])
            delete map[sid]
          }
        }
      }
      const pendingArchiveSessions = [...new Set([
        ...parts,
        ...knownWorkerParts,
        ...groupSessions,
        ...droppedRoomSids,
      ].filter(sessionId => typeof sessionId === 'string' && sessionId !== ''))]
      deletedRecord.pendingCleanup = {
        secrets: true,
        coordWorks: true,
        ...(pendingArchiveSessions.length > 0 ? { archiveSessions: pendingArchiveSessions } : {}),
        ...(pendingRoomCleanups.length > 0 ? { rooms: pendingRoomCleanups } : {}),
      }
      const releaseRetains = bot.private === true
        ? []
        : [...parts].map(part => rt.retainLocalAgentSession?.(part))
      try {
        if (closedArchive !== undefined) {
          state.privateArchives = [...(state.privateArchives ?? []).filter(entry => entry.id !== id), closedArchive]
        }
        delete state.bots[id]
        state.deletedBots = [...(state.deletedBots ?? []).filter(entry => entry.id !== id), deletedRecord]
        if (Array.isArray(state.exchanges) && state.exchanges.length > 0) {
          state.exchanges = state.exchanges.filter(entry => entry?.from !== id && entry?.to !== id)
        }
        // Keep external segment notes while the Bot sits in Recently deleted so Undo/Restore
        // preserves handover notes (removed on permanent purge/expiration). Invoke the empty
        // hook before `saveForDelete` so callers synchronizing on deletion cleanup entry do
        // not deadlock behind an in-flight `state.json` write while `dropOrphanCapabilities`
        // still runs safely post-commit.
        const preSaveNoteCleanup = rt.deleteSegmentNotes?.([])
        let failed
        try {
          failed = await saveForDelete(deleteLease)
        } catch (saveError) {
          if (preSaveNoteCleanup !== undefined) void Promise.resolve(preSaveNoteCleanup).catch(() => {})
          if (isSameLease(deleteLease) && !Object.hasOwn(state.bots, id)) {
            Object.defineProperty(state.bots, id, { value: prevBot, writable: true, enumerable: true, configurable: true })
            state.deletedBots = prevDeletedBots
            state.privateArchives = prevPrivateArchives
            state.exchanges = prevExchanges
            for (const [map, part, value] of prevSessionEntries) map[part] = value
            for (const snap of prevRoomStates) {
              snap.room.members = snap.members
              snap.room.admin = snap.admin
              if (snap.hadPendingArchive) snap.room.pendingArchiveSessions = snap.pendingArchiveSessions
              else delete snap.room.pendingArchiveSessions
              if (snap.hadSession && snap.room.sessions !== undefined) snap.room.sessions[id] = snap.session
              if (snap.hadSegments && snap.room.segments !== undefined) snap.room.segments[id] = snap.segments
              if (snap.hadMemberDir && snap.room.memberDirs !== undefined) snap.room.memberDirs[id] = snap.memberDir
              if (snap.hadCleanFloor && snap.room.cleanFloor !== undefined) snap.room.cleanFloor[id] = snap.cleanFloor
            }
          }
          throw saveError
        }
        committedToDeleted = true
        deletingArchivePaths.delete(id)
        if (failed !== undefined) {
          rt.warn('ds-bot: saving team state after deleting %s failed (will persist on next save): %s', bot.name, failed)
        }
        const cleanupWarnings = []
        if (isSameLease(deleteLease)) {
          let postCommitStateChanged = false
          const liveDeletedRecord = () => (state.deletedBots ?? []).find(entry => entry === deletedRecord)
          const markPendingArchiveDone = (sid) => {
            const pending = liveDeletedRecord()?.pendingCleanup
            if (!Array.isArray(pending?.archiveSessions)) return
            const next = pending.archiveSessions.filter(item => item !== sid)
            if (next.length !== pending.archiveSessions.length) {
              if (next.length === 0) delete pending.archiveSessions
              else pending.archiveSessions = next
              postCommitStateChanged = true
            }
          }
          sentKickoffs.delete(id)
          clearPresetWarnings(id)
          // Atomically stop all coordination works/calls/waits for this Bot and notify upstream
          // AFTER state.json commits and BEFORE releasing turns or archiving Sessions.
          // #3975-R3/P1-1: pass the deleted Bot's id down the whole cascade so the zombie
          // re-anchor in `settleWork` skips exactly THIS Bot's works (its foreground would
          // belong to a dead roster entry) while cascade-stopped children of other, living
          // bots still re-anchor their reports normally.
          const stopCoordRes = await stopCoordWorks({ botId: id, reason: `${bot.name} was deleted from the team before it could finish.`, by: 'roster:deleteBot', deletingBotId: id, deletingBotName: bot.name })
            .catch((error) => {
              rt.warn('ds-bot: stopping coordination works for deleted Bot %s failed: %s', bot.name, error)
              return { error }
            })
          if (stopCoordRes?.error !== undefined) {
            cleanupWarnings.push(stopCoordRes.error?.message ?? String(stopCoordRes.error))
          }
          let retireWorkersFailed = false
          const workerParts = await Promise.resolve(rt.retireWorkers?.(id))
            .catch((error) => {
              retireWorkersFailed = true
              rt.warn('ds-bot: retiring workers for deleted Bot %s failed: %s', bot.name, error)
              cleanupWarnings.push(error?.message ?? String(error))
              return []
            }) ?? []
          if (stopCoordRes?.error === undefined && !retireWorkersFailed) {
            const pending = liveDeletedRecord()?.pendingCleanup
            if (pending?.coordWorks === true) {
              delete pending.coordWorks
              postCommitStateChanged = true
            }
          }
          const extraWorkerParts = workerParts.filter(part => typeof part === 'string' && part !== '')
          for (const part of extraWorkerParts) parts.add(part)
          if (extraWorkerParts.length > 0 && isSameLease(deleteLease)) {
            for (const map of sessionStateMaps) {
              for (const part of extraWorkerParts) {
                if (Object.hasOwn(map, part)) {
                  delete map[part]
                  postCommitStateChanged = true
                }
              }
            }
            const liveDeleted = liveDeletedRecord()
            if (liveDeleted !== undefined) {
              const existing = new Set(liveDeleted.sessionIds ?? [])
              let added = false
              for (const part of extraWorkerParts) {
                if (!existing.has(part)) {
                  existing.add(part)
                  added = true
                }
              }
              if (added) {
                liveDeleted.sessionIds = [...existing]
                postCommitStateChanged = true
              }
              if (liveDeleted.pendingCleanup !== undefined) {
                const pendingSids = new Set(liveDeleted.pendingCleanup.archiveSessions ?? [])
                let addedPending = false
                for (const part of extraWorkerParts) {
                  if (!pendingSids.has(part)) {
                    pendingSids.add(part)
                    addedPending = true
                  }
                }
                if (addedPending) {
                  liveDeleted.pendingCleanup.archiveSessions = [...pendingSids]
                  postCommitStateChanged = true
                }
              }
            }
            if (closedArchive !== undefined) {
              const liveArchive = (state.privateArchives ?? []).find(entry => entry === closedArchive)
              if (liveArchive !== undefined) {
                const existing = new Set(liveArchive.sessionIds ?? [])
                let added = false
                for (const part of extraWorkerParts) {
                  if (!existing.has(part)) {
                    existing.add(part)
                    added = true
                  }
                }
                if (added) {
                  liveArchive.sessionIds = [...existing]
                  postCommitStateChanged = true
                }
              }
            }
          }
          rt.forgetBotTasks?.(bot)
          rt.forgetBotPermissions?.(id)
          await rt.releaseBot(id, [...parts, ...groupSessions], bot)
            .catch((error) => {
              rt.warn('ds-bot: releasing turns for deleted Bot %s failed: %s', bot.name, error)
              cleanupWarnings.push(error?.message ?? String(error))
            })
          rt.forgetBotRequests?.(id)
          rt.dropBotLedgers?.(id)
          const noteCleanups = preSaveNoteCleanup === undefined ? [] : [preSaveNoteCleanup]
          // The shared capability list is the user's and keeps its items; only a
          // still-unapproved local MCP this Bot alone asked for leaves with it.
          const orphanCleanup = rt.dropOrphanCapabilities?.(bot)
          if (orphanCleanup !== undefined) noteCleanups.push(orphanCleanup)
          for (const part of parts) {
            rt.forgetSessionChanges?.(part)
            rt.forgetSessionParts?.(part, { keepLocalAgentBinding: bot.private !== true })
            rt.forgetSessionTurn?.(part)
            rt.forgetHeldSteps?.(part)
            rt.forgetSessionModel?.(part)
          }
          const failedDropRoomSids = new Set()
          for (const snap of roomDrops) {
            const { room } = snap
            if (deletingRooms.has(room.id) && snap.droppedSids.length > 0) {
              rememberDeleteRoomSessions(room.id, snap.droppedSids)
            }
            if (snap.wasMember) {
              if (snap.wasAdmin && rt.goalAdminCleared?.(room, 'the admin was deleted')) postCommitStateChanged = true
              if (rt.goalMemberRemoved?.(room, id)) postCommitStateChanged = true
              if ((rt.cancelMemberTasks?.(room, id, 'Bot was deleted') ?? 0) > 0) postCommitStateChanged = true
              rt.forgetSessionChanges?.(snap.session)
              for (const segment of snap.segments ?? []) rt.forgetSessionChanges?.(segment.sessionId)
            }
            // Re-attach captured room maps momentarily so `dropGroupSession` emits its
            // drop hooks, archives member segments, and clears ownership caches uniformly.
            if (snap.hadSession && room.sessions !== undefined) room.sessions[id] = snap.session
            if (snap.hadSegments && room.segments !== undefined) room.segments[id] = snap.segments
            if (snap.hadMemberDir && room.memberDirs !== undefined) room.memberDirs[id] = snap.memberDir
            if (snap.hadCleanFloor && room.cleanFloor !== undefined) room.cleanFloor[id] = snap.cleanFloor
            noteCleanups.push(
              Promise.resolve(rt.dropGroupSession(room, id))
                .catch((error) => {
                  for (const sid of snap.droppedSids) failedDropRoomSids.add(sid)
                  if (isSameLease(deleteLease) && !room.members.includes(id)) {
                    if (room.sessions !== undefined) delete room.sessions[id]
                    if (room.segments !== undefined) delete room.segments[id]
                    if (room.memberDirs !== undefined) delete room.memberDirs[id]
                    if (room.cleanFloor !== undefined) delete room.cleanFloor[id]
                  }
                  rt.warn('ds-bot: dropping group session in %s for deleted Bot %s failed: %s', room.name || room.id, bot.name, error)
                  cleanupWarnings.push(error?.message ?? String(error))
                }),
            )
            postCommitStateChanged = true
          }
          await Promise.allSettled(noteCleanups)
          let roomsCleanupFailed = false
          await rt.forgetBotRoomReports?.(id, touched)
            .catch((error) => {
              roomsCleanupFailed = true
              rt.warn('ds-bot: cleaning group reports for deleted Bot %s failed: %s', bot.name, error)
              cleanupWarnings.push(error?.message ?? String(error))
            })
          try {
            await followMemberNames(touched)
          } catch (error) {
            roomsCleanupFailed = true
            rt.warn('ds-bot: updating group names after deleting %s failed: %s', bot.name, error)
            cleanupWarnings.push(error?.message ?? String(error))
          }
          if (!roomsCleanupFailed) {
            const pending = liveDeletedRecord()?.pendingCleanup
            if (pending?.rooms !== undefined) {
              delete pending.rooms
              postCommitStateChanged = true
            }
          }
          try {
            await rt.forgetBotSecrets(id)
            const pending = liveDeletedRecord()?.pendingCleanup
            if (pending?.secrets === true) {
              delete pending.secrets
              postCommitStateChanged = true
            }
          } catch (error) {
            rt.warn('ds-bot: removing secrets for deleted Bot %s failed: %s', bot.name, error)
            cleanupWarnings.push(error?.message ?? String(error))
          }
          if (isSameLease(deleteLease)) {
            for (const room of touched) {
              try {
                await rt.selectRoomSession?.(rt.sessionOfRoom(room), room)
              } catch (error) {
                rt.warn('ds-bot: selecting room session after deleting %s failed: %s', bot.name, error)
                cleanupWarnings.push(error?.message ?? String(error))
              }
            }
            // Same as deleteRoom: stopActivity removes the Session's armed scheduled tasks.
            // Past parts are archived too: a part move can leave tasks on the old Session,
            // which otherwise stays armed and invisible. Already-archived ids are a no-op.
            for (const part of parts) {
              let archivedPart = true
              await ctx.workspaceRegistry.archiveSession(part, { stopActivity: true })
                .catch((error) => {
                  archivedPart = false
                  rt.warn('ds-bot: Bot %s not archived: %s', bot.name, error)
                  cleanupWarnings.push(error?.message ?? String(error))
                })
              if (archivedPart) markPendingArchiveDone(part)
              try {
                rt.releaseSession?.(part, { reason: 'bot-deleted' })
              } catch (error) {
                rt.warn('ds-bot: releasing session %s for deleted Bot %s failed: %s', part, bot.name, error)
                cleanupWarnings.push(error?.message ?? String(error))
              }
            }
            for (const knownSid of knownWorkerParts) {
              if (!parts.has(knownSid)) {
                let archivedKnown = true
                await ctx.workspaceRegistry.archiveSession(knownSid, { stopActivity: true })
                  .catch((error) => {
                    archivedKnown = false
                    rt.warn('ds-bot: worker session %s for deleted Bot %s not archived: %s', knownSid, bot.name, error)
                    cleanupWarnings.push(error?.message ?? String(error))
                  })
                if (archivedKnown) markPendingArchiveDone(knownSid)
              }
            }
            for (const droppedSid of new Set(droppedRoomSids)) {
              if (parts.has(droppedSid) || knownWorkerParts.includes(droppedSid) || failedDropRoomSids.has(droppedSid)) continue
              let archivedDropped = true
              await ctx.workspaceRegistry.archiveSession(droppedSid, { stopActivity: true })
                .catch((error) => {
                  archivedDropped = false
                  rt.warn('ds-bot: group session %s for deleted Bot %s not archived: %s', droppedSid, bot.name, error)
                  cleanupWarnings.push(error?.message ?? String(error))
                })
              if (archivedDropped) markPendingArchiveDone(droppedSid)
            }
            const liveDeleted = liveDeletedRecord()
            if (liveDeleted?.pendingCleanup !== undefined && isPendingCleanupEmpty(liveDeleted.pendingCleanup)) {
              delete liveDeleted.pendingCleanup
              postCommitStateChanged = true
            }
            if (postCommitStateChanged && isSameLease(deleteLease)) {
              await rt.save(deleteLease === undefined ? undefined : { lease: deleteLease })
                .catch(error => rt.warn('ds-bot: saving post-delete cleanup for %s failed: %s', bot.name, error))
            }
            for (const entry of [...botAfterDeleteHooks]) {
              try {
                await entry.hook(id, bot)
              } catch (error) {
                rt.warn('ds-bot: post-delete hook for %s failed: %s', bot.name, error)
                cleanupWarnings.push(error?.message ?? String(error))
              }
            }
          }
        }
        if (failed !== undefined) throw failed
        return cleanupWarnings.length > 0 ? { warnings: cleanupWarnings } : undefined
      } finally {
        for (const release of releaseRetains) release?.()
      }
    } catch (error) {
      if (!committedToDeleted) {
        if (offloadedAvatarFile !== undefined) {
          await removeDeletedAvatarIfUnreferenced(offloadedAvatarFile)
        }
        if (archivePath !== undefined && typeof rt.rollbackBotMemoryArchive === 'function') {
          const rolledBack = await rt.rollbackBotMemoryArchive(id, archivePath)
            .catch((rbError) => {
              rt.warn('ds-bot: rollback of archived memory for %s failed: %s', bot.name, rbError)
              return false
            })
          if (rolledBack) {
            deletingArchivePaths.delete(id)
          } else {
            rt.warn('ds-bot: rollback of archived memory for %s was skipped or failed; archived memory remains at %s until reconciliation', bot.name, archivePath)
          }
        } else {
          deletingArchivePaths.delete(id)
        }
        // If any pre-commit delete hooks ran before an abort, invoke restore hooks so
        // in-process delete tombstones (chat-tails, side chats, btw cards) are cleared.
        if (deleteHooksRan && isSameLease(deleteLease) && Object.hasOwn(state.bots, id)) {
          for (const hookEntry of botRestoreHooks.slice()) {
            await Promise.resolve(hookEntry.hook(id, state.bots[id]))
              .catch(rbErr => rt.warn('ds-bot: restore hook rollback for %s failed: %s', bot.name, rbErr))
          }
        }
      }
      throw error
    } finally {
      deleting.delete(id)
      if (committedToDeleted) deletingArchivePaths.delete(id)
    }
  }

  // A deletion whose save fails with a non-lock I/O error stays in memory so the next
  // save writes it, and its Sessions are stopped anyway so armed scheduled tasks cannot
  // keep firing with nothing in the team to show or delete them. Only a host that lost
  // the team lock (or became read-only) throws and rolls back, since the other host's
  // copy still owns the Bot.
  async function saveForDelete(lease) {
    try {
      await rt.save({ required: true, ...(lease === undefined ? {} : { lease }) })
      return undefined
    } catch (error) {
      if (error?.code === 'ELOCKLOST' || rt.readOnly() !== undefined) throw error
      return error
    }
  }

  const DEFAULT_RECYCLE_BIN_DAYS = 30
  const DAY_MS = 24 * 60 * 60 * 1000
  const MAX_INLINE_DELETED_AVATAR = 4096
  const DELETED_AVATAR_FILE_RE = /^[0-9a-f]{32}(?:-[0-9a-f]{16})?\.txt$/
  const DELETED_SESSION_STATE_KEYS = ['questions', 'views', 'resolvedViews', 'closedCards', 'closedCardSeqs', 'exchangeTurns']

  function captureDeletedSessionState(sessionIds) {
    const captured = {}
    let hasAny = false
    for (const key of DELETED_SESSION_STATE_KEYS) {
      const table = state[key]
      if (table === undefined || table === null || typeof table !== 'object') continue
      const picked = {}
      let count = 0
      for (const sid of sessionIds) {
        if (typeof sid !== 'string' || sid === '' || !Object.hasOwn(table, sid) || table[sid] === undefined) continue
        picked[sid] = structuredClone(table[sid])
        count += 1
      }
      if (count > 0) {
        captured[key] = picked
        hasAny = true
      }
    }
    return hasAny ? captured : undefined
  }

  const FORBIDDEN_BOT_IDS = new Set(['__proto__', 'constructor', 'prototype'])

  function collectActiveOwnedSessionIds(excludeBotId) {
    const owned = new Set()
    const addId = (sid) => {
      if (typeof sid === 'string' && sid.trim() !== '') owned.add(sid)
    }
    const addSegments = (segments) => {
      if (!Array.isArray(segments)) return
      for (const seg of segments) addId(seg?.sessionId)
    }
    for (const [botId, bot] of Object.entries(state.bots ?? {})) {
      if (botId === excludeBotId || !bot || typeof bot !== 'object') continue
      addId(botId)
      addId(bot.id)
      addId(bot.sessionId)
      addSegments(bot.segments)
      for (const task of Array.isArray(bot.tasks) ? bot.tasks : []) {
        addId(task?.sessionId)
        addSegments(task?.inheritedSegments)
        addSegments(task?.segments)
      }
    }
    for (const room of Object.values(state.rooms ?? {})) {
      if (!room || typeof room !== 'object') continue
      addId(room.id)
      addId(room.sessionId)
      addSegments(room.parts)
      for (const sid of Object.values(room.sessions ?? {})) addId(sid)
      for (const segments of Object.values(room.segments ?? {})) addSegments(segments)
    }
    return owned
  }

  function collectBotOwnSessionIds(entry, bot) {
    const allowed = new Set()
    const addId = (sid) => {
      if (typeof sid === 'string' && sid.trim() !== '' && !FORBIDDEN_BOT_IDS.has(sid)) allowed.add(sid)
    }
    const addSegments = (segments) => {
      if (!Array.isArray(segments)) return
      for (const seg of segments) addId(seg?.sessionId)
    }
    addId(bot?.id)
    addId(bot?.sessionId)
    addSegments(bot?.segments)
    for (const task of Array.isArray(bot?.tasks) ? bot.tasks : []) {
      addId(task?.sessionId)
      addSegments(task?.inheritedSegments)
      addSegments(task?.segments)
    }
    if (Array.isArray(entry?.sessionIds)) {
      for (const sid of entry.sessionIds) addId(sid)
    }
    return allowed
  }

  function isValidSessionStateValue(key, value) {
    const isPlainObj = v => v !== null && typeof v === 'object' && !Array.isArray(v)
    const isNonEmptyStr = v => typeof v === 'string' && v.trim() !== ''
    if (key === 'exchangeTurns') {
      return Array.isArray(value) && value.every(n => Number.isFinite(n))
    }
    if (!isPlainObj(value)) return false
    if (key === 'questions') {
      if (!isNonEmptyStr(value.id) && !isNonEmptyStr(value.callId)) return false
      if (value.question !== undefined && typeof value.question !== 'string') return false
      if (value.prompt !== undefined && typeof value.prompt !== 'string') return false
      if (value.options !== undefined) {
        if (!Array.isArray(value.options)) return false
        if (!value.options.every(opt => typeof opt === 'string' || (isPlainObj(opt) && typeof opt.label === 'string'))) return false
      }
      return true
    }
    if (key === 'views') {
      if (!isNonEmptyStr(value.id) && !isNonEmptyStr(value.callId)) return false
      if (value.title !== undefined && typeof value.title !== 'string') return false
      if (value.view !== undefined && !isPlainObj(value.view)) return false
      return true
    }
    if (key === 'resolvedViews') {
      const entries = Object.entries(value)
      return entries.length > 0 && entries.every(([k, v]) => isNonEmptyStr(k) && !FORBIDDEN_BOT_IDS.has(k) && isPlainObj(v))
    }
    if (key === 'closedCards' || key === 'closedCardSeqs') {
      const entries = Object.entries(value)
      return entries.length > 0 && entries.every(([k, v]) => isNonEmptyStr(k) && !FORBIDDEN_BOT_IDS.has(k) && (isNonEmptyStr(v) || isPlainObj(v)))
    }
    return false
  }

  function applyRestoredSessionState(sessionState, allowedSessionIds, ownedByOthers) {
    const rollback = []
    if (sessionState === undefined || sessionState === null || typeof sessionState !== 'object' || Array.isArray(sessionState)) return rollback
    for (const key of DELETED_SESSION_STATE_KEYS) {
      const entries = sessionState[key]
      if (entries === undefined || entries === null || typeof entries !== 'object' || Array.isArray(entries)) continue
      if (state[key] === undefined || state[key] === null || typeof state[key] !== 'object' || Array.isArray(state[key])) state[key] = {}
      const table = state[key]
      for (const [sid, value] of Object.entries(entries)) {
        if (typeof sid !== 'string' || sid.trim() === '' || FORBIDDEN_BOT_IDS.has(sid)) continue
        if (allowedSessionIds !== undefined && !allowedSessionIds.has(sid)) continue
        if (ownedByOthers !== undefined && ownedByOthers.has(sid)) continue
        if (!isValidSessionStateValue(key, value)) continue
        const hadPrev = Object.hasOwn(table, sid)
        rollback.push({ key, sid, hadPrev, prev: hadPrev ? table[sid] : undefined })
        Object.defineProperty(table, sid, { value: structuredClone(value), writable: true, enumerable: true, configurable: true })
      }
    }
    return rollback
  }

  function revertRestoredSessionState(rollback) {
    for (let i = rollback.length - 1; i >= 0; i -= 1) {
      const { key, sid, hadPrev, prev } = rollback[i]
      const table = state[key]
      if (table === undefined || table === null || typeof table !== 'object') continue
      if (hadPrev) Object.defineProperty(table, sid, { value: prev, writable: true, enumerable: true, configurable: true })
      else delete table[sid]
    }
  }

  const deletedAvatarsDir = () => (typeof rt.home === 'string' && rt.home !== '' ? join(rt.home, 'deleted-avatars') : undefined)
  const deletedAvatarFileName = id => `${createHash('sha256').update(String(id)).digest('hex').slice(0, 32)}-${randomUUID().replace(/-/g, '').slice(0, 16)}.txt`

  // Keep large base64 avatar data URLs out of `state.json` while a Bot sits in the recycle bin.
  async function offloadDeletedAvatar(botId, avatar) {
    if (avatar === undefined || avatar === null || typeof avatar !== 'object') {
      return { avatar: undefined, avatarImageFile: undefined }
    }
    const copy = structuredClone(avatar)
    if (typeof copy.image !== 'string' || copy.image === '' || copy.image.length <= MAX_INLINE_DELETED_AVATAR) {
      return { avatar: copy, avatarImageFile: undefined }
    }
    const dir = deletedAvatarsDir()
    if (dir === undefined) {
      return { avatar: copy, avatarImageFile: undefined }
    }
    const image = copy.image
    const fileName = deletedAvatarFileName(botId)
    try {
      await mkdir(dir, { recursive: true })
      const target = join(dir, fileName)
      const temp = `${target}.${process.pid}.${randomUUID()}.tmp`
      await writeFile(temp, image, 'utf8')
      await replaceFile(temp, target)
      delete copy.image
      return { avatar: Object.keys(copy).length > 0 ? copy : undefined, avatarImageFile: fileName }
    } catch (error) {
      rt.warn('ds-bot: could not offload deleted avatar for %s: %s', botId, error)
      return { avatar: copy, avatarImageFile: undefined }
    }
  }

  async function loadDeletedAvatarImage(fileName) {
    if (typeof fileName !== 'string' || fileName === '') return undefined
    const dir = deletedAvatarsDir()
    if (dir === undefined) return undefined
    const safe = basename(fileName)
    if (safe !== fileName || !DELETED_AVATAR_FILE_RE.test(safe)) return undefined
    return readFile(join(dir, safe), 'utf8').catch(() => undefined)
  }

  async function removeDeletedAvatarImage(fileName) {
    if (typeof fileName !== 'string' || fileName === '') return
    const dir = deletedAvatarsDir()
    if (dir === undefined) return
    const safe = basename(fileName)
    if (safe !== fileName || !DELETED_AVATAR_FILE_RE.test(safe)) return
    await rm(join(dir, safe), { force: true }).catch(() => {})
  }

  function isDeletedAvatarReferenced(fileName, excludePendingRecord) {
    if (typeof fileName !== 'string' || fileName === '') return false
    if ((state.deletedBots ?? []).some(item => item?.avatarImageFile === fileName)) return true
    if ((state.pendingPurges ?? []).some(item =>
      (excludePendingRecord === undefined || !samePendingPurge(item, excludePendingRecord))
      && item?.avatarImageFile === fileName,
    )) return true
    return false
  }

  async function removeDeletedAvatarIfUnreferenced(fileName, excludePendingRecord) {
    if (typeof fileName !== 'string' || fileName === '') return
    if (isDeletedAvatarReferenced(fileName, excludePendingRecord)) return
    await removeDeletedAvatarImage(fileName)
  }

  const retentionDays = () => {
    const raw = state.prefs?.deletedBotRetentionDays
    return Number.isInteger(raw) && raw >= 1 && raw <= 365 ? raw : DEFAULT_RECYCLE_BIN_DAYS
  }

  function assertWritable() {
    if (rt.readOnly?.() !== undefined) throw new Error('This window is read-only')
  }

  const leaseAware = () => typeof rt.teamWriteLease === 'function' && typeof rt.assertTeamWriteLease === 'function'
  const captureWriteLease = (context) => {
    assertWritable()
    if (!leaseAware()) return undefined
    const lease = rt.teamWriteLease()
    rt.assertTeamWriteLease(lease, context)
    return lease
  }
  const assertWriteLease = (lease, context) => {
    assertWritable()
    if (leaseAware()) rt.assertTeamWriteLease(lease, context)
  }
  const isSameLease = (lease) => {
    if (!leaseAware()) return rt.readOnly?.() === undefined
    try {
      rt.assertTeamWriteLease(lease)
      return true
    } catch {
      return false
    }
  }

  // Purging a deleted private Bot removes its archived memory directory, NOT its workDir
  // or session protection in `state.privateArchives` (which stays closed until explicit
  // `private-release`). Only clear the purged `archivePath` pointer without mutating in place,
  // returning cleared paths so rollback restores only those entries without clobbering concurrent edits.
  function clearPurgedPrivateArchivePaths(purgedEntries) {
    const cleared = new Map()
    if (!Array.isArray(state.privateArchives) || purgedEntries.size === 0) return cleared
    state.privateArchives = state.privateArchives.map((item) => {
      const purged = purgedEntries.get(item.id)
      if (purged === undefined || item.archivePath === undefined) return item
      if (purged.archivePath !== undefined && item.archivePath !== purged.archivePath) return item
      if ((state.deletedBots ?? []).some(entry => entry.id === item.id && entry.archivePath === item.archivePath)) return item
      cleared.set(item.id, item)
      const { archivePath: _purged, ...rest } = item
      return rest
    })
    return cleared
  }

  const deletedGenOf = entry => (Number.isFinite(entry?.deletedAt) ? entry.deletedAt : undefined)

  const sameDeletedEntry = (a, b) => a !== undefined && b !== undefined
    && a.id === b.id
    && deletedGenOf(a) === deletedGenOf(b)
    && a.archivePath === b.archivePath

  /** @type {Map<string, Promise<unknown>>} */
  const purgingOps = new Map()
  /** @type {Map<string, Promise<unknown>>} */
  const pendingCleanupOps = new Map()

  async function restoreBot(id, { deletedAt } = {}) {
    assertWritable()
    const targetId = String(id ?? '')
    if (targetId === '' || FORBIDDEN_BOT_IDS.has(targetId)) throw new Error('Deleted Bot not found')
    const expectedDeletedAt = deletedAt === undefined ? undefined : (Number.isFinite(deletedAt) ? deletedAt : NaN)
    if (expectedDeletedAt !== undefined && Number.isNaN(expectedDeletedAt)) throw new Error('Deleted Bot changed; refresh Recently deleted and try again')
    if (deleting.has(targetId)) throw new Error('Bot is currently being deleted; try again in a moment')
    if (restoring.has(targetId)) throw new Error('Bot is already being restored')
    if (purging.has(targetId)) throw new Error('Bot is currently being permanently deleted')
    const entry = (state.deletedBots ?? []).find(item => item.id === targetId)
    if (entry === undefined) throw new Error('Deleted Bot not found')
    if (expectedDeletedAt !== undefined && entry.deletedAt !== expectedDeletedAt) {
      throw new Error('Deleted Bot changed; refresh Recently deleted and try again')
    }
    if (rt.botOf(targetId) !== undefined) throw new Error('Bot already exists')
    restoring.add(targetId)
    try {
      while (pendingCleanupOps.has(targetId)) {
        await pendingCleanupOps.get(targetId).catch(() => {})
      }
      assertWritable()
      if (deleting.has(targetId)) throw new Error('Bot is currently being deleted; try again in a moment')
      if (purging.has(targetId)) throw new Error('Bot is currently being permanently deleted')
      const lease = captureWriteLease('roster/restore-bot')
      const stillThere = (state.deletedBots ?? []).find(item => item.id === targetId)
      if (stillThere === undefined) throw new Error('Deleted Bot not found')
      if (expectedDeletedAt !== undefined && stillThere.deletedAt !== expectedDeletedAt) {
        throw new Error('Deleted Bot changed; refresh Recently deleted and try again')
      }
      if (rt.botOf(targetId) !== undefined) throw new Error('Bot already exists')
      const baseName = typeof stillThere.name === 'string' && stillThere.name.trim() !== '' ? stillThere.name : 'Bot'
      const restoredName = !botNameTaken(baseName) ? baseName : freshName(baseName)
      return await holdName('bot', restoredName, async () => {
        const sectionExists = stillThere.sectionId !== undefined && (state.sections ?? []).some(sec => sec.id === stillThere.sectionId)
        const {
          deletedAt: _deletedAt,
          archivePath: _archivePath,
          sessionIds: _sessionIds,
          sessionState: restoredSessionState,
          pendingCleanup: restoredPendingCleanup,
          avatarImageFile,
          kickoff: _kickoff,
          sessionMissing: _sessionMissing,
          failures: _failures,
          ...restoredFields
        } = structuredClone(stillThere)
        // Group memberships were stripped on delete, so any room-scoped `blocked` state is orphaned.
        if (restoredFields.blocked?.roomId !== undefined) delete restoredFields.blocked
        if ('codeMode' in restoredFields) delete restoredFields.codeMode
        if (restoredFields.model !== undefined && (typeof restoredFields.model !== 'string' || restoredFields.model.trim() === '')) {
          delete restoredFields.model
        }
        if (restoredFields.appliedModel !== undefined && (typeof restoredFields.appliedModel !== 'string' || restoredFields.appliedModel.trim() === '')) {
          delete restoredFields.appliedModel
        }
        if (restoredFields.agentPreset !== undefined && (typeof restoredFields.agentPreset !== 'string' || restoredFields.agentPreset.trim() === '')) {
          delete restoredFields.agentPreset
        }
        if (restoredFields.agentPresetDefault !== undefined && (restoredFields.agentPresetDefault !== true || typeof restoredFields.agentPreset === 'string')) {
          delete restoredFields.agentPresetDefault
        }
        if (restoredFields.agentPresetDefaultPending !== undefined && (restoredFields.agentPresetDefault !== true
          || !Array.isArray(restoredFields.agentPresetDefaultPending)
          || restoredFields.agentPresetDefaultPending.some(item => typeof item !== 'string' || item === ''))) {
          delete restoredFields.agentPresetDefaultPending
        }
        if (restoredFields.segments !== undefined) {
          if (!Array.isArray(restoredFields.segments)) delete restoredFields.segments
          else {
            restoredFields.segments = restoredFields.segments.filter(
              seg => seg !== null && typeof seg === 'object' && !Array.isArray(seg) && typeof seg.sessionId === 'string' && seg.sessionId.trim() !== '' && !FORBIDDEN_BOT_IDS.has(seg.sessionId),
            )
          }
        }
        if (restoredFields.mentionNames !== undefined) {
          if (!Array.isArray(restoredFields.mentionNames)) delete restoredFields.mentionNames
          else {
            restoredFields.mentionNames = restoredFields.mentionNames.filter(
              item => item !== null && typeof item === 'object' && !Array.isArray(item) && typeof item.name === 'string' && item.name.trim() !== '' && (item.until === undefined || Number.isFinite(item.until)),
            )
          }
        }
        if (restoredFields.tasks !== undefined && !Array.isArray(restoredFields.tasks)) {
          delete restoredFields.tasks
        }
        // Background tasks were stopped and their sessions archived on delete; filter out
        // corrupted non-object entries, sanitize nested segment arrays, and normalize
        // non-terminal task records to `stopped`.
        if (Array.isArray(restoredFields.tasks)) {
          const TERMINAL_TASK_STATUSES = new Set(['done', 'completed', 'cancelled', 'failed', 'interrupted', 'stopped'])
          const stoppedAt = Number.isFinite(stillThere.deletedAt) ? stillThere.deletedAt : Date.now()
          const isValidSeg = seg => seg !== null && typeof seg === 'object' && !Array.isArray(seg) && typeof seg.sessionId === 'string' && seg.sessionId.trim() !== '' && !FORBIDDEN_BOT_IDS.has(seg.sessionId)
          restoredFields.tasks = restoredFields.tasks
            .filter(task => task !== null && typeof task === 'object' && !Array.isArray(task))
            .map((task) => {
              const cleaned = TERMINAL_TASK_STATUSES.has(task.status)
                ? { ...task }
                : { ...task, status: 'stopped', endedAt: task.endedAt ?? stoppedAt }
              if (cleaned.sessionId !== undefined && (typeof cleaned.sessionId !== 'string' || cleaned.sessionId.trim() === '' || FORBIDDEN_BOT_IDS.has(cleaned.sessionId))) {
                delete cleaned.sessionId
              }
              if (cleaned.segments !== undefined) {
                if (!Array.isArray(cleaned.segments)) delete cleaned.segments
                else cleaned.segments = cleaned.segments.filter(isValidSeg)
              }
              if (cleaned.inheritedSegments !== undefined) {
                if (!Array.isArray(cleaned.inheritedSegments)) delete cleaned.inheritedSegments
                else cleaned.inheritedSegments = cleaned.inheritedSegments.filter(isValidSeg)
              }
              return cleaned
            })
        }
        const restoredAvatarImage = await loadDeletedAvatarImage(avatarImageFile)
        assertWriteLease(lease, 'roster/restore-bot')
        if (restoredAvatarImage !== undefined) {
          restoredFields.avatar = { ...restoredFields.avatar, image: restoredAvatarImage }
        }
        const filterCapabilities = () => {
          const capabilityLibrary = mergeCapabilityLibrary(state.capabilities?.items)
          const hasCapability = name => typeof name === 'string' && Object.hasOwn(capabilityLibrary, name)
          const isValidCapName = name => typeof name === 'string' && name.trim() !== ''
          return {
            capabilities: rawCapabilities.filter(hasCapability),
            packs: rawPacks.filter(hasCapability),
            dropped: [...new Set([
              ...rawCapabilities.filter(name => isValidCapName(name) && !hasCapability(name)),
              ...rawPacks.filter(name => isValidCapName(name) && !hasCapability(name)),
            ])],
          }
        }
        const rawCapabilities = Array.isArray(restoredFields.capabilities) ? restoredFields.capabilities : []
        const rawPacks = Array.isArray(restoredFields.packs) ? restoredFields.packs : []
        const initialCaps = filterCapabilities()
        let droppedCapabilities = initialCaps.dropped
        const bot = {
          ...restoredFields,
          id: stillThere.id,
          name: restoredName,
          role: typeof stillThere.role === 'string' ? stillThere.role : '',
          instructions: typeof stillThere.instructions === 'string' ? stillThere.instructions : '',
          createdAt: Number.isFinite(stillThere.createdAt) ? stillThere.createdAt : Date.now(),
          createdBy: stillThere.createdBy ?? null,
          capabilities: initialCaps.capabilities,
          packs: initialCaps.packs,
        }
        if (restoredName !== stillThere.name && typeof stillThere.name === 'string' && stillThere.name.trim() !== '') {
          const renamedUntil = Number.isFinite(stillThere.deletedAt) ? stillThere.deletedAt : Date.now()
          bot.mentionNames = [...(bot.mentionNames ?? []), { name: stillThere.name, until: renamedUntil }]
        }
        if (stillThere.sectionId !== undefined && !sectionExists) {
          delete bot.sectionId
          // Drop section-local pinOrder along with an orphan sectionId so it does not leak into ungrouped.
          delete bot.pinOrder
        } else if (!sectionExists) {
          delete bot.sectionId
        }
        if (stillThere.private === true) bot.private = true
        else delete bot.private
        if (typeof stillThere.sessionId === 'string' && stillThere.sessionId.trim() !== '' && stillThere.sessionId !== stillThere.id && !FORBIDDEN_BOT_IDS.has(stillThere.sessionId)) {
          bot.sessionId = stillThere.sessionId
        } else {
          delete bot.sessionId
        }
        // Enforce folder-overlap privacy invariants before touching archived memory, and
        // re-verify synchronously with `defer: true` immediately before writing `state.bots`
        // so no concurrent create/update can introduce an overlap across the restore await.
        const privacySpec = {
          flag: bot.private === true,
          moving: true,
          workDir: bot.workDir,
          extraDirs: bot.extraDirs,
        }
        if (typeof rt.checkPrivacyChange === 'function') {
          await rt.checkPrivacyChange(bot, privacySpec)
        }
        assertWriteLease(lease, 'roster/restore-bot')
        if (purging.has(targetId)) throw new Error('Bot is currently being permanently deleted')
        let memoryRestored = false
        if (stillThere.archivePath !== undefined && typeof rt.restoreBotMemory === 'function') {
          let restoredMemory = false
          try {
            restoredMemory = await rt.restoreBotMemory(targetId, stillThere.archivePath)
          } catch (memoryError) {
            if (memoryError?.code === 'bot/memory-conflict') {
              throw new Error(`Could not restore archived memory for ${stillThere.name || targetId}: an active memory folder already exists. The Bot remains in Recently deleted.`)
            }
            throw memoryError
          }
          if (!restoredMemory) {
            throw new Error(`Could not restore archived memory for ${stillThere.name || targetId}. The Bot remains in Recently deleted.`)
          }
          memoryRestored = true
        }
        try {
          // If deleteBot crashed before finishing post-commit cleanup, flush all async
          // pending cleanup (coordWorks, retired workers, secrets, room reports/names,
          // and pending archiveSessions) BEFORE the final deferred privacy check so no
          // `await` ever sits between `verifyPrivacy()` and committing `state.bots[targetId]`.
          if (!isPendingCleanupEmpty(restoredPendingCleanup)) {
            const pendingCopy = structuredClone(restoredPendingCleanup)
            let pendingChanged = false
            const extraSessionIds = []
            if (pendingCopy.coordWorks === true) {
              assertWriteLease(lease, 'roster/restore-bot')
              const stopRes = await stopCoordWorks({
                botId: targetId,
                reason: `${stillThere.name || restoredName} was deleted from the team before it could finish.`,
                by: 'roster:restoreBot:pendingCleanup',
                deletingBotId: targetId,
                deletingBotName: stillThere.name || restoredName,
              }).catch(error => ({ error }))
              if (stopRes?.error !== undefined) {
                rt.warn('ds-bot: flushing pending coord work cleanup before restoring %s failed: %s', restoredName, stopRes.error)
              }
              assertWriteLease(lease, 'roster/restore-bot')
              let retireFailed = false
              const extraWorkers = await Promise.resolve(rt.retireWorkers?.(targetId))
                .catch((err) => {
                  retireFailed = true
                  rt.warn('ds-bot: flushing pending worker retirement before restoring %s failed: %s', restoredName, err)
                  return []
                }) ?? []
              const validExtra = extraWorkers.filter(sid => typeof sid === 'string' && sid !== '')
              if (validExtra.length > 0) {
                const sids = new Set(Array.isArray(pendingCopy.archiveSessions) ? pendingCopy.archiveSessions : [])
                for (const sid of validExtra) sids.add(sid)
                pendingCopy.archiveSessions = [...sids]
                extraSessionIds.push(...validExtra)
                pendingChanged = true
              }
              if (stopRes?.error === undefined && !retireFailed) {
                delete pendingCopy.coordWorks
                pendingChanged = true
              }
            }
            if (pendingCopy.secrets === true) {
              assertWriteLease(lease, 'roster/restore-bot')
              try {
                await rt.forgetBotSecrets(targetId)
                delete pendingCopy.secrets
                pendingChanged = true
              } catch (err) {
                rt.warn('ds-bot: flushing pending secret cleanup before restoring %s failed: %s', restoredName, err)
              }
            }
            if (Array.isArray(pendingCopy.rooms) && pendingCopy.rooms.length > 0) {
              const remainingRooms = []
              for (const item of pendingCopy.rooms) {
                assertWriteLease(lease, 'roster/restore-bot')
                const room = rt.roomOf?.(item.roomId)
                if (room === undefined) {
                  pendingChanged = true
                  continue
                }
                if (item.wasAdmin === true) rt.goalAdminCleared?.(room, 'the admin was deleted')
                rt.goalMemberRemoved?.(room, targetId)
                rt.cancelMemberTasks?.(room, targetId, 'Bot was deleted')
                let roomFailed = false
                await rt.forgetBotRoomReports?.(targetId, [room])
                  .catch((err) => {
                    roomFailed = true
                    rt.warn('ds-bot: flushing pending room-report cleanup before restoring %s failed: %s', restoredName, err)
                  })
                assertWriteLease(lease, 'roster/restore-bot')
                try {
                  await followMemberNames([room])
                } catch (err) {
                  roomFailed = true
                  rt.warn('ds-bot: flushing pending group-name update before restoring %s failed: %s', restoredName, err)
                }
                if (roomFailed) remainingRooms.push(item)
                else pendingChanged = true
              }
              if (remainingRooms.length === 0) delete pendingCopy.rooms
              else pendingCopy.rooms = remainingRooms
            }
            if (Array.isArray(pendingCopy.archiveSessions) && pendingCopy.archiveSessions.length > 0) {
              const isPrivate = bot.private === true
              if (typeof ctx.workspaceRegistry?.archiveSession === 'function') {
                const canUnarchivePrimary = typeof ctx.workspaceRegistry?.unarchiveSession === 'function'
                const restoredPrimarySid = bot.sessionId ?? targetId
                const remainingSessions = []
                for (const sid of pendingCopy.archiveSessions) {
                  assertWriteLease(lease, 'roster/restore-bot')
                  if (typeof sid !== 'string' || sid === '' || collectActiveOwnedSessionIds(targetId).has(sid)) {
                    pendingChanged = true
                    continue
                  }
                  if (clearPendingArchiveSessionState(sid, isPrivate)) {
                    pendingChanged = true
                  }
                  if (sid === restoredPrimarySid && !canUnarchivePrimary) {
                    pendingChanged = true
                    continue
                  }
                  let archived = true
                  await ctx.workspaceRegistry.archiveSession(sid, { stopActivity: true })
                    .catch((err) => {
                      archived = false
                      rt.warn('ds-bot: flushing pending session archive %s before restoring %s failed: %s', sid, restoredName, err)
                    })
                  if (archived) {
                    pendingChanged = true
                    if (isSameLease(lease) && !collectActiveOwnedSessionIds(targetId).has(sid)) {
                      try {
                        rt.releaseSession?.(sid, { reason: 'bot-deleted' })
                      } catch (err) {
                        rt.warn('ds-bot: releasing pending session %s before restoring %s failed: %s', sid, restoredName, err)
                      }
                    }
                  } else {
                    remainingSessions.push(sid)
                  }
                }
                if (remainingSessions.length === 0) delete pendingCopy.archiveSessions
                else pendingCopy.archiveSessions = remainingSessions
              } else {
                for (const sid of pendingCopy.archiveSessions) {
                  assertWriteLease(lease, 'roster/restore-bot')
                  if (typeof sid !== 'string' || sid === '' || collectActiveOwnedSessionIds(targetId).has(sid)) {
                    continue
                  }
                  clearPendingArchiveSessionState(sid, isPrivate)
                }
                delete pendingCopy.archiveSessions
                pendingChanged = true
              }
            }
            if (!isPendingCleanupEmpty(pendingCopy)) {
              if (isSameLease(lease)) {
                const liveDeleted = (state.deletedBots ?? []).find(item => sameDeletedEntry(item, stillThere))
                if (liveDeleted !== undefined) {
                  if (extraSessionIds.length > 0) {
                    const merged = new Set(liveDeleted.sessionIds ?? [])
                    for (const sid of extraSessionIds) merged.add(sid)
                    liveDeleted.sessionIds = [...merged]
                  }
                  if (pendingChanged || extraSessionIds.length > 0) {
                    liveDeleted.pendingCleanup = pendingCopy
                    await rt.save(lease === undefined ? undefined : { lease })
                      .catch(err => rt.warn('ds-bot: could not persist remaining pendingCleanup for %s: %s', restoredName, err))
                  }
                }
              }
              throw new Error(`Could not finish pending delete cleanup for ${stillThere.name || targetId}. Try again.`)
            }
          }
          // Final privacy verification must be the last `await` before committing
          // `state.bots[targetId]` synchronously below.
          if (typeof rt.checkPrivacyChange === 'function') {
            const verifyPrivacy = await rt.checkPrivacyChange(bot, { ...privacySpec, defer: true })
            verifyPrivacy?.()
          }
          assertWriteLease(lease, 'roster/restore-bot')
          if (purging.has(targetId)) throw new Error('Bot is currently being permanently deleted')
          if (Object.hasOwn(state.bots, targetId)) throw new Error('Bot already exists')
          if (!(state.deletedBots ?? []).some(item => sameDeletedEntry(item, stillThere))) {
            throw new Error('Deleted Bot not found')
          }
        } catch (preCommitError) {
          if (memoryRestored && typeof rt.rollbackBotMemoryRestore === 'function') {
            await rt.rollbackBotMemoryRestore(targetId, stillThere.archivePath).catch(() => false)
          }
          throw preCommitError
        }
        // Re-verify section existence and capability library synchronously right before
        // committing to `state.bots` so concurrent section/capability deletions during
        // restore awaits cannot leave dangling references.
        if (bot.sectionId !== undefined && !(state.sections ?? []).some(sec => sec.id === bot.sectionId)) {
          delete bot.sectionId
          delete bot.pinOrder
        }
        const finalCaps = filterCapabilities()
        bot.capabilities = finalCaps.capabilities
        bot.packs = finalCaps.packs
        droppedCapabilities = finalCaps.dropped
        // Prevent a corrupted or stale recycle-bin entry from hijacking a session ID
        // currently owned by another active Bot or group room.
        const ownedByOthers = collectActiveOwnedSessionIds(targetId)
        let sessionConflict = false
        if (bot.sessionId !== undefined && ownedByOthers.has(bot.sessionId)) {
          delete bot.sessionId
          sessionConflict = true
        }
        if (Array.isArray(bot.segments)) {
          bot.segments = bot.segments.filter(seg => !ownedByOthers.has(seg.sessionId) && seg.sessionId !== bot.sessionId)
        }
        if (Array.isArray(bot.tasks)) {
          for (const task of bot.tasks) {
            if (task.sessionId !== undefined && ownedByOthers.has(task.sessionId)) {
              delete task.sessionId
            }
            if (Array.isArray(task.segments)) {
              task.segments = task.segments.filter(seg => !ownedByOthers.has(seg.sessionId))
            }
            if (Array.isArray(task.inheritedSegments)) {
              task.inheritedSegments = task.inheritedSegments.filter(seg => !ownedByOthers.has(seg.sessionId))
            }
          }
        }
        if (ownedByOthers.has(bot.sessionId ?? targetId)) {
          sessionConflict = true
          let replacement = `${targetId}-restored-${randomUUID().slice(0, 8)}`
          while (ownedByOthers.has(replacement)) {
            replacement = `${targetId}-restored-${randomUUID().slice(0, 8)}`
          }
          bot.sessionId = replacement
        }
        const primarySessionId = bot.sessionId ?? targetId
        if (sessionConflict) {
          bot.sessionMissing = primarySessionId
        }
        const allowedSessionIds = collectBotOwnSessionIds(stillThere, bot)
        const removedPrivateArchive = (state.privateArchives ?? []).find(item => item.id === targetId)
        Object.defineProperty(state.bots, targetId, { value: bot, writable: true, enumerable: true, configurable: true })
        if (!Object.hasOwn(state.bots, targetId)) throw new Error('Could not restore Bot record')
        const sessionStateRollback = applyRestoredSessionState(restoredSessionState, allowedSessionIds, ownedByOthers)
        state.deletedBots = (state.deletedBots ?? []).filter(item => item !== stillThere && item.id !== targetId)
        state.privateArchives = (state.privateArchives ?? []).filter(item => item.id !== targetId)
        try {
          await rt.save({ required: true, ...(lease === undefined ? {} : { lease }) })
        } catch (saveError) {
          // Only revert in-memory state if this host is still on the same write-lease
          // generation; if `adopt` replaced `state`, never clobber the adopted state.
          if (isSameLease(lease) && Object.hasOwn(state.bots, targetId) && state.bots[targetId] === bot) {
            delete state.bots[targetId]
            revertRestoredSessionState(sessionStateRollback)
            if (!(state.deletedBots ?? []).some(item => item.id === targetId)) {
              state.deletedBots = [...(state.deletedBots ?? []), stillThere]
            }
            if (removedPrivateArchive !== undefined && !(state.privateArchives ?? []).some(item => item.id === targetId)) {
              state.privateArchives = [...(state.privateArchives ?? []), removedPrivateArchive]
            }
          }
          if (memoryRestored && typeof rt.rollbackBotMemoryRestore === 'function') {
            const rolledBack = await rt.rollbackBotMemoryRestore(targetId, stillThere.archivePath)
              .catch((rbError) => {
                rt.warn('ds-bot: rollback of restored memory for %s failed: %s', restoredName, rbError)
                return false
              })
            if (!rolledBack) {
              rt.warn('ds-bot: rollback of restored memory for %s was skipped or failed; reconciliation will handle it on reload', restoredName)
            }
          }
          throw saveError
        }
        if (avatarImageFile !== undefined && restoredAvatarImage !== undefined) {
          await removeDeletedAvatarIfUnreferenced(avatarImageFile)
        }
        // Only unarchive the Bot's current chat session (when it does not conflict with
        // another live owner); earlier segments and retired task sessions stay archived.
        let sessionWarning = sessionConflict
        if (!sessionConflict && typeof ctx.workspaceRegistry?.unarchiveSession === 'function') {
          try {
            await ctx.workspaceRegistry.unarchiveSession(primarySessionId)
          } catch (error) {
            sessionWarning = true
            if (isSameLease(lease) && Object.hasOwn(state.bots, targetId) && state.bots[targetId] === bot) {
              bot.sessionMissing = primarySessionId
              await rt.save(lease === undefined ? undefined : { lease })
                .catch(saveErr => rt.warn('ds-bot: could not persist sessionMissing for restored Bot %s: %s', restoredName, saveErr))
            }
            rt.warn('ds-bot: session %s for restored Bot %s could not be unarchived: %s', primarySessionId, restoredName, error)
          }
        }
        // Only rename an already-live session so restoring never wakes a cold or local CLI agent.
        if (!sessionConflict && restoredName !== stillThere.name && typeof ctx.sessionTitle?.rename === 'function') {
          try {
            const liveSession = ctx.sessions?.get?.(primarySessionId) ?? rt.liveAgent?.(primarySessionId)?.session
            if (liveSession !== undefined) await ctx.sessionTitle.rename(liveSession, restoredName)
          } catch (error) {
            rt.warn('ds-bot: title for restored Bot %s not updated: %s', restoredName, error)
          }
        }
        // Clear in-process delete tombstones (chat-tails, side chats, btw cards) so a Bot
        // restored in the same host process immediately recovers sidebar previews and side chats.
        for (const hookEntry of [...botRestoreHooks]) {
          await Promise.resolve(hookEntry.hook(targetId, bot))
            .catch(error => rt.warn('ds-bot: restore hook for %s failed: %s', restoredName, error))
        }
        return { bot, renamed: restoredName !== stillThere.name, droppedCapabilities, ...(sessionWarning ? { sessionWarning: true } : {}) }
      })
    } finally {
      restoring.delete(targetId)
    }
  }

  function collectReferencedSegmentSessionIds(excludePendingRecord) {
    const refs = new Set()
    const addId = (sid) => {
      if (typeof sid === 'string' && sid !== '') refs.add(sid)
    }
    const addSegments = (segments) => {
      if (!Array.isArray(segments)) return
      for (const seg of segments) addId(seg?.sessionId)
    }
    for (const bot of Object.values(state.bots ?? {})) {
      if (!bot || typeof bot !== 'object') continue
      addId(bot.id)
      addId(bot.sessionId)
      addSegments(bot.segments)
      for (const task of Array.isArray(bot.tasks) ? bot.tasks : []) {
        addId(task?.sessionId)
        addSegments(task?.inheritedSegments)
        addSegments(task?.segments)
      }
    }
    for (const deleted of state.deletedBots ?? []) {
      if (!deleted || typeof deleted !== 'object') continue
      addId(deleted.id)
      addId(deleted.sessionId)
      if (Array.isArray(deleted.sessionIds)) {
        for (const sid of deleted.sessionIds) addId(sid)
      }
      addSegments(deleted.segments)
      for (const task of Array.isArray(deleted.tasks) ? deleted.tasks : []) {
        addId(task?.sessionId)
        addSegments(task?.inheritedSegments)
        addSegments(task?.segments)
      }
    }
    for (const pending of state.pendingPurges ?? []) {
      if (!pending || typeof pending !== 'object') continue
      if (excludePendingRecord !== undefined && samePendingPurge(pending, excludePendingRecord)) continue
      addId(pending.id)
      if (Array.isArray(pending.sessionIds)) {
        for (const sid of pending.sessionIds) addId(sid)
      }
      if (Array.isArray(pending.pendingCleanup?.archiveSessions)) {
        for (const sid of pending.pendingCleanup.archiveSessions) addId(sid)
      }
    }
    for (const room of Object.values(state.rooms ?? {})) {
      if (!room || typeof room !== 'object') continue
      addId(room.id)
      addId(room.sessionId)
      addSegments(room.parts)
      for (const sid of Object.values(room.sessions ?? {})) addId(sid)
      for (const segments of Object.values(room.segments ?? {})) addSegments(segments)
    }
    return refs
  }

  const samePendingPurge = (a, b) => a !== undefined && b !== undefined
    && a.id === b.id
    && a.deletedAt === b.deletedAt
    && a.archivePath === b.archivePath

  const isPendingCleanupEmpty = pending => pending === undefined || pending === null
    || (pending.secrets !== true
      && pending.coordWorks !== true
      && (!Array.isArray(pending.archiveSessions) || pending.archiveSessions.length === 0)
      && (!Array.isArray(pending.rooms) || pending.rooms.length === 0))

  async function runPendingDeleteCleanup(botId, botName, pending, { isPrivate = false, recordExtraSessions, shouldAbort } = {}) {
    if (isPendingCleanupEmpty(pending)) return { changed: false, empty: true, aborted: false }
    const aborted = () => Object.hasOwn(state.bots ?? {}, botId) || restoring.has(botId) || shouldAbort?.() === true
    let changed = false
    if (aborted()) return { changed, empty: isPendingCleanupEmpty(pending), aborted: true }
    if (pending.coordWorks === true) {
      const stopRes = await stopCoordWorks({
        botId,
        reason: `${botName} was deleted from the team before it could finish.`,
        by: 'roster:deleteBot:recover',
        deletingBotId: botId,
        deletingBotName: botName,
      }).catch(error => ({ error }))
      if (aborted()) return { changed, empty: isPendingCleanupEmpty(pending), aborted: true }
      let retireFailed = false
      const extraWorkers = await Promise.resolve(rt.retireWorkers?.(botId))
        .catch(() => {
          retireFailed = true
          return []
        }) ?? []
      const validExtra = extraWorkers.filter(sid => typeof sid === 'string' && sid !== '')
      if (validExtra.length > 0) {
        const sids = new Set(Array.isArray(pending.archiveSessions) ? pending.archiveSessions : [])
        for (const sid of validExtra) sids.add(sid)
        pending.archiveSessions = [...sids]
        recordExtraSessions?.(validExtra)
        changed = true
      }
      if (stopRes?.error === undefined && !retireFailed) {
        delete pending.coordWorks
        changed = true
      }
      if (aborted()) return { changed, empty: isPendingCleanupEmpty(pending), aborted: true }
    }
    if (Array.isArray(pending.rooms) && pending.rooms.length > 0) {
      const remainingRooms = []
      for (let i = 0; i < pending.rooms.length; i += 1) {
        if (aborted()) {
          remainingRooms.push(...pending.rooms.slice(i))
          break
        }
        const item = pending.rooms[i]
        const room = rt.roomOf?.(item.roomId)
        if (room === undefined) {
          changed = true
          continue
        }
        if (item.wasAdmin === true) rt.goalAdminCleared?.(room, 'the admin was deleted')
        rt.goalMemberRemoved?.(room, botId)
        rt.cancelMemberTasks?.(room, botId, 'Bot was deleted')
        let roomFailed = false
        await rt.forgetBotRoomReports?.(botId, [room])
          .catch((error) => {
            roomFailed = true
            rt.warn('ds-bot: pending room-report cleanup for deleted Bot %s failed: %s', botName, error)
          })
        if (aborted()) {
          remainingRooms.push(...pending.rooms.slice(i))
          break
        }
        try {
          await followMemberNames([room])
        } catch (error) {
          roomFailed = true
          rt.warn('ds-bot: pending group-name update after deleting %s failed: %s', botName, error)
        }
        if (roomFailed) remainingRooms.push(item)
        else changed = true
      }
      if (remainingRooms.length === 0) delete pending.rooms
      else pending.rooms = remainingRooms
      if (aborted()) return { changed, empty: isPendingCleanupEmpty(pending), aborted: true }
    }
    if (pending.secrets === true) {
      if (aborted()) return { changed, empty: isPendingCleanupEmpty(pending), aborted: true }
      try {
        await rt.forgetBotSecrets(botId)
        delete pending.secrets
        changed = true
      } catch (error) {
        rt.warn('ds-bot: pending secret cleanup for deleted Bot %s failed: %s', botName, error)
      }
      if (aborted()) return { changed, empty: isPendingCleanupEmpty(pending), aborted: true }
    }
    if (Array.isArray(pending.archiveSessions) && pending.archiveSessions.length > 0) {
      const remainingSessions = []
      for (let i = 0; i < pending.archiveSessions.length; i += 1) {
        if (aborted()) {
          remainingSessions.push(...pending.archiveSessions.slice(i))
          break
        }
        const sid = pending.archiveSessions[i]
        // Re-compute active ownership before each await so a concurrently restored or
        // newly created Bot/room session is never archived by stale delete cleanup.
        if (typeof sid !== 'string' || sid === '' || collectActiveOwnedSessionIds().has(sid)) {
          changed = true
          continue
        }
        if (clearPendingArchiveSessionState(sid, isPrivate)) {
          changed = true
        }
        let archived = true
        await ctx.workspaceRegistry.archiveSession(sid, { stopActivity: true })
          .catch((error) => {
            archived = false
            rt.warn('ds-bot: pending session archive %s for deleted Bot %s failed: %s', sid, botName, error)
          })
        if (archived) {
          changed = true
          if (!aborted() && !collectActiveOwnedSessionIds().has(sid)) {
            try {
              rt.releaseSession?.(sid, { reason: 'bot-deleted' })
            } catch (error) {
              rt.warn('ds-bot: pending session release %s for deleted Bot %s failed: %s', sid, botName, error)
            }
          }
        } else {
          remainingSessions.push(sid)
        }
      }
      if (remainingSessions.length === 0) delete pending.archiveSessions
      else pending.archiveSessions = remainingSessions
    }
    return { changed, empty: isPendingCleanupEmpty(pending), aborted: aborted() }
  }

  function clearPendingArchiveSessionState(sid, isPrivate) {
    let changed = false
    for (const map of [
      state.questions,
      state.views,
      state.resolvedViews,
      state.closedCards,
      state.closedCardSeqs,
      state.exchangeTurns,
      state.switching,
    ]) {
      if (map !== undefined && map !== null && Object.hasOwn(map, sid)) {
        delete map[sid]
        changed = true
      }
    }
    if (isPrivate) {
      const localAgentSessions = state.localAgents?.sessions
      const hadLocalAgentSession = localAgentSessions !== undefined
        && localAgentSessions !== null
        && typeof localAgentSessions === 'object'
        && Object.hasOwn(localAgentSessions, sid)
      if (typeof rt.forgetLocalAgentSession === 'function') {
        if (rt.forgetLocalAgentSession(sid, { persist: false }) === true || hadLocalAgentSession) {
          changed = true
        }
      } else if (hadLocalAgentSession) {
        delete localAgentSessions[sid]
        changed = true
      }
    }
    return changed
  }

  let drainingDeleteCleanups = null
  function drainPendingDeleteCleanups() {
    if (drainingDeleteCleanups !== null) return drainingDeleteCleanups
    drainingDeleteCleanups = (async () => {
      if (rt.readOnly?.() !== undefined) return
      const entries = [...(state.deletedBots ?? [])].filter(entry => !isPendingCleanupEmpty(entry?.pendingCleanup))
      if (entries.length === 0) return
      for (const entry of entries) {
        if (rt.readOnly?.() !== undefined) return
        if (deleting.has(entry.id) || restoring.has(entry.id) || purging.has(entry.id) || pendingCleanupOps.has(entry.id)) continue
        let lease
        try {
          lease = captureWriteLease('roster/drain-pending-delete-cleanup')
        } catch {
          return
        }
        const live = (state.deletedBots ?? []).find(item => sameDeletedEntry(item, entry))
        if (live === undefined || isPendingCleanupEmpty(live.pendingCleanup)) continue
        if (Object.hasOwn(state.bots ?? {}, entry.id)) {
          delete live.pendingCleanup
          await rt.save(lease === undefined ? undefined : { lease }).catch(() => {})
          continue
        }
        const pendingCopy = structuredClone(live.pendingCleanup)
        const extraSessionIds = []
        let leaseLost = false
        const op = (async () => {
          const { changed, empty, aborted } = await runPendingDeleteCleanup(entry.id, entry.name || entry.id, pendingCopy, {
            isPrivate: live.private === true,
            recordExtraSessions: sids => extraSessionIds.push(...sids),
            shouldAbort: () => !isSameLease(lease) || purging.has(entry.id) || deleting.has(entry.id),
          })
          if (!isSameLease(lease)) {
            leaseLost = true
            return
          }
          if (aborted || Object.hasOwn(state.bots ?? {}, entry.id) || restoring.has(entry.id) || purging.has(entry.id)) return
          const stillLive = (state.deletedBots ?? []).find(item => sameDeletedEntry(item, entry))
          if (stillLive === undefined) return
          if (extraSessionIds.length > 0) {
            const merged = new Set(stillLive.sessionIds ?? [])
            for (const sid of extraSessionIds) merged.add(sid)
            stillLive.sessionIds = [...merged]
          }
          if (empty) {
            delete stillLive.pendingCleanup
          } else if (changed) {
            stillLive.pendingCleanup = pendingCopy
          }
          if (changed || empty || extraSessionIds.length > 0) {
            await rt.save(lease === undefined ? undefined : { lease })
              .catch(err => rt.warn('ds-bot: saving pending delete cleanup for %s failed: %s', entry.name || entry.id, err))
          }
        })().finally(() => {
          if (pendingCleanupOps.get(entry.id) === op) pendingCleanupOps.delete(entry.id)
        })
        pendingCleanupOps.set(entry.id, op)
        await op
        if (leaseLost) return
      }
    })().finally(() => {
      drainingDeleteCleanups = null
    })
    return drainingDeleteCleanups
  }

  function toPendingPurge(entry) {
    return {
      id: entry.id,
      ...(entry.archivePath === undefined ? {} : { archivePath: entry.archivePath }),
      ...(entry.avatarImageFile === undefined ? {} : { avatarImageFile: entry.avatarImageFile }),
      ...(Array.isArray(entry.sessionIds) && entry.sessionIds.length > 0 ? { sessionIds: entry.sessionIds } : {}),
      ...(Number.isFinite(entry.deletedAt) ? { deletedAt: entry.deletedAt } : {}),
      ...(!isPendingCleanupEmpty(entry.pendingCleanup) ? { pendingCleanup: structuredClone(entry.pendingCleanup) } : {}),
    }
  }

  function removePendingPurge(record) {
    if (!Array.isArray(state.pendingPurges)) return
    const next = state.pendingPurges.filter(item => !samePendingPurge(item, record))
    if (next.length === 0) delete state.pendingPurges
    else state.pendingPurges = next
  }

  async function finishPurgeCleanup(record, lease) {
    const purgedEntries = new Map([[record.id, record]])
    if (!isSameLease(lease)) return
    let sessionIds = Array.isArray(record.sessionIds) ? [...record.sessionIds] : []
    if (!isPendingCleanupEmpty(record.pendingCleanup)) {
      const pendingCopy = structuredClone(record.pendingCleanup)
      const extraSessionIds = []
      const { changed, empty, aborted } = await runPendingDeleteCleanup(
        record.id,
        record.name || record.id,
        pendingCopy,
        {
          isPrivate: record.private === true || (state.privateArchives ?? []).some(item => item.id === record.id),
          recordExtraSessions: sids => extraSessionIds.push(...sids),
          shouldAbort: () => !isSameLease(lease) || deleting.has(record.id),
        },
      )
      if (!isSameLease(lease)) return
      if (extraSessionIds.length > 0) {
        const merged = new Set(sessionIds)
        for (const sid of extraSessionIds) merged.add(sid)
        sessionIds = [...merged]
      }
      if (aborted) return
      if (!empty) {
        const livePending = (state.pendingPurges ?? []).find(item => samePendingPurge(item, record))
        let stateMutated = false
        if (livePending !== undefined) {
          if (livePending.archivePath !== undefined) {
            delete livePending.archivePath
            stateMutated = true
          }
          if (extraSessionIds.length > 0) {
            livePending.sessionIds = sessionIds
            stateMutated = true
          }
          if (changed) {
            livePending.pendingCleanup = pendingCopy
            stateMutated = true
          }
        }
        const clearedArchives = clearPurgedPrivateArchivePaths(purgedEntries)
        if (stateMutated || clearedArchives.size > 0) {
          await rt.save(lease === undefined ? undefined : { lease })
            .catch(err => rt.warn('ds-bot: could not persist remaining purge cleanup for %s: %s', record.name || record.id, err))
        }
        return
      }
    }
    // Run idempotent ancillary file cleanups BEFORE removing `pendingPurges` from
    // `state.json`, so a crash mid-cleanup still retries avatar/note deletion on restart.
    if (record.avatarImageFile !== undefined) {
      await removeDeletedAvatarIfUnreferenced(record.avatarImageFile, record)
      if (!isSameLease(lease)) return
    }
    if (sessionIds.length > 0) {
      const stillReferencedBeforeNotes = collectReferencedSegmentSessionIds(record)
      const unreferencedForNotes = sessionIds.filter(sid => typeof sid === 'string' && sid !== '' && !stillReferencedBeforeNotes.has(sid))
      if (unreferencedForNotes.length > 0) {
        await Promise.allSettled([
          rt.deleteSegmentNotes?.(unreferencedForNotes),
          rt.deleteRestNote?.(unreferencedForNotes),
          rt.deleteResolvedViews?.(unreferencedForNotes),
        ])
        if (!isSameLease(lease)) return
      }
    }
    removePendingPurge(record)
    clearPurgedPrivateArchivePaths(purgedEntries)
    const unreferencedSessionIds = sessionIds.length > 0
      ? (() => {
          const stillReferenced = collectReferencedSegmentSessionIds()
          return sessionIds.filter(sid => typeof sid === 'string' && sid !== '' && !stillReferenced.has(sid))
        })()
      : []
    if (unreferencedSessionIds.length > 0) {
      if (typeof rt.forgetLocalAgentSession === 'function') {
        for (const sid of unreferencedSessionIds) {
          rt.forgetLocalAgentSession(sid, { persist: false })
        }
      } else {
        const localAgentSessions = state.localAgents?.sessions
        if (localAgentSessions && typeof localAgentSessions === 'object') {
          for (const sid of unreferencedSessionIds) {
            if (Object.hasOwn(localAgentSessions, sid)) delete localAgentSessions[sid]
          }
        }
      }
    }
    await rt.save(lease === undefined ? undefined : { lease })
      .catch(err => rt.warn('ds-bot: could not persist purge cleanup for %s: %s', record.name || record.id, err))
  }

  // Persists the removal of a single recycle-bin entry (along with a durable pending-purge
  // intent in `state.pendingPurges`) BEFORE deleting its archived memory directory on disk.
  // - If Phase 1 `rt.save` fails, `state.deletedBots` and `state.pendingPurges` roll back
  //   with zero disk mutations.
  // - If the process crashes between Phase 1 `rt.save` and `purgeBotMemory`, `state.pendingPurges`
  //   drives idempotent compensation on startup/sweep so no orphaned archive remains on disk.
  // - Private Bot `archivePath` pointers in `state.privateArchives` remain intact until AFTER
  //   `purgeBotMemory` confirms disk deletion so hashed-ID archive folders stay protected.
  async function commitPurgedEntry(entry, { shouldCancel } = {}) {
    const targetId = entry.id
    const lease = captureWriteLease('roster/purge-deleted-bot')
    if (!(state.deletedBots ?? []).some(item => sameDeletedEntry(item, entry))) return true
    const pendingRecord = toPendingPurge(entry)
    state.deletedBots = (state.deletedBots ?? []).filter(item => !sameDeletedEntry(item, entry))
    state.pendingPurges = [...(state.pendingPurges ?? []).filter(item => !samePendingPurge(item, pendingRecord)), pendingRecord]
    const rollbackEntry = () => {
      if (!isSameLease(lease)) return false
      removePendingPurge(pendingRecord)
      if (Object.hasOwn(state.bots ?? {}, targetId)) return false
      if (!(state.deletedBots ?? []).some(item => item.id === targetId)) {
        state.deletedBots = [...(state.deletedBots ?? []), entry]
      }
      return true
    }
    try {
      await rt.save({ required: true, ...(lease === undefined ? {} : { lease }) })
    } catch (saveError) {
      rollbackEntry()
      throw saveError
    }
    if (!isSameLease(lease)) return false
    if (shouldCancel?.() === true) {
      if (rollbackEntry()) {
        try {
          await rt.save({ required: true, ...(lease === undefined ? {} : { lease }) })
        } catch (err) {
          rt.warn('ds-bot: could not roll back cancelled purge for %s: %s', entry.name || targetId, err)
          if (isSameLease(lease)) {
            state.deletedBots = (state.deletedBots ?? []).filter(item => !sameDeletedEntry(item, entry))
            state.pendingPurges = [...(state.pendingPurges ?? []).filter(item => !samePendingPurge(item, pendingRecord)), pendingRecord]
          }
        }
      }
      return false
    }
    if (typeof rt.purgeBotMemory === 'function') {
      let purged = false
      let stagedPurgePending = false
      try {
        purged = await rt.purgeBotMemory(entry.archivePath, targetId)
      } catch (purgeError) {
        rt.warn('ds-bot: purging archived memory for %s threw: %s', entry.name || targetId, purgeError)
        stagedPurgePending = purgeError?.stagedPurgePending === true
        purged = false
      }
      if (purged === 'staged') {
        stagedPurgePending = true
        purged = false
      }
      if (purged !== true) {
        // When `targetArchive` was already renamed to `.purging-*` and rollback rename failed,
        // keep the Phase-1 `pendingPurges` intent on disk and do NOT restore `deletedBots` with
        // a dangling `archivePath` while background cleanup deletes the staged directory.
        let pendingInBackground = stagedPurgePending
        if (!stagedPurgePending && rollbackEntry()) {
          try {
            await rt.save({ required: true, ...(lease === undefined ? {} : { lease }) })
          } catch (err) {
            rt.warn('ds-bot: could not roll back failed memory purge for %s: %s', entry.name || targetId, err)
            // Keep in-memory state aligned with Phase-1 persisted state so pendingPurges
            // compensation can retry on the next sweep instead of drifting from disk.
            if (isSameLease(lease)) {
              state.deletedBots = (state.deletedBots ?? []).filter(item => !sameDeletedEntry(item, entry))
              state.pendingPurges = [...(state.pendingPurges ?? []).filter(item => !samePendingPurge(item, pendingRecord)), pendingRecord]
              pendingInBackground = true
            }
          }
        }
        return pendingInBackground ? 'staged' : false
      }
    }
    await finishPurgeCleanup({ ...pendingRecord, name: entry.name }, lease)
    return true
  }

  async function drainPendingPurges() {
    if (rt.readOnly?.() !== undefined) return
    const pending = Array.isArray(state.pendingPurges) ? [...state.pendingPurges] : []
    if (pending.length === 0) return
    for (const record of pending) {
      if (rt.readOnly?.() !== undefined) return
      if (deleting.has(record.id) || restoring.has(record.id) || purging.has(record.id)) continue
      let lease
      try {
        lease = captureWriteLease('roster/drain-pending-purges')
      } catch {
        return
      }
      // If the Bot is now active or has a matching recycle-bin entry again, drop the stale intent.
      const stillActive = Object.hasOwn(state.bots ?? {}, record.id)
      const readdedSame = (state.deletedBots ?? []).some(item =>
        samePendingPurge(item, record)
        || (record.archivePath !== undefined && item.id === record.id && item.archivePath === record.archivePath))
      if (stillActive || readdedSame) {
        removePendingPurge(record)
        await rt.save(lease === undefined ? undefined : { lease }).catch(() => {})
        continue
      }
      await runTrackedPurge(record.id, async () => {
        if (typeof rt.purgeBotMemory === 'function') {
          const purged = await rt.purgeBotMemory(record.archivePath, record.id).catch(() => false)
          if (purged !== true) return
        }
        await finishPurgeCleanup(record, lease)
      }).catch(err => rt.warn('ds-bot: pending purge compensation for %s failed: %s', record.id, err))
    }
  }

  function runTrackedPurge(targetId, work) {
    purging.add(targetId)
    const run = Promise.resolve().then(work).finally(() => {
      purging.delete(targetId)
      if (purgingOps.get(targetId) === run) purgingOps.delete(targetId)
    })
    purgingOps.set(targetId, run)
    return run
  }

  async function purgeDeletedBot(id, { deletedAt } = {}) {
    assertWritable()
    const targetId = String(id ?? '')
    const expectedDeletedAt = deletedAt === undefined ? undefined : (Number.isFinite(deletedAt) ? deletedAt : NaN)
    if (expectedDeletedAt !== undefined && Number.isNaN(expectedDeletedAt)) throw new Error('Deleted Bot changed; refresh Recently deleted and try again')
    if (deleting.has(targetId)) throw new Error('Bot is currently being deleted; try again in a moment')
    if (restoring.has(targetId)) throw new Error('Bot is currently being restored; try again in a moment')
    if (purging.has(targetId)) throw new Error('Bot is already being permanently deleted')
    const entry = (state.deletedBots ?? []).find(item => item.id === targetId)
    if (entry === undefined) throw new Error('Deleted Bot not found')
    if (expectedDeletedAt !== undefined && entry.deletedAt !== expectedDeletedAt) {
      throw new Error('Deleted Bot changed; refresh Recently deleted and try again')
    }
    const purged = await runTrackedPurge(targetId, async () => {
      while (pendingCleanupOps.has(targetId)) {
        await pendingCleanupOps.get(targetId).catch(() => {})
      }
      const current = (state.deletedBots ?? []).find(item => sameDeletedEntry(item, entry))
      if (current === undefined) return true
      return commitPurgedEntry(current)
    })
    if (purged === 'staged') {
      throw new Error(`Removed ${entry.name || targetId} from Recently deleted, but archived memory cleanup is still finishing in the background.`)
    }
    if (purged !== true) {
      throw new Error(`Could not permanently delete archived memory for ${entry.name || targetId}. Try again.`)
    }
    return { id: targetId }
  }

  async function emptyDeletedBots({ ids, entries: targetEntries } = {}) {
    assertWritable()
    let entries
    if (targetEntries !== undefined) {
      if (!Array.isArray(targetEntries)) throw new Error('Invalid entries list')
      const targetGenerations = new Map()
      for (const item of targetEntries) {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) {
          throw new Error('Invalid recycle bin entry')
        }
        if (typeof item.id !== 'string' || item.id.trim() === '') {
          throw new Error('Invalid recycle bin entry')
        }
        if (item.deletedAt !== undefined && (typeof item.deletedAt !== 'number' || !Number.isFinite(item.deletedAt))) {
          throw new Error('Invalid recycle bin entry')
        }
        targetGenerations.set(item.id, item.deletedAt)
      }
      const inFlight = [...targetGenerations.keys()].flatMap(id => [purgingOps.get(id), pendingCleanupOps.get(id)]).filter(Boolean)
      if (inFlight.length > 0) await Promise.allSettled(inFlight)
      assertWritable()
      entries = [...(state.deletedBots ?? [])].filter(entry => targetGenerations.has(entry.id) && deletedGenOf(entry) === targetGenerations.get(entry.id))
    } else if (ids !== undefined) {
      if (!Array.isArray(ids)) throw new Error('Invalid ids list')
      const filterIds = new Set()
      for (const id of ids) {
        if (typeof id !== 'string' || id.trim() === '') throw new Error('Invalid recycle bin id')
        filterIds.add(id)
      }
      const inFlight = [...filterIds].flatMap(id => [purgingOps.get(id), pendingCleanupOps.get(id)]).filter(Boolean)
      if (inFlight.length > 0) await Promise.allSettled(inFlight)
      assertWritable()
      entries = [...(state.deletedBots ?? [])].filter(entry => filterIds.has(entry.id))
    } else {
      const inFlight = [...purgingOps.values(), ...pendingCleanupOps.values()]
      if (inFlight.length > 0) await Promise.allSettled(inFlight)
      assertWritable()
      entries = [...(state.deletedBots ?? [])]
    }
    if (entries.length === 0) return { purged: 0 }
    let purgedCount = 0
    const failedNames = []
    const stagedNames = []
    for (const entry of entries) {
      let gone = false
      while (purgingOps.has(entry.id) || pendingCleanupOps.has(entry.id)) {
        const op = purgingOps.get(entry.id) ?? pendingCleanupOps.get(entry.id)
        await op.catch(() => {})
        const afterConcurrent = (state.deletedBots ?? []).find(item => item.id === entry.id)
        if (!sameDeletedEntry(afterConcurrent, entry)) {
          gone = true
          break
        }
      }
      if (gone) continue
      if (deleting.has(entry.id) || restoring.has(entry.id) || purging.has(entry.id)) {
        failedNames.push(entry.name || entry.id)
        continue
      }
      const current = (state.deletedBots ?? []).find(item => item.id === entry.id)
      if (!sameDeletedEntry(current, entry)) continue
      const purged = await runTrackedPurge(entry.id, () => commitPurgedEntry(current))
      if (purged === 'staged') {
        stagedNames.push(entry.name || entry.id)
        continue
      }
      if (purged !== true) {
        failedNames.push(entry.name || entry.id)
        continue
      }
      purgedCount += 1
    }
    if (failedNames.length > 0 && stagedNames.length > 0) {
      throw new Error(
        `Could not permanently delete archived memory for ${failedNames.join(', ')}. Kept in Recently deleted to retry. `
        + `Removed ${stagedNames.join(', ')} from Recently deleted, but archived memory cleanup is still finishing in the background.`,
      )
    }
    if (failedNames.length > 0) {
      throw new Error(`Could not permanently delete archived memory for ${failedNames.join(', ')}. Kept in Recently deleted to retry.`)
    }
    if (stagedNames.length > 0) {
      throw new Error(`Removed ${stagedNames.join(', ')} from Recently deleted, but archived memory cleanup is still finishing in the background.`)
    }
    return { purged: purgedCount }
  }

  let retentionUpdateHolds = 0
  function holdExpiredBotPurge() {
    retentionUpdateHolds += 1
    let released = false
    return () => {
      if (released) return
      released = true
      retentionUpdateHolds = Math.max(0, retentionUpdateHolds - 1)
    }
  }

  async function purgeExpiredDeletedBots(nowOrOpts = Date.now()) {
    const isOpts = nowOrOpts !== null && typeof nowOrOpts === 'object'
    const isBackground = isOpts && nowOrOpts.background === true
    if (isBackground && retentionUpdateHolds > 0) return { purged: 0, skipped: 0, staged: 0 }
    const now = isOpts ? (Number.isFinite(nowOrOpts.now) ? nowOrOpts.now : Date.now()) : nowOrOpts
    const allowedEntries = isOpts && Array.isArray(nowOrOpts.allowedEntries) ? nowOrOpts.allowedEntries : undefined
    const allowedKeys = allowedEntries === undefined
      ? undefined
      : new Set(allowedEntries.map(item => `${item.id}\0${item.deletedAt ?? ''}`))
    if (rt.readOnly?.() !== undefined) return { purged: 0, skipped: 0, staged: 0 }
    await drainPendingDeleteCleanups()
    await drainPendingPurges()
    if (purgingOps.size > 0) {
      await Promise.allSettled(purgingOps.values())
    }
    if (rt.readOnly?.() !== undefined || (isBackground && retentionUpdateHolds > 0)) return { purged: 0, skipped: 0, staged: 0 }
    const entries = state.deletedBots ?? []
    if (entries.length === 0) return { purged: 0, skipped: 0, staged: 0 }
    const cutoff = now - retentionDays() * DAY_MS
    const expired = entries.filter((entry) => {
      const isExpired = Number.isFinite(entry.deletedAt) && entry.deletedAt <= cutoff
      if (!isExpired) return false
      if (allowedKeys !== undefined) {
        return allowedKeys.has(`${entry.id}\0${entry.deletedAt}`)
      }
      return true
    })
    if (expired.length === 0) return { purged: 0, skipped: 0, staged: 0 }
    let purgedCount = 0
    let skipped = 0
    let staged = 0
    for (const entry of expired) {
      if (rt.readOnly?.() !== undefined || (isBackground && retentionUpdateHolds > 0)) break
      let gone = false
      while (purgingOps.has(entry.id) || pendingCleanupOps.has(entry.id)) {
        const op = purgingOps.get(entry.id) ?? pendingCleanupOps.get(entry.id)
        await op.catch(() => {})
        const afterConcurrent = (state.deletedBots ?? []).find(item => item.id === entry.id)
        if (!sameDeletedEntry(afterConcurrent, entry)) {
          gone = true
          break
        }
      }
      if (gone) continue
      if (rt.readOnly?.() !== undefined || (isBackground && retentionUpdateHolds > 0)) break
      if (deleting.has(entry.id) || restoring.has(entry.id) || purging.has(entry.id)) {
        skipped += 1
        continue
      }
      const current = (state.deletedBots ?? []).find(item => item.id === entry.id)
      if (!sameDeletedEntry(current, entry)) continue
      const currentCutoff = now - retentionDays() * DAY_MS
      if (Number.isFinite(current.deletedAt) && current.deletedAt > currentCutoff) continue
      const purged = await runTrackedPurge(entry.id, () => commitPurgedEntry(
        current,
        isBackground
          ? {
              shouldCancel: () => retentionUpdateHolds > 0
                || (Number.isFinite(current.deletedAt) && current.deletedAt > now - retentionDays() * DAY_MS),
            }
          : undefined,
      ))
      if (purged === 'staged') {
        staged += 1
        continue
      }
      if (purged !== true) {
        skipped += 1
        continue
      }
      purgedCount += 1
    }
    return { purged: purgedCount, skipped, staged }
  }

  // What the settings list and client privacy checks show.
  // Host archive paths, session ids, pending cleanup state, and instructions stay on the host.
  function deletedBotsView() {
    return [...(state.deletedBots ?? [])]
      .sort((a, b) => (b.deletedAt ?? 0) - (a.deletedAt ?? 0))
      .map((entry) => {
        const extraDirs = Array.isArray(entry.extraDirs)
          ? entry.extraDirs.filter(dir => typeof dir === 'string' && dir !== '')
          : []
        return {
          id: entry.id,
          name: typeof entry.name === 'string' && entry.name.trim() !== '' ? entry.name : 'Bot',
          role: typeof entry.role === 'string' ? entry.role : '',
          deletedAt: entry.deletedAt,
          ...(entry.avatar === undefined ? {} : { avatar: structuredClone(entry.avatar) }),
          ...(entry.color === undefined ? {} : { color: entry.color }),
          ...(entry.private === true ? { private: true } : {}),
          ...(typeof entry.workDir === 'string' && entry.workDir !== '' ? { workDir: entry.workDir } : {}),
          ...(extraDirs.length > 0 ? { extraDirs } : {}),
          hasMemory: Boolean(entry.archivePath),
          hasSessions: Array.isArray(entry.sessionIds) && entry.sessionIds.length > 0,
        }
      })
  }

  async function bootstrap() {
    await rt.load()
    void rt.syncModels()
    if (state.mainBotIds.some(id => rt.botOf(id))) return
    // Brand-new installs with no persisted team record the current version silently
    // so first-run onboarding is not interrupted by an upgrade release-notes dialog.
    if (!rt.hasExistingTeamData?.() && state.lastSeenVersion === undefined) {
      const current = rt.currentReleaseVersion?.()
      if (current) state.lastSeenVersion = current
    }
    // Only the team's first Main Bot is stored as the DeepSeek whale; other Bots get a
    // look from their id, and a Bot made Main Bot later keeps its own.
    bootstrapping ??= createBot({ name: defaults.mainName, role: defaults.mainRole, main: true, color: 'deepseek', avatar: { shape: 'whale' }, pickModel: true })
      .finally(() => { bootstrapping = null })
    await bootstrapping
  }

  Object.assign(rt, {
    agentPresetCatalog,
    checkedPreset,
    // Reverse install order (side before BTW) matches the old delete wrappers.
    onBotDelete: (hook, { after = false } = {}) => {
      if (typeof hook !== 'function') return () => {}
      const list = after ? botAfterDeleteHooks : botDeleteHooks
      const entry = { hook }
      if (after) list.push(entry)
      else list.unshift(entry)
      let active = true
      return () => {
        if (!active) return
        active = false
        const idx = list.indexOf(entry)
        if (idx >= 0) list.splice(idx, 1)
      }
    },
    onBotRestore: (hook) => {
      if (typeof hook !== 'function') return () => {}
      const entry = { hook }
      botRestoreHooks.push(entry)
      let active = true
      return () => {
        if (!active) return
        active = false
        const idx = botRestoreHooks.indexOf(entry)
        if (idx >= 0) botRestoreHooks.splice(idx, 1)
      }
    },
    onBotUpdate: (hook) => {
      const entry = { hook }
      botUpdateHooks.push(entry)
      let active = true
      return () => {
        if (!active) return
        active = false
        const idx = botUpdateHooks.indexOf(entry)
        if (idx >= 0) botUpdateHooks.splice(idx, 1)
      }
    },
    onRoomDelete: (hook) => {
      const entry = { hook }
      roomDeleteHooks.unshift(entry)
      let active = true
      return () => {
        if (!active) return
        active = false
        const idx = roomDeleteHooks.indexOf(entry)
        if (idx >= 0) roomDeleteHooks.splice(idx, 1)
      }
    },
    ensureWorkspace, keepTeamFolder, createSession, createBot, duplicateBot, updateBot, setAllWorkMode, setFlags,
    agentPresetRows, agentPresetFits: presetFits, botPresetOf, resolveOwnedPreset, presetProblem,
    saveSection, reorderSections, reorderPinned, deleteSection, deleteEmptySection, sectionEntryCounts,
    roomBusy, retitleRoom, createRoom, updateRoom, deleteRoom, deletingBots: deleting, deletingArchivePath: id => deletingArchivePaths.get(id), restoringBots: restoring, purgingBots: purging,
    addRoomTodo, setRoomTodoDone, removeRoomTodo, clearDoneRoomTodos,
    setMain, deleteBot, restoreBot, purgeDeletedBot, emptyDeletedBots, holdExpiredBotPurge, purgeExpiredDeletedBots, deletedBotsView, bootstrap, releaseKickoff, greetingOut, holdKickoffAgain, clearSentKickoff, userWrote, userAnswered,
  })

  // Not awaited: renaming a session must not hold up the first roster read.
  let storeLoaded = false
  const triggerAdoptedPendingDrain = () => {
    if (rt.readOnly?.() !== undefined) return
    void drainPendingDeleteCleanups()
      .then(() => rt.whenMemoryReady?.())
      .then(() => drainPendingPurges())
      .catch(err => rt.warn('ds-bot: pending delete cleanup after takeover failed: %s', err))
  }
  rt.onStoreLoaded?.(({ readOnly = false, staleRooms = [] } = {}) => {
    storeLoaded = true
    if (readOnly) return
    for (const room of staleRooms) void retitleRoom(room)
    void drainPendingDeleteCleanups().catch(err => rt.warn('ds-bot: pending delete cleanup failed: %s', err))
  })
  rt.onAdopted?.(({ writer = false } = {}) => {
    for (const botId of deletingArchivePaths.keys()) {
      if (!deleting.has(botId) && !Object.hasOwn(state.bots ?? {}, botId)) deletingArchivePaths.delete(botId)
    }
    if (storeLoaded && writer) triggerAdoptedPendingDrain()
  })
  rt.onLockTakeover?.(({ ready = false } = {}) => {
    if (ready) triggerAdoptedPendingDrain()
  })
}
