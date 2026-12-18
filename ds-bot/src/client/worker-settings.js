import { createElement as h, useMemo, useState } from 'react'
import { SelectMenu } from './select-menu.js'
import { Choice, SettingRow, SettingSection } from './ui/controls.js'
import { useLocalAgents } from './agent-cards.js'
import { isLocalRoute } from './agent-routes.js'
import { t } from './i18n.js'

const PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/

function executorOptions(roster, localAgents, extraRefs = []) {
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
      label: `${agent.name || agent.route} (${t('Local agent')})`,
    })
  }
  for (const entry of roster?.models ?? []) {
    if (!entry?.ref || !isLocalRoute(entry.ref) || seen.has(entry.ref)) continue
    seen.add(entry.ref)
    localOptions.push({
      value: entry.ref,
      label: entry.name ? `${entry.name} (${t('Local agent')})` : entry.ref,
    })
  }
  const customOptions = []
  for (const ref of extraRefs) {
    if (typeof ref !== 'string' || ref === '' || seen.has(ref)) continue
    seen.add(ref)
    customOptions.push({ value: ref, label: ref })
  }
  const groups = [
    { value: '', label: t('Follow team default') },
  ]
  if (dshOptions.length > 0) groups.push({ label: t('DS Bot models'), options: dshOptions })
  if (localOptions.length > 0) groups.push({ label: t('Local agents'), options: localOptions })
  if (customOptions.length > 0) groups.push({ label: t('Saved'), options: customOptions })
  return groups
}

function WorkerWaitField({ value, disabled, save }) {
  const [draft, setDraft] = useState(null)
  const text = draft !== null && draft.base === value ? draft.text : String(value)
  const commit = () => {
    const parsed = Number(text.trim())
    setDraft(null)
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 120) return
    const next = Math.round(parsed)
    if (next !== value) save(next)
  }
  return h('input', {
    className: 'bt-input bt-set-number',
    type: 'number',
    min: 0,
    max: 120,
    step: 1,
    disabled,
    'aria-label': t('Sync wait before async (seconds)'),
    value: text,
    onChange: event => setDraft({ base: value, text: event.target.value }),
    onBlur: commit,
    onKeyDown: event => { if (event.key === 'Enter') event.target.blur() },
  })
}

export function WorkerRoutingSection({ roster, actions, run, readOnly = false }) {
  const cfg = roster?.prefs?.workerConfig ?? {}
  const profiles = Array.isArray(cfg.profiles) ? cfg.profiles : []
  const localAgents = useLocalAgents(true)
  const [adding, setAdding] = useState(false)
  const [draftId, setDraftId] = useState('')
  const [draftName, setDraftName] = useState('')
  const [draftModel, setDraftModel] = useState('')
  const [draftDesc, setDraftDesc] = useState('')
  const [draftError, setDraftError] = useState('')

  const options = useMemo(
    () => executorOptions(roster, localAgents, [cfg.defaultModel, ...profiles.map(p => p.model)]),
    [roster, localAgents, cfg.defaultModel, profiles],
  )
  const profileModelOptions = useMemo(
    () => options.filter(entry => entry.value !== ''),
    [options],
  )

  const saveConfig = (next) => {
    const cleaned = {
      ...(next.defaultModel ? { defaultModel: next.defaultModel } : {}),
      ...(next.defaultEffort ? { defaultEffort: next.defaultEffort } : {}),
      ...(next.defaultPreset ? { defaultPreset: next.defaultPreset } : {}),
      ...(next.syncWaitSec !== undefined && next.syncWaitSec !== 15 ? { syncWaitSec: next.syncWaitSec } : {}),
      ...(Array.isArray(next.profiles) && next.profiles.length > 0 ? { profiles: next.profiles } : {}),
    }
    return run(actions.setPrefs({ workerConfig: Object.keys(cleaned).length > 0 ? cleaned : null }))
  }

  const addProfile = () => {
    const id = draftId.trim().toLowerCase()
    const model = draftModel.trim()
    if (!PROFILE_ID_RE.test(id)) {
      setDraftError(t('Use lowercase letters, digits, "-" or "_" for profile id.'))
      return
    }
    if (profiles.some(p => p.id === id)) {
      setDraftError(t('A profile with that id already exists.'))
      return
    }
    if (!model) {
      setDraftError(t('Choose a model or local agent for this profile.'))
      return
    }
    setDraftError('')
    const nextProfiles = [
      ...profiles,
      {
        id,
        name: draftName.trim() || id,
        ...(draftDesc.trim() ? { description: draftDesc.trim() } : {}),
        model,
      },
    ]
    void Promise.resolve(saveConfig({ ...cfg, profiles: nextProfiles })).then((ok) => {
      if (ok !== false) {
        setDraftId('')
        setDraftName('')
        setDraftModel('')
        setDraftDesc('')
        setAdding(false)
      }
    })
  }

  const removeProfile = (id) => {
    const nextProfiles = profiles.filter(p => p.id !== id)
    void saveConfig({ ...cfg, profiles: nextProfiles })
  }

  return h(SettingSection, {
    title: t('Worker routing'),
    settingId: 'worker-routing',
    action: readOnly ? null : h('button', {
      type: 'button',
      className: 'bt-soft bt-soft-sm',
      onClick: () => { setAdding(v => !v); setDraftError('') },
    }, adding ? t('Cancel') : t('Add profile')),
  },
  h(SettingRow, { label: t('Default worker executor'), settingId: 'worker-default-executor' },
    h(SelectMenu, {
      label: t('Default worker executor'),
      value: cfg.defaultModel ?? '',
      options,
      disabled: readOnly,
      onChange: value => void saveConfig({ ...cfg, defaultModel: value || undefined }),
    }),
    cfg.defaultModel ? h('button', {
      type: 'button',
      className: 'bt-soft bt-soft-sm',
      disabled: readOnly,
      onClick: () => void saveConfig({ ...cfg, defaultModel: undefined }),
    }, t('Reset')) : null),
  h(SettingRow, { label: t('Sync wait before async (seconds)'), settingId: 'worker-sync-wait' },
    h(WorkerWaitField, {
      value: cfg.syncWaitSec ?? 15,
      disabled: readOnly,
      save: syncWaitSec => void saveConfig({ ...cfg, syncWaitSec }),
    })),
  ...profiles.map(profile => h('div', { key: profile.id, className: 'bt-set-row bt-wk-profile-row' },
    h('span', { className: 'bt-set-copy' },
      h('span', { className: 'bt-bs-label' }, `${profile.name} (${profile.id})`),
      h('span', { className: 'bt-set-hint' }, [profile.model, profile.description].filter(Boolean).join(' · '))),
    readOnly ? null : h('button', {
      type: 'button',
      className: 'bt-soft bt-soft-sm',
      onClick: () => removeProfile(profile.id),
    }, t('Remove')))),
  adding ? h('div', { className: 'bt-wk-profile-form' },
    h('div', { className: 'bt-wk-profile-grid' },
      h('input', {
        className: 'bt-input',
        value: draftId,
        placeholder: t('Profile id (e.g. coding)'),
        'aria-label': t('Profile id'),
        maxLength: 32,
        onChange: event => setDraftId(event.target.value),
      }),
      h('input', {
        className: 'bt-input',
        value: draftName,
        placeholder: t('Display name'),
        'aria-label': t('Display name'),
        maxLength: 48,
        onChange: event => setDraftName(event.target.value),
      })),
    h(SelectMenu, {
      label: t('Profile executor'),
      value: draftModel,
      placeholder: t('Choose a model or local agent'),
      options: profileModelOptions,
      disabled: readOnly,
      onChange: setDraftModel,
    }),
    h('input', {
      className: 'bt-input',
      value: draftDesc,
      placeholder: t('When should Router pick this profile?'),
      'aria-label': t('Profile description'),
      maxLength: 160,
      onChange: event => setDraftDesc(event.target.value),
    }),
    draftError ? h('div', { className: 'bt-note bt-danger', role: 'alert' }, draftError) : null,
    h('div', { className: 'bt-actions' },
      h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: readOnly, onClick: addProfile }, t('Save profile')))) : null)
}

export function WorkModeCard({ bot, actions, run, Card, disabled = false }) {
  const current = bot?.workMode === 'router' ? 'router' : 'direct'
  const [pendingState, setPendingState] = useState(null)
  const [saving, setSaving] = useState(false)
  const pending = pendingState && pendingState.botId === bot?.id && pendingState.current === current ? pendingState.next : null

  const pick = (next) => {
    if (disabled || saving) return
    if (next === current) {
      setPendingState(null)
      return
    }
    setPendingState({ botId: bot?.id, current, next })
  }

  const confirm = () => {
    if (!pending || disabled || saving) return
    setSaving(true)
    void Promise.resolve(run(actions.updateBot(bot.id, { workMode: pending, changeWorkMode: true })))
      .finally(() => {
        setSaving(false)
        setPendingState(null)
      })
  }

  return h(Card, { title: t('Work mode') },
    h('div', { className: 'bt-set-row bt-bs-row' },
      h('span', { className: 'bt-set-copy' },
        h('span', { className: 'bt-bs-label' }, t('Execution mode'))),
      h(Choice, {
        label: t('Work mode'),
        value: pending ?? current,
        options: [['direct', 'Direct'], ['router', 'Router']],
        disabled: disabled || saving,
        pick,
      })),
    pending ? h('div', { className: 'bt-set-row bt-bs-row bt-wk-confirm' },
      h('span', { className: 'bt-set-copy' },
        h('span', { className: 'bt-set-hint' }, pending === 'router'
          ? t('Starts a fresh part. Primary thread routes tasks to isolated Worker Sessions using team Worker routing.')
          : t('Starts a fresh part. Primary thread executes tools directly again.'))),
      h('div', { className: 'bt-actions' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: saving, onClick: () => setPendingState(null) }, t('Cancel')),
        h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: saving, onClick: confirm }, t('Confirm')))) : null,
    current === 'router' && !pending && actions?.openSettings ? h('div', { className: 'bt-set-row bt-bs-row' },
      h('span', { className: 'bt-set-copy' },
        h('span', { className: 'bt-set-hint' }, t('Worker executors are configured once for the team.'))),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => actions.openSettings('general') }, t('Worker routing'))) : null)
}
