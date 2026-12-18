import { createElement as h } from 'react'
import { t } from './i18n.js'
import { ModelMenu } from './model-menu.js'
import { Choice } from './ui/controls.js'

export function WorkMode({ mode, model, actions, roster, disabled, change, portalRef }) {
  const router = mode === 'router'
  const pick = workerModel => change({ workerModel })
  return h('div', { className: 'bt-field', 'data-work-mode': mode ?? 'direct' },
    h(Choice, {
      label: t('Work mode'), value: router ? 'router' : 'direct', disabled,
      options: [['direct', 'Work directly'], ['router', 'Router']],
      pick: workMode => change({ workMode }),
    }),
    router ? h(ModelMenu, {
      bot: { id: 'worker-model', name: t('Worker model'), model }, roster, actions, disabled,
      allowEngineSwitch: true, withEfforts: false, portalRef, wide: true,
      unsetLabel: t('Same model as Bot'), onPick: pick,
      onStageEngineSwitch: staged => { if (staged) pick(staged.target) },
    }) : null)
}
