import { createElement as h } from 'react'
import { t } from './i18n.js'
import { ModelMenu, modelOf } from './model-menu.js'
import { isLocalRoute } from '../shared/agent-routes.js'

/** A Worker's model by name. A CLI's own default model is best known by the CLI. */
export function workerModelLabel(ref, roster) {
  const model = modelOf({ model: ref }, roster)
  return isLocalRoute(ref) && ref.endsWith('/default') ? model?.provider : model?.name
}

/** What can run a Worker: the models DSH serves, then the CLIs on this machine. */
export function executorOptions(roster, localAgents, extraRefs = []) {
  const seen = new Set()
  const dshOptions = []
  for (const entry of roster?.models ?? []) {
    if (!entry?.ref || isLocalRoute(entry.ref) || seen.has(entry.ref)) continue
    seen.add(entry.ref)
    dshOptions.push({
      value: entry.ref,
      label: entry.name ? `${entry.name} (${entry.providerName || entry.provider || 'DSH'})` : entry.ref,
    })
  }
  const localOptions = []
  for (const agent of localAgents?.agents ?? []) {
    if (!agent?.route) continue
    const ref = `${agent.route}/default`
    if (seen.has(ref)) continue
    seen.add(ref)
    localOptions.push({
      value: ref,
      label: agent.name || agent.route,
    })
  }
  for (const entry of roster?.models ?? []) {
    if (!entry?.ref || !isLocalRoute(entry.ref) || seen.has(entry.ref)) continue
    seen.add(entry.ref)
    localOptions.push({
      value: entry.ref,
      label: workerModelLabel(entry.ref, roster) || entry.ref,
    })
  }
  const customOptions = []
  for (const ref of extraRefs) {
    if (typeof ref !== 'string' || ref === '' || seen.has(ref)) continue
    seen.add(ref)
    customOptions.push({ value: ref, label: ref })
  }
  const groups = [
    { value: '', label: t('Same model as Bot') },
  ]
  if (dshOptions.length > 0) groups.push({ group: t('DS Bot models'), options: dshOptions })
  if (localOptions.length > 0) groups.push({ group: t('Local agents'), options: localOptions })
  if (customOptions.length > 0) groups.push({ group: t('Saved'), options: customOptions })
  return groups
}

/** Per-Bot Worker model override picker: inherits the team default or Bot model when unset. */
export function WorkerModelPicker({ model, actions, roster, disabled, onPick, portalRef, wide = false }) {
  const teamDefault = roster.prefs?.workerConfig?.defaultModel
  return h(ModelMenu, {
    bot: { id: 'worker-model', name: t('Worker model'), model },
    roster, actions, disabled,
    allowEngineSwitch: true,
    withEfforts: false,
    portalRef,
    wide,
    unsetLabel: teamDefault ? workerModelLabel(teamDefault, roster) : t('Same model as Bot'),
    onPick,
    onStageEngineSwitch: staged => { if (staged) onPick(staged.target) },
  })
}
