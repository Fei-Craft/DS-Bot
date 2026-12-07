import { createElement as h, Fragment, useEffect, useMemo, useState } from 'react'
import { isDshSkillName, storedDshSkills } from '../shared/dsh-skills.js'
import { hostText, t } from './i18n.js'
import { Segmented } from './motion.js'

function SkillChoices({ botId, actions, selected, saved, disabled, onToggle }) {
  const [catalog, setCatalog] = useState(null)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [query, setQuery] = useState('')
  useEffect(() => {
    let live = true
    setError('')
    actions.botSkillCatalog(botId).then(
      items => {
        if (!live) return
        if (!Array.isArray(items)) {
          setError('DSH skill discovery is incomplete. Try again after the providers are ready.')
          return
        }
        setCatalog(items.filter(skill => isDshSkillName(skill?.name)).map(({ name, description }) => ({
          name, description: typeof description === 'string' ? description : '',
        })))
      },
      failure => { if (live) setError(failure?.message ?? String(failure)) },
    )
    return () => { live = false }
  }, [actions, botId, attempt])

  const choices = new Map((catalog ?? []).map(skill => [skill.name, skill]))
  for (const name of [...(saved ?? []), ...selected]) {
    if (!choices.has(name)) choices.set(name, { name, description: catalog === null ? '' : t('Unavailable') })
  }
  const needle = query.trim().toLowerCase()
  const rows = [...choices.values()].filter(({ name, description }) => name.toLowerCase().includes(needle)
    || description?.toLowerCase().includes(needle))
  return h(Fragment, null,
    error ? h('div', { className: 'bt-set-row bt-bs-row' },
      h('span', { className: 'bt-set-copy bt-set-hint bt-danger', role: 'alert' }, hostText(error)),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setAttempt(n => n + 1) }, t('Retry')))
      : catalog === null ? h('div', { className: 'bt-set-row bt-set-hint', role: 'status' }, t('Loading…')) : null,
    choices.size > 0 ? h('div', { className: 'bt-set-row' }, h('input', {
      type: 'search', className: 'bt-input', 'aria-label': t('Search skills'), placeholder: t('Search skills'),
      value: query, onChange: event => setQuery(event.target.value),
    })) : null,
    rows.length > 0 ? h('div', { className: 'bt-dsh-skill-list' }, rows.map(({ name, description }) =>
      h('label', { key: name, className: 'bt-set-row bt-bs-row' },
        h('input', {
          type: 'checkbox', 'aria-label': name, checked: selected.has(name), disabled,
          onChange: event => onToggle(name, event.target.checked),
        }),
        h('span', { className: 'bt-set-copy' },
          h('span', { className: 'bt-bs-label' }, name),
          description ? h('span', { className: 'bt-set-hint' }, description) : null))))
      : catalog !== null || choices.size ? h('div', { className: 'bt-set-row bt-set-hint', role: 'status' }, choices.size ? t('No matches') : t('No DSH skills available')) : null)
}

export function BotSkillSettings({ bot, actions, run, Card, disabled = false }) {
  // undefined follows the roster while null explicitly restores DSH defaults.
  const [draft, setDraft] = useState(undefined)
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    if (disabled) setDraft(undefined)
  }, [disabled])
  const saved = useMemo(() => storedDshSkills(bot.dshSkills) ?? null, [bot.dshSkills])
  const activeDraft = disabled ? undefined : draft
  const value = activeDraft === undefined ? saved : activeDraft
  const selected = new Set(value)
  const change = update => setDraft(previous => {
    const next = update(previous === undefined ? saved : previous)
    if (next === null || saved === null) return next === saved ? undefined : next
    const names = new Set(next)
    return names.size === saved.length && saved.every(name => names.has(name)) ? undefined : next
  })
  const toggle = (name, checked) => change(previous => {
    const names = new Set(previous)
    if (checked) names.add(name)
    else names.delete(name)
    return [...names]
  })
  const save = async () => {
    if (disabled || saving || draft === undefined) return
    setSaving(true)
    try {
      if (await run(actions.updateBot(bot.id, { dshSkills: draft })) !== false) setDraft(undefined)
    } finally { setSaving(false) }
  }
  const inherit = value === null
  return h(Card, { title: t('DSH skills') },
    h('div', { className: 'bt-set-row' },
      h(Segmented, { label: t('DSH skills'), value: inherit ? 'default' : 'selected' },
        h('button', { type: 'button', 'aria-pressed': inherit, disabled: disabled || saving, onClick: () => change(() => null) }, t('Use DSH defaults')),
        h('button', { type: 'button', 'aria-pressed': !inherit, disabled: disabled || saving, onClick: () => { if (inherit) change(() => saved ?? []) } }, t('Only selected skills')))),
    inherit ? null : h(SkillChoices, {
      key: JSON.stringify([bot.workDir, bot.agentPreset, bot.private]), botId: bot.id, actions, selected, saved, disabled: disabled || saving, onToggle: toggle,
    }),
    !inherit || activeDraft !== undefined ? h('div', { className: 'bt-set-row bt-bs-row bt-task-foot' },
      !inherit ? h('span', { className: 'bt-set-copy bt-set-hint' }, t('{count} selected', { count: selected.size })) : null,
      activeDraft !== undefined ? h(Fragment, null,
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: disabled || saving, onClick: () => setDraft(undefined) }, t('Cancel')),
        h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: disabled || saving, onClick: save }, saving ? t('Saving…') : t('Save changes'))) : null) : null)
}
