import { createElement as h, useState } from 'react'
import { isLocalRoute } from '../shared/agent-routes.js'
import { t } from './i18n.js'
import { ModelMenu, modelOf } from './model-menu.js'
import { Choice } from './ui/controls.js'
import { Collapse } from './ui/popover.js'

const MODE_OPTIONS = [['direct', 'Work directly'], ['router', 'Router']]

export function workerDefaultLabel(roster) {
  const teamDefault = roster?.prefs?.workerConfig?.defaultModel
  if (typeof teamDefault === 'string' && teamDefault !== '') {
    const shown = modelOf({ model: teamDefault }, roster)
    const provider = shown?.served
      ? shown.provider
      : ((roster?.models ?? []).find(m => m?.provider === shown?.provider && m.providerName)?.providerName ?? shown?.provider)
    const label = shown
      ? (isLocalRoute(teamDefault) && provider
          ? (teamDefault.endsWith('/default') || !shown.name || shown.name === provider
              ? provider
              : `${provider} · ${shown.name}`)
          : (shown.name || teamDefault))
      : teamDefault
    return `${label} · ${t('Default')}`
  }
  return t('Same model as Bot')
}

export function WorkMode({ mode, model, actions, roster, disabled, change, portalRef, existing = false, drawer = false }) {
  const [pending, setPending] = useState()
  const [saving, setSaving] = useState(false)
  const current = mode ?? 'direct'
  const router = current === 'router'
  const pick = workerModel => change({ workerModel })
  const unsetLabel = workerDefaultLabel(roster)

  const workerPicker = (wide) => h(ModelMenu, {
    bot: { id: 'worker-model', name: t('Worker model'), model },
    roster,
    actions,
    disabled: disabled || saving,
    allowEngineSwitch: true,
    withEfforts: false,
    portalRef,
    wide,
    unsetLabel,
    onPick: pick,
    onStageEngineSwitch: staged => { if (staged) pick(staged.target) },
  })

  if (!existing) {
    return h('div', { className: 'bt-wm-create', 'data-work-mode': current },
      h('div', { className: 'bt-field' },
        h('span', { className: 'bt-field-label' }, t('Work mode')),
        h(Choice, {
          label: t('Work mode'),
          value: current,
          disabled: disabled || saving,
          className: 'bt-wm-seg bt-wm-seg-full',
          options: MODE_OPTIONS,
          pick: workMode => change({ workMode }),
        })),
      h(Collapse, { open: router },
        router ? h('div', { className: 'bt-field bt-wm-create-model' },
          h('span', { className: 'bt-field-label' }, t('Worker model')),
          workerPicker(true)) : null))
  }

  const confirm = async () => {
    if (!pending || saving || disabled) return
    setSaving(true)
    try {
      const done = await Promise.resolve(change({ workMode: pending, changeWorkMode: true })).catch(() => false)
      if (done !== false) setPending(undefined)
    } finally {
      setSaving(false)
    }
  }

  return h('div', { className: 'bt-wm', 'data-work-mode': current },
    h('div', { className: drawer ? 'bt-set-row bt-bs-row bt-bs-stack bt-wm-row' : 'bt-set-row bt-bs-row bt-wm-row' },
      drawer ? null : h('span', { className: 'bt-set-copy' },
        h('span', { className: 'bt-bs-label' }, t('Mode'))),
      h(Choice, {
        label: t('Work mode'),
        value: pending ?? current,
        disabled: disabled || saving,
        className: drawer ? 'bt-wm-seg bt-wm-seg-full' : 'bt-wm-seg',
        options: MODE_OPTIONS,
        pick: workMode => setPending(workMode === current ? undefined : workMode),
      })),
    h(Collapse, { open: Boolean(pending) },
      pending ? h('div', {
        className: drawer ? 'bt-runmode bt-runmode-drawer bt-wm-sub' : 'bt-runmode bt-wm-confirm-wrap',
        'data-work-mode-confirm': pending,
      },
      h('div', { className: 'bt-runmode-confirm' },
        h('div', { className: 'bt-set-hint bt-wm-confirm-note' }, pending === 'router'
          ? t('Starts a fresh part. Primary thread routes tasks to isolated Worker Sessions using team Worker routing.')
          : t('Starts a fresh part. Primary thread executes tools directly again.')),
        h('div', { className: 'bt-runmode-actions' },
          h('button', { type: 'button', className: 'bt-send bt-runmode-go', disabled: disabled || saving, onClick: confirm }, t('Confirm')),
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: saving, onClick: () => setPending(undefined) }, t('Cancel'))))) : null),
    h(Collapse, { open: router && !pending },
      router && !pending ? h('div', { className: 'bt-set-row bt-bs-row bt-wm-sub' },
        h('span', { className: 'bt-set-copy' },
          h('span', { className: 'bt-bs-label' }, t('Worker model'))),
        workerPicker(false)) : null))
}
