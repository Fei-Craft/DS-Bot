import { splitRef } from './text.js'
import { workerEffort } from '../shared/worker-effort.js'

const text = value => typeof value === 'string' ? value.trim() : ''
const modelRef = value => {
  const ref = text(value)
  const route = splitRef(ref)
  if (!route?.provider || !route.model || /\s/.test(ref)) throw new Error('Choose a Worker model or local agent')
  return ref
}

export function normalizeWorkerConfig(raw) {
  if (raw === null) return undefined
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.profiles ?? [])) {
    throw new Error('Invalid Worker routing configuration')
  }
  const seen = new Set()
  const profiles = (raw.profiles ?? []).map(p => {
    const id = text(p?.id).toLowerCase()
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(id)) throw new Error('Invalid Worker profile id')
    if (seen.has(id)) throw new Error(`Duplicate Worker profile: ${id}`)
    seen.add(id)
    return {
      id, name: text(p.name).slice(0, 48) || id, model: modelRef(p.model),
      description: text(p.description).slice(0, 160),
      ...(text(p.effort) ? { effort: text(p.effort) } : {}),
      ...(text(p.agentPreset) ? { agentPreset: text(p.agentPreset) } : {}),
    }
  })
  if (raw.worktreeRoot !== undefined && raw.worktreeRoot !== null && typeof raw.worktreeRoot !== 'string') {
    throw new Error('Invalid Worker routing configuration')
  }
  const worktreeRoot = text(raw.worktreeRoot)
  return {
    ...(raw.defaultModel ? { defaultModel: modelRef(raw.defaultModel) } : {}),
    ...(text(raw.defaultEffort) ? { defaultEffort: text(raw.defaultEffort) } : {}),
    ...(text(raw.defaultPreset) ? { defaultPreset: text(raw.defaultPreset) } : {}),
    ...(worktreeRoot ? { worktreeRoot } : {}),
    profiles,
  }
}

// One change from Settings, applied to the config as it is now, so two windows or two quick picks
// never write back what the other one changed.
export function changeWorkerConfig(config = {}, change) {
  const profiles = config.profiles ?? []
  if (change?.worktreeRoot !== undefined) {
    if (change.worktreeRoot !== null && typeof change.worktreeRoot !== 'string') {
      throw new Error('Invalid Worker routing configuration')
    }
    const nextRoot = text(change.worktreeRoot) || undefined
    return normalizeWorkerConfig({ ...config, worktreeRoot: nextRoot })
  }
  if (change?.model !== undefined && change.effort !== undefined) {
    // A level belongs to the model it was picked for, which may be gone by now.
    return change.model === config.defaultModel ? normalizeWorkerConfig({ ...config, defaultEffort: change.effort }) : config
  }
  if (change?.model !== undefined) {
    return change.model === config.defaultModel ? config
      : normalizeWorkerConfig({ ...config, defaultModel: change.model, defaultEffort: undefined })
  }
  if (change?.add) return normalizeWorkerConfig({ ...config, profiles: [...profiles, change.add] })
  if (change?.edit) {
    const editId = text(change.edit.id).toLowerCase()
    const known = editId !== '' && profiles.some(profile => profile.id === editId)
    return normalizeWorkerConfig({ ...config, profiles: known ? profiles.map(profile => (profile.id === editId ? change.edit : profile)) : [...profiles, change.edit] })
  }
  if (change?.remove) {
    const removeId = text(change.remove).toLowerCase()
    return normalizeWorkerConfig({ ...config, profiles: profiles.filter(profile => profile.id !== removeId) })
  }
  throw new Error('Invalid Worker routing configuration')
}

// Resolve once at acceptance. Changing a profile must not silently move an
// existing CLI conversation or its follow-ups onto a different executor.
export function workerRoute(bot, config = {}, args = {}) {
  const primary = bot.model ?? bot.appliedModel
  const profile = config.profiles?.find(p => p.id === text(args.profile).toLowerCase())
  if (args.profile && !profile) throw new Error('Unknown Worker profile')
  if (profile && args.model) throw new Error('Choose a profile or a model, not both')
  const model = profile?.model || args.model || bot.workerModel || config.defaultModel || primary
  if (!model || (!profile && ![primary, bot.workerModel, config.defaultModel].includes(model))) {
    throw new Error('Choose a configured Worker model')
  }
  return {
    model, profile: profile?.id,
    // null asks for the model's own level.
    effort: args.effort !== undefined ? text(args.effort) || undefined : workerEffort({ profile, model, primary, bot, config }),
    agentPreset: profile?.agentPreset ?? (model === config.defaultModel ? config.defaultPreset : undefined),
  }
}

export function workerRoutePrompt(bot, config) {
  const choices = config?.profiles?.map(({ id, name, description, model }) => ({ id, name, description, model })) ?? []
  return [
    `Default Worker: ${bot.workerModel ?? config?.defaultModel ?? bot.model ?? bot.appliedModel ?? 'same as this chat'}.`,
    ...(choices.length ? [`Choose a profile by id for each task. Configuration data: ${JSON.stringify(choices)}`] : []),
  ].join('\n')
}
