import { createElement as h, useMemo, useState } from 'react'
import { SelectMenu } from './select-menu.js'
import { MiddleEllipsis, SettingRow, SettingSection } from './ui/controls.js'
import { useLocalAgents } from './agent-cards.js'
import { isLocalRoute } from '../shared/agent-routes.js'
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
    { value: '', label: t('Same model as Bot') },
  ]
  if (dshOptions.length > 0) groups.push({ label: t('DS Bot models'), options: dshOptions })
  if (localOptions.length > 0) groups.push({ label: t('Local agents'), options: localOptions })
  if (customOptions.length > 0) groups.push({ label: t('Saved'), options: customOptions })
  return groups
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
  const [saving, setSaving] = useState(false)
  const [editing, setEditing] = useState(null)

  const options = useMemo(
    () => executorOptions(roster, localAgents, [cfg.defaultModel, ...profiles.map(p => p.model)]),
    [roster, localAgents, cfg.defaultModel, profiles],
  )
  const profileModelOptions = useMemo(
    () => options.filter(entry => entry.value !== ''),
    [options],
  )

  const saveConfig = async (next) => {
    if (readOnly || saving) return false
    const cleaned = {
      ...(next.defaultModel ? { defaultModel: next.defaultModel } : {}),
      ...(next.defaultEffort ? { defaultEffort: next.defaultEffort } : {}),
      ...(next.defaultPreset ? { defaultPreset: next.defaultPreset } : {}),
      ...(Array.isArray(next.profiles) && next.profiles.length > 0 ? { profiles: next.profiles } : {}),
    }
    setSaving(true)
    try {
      return await run(actions.setPrefs({ workerConfig: Object.keys(cleaned).length > 0 ? cleaned : null }), { lock: true })
    } finally { setSaving(false) }
  }

  const addProfile = () => {
    const id = draftId.trim().toLowerCase()
    const model = draftModel.trim()
    if (!PROFILE_ID_RE.test(id)) {
      setDraftError(t('Use lowercase letters, digits, "-" or "_" for profile id.'))
      return
    }
    if (profiles.some(p => p.id === id && id !== editing)) {
      setDraftError(t('A profile with that id already exists.'))
      return
    }
    if (!model) {
      setDraftError(t('Choose a model or local agent for this profile.'))
      return
    }
    setDraftError('')
    const draft = { id, name: draftName.trim() || id, description: draftDesc.trim(), model }
    const nextProfiles = editing ? profiles.map(p => p.id === editing ? { ...p, ...draft } : p) : [...profiles, draft]
    void Promise.resolve(saveConfig({ ...cfg, profiles: nextProfiles })).then((ok) => {
      if (ok !== false) {
        setDraftId('')
        setDraftName('')
        setDraftModel('')
        setDraftDesc('')
        setAdding(false)
        setEditing(null)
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
      disabled: saving,
      onClick: () => {
        setAdding(!adding)
        setEditing(null)
        setDraftId('')
        setDraftName('')
        setDraftModel('')
        setDraftDesc('')
        setDraftError('')
      },
    }, adding ? t('Cancel') : t('Add profile')),
  },
  h(SettingRow, { label: t('Default worker executor'), settingId: 'worker-default-executor' },
    h(SelectMenu, {
      label: t('Default worker executor'),
      value: cfg.defaultModel ?? '',
      options,
      disabled: readOnly || saving,
      onChange: value => void saveConfig({ ...cfg, defaultModel: value || undefined }),
    }),
    cfg.defaultModel ? h('button', {
      type: 'button',
      className: 'bt-soft bt-soft-sm',
      disabled: readOnly || saving,
      onClick: () => void saveConfig({ ...cfg, defaultModel: undefined }),
    }, t('Reset')) : null),
  ...profiles.map(profile => h('div', { key: profile.id, className: 'bt-set-row bt-wk-profile-row' },
    h('span', { className: 'bt-set-copy' },
      h('span', { className: 'bt-bs-label' }, `${profile.name} (${profile.id})`),
      h('span', { className: 'bt-set-hint' }, h(MiddleEllipsis, { text: profile.model })),
      profile.description ? h('span', { className: 'bt-set-hint' }, profile.description) : null),
    readOnly ? null : h('button', {
      type: 'button', className: 'bt-soft bt-soft-sm', disabled: adding || saving,
      onClick: () => {
        setEditing(profile.id)
        setDraftId(profile.id)
        setDraftName(profile.name)
        setDraftModel(profile.model)
        setDraftDesc(profile.description ?? '')
        setDraftError('')
        setAdding(true)
      },
    }, t('Edit')),
    readOnly ? null : h('button', {
      type: 'button',
      className: 'bt-soft bt-soft-sm',
      disabled: adding || saving, onClick: () => removeProfile(profile.id),
    }, t('Remove')))),
  adding && !readOnly ? h('div', { className: 'bt-wk-profile-form' },
    h('div', { className: 'bt-wk-profile-grid' },
      h('input', {
        className: 'bt-input',
        value: draftId,
        disabled: Boolean(editing),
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
      disabled: readOnly || saving,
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
      h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: saving, onClick: addProfile }, t('Save profile')))) : null)
}
