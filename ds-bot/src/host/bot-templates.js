import { createHash } from 'node:crypto'
import { agentAvatar, botEngineOf, isLocalRoute, routeOf } from '../shared/agent-routes.js'
import { expandCapabilityNames } from './capabilities.js'
import { canSelectManaged } from './plugins/managed-mount.js'
import { previewPluginDirectory } from './plugins/preview-directory.js'
import { resolveBotTemplate } from './plugins/preview-manifest.js'

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const fields = (value, allowed) => isObject(value) && Object.keys(value).every(key => allowed.includes(key))
const ref = (value, max = 256) => typeof value === 'string' && value.length > 0 && value.length <= max && value === value.trim()
const invalid = message => Object.assign(new Error(message), { code: 'bot/refused' })
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export const resolveTemplate = resolveBotTemplate

function usable(managed, record) {
  return record && !record.removed && !record.pendingCleanup && !record.transition &&
    !managed.pending(record.sourceId) && !managed.terminated(record)
}

function stillUsable(managed, record) {
  const live = managed.records().find(item => item.sourceId === record.sourceId)
  return usable(managed, live) && live.generation === record.generation && live.fingerprint === record.fingerprint
}

async function readTemplate(rt, key, signal) {
  const managed = rt.plugins?.managed
  await managed?.ready()
  const record = managed?.records().find(item => item.components.some(component => component.key === key))
  const unavailable = () => invalid('The selected Bot template is unavailable. Restore its source or choose another template.')
  if (!usable(managed, record)) throw unavailable()
  const entry = await managed.store.resolveComponent(key, signal, { collectDefinitions: true })
  if (entry?.component.type !== 'preset' || entry.generation !== record.generation) throw unavailable()
  let definitions = entry.definitions
  let preview = entry.preview
  if (!definitions || !preview) {
    definitions = new Map()
    preview = await previewPluginDirectory(entry.directory, signal, undefined, (id, definition) => definitions.set(id, definition))
  }
  if (preview.fingerprint !== entry.revision || !stillUsable(managed, record)) throw unavailable()
  return { key, record, definition: resolveTemplate(definitions, entry.component.id) }
}

function capability(rt, record, item, bot, model, library, isPrivate = bot?.private === true) {
  const component = item.type === undefined ? undefined
    : record.components.find(c => c.type === item.type && c.id === item.id && !c.conflict)
  const loaded = Object.values(library).find(row => item.type === undefined
    ? !row.managed && row.name === item.id : row.managed?.component === component?.key && !!row.managed)
  if (!loaded) return { id: item.id, ...(component && { key: component.key }), required: item.required === true, status: 'missing' }
  const compatible = row => !row.managed || (!rt.isLocalAgentRef?.(model) && !(isPrivate && row.kind === 'mcp'))
  const authorized = row => compatible(row) && (!row.managed || canSelectManaged(rt.plugins.managed, row, bot.id))
  const selected = bot?.id && [...(bot.capabilities ?? []), ...(bot.packs ?? [])].some(name =>
    name === loaded.name || (Object.hasOwn(library, name) && library[name].kind === 'pack' &&
      library[name].items?.includes(loaded.name) && usablePack(name)))
  function usablePack(name) {
    try {
      return [...expandCapabilityNames([name], library)].every(child => authorized(library[child]))
    } catch {
      return false
    }
  }
  return { id: item.id, name: loaded.name, ...(component && { key: component.key }), required: item.required === true,
    status: !compatible(loaded) ? 'incompatible' : !bot?.id ? 'available'
      : !authorized(loaded) ? 'not-authorized' : selected ? 'selected' : 'not-selected' }
}

const capabilityLibrary = (rt, items) => Object.fromEntries(
  (items.length ? rt.capabilityLibraryView() : []).map(row => [row.name, row]))

const effectiveModelOf = bot => bot.model ?? bot.appliedModel

// A local CLI keeps the saved pick, but the template takes precedence back on a model.
export const modelPresetOf = bot => bot?.botTemplate?.agentPreset ?? bot?.agentPreset

// Keep a Bot's own picture intact while updating a worn CLI engine badge on engine switch.
function avatarAfter(bot, target) {
  if (!bot) return {}
  const currentEngine = botEngineOf(bot)
  const worn = currentEngine === undefined ? undefined : agentAvatar(currentEngine)?.image
  if (worn === undefined || bot.avatar?.image !== worn) return {}
  const { image: _worn, ...rest } = bot.avatar
  const logo = isLocalRoute(target) ? agentAvatar(routeOf(target))?.image : undefined
  if (logo !== undefined) return { avatar: { ...rest, image: logo } }
  return { avatar: Object.keys(rest).length > 0 ? rest : null }
}

export async function previewBotTemplate(rt, { key, bot, form, signal } = {}) {
  const { definition, record } = await readTemplate(rt, key, signal)
  const current = bot ?? form ?? {}
  const baseline = bot?.botTemplate?.key === key ? bot.botTemplate.text : {}
  const diff = ['role', 'instructions'].filter(field => Object.hasOwn(definition, field)).map(field => {
    const value = typeof current[field] === 'string' ? current[field].trim() : ''
    const base = baseline[field] ?? ''
    const candidate = definition[field].trim()
    return { field, base, current: value, candidate, keep: Object.hasOwn(baseline, field) ? value !== base : value !== '' }
  })
  const model = definition.model
  const effectiveModel = model ?? (bot ? effectiveModelOf(bot) : form?.model)
  const local = rt.isLocalAgentRef?.(effectiveModel) === true
  const preset = definition.agentPreset
  const problems = []
  if (model !== undefined) {
    try {
      if (await rt.resolveModel(model, { cwd: current.workDir, allowProbe: false }) !== model) throw invalid('Unstable model reference')
    } catch {
      problems.push('Required model is unavailable: ' + model)
    }
  }
  if (!local && preset !== undefined) {
    try {
      await rt.checkedPreset(preset)
    } catch {
      problems.push('Required Agent preset is unavailable or incompatible: ' + preset)
    }
  }
  const items = definition.capabilities ?? []
  const library = capabilityLibrary(rt, items)
  const isPrivate = current.private === true
  const recommendations = items.map(item => capability(rt, record, item, bot, effectiveModel, library, isPrivate))
  for (const item of recommendations) {
    if (!item.required) continue
    if (item.status === 'missing' || item.status === 'incompatible') problems.push('The required Bot template capability is unavailable: ' + item.id)
    else if (bot && item.status !== 'selected') problems.push('Required capability is not enabled for this Bot: ' + item.id)
  }
  const managed = rt.plugins.managed
  if (!stillUsable(managed, record)) throw invalid('The Bot template changed. Preview it again.')
  const modelBefore = (bot ? effectiveModelOf(bot) : current.model) || undefined
  const presetBefore = (bot ? modelPresetOf(bot) : current.agentPreset) || undefined
  const view = { key, title: definition.title, source: record.packageId, revision: record.fingerprint, generation: record.generation,
    diff, model, modelBefore, preset, presetBefore, recommendations, problems }
  return { ...view, review: digest(view) }
}

export async function confirmBotTemplate(rt, input, context) {
  if (!fields(input, ['key', 'review', 'replace']) || !ref(input.key, 1024) || !ref(input.review, 64) ||
    (input.replace !== undefined && (!Array.isArray(input.replace) || !input.replace.every(key => ['role', 'instructions'].includes(key))))) {
    throw invalid('Preview the Bot template before applying it')
  }
  const view = await previewBotTemplate(rt, { ...context, key: input.key })
  if (view.review !== input.review) throw invalid('The Bot or template changed. Preview it again before applying.')
  if (view.problems.length) throw invalid(view.problems.join('\n'))
  const local = rt.isLocalAgentRef?.(view.model ?? effectiveModelOf(context.bot ?? context.form ?? {}))
  const patch = Object.fromEntries(view.diff.filter(row => !row.keep || input.replace?.includes(row.field))
    .map(row => [row.field, row.candidate]))
  const text = Object.fromEntries(view.diff.map(row => [row.field, row.candidate]))
  const configuredModel = (context.bot ? context.bot.model : context.form?.model) || undefined
  // Always pin a required template model on the Bot even when its last applied model
  // already matches, while only resetting effort/avatar when the effective route changes.
  const pinModel = view.model !== undefined && view.model !== configuredModel
  const modelChanged = view.model !== undefined && view.model !== view.modelBefore
  return { ...patch,
    ...(pinModel ? { model: view.model } : {}),
    ...(modelChanged ? { changeEngine: true, effort: null, ...avatarAfter(context.bot, view.model) } : {}),
    ...(local || view.preset === undefined ? {} : { agentPreset: view.preset }),
    botTemplate: { key: view.key, title: view.title, text, model: view.model, agentPreset: view.preset,
      requires: view.recommendations.filter(item => item.required).map(({ id, key, name }) => ({ id, key, name })) } }
}

export async function assertBotTemplate(rt, bot, signal) {
  const template = bot?.botTemplate
  if (!template) return
  const { record } = await readTemplate(rt, template.key, signal)
  if (template.model !== undefined) {
    const model = await rt.resolveModel(template.model, { cwd: bot.workDir, allowProbe: false, fresh: false, allowFailedProvider: true }).catch(() => undefined)
    if (model !== template.model) throw invalid('The required Bot template model is unavailable: ' + template.model)
  }
  const effectiveModel = effectiveModelOf(bot)
  if (template.agentPreset !== undefined && !rt.isLocalAgentRef?.(effectiveModel)) await rt.checkedPreset(template.agentPreset)
  const requires = template.requires ?? []
  const library = capabilityLibrary(rt, requires)
  for (const need of requires) {
    const component = record.components.find(item => item.key === need.key)
    if ((need.key && !component) ||
      capability(rt, record, { id: need.id, type: component?.type }, bot, effectiveModel, library, bot.private === true).status !== (bot.id ? 'selected' : 'available')) {
      throw invalid('The required Bot template capability is unavailable: ' + need.id)
    }
  }
}

export function botTemplateRoutes(rt) {
  const local = remote => { if (remote) throw invalid('Bot templates require the local window') }
  return {
    'bot-templates': { readOnly: true, async handler({ remote }) {
      local(remote)
      await rt.load()
      const managed = rt.plugins?.managed
      await managed?.ready()
      const items = (managed?.records() ?? []).filter(record => usable(managed, record))
        .flatMap(record => record.components.filter(c => c.type === 'preset' && !c.conflict)
          .map(c => ({ key: c.key, id: c.id, source: record.packageId })))
      return { items: items.sort((a, b) => a.key.localeCompare(b.key)), defaultKey: rt.state.prefs?.defaultBotTemplate }
    } },
    'preview-bot-template': { readOnly: true, async handler({ remote, body, signal }) {
      local(remote)
      await rt.load()
      await rt.plugins?.managed?.ready()
      const bot = body.botId === undefined ? undefined : rt.botOf(body.botId)
      if (body.botId !== undefined && !bot) throw invalid('Unknown Bot')
      return previewBotTemplate(rt, { key: body.key, bot, form: body.form, signal })
    } },
    'default-bot-template': { async handler({ remote, body, signal }) {
      local(remote)
      await rt.load()
      rt.state.prefs ??= {}
      if (body.choice === null) delete rt.state.prefs.defaultBotTemplate
      else {
        const view = await previewBotTemplate(rt, { key: body.choice?.key, signal })
        if (view.review !== body.choice?.review) throw invalid('Preview the Bot template before applying it')
        if (view.problems.length) throw invalid(view.problems.join('\n'))
        rt.state.prefs.defaultBotTemplate = view.key
      }
      await rt.save()
      return true
    } },
  }
}
