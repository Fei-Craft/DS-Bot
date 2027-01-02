import { createElement as h, Fragment, useState } from 'react'
import { t } from './i18n.js'
import { ModelMenu, modelOf } from './model-menu.js'
import { Choice } from './ui/controls.js'
import { isLocalRoute } from '../shared/agent-routes.js'

/** A Worker's model by name. A CLI's own default model is best known by the CLI. */
export function workerModelLabel(ref, roster) {
  const model = modelOf({ model: ref }, roster)
  return isLocalRoute(ref) && ref.endsWith('/default') ? model?.provider : model?.name
}

/** A Worker's thinking level by name; an id its model does not list stays readable. */
export function workerEffortLabel(ref, effort, roster) {
  return effort && (roster.models?.find(model => model.ref === ref)?.reasoning?.efforts?.find(({ id }) => id === effort)?.name ?? effort)
}

export function WorkMode({ mode, model, actions, roster, disabled, change, portalRef, existing = false }) {
  const [pending, setPending] = useState()
  const [saving, setSaving] = useState(false)
  const router = mode === 'router'
  const pick = workerModel => change({ workerModel })
  const confirm = async () => {
    setSaving(true)
    try { await change({ workMode: pending, changeWorkMode: true }) }
    finally { setSaving(false); setPending(undefined) }
  }
  const modes = h(Choice, {
    label: t('Work mode'), className: existing ? 'bt-wk-modes' : undefined, value: pending ?? mode ?? 'direct', disabled: disabled || saving,
    options: [['direct', 'Work directly'], ['router', 'Router']],
    pick: workMode => existing ? setPending(workMode === (mode ?? 'direct') ? undefined : workMode) : change({ workMode }),
  })
  const models = router && !pending ? h(ModelMenu, {
    bot: { id: 'worker-model', name: t('Worker model'), model }, roster, actions, disabled,
    allowEngineSwitch: true, withEfforts: false, portalRef, wide: !existing,
    unsetLabel: roster.prefs?.workerConfig?.defaultModel ? workerModelLabel(roster.prefs.workerConfig.defaultModel, roster) : t('Same model as Bot'), onPick: pick,
    onStageEngineSwitch: staged => { if (staged) pick(staged.target) },
  }) : null
  if (!existing) {
    return h(Fragment, null,
      h('div', { className: 'bt-field' }, h('span', { className: 'bt-field-label' }, t('Work mode')), modes),
      models ? h('div', { className: 'bt-field' }, h('span', { className: 'bt-field-label' }, t('Worker model')), models) : null)
  }
  return h(Fragment, null,
    h('div', { className: 'bt-set-row bt-bs-row', 'data-work-mode': mode ?? 'direct' }, modes),
    pending ? h('div', { className: 'bt-set-row bt-bs-row', 'data-work-mode-confirm': pending },
      h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-set-hint' }, pending === 'router'
        ? t('Starts a fresh part. The chat stays free while Worker Sessions do the work.')
        : t('Starts a fresh part. The Bot does the work in the chat again.'))),
      h('div', { className: 'bt-actions' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: saving, onClick: () => setPending(undefined) }, t('Cancel')),
        h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: disabled || saving, onClick: confirm }, t('Confirm')))) : null,
    models ? h('div', { className: 'bt-set-row bt-bs-row' },
      h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('Worker model'))), models) : null)
}
