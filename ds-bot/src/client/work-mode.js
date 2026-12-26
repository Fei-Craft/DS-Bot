import { createElement as h, useState } from 'react'
import { t } from './i18n.js'
import { ModelMenu } from './model-menu.js'
import { Choice } from './ui/controls.js'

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
  return h('div', { className: 'bt-field', 'data-work-mode': mode ?? 'direct' },
    h(Choice, {
      label: t('Work mode'), value: pending ?? mode ?? 'direct', disabled: disabled || saving,
      options: [['direct', 'Work directly'], ['router', 'Router']],
      pick: workMode => existing ? setPending(workMode === (mode ?? 'direct') ? undefined : workMode) : change({ workMode }),
    }),
    pending ? h('div', { className: 'bt-set-row bt-bs-row', 'data-work-mode-confirm': pending },
      h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-set-hint' }, pending === 'router'
        ? t('Starts a fresh part. Primary thread routes tasks to isolated Worker Sessions using team Worker routing.')
        : t('Starts a fresh part. Primary thread executes tools directly again.'))),
      h('div', { className: 'bt-actions' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: saving, onClick: () => setPending(undefined) }, t('Cancel')),
        h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: disabled || saving, onClick: confirm }, t('Confirm'))))
      : router ? h(ModelMenu, {
      bot: { id: 'worker-model', name: t('Worker model'), model }, roster, actions, disabled,
      allowEngineSwitch: true, withEfforts: false, portalRef, wide: true,
      unsetLabel: roster.prefs?.workerConfig?.defaultModel ?? t('Same model as Bot'), onPick: pick,
      onStageEngineSwitch: staged => { if (staged) pick(staged.target) },
    }) : null)
}
