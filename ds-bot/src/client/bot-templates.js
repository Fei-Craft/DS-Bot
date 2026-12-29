import { createElement as h, useRef, useState } from 'react'
import { hostText, t } from './i18n.js'
import { DeepView, DeepViewActions, SelectMenu, SettingRow, StatusAlert, Switch } from './ui/index.js'

export function TemplatePreview({ view, settings = false, busy, onCancel, onConfirm, initialReplace = [] }) {
  const [replace, setReplace] = useState(initialReplace)
  const row = (label, value, key = label) => h(SettingRow, { key, label, stack: true }, value)
  const text = value => h('span', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, value || '—')
  const status = item => item.status === 'selected' ? t('Enabled')
    : item.status === 'available' ? t('Installed')
      : item.status === 'not-authorized' ? t('Not authorized')
        : item.status === 'not-selected' ? t('Not enabled') : t('Unavailable')
  return h(DeepView, { title: view.title, detail: view.source },
    ...view.diff.map(({ field, base, current, candidate, keep }) => h('div', { key: field },
      h('strong', null, field === 'role' ? t('Label') : t('Instructions')),
      row(t('Base'), text(base)), row(t('Current'), text(current)), row(t('Template value'), text(candidate)),
      keep && !settings ? row(t('Replace my text'), h(Switch, {
        label: field === 'role' ? t('Replace label') : t('Replace instructions'), on: replace.includes(field),
        onChange: value => setReplace(previous => value ? [...previous, field] : previous.filter(item => item !== field)),
      })) : null)),
    view.model ? row(t('Model'), [view.modelBefore, view.model].filter(Boolean).join(' → ')) : null,
    view.preset ? row(t('Agent preset'), [view.presetBefore, view.preset].filter(Boolean).join(' → ')) : null,
    ...view.recommendations.map((item, index) => row(item.id,
      [item.required ? t('Required') : t('Recommended'), status(item)].join(' · '), index)),
    view.recommendations.length ? h('p', { className: 'bt-note' },
      view.recommendations.some(item => item.key)
        ? t('Grant managed plugin access in Plugins settings, and attach capabilities in Bot settings.')
        : t('Manage capability access separately in Bot settings.')) : null,
    ...view.problems.map((problem, index) => h(StatusAlert, { key: index, error: hostText(problem) })),
    h(DeepViewActions, { actions: [
      { label: t('Cancel'), disabled: busy, onClick: onCancel },
      { label: settings ? t('Set as default') : t('Apply template'), variant: 'primary', busy,
        disabled: view.problems.length > 0, onClick: () => onConfirm({ key: view.key, review: view.review, replace }, view.title) },
    ] }))
}

export function BotTemplatePicker({ actions, botId, form, current, selected, defaultKey, settings = false, disabled, onConfirm, onClear, onCancelReview }) {
  const [items, setItems] = useState(null)
  const [view, setView] = useState(null)
  const [pending, setPending] = useState(null)
  const busy = pending !== null
  const [error, setError] = useState('')
  const request = useRef(0)
  const dismiss = () => { request.current++; setItems(null); setView(null); setError(''); setPending(null) }
  const fetchPreview = async key => {
    const seq = ++request.current
    setView(null)
    setError('')
    setPending('preview')
    try {
      const next = await actions.previewBotTemplate({ key, botId, form })
      if (seq === request.current) setView(next)
    } catch (failure) {
      if (seq === request.current) setError(hostText(failure.message))
    } finally {
      if (seq === request.current) setPending(null)
    }
  }
  const open = async () => {
    const seq = ++request.current
    setError('')
    setPending('preview')
    try {
      const result = await actions.botTemplates()
      if (seq !== request.current) return
      setItems(result.items)
      const key = current?.key ?? selected?.key ?? (botId === undefined ? defaultKey ?? result.defaultKey : undefined)
      if (key && selected !== null) void fetchPreview(key)
    } catch (failure) {
      if (seq === request.current) setError(hostText(failure.message))
    } finally {
      if (seq === request.current) setPending(null)
    }
  }
  const commit = async (choice, name) => {
    setPending('commit')
    setError('')
    try {
      await (choice === null ? onClear() : onConfirm(choice, name, selected?.pending ?? view))
      dismiss()
    } catch (failure) {
      setError(hostText(failure.message))
      setPending(null)
    }
  }
  if (!actions.botTemplates) return null
  if (selected?.pending) return h('div', { className: 'bt-field' },
    h(TemplatePreview, {
      key: selected.pending.review, view: selected.pending, initialReplace: selected.choice.replace,
      busy, onCancel: onCancelReview, onConfirm: commit,
    }),
    error ? h(StatusAlert, { error }) : null)
  const chosen = selected ?? current
  const activeDefault = selected !== null && defaultKey
  return h('div', { className: 'bt-field' },
    h(DeepViewActions, { start: chosen?.title || (activeDefault ? t('Default Bot template') : t('Bot template')), actions: [
      items === null && { label: t('Browse templates'), disabled, busy, onClick: open },
      (chosen || activeDefault) && { label: t('Continue without template'), disabled, busy, onClick: () => commit(null) },
      items !== null && !view && { label: t('Cancel'), disabled: pending === 'commit', onClick: dismiss },
    ] }),
    items?.length ? h(SelectMenu, { 'aria-label': t('Bot template'), value: view?.key ?? '', disabled: busy || disabled,
      options: [{ value: '', label: t('Choose a Bot template') }, ...items.map(item => ({ value: item.key, label: item.source + ' / ' + item.id }))],
      onChange: key => { if (key) void fetchPreview(key); else setView(null) },
    }) : items ? h('p', { className: 'bt-note' }, t('No installed Bot templates.')) : null,
    view ? h(TemplatePreview, { key: view.review, view, settings, busy, onCancel: dismiss, onConfirm: commit }) : null,
    error ? h(StatusAlert, { error }) : null)
}
