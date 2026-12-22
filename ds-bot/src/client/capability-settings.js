import { createElement as h, Fragment, useEffect, useRef, useState } from 'react'
import { FolderMenu } from './folder-menu.js'
import { PlusIcon } from './icons.js'
import { t } from './i18n.js'
import { Segmented } from './motion.js'
import { SelectMenu } from './select-menu.js'

const blank = () => ({ name: '', kind: 'mcp', description: '', transport: 'stdio', command: '', argsText: '', envText: '{}', url: '', headersText: '{}', content: '', source: 'text', items: [] })
const parseMap = (text, label) => {
  let value
  try { value = JSON.parse(text || '{}') } catch { throw new Error(t('{label} must be valid JSON.', { label })) }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(t('{label} must be a JSON object.', { label }))
  return value
}
const statusText = (status, item) => !status ? undefined : status.state === 'ready' ? t('Ready')
  : status.state === 'needs-approval' ? t('Needs approval')
    : status.state === 'error' ? t(item?.source === 'directory' ? 'Could not load skill: {error}' : 'Could not connect: {error}', { error: status.error ?? '' })
      : t('Connecting…')

function Field({ label, value, onChange, multiline = false, disabled = false, placeholder }) {
  return h('label', { className: 'bt-set-row bt-bs-row bt-bs-stack' },
    h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t(label))),
    h(multiline ? 'textarea' : 'input', {
      className: multiline ? 'bt-input bt-input-area' : 'bt-input',
      value,
      disabled,
      maxLength: label === 'Name' ? 32 : undefined,
      placeholder,
      spellCheck: false,
      onChange: event => onChange(event.target.value),
    }))
}

function CapabilityForm({ draft, setDraft, items, actions, busy, setBusy, onClose }) {
  const [error, setError] = useState('')
  const directorySkill = draft.kind === 'skill' && draft.source === 'directory'
  const selectedSkill = directorySkill ? draft.selectedSkill : undefined
  const name = selectedSkill?.name ?? draft.name
  const description = selectedSkill?.description ?? draft.description
  const canSave = !busy && (!directorySkill || !!selectedSkill)
  const set = (key, value) => setDraft(previous => ({ ...previous, [key]: value }))
  const run = async (task) => {
    setBusy(true)
    setError('')
    try {
      await task
    } catch (failure) {
      setError(failure?.message ?? String(failure))
    } finally {
      setBusy(false)
    }
  }
  const pickDirectory = async (directory) => {
    set('selectedSkill', undefined)
    await run(actions.previewSkillDirectory(directory).then((preview) => {
      if (draft.originalName && preview.name !== draft.originalName) {
        throw new Error(t('Choose a folder whose SKILL.md is named {name}.', { name: draft.originalName }))
      }
      if (!draft.originalName && items.some(item => item.name === preview.name)) {
        throw new Error(t('A capability named {name} already exists.', { name: preview.name }))
      }
      set('selectedSkill', preview)
    }))
  }
  // Re-importing a Skill folder opens on its current folder: preview it once so Save is
  // ready without asking the user to pick the same folder again. A folder that moved fails
  // the preview, shows its error, and the picker stays the way to choose another one.
  const [autoPreviewed, setAutoPreviewed] = useState(false)
  useEffect(() => {
    if (autoPreviewed || !directorySkill || draft.originalName === undefined) return
    if (typeof draft.directory !== 'string' || draft.directory === '') return
    setAutoPreviewed(true)
    void pickDirectory(draft.directory)
  }, [autoPreviewed])
  const changeSource = (source) => {
    setError('')
    set('source', source)
  }
  const submit = (event) => {
    event.preventDefault()
    if (!canSave) return
    setError('')
    let payload
    try {
      payload = { name: name.trim(), kind: draft.kind, description }
      if (draft.kind === 'mcp' && draft.transport === 'stdio') {
        payload.transport = 'stdio'
        payload.command = draft.command
        payload.args = draft.argsText.split('\n').filter(line => line !== '')
        payload.env = parseMap(draft.envText, t('Environment'))
      } else if (draft.kind === 'mcp') {
        payload.transport = 'streamable-http'
        payload.url = draft.url
        payload.headers = parseMap(draft.headersText, t('Headers'))
      } else if (directorySkill) {
        payload.source = 'directory'
        payload.originalName = draft.originalName
        if (selectedSkill) payload.directory = selectedSkill.directory
      } else if (draft.kind === 'skill') payload.content = draft.content
      else payload.items = draft.items
    } catch (failure) {
      setError(failure?.message ?? String(failure))
      return
    }
    void run(actions.saveCapability(payload).then(onClose))
  }
  const available = items.filter(item => item.name !== draft.name && ['mcp', 'skill'].includes(item.kind))
  return h('form', { className: 'bt-set-card bt-task-form', onSubmit: submit },
    h(Field, { label: 'Name', value: name, disabled: busy || directorySkill || draft.originalName !== undefined, onChange: value => set('name', value), placeholder: 'my-tool' }),
    h('div', { className: 'bt-set-row bt-bs-row' },
      h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('Type'))),
      h(SelectMenu, {
        className: 'bt-task-bot',
        'aria-label': t('Type'),
        value: draft.kind,
        disabled: busy || draft.originalName !== undefined,
        options: ['mcp', 'skill', 'pack'].map(kind => ({ value: kind, label: t(kind === 'mcp' ? 'MCP server' : kind === 'skill' ? 'Skill' : 'Pack') })),
        onChange: value => set('kind', value),
      })),
    draft.kind === 'skill' ? h('div', { className: 'bt-set-row bt-bs-row' },
      h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('Skill source'))),
      h(SelectMenu, {
        className: 'bt-task-bot',
        'aria-label': t('Skill source'),
        value: draft.source,
        disabled: busy || draft.originalName !== undefined,
        options: [
          { value: 'text', label: t('Skill text') },
          { value: 'directory', label: t('Skill folder') },
        ],
        onChange: changeSource,
      })) : null,
    directorySkill ? h('div', { className: 'bt-set-row bt-bs-row' },
      h('span', { className: 'bt-set-copy' },
        h('span', { className: 'bt-bs-label' }, t('Original folder')),
        h('span', { className: 'bt-set-hint' }, t('DS Bot copies the folder and its files.'))),
      h(FolderMenu, {
        value: selectedSkill?.directory ?? draft.directory,
        chooseLabel: draft.originalName ? t('Re-import from folder') : t('Choose a skill folder'),
        actions,
        run,
        onPick: pickDirectory,
        disabled: busy,
      })) : null,
    h(Field, { label: 'Description', value: description, disabled: busy || directorySkill, onChange: value => set('description', value) }),
    draft.kind === 'mcp' ? h('div', { className: 'bt-set-row bt-bs-row' },
      h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('Connection'))),
      h(SelectMenu, {
        className: 'bt-task-bot',
        'aria-label': t('Connection'),
        value: draft.transport,
        disabled: busy,
        options: [
          { value: 'stdio', label: t('Local command') },
          { value: 'streamable-http', label: t('HTTP server') },
        ],
        onChange: value => set('transport', value),
      })) : null,
    draft.kind === 'mcp' && draft.transport === 'stdio' ? h(Fragment, null,
      h(Field, { label: 'Command', value: draft.command, disabled: busy, onChange: value => set('command', value) }),
      h(Field, { label: 'Arguments (one per line)', value: draft.argsText, disabled: busy, onChange: value => set('argsText', value), multiline: true }),
      h(Field, { label: 'Environment', value: draft.envText, disabled: busy, onChange: value => set('envText', value), multiline: true, placeholder: t('{"API_KEY": "$DSH_SECRET_MY_KEY"}') })) : null,
    draft.kind === 'mcp' && draft.transport === 'streamable-http' ? h(Fragment, null,
      h(Field, { label: 'URL', value: draft.url, disabled: busy, onChange: value => set('url', value) }),
      h(Field, { label: 'Headers', value: draft.headersText, disabled: busy, onChange: value => set('headersText', value), multiline: true, placeholder: t('{"API_KEY": "$DSH_SECRET_MY_KEY"}') })) : null,
    draft.kind === 'skill' && !directorySkill ? h(Field, { label: 'Skill instructions', value: draft.content, disabled: busy, onChange: value => set('content', value), multiline: true }) : null,
    draft.kind === 'pack' ? h(Fragment, null,
      available.length === 0 ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('Save an MCP server or skill first.')))
        : available.map(item => h('label', { key: item.name, className: 'bt-set-row bt-bs-row' },
          h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, item.name)),
          h('input', { type: 'checkbox', checked: draft.items.includes(item.name), disabled: busy, onChange: event => set('items', event.target.checked ? [...draft.items, item.name] : draft.items.filter(name => name !== item.name)) })))) : null,
    error ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-danger bt-set-hint', role: 'alert' }, error)) : null,
    h('div', { className: 'bt-set-row bt-task-foot' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: onClose }, t('Cancel')),
      h('button', { type: 'submit', className: 'bt-send bt-soft-sm', disabled: !canSave }, draft.originalName ? t(directorySkill ? 'Re-import from folder' : 'Save changes') : t('Add capability'))))
}

function CapabilityRow({ item, onEdit, onDelete, onApprove, confirming, disabled = false }) {
  const isDirectorySkill = item.kind === 'skill' && item.source === 'directory'
  // A remote client gets no host path, so the folder is re-imported on the computer.
  const managedElsewhere = isDirectorySkill && typeof item.directory !== 'string'
  const detail = item.kind === 'pack' ? `${t('Pack')}: ${(item.items ?? []).join(', ') || t('No items')}`
    : item.kind === 'mcp' ? item.transport === 'stdio' ? t('Local command') : t('HTTP server')
      : t('Skill')
  const badge = item.kind === 'mcp' ? 'MCP' : item.kind === 'skill' ? t(isDirectorySkill ? 'Skill folder' : 'Skill') : t('Pack')
  const secondary = item.kind === 'pack'
    ? [item.description, (item.items ?? []).join(', ') || t('No items')].filter(Boolean).join(' · ')
    : managedElsewhere ? [item.description, t('Managed on the computer that runs DS Bot.')].filter(Boolean).join(' · ')
      : item.description || detail
  return h('div', { className: 'bt-connector' },
    h('div', { className: 'bt-connector-head' },
      h('span', { className: 'bt-connector-text' },
        h('span', { className: 'bt-connector-title' },
          h('span', { className: 'bt-connector-name' }, item.name),
          h('span', { className: 'bt-tag' }, badge)),
        h('span', { className: 'bt-connector-status' }, secondary)),
      h('span', { className: 'bt-connector-actions' },
        item.kind === 'mcp' && item.transport === 'stdio' && !item.approved
          ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled, onClick: onApprove }, t('Allow')) : null,
        item.builtin || managedElsewhere ? null : h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled, onClick: onEdit }, t(isDirectorySkill ? 'Re-import from folder' : 'Edit')),
        item.builtin ? null : h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled, onClick: onDelete }, confirming ? t('Click again to delete.') : t(isDirectorySkill ? 'Remove' : 'Delete')))))
}

export function CapabilitiesPage({ roster, actions, run }) {
  const readOnly = Boolean(roster?.readOnly)
  const items = [...(roster.capabilities ?? [])].sort((a, b) => a.name.localeCompare(b.name))
  const [draft, setDraft] = useState(null)
  const [busy, setBusy] = useState(false)
  const [confirming, setConfirming] = useState('')
  const openSeq = useRef(0)
  useEffect(() => {
    if (!confirming) return undefined
    const timer = setTimeout(() => setConfirming(''), 4000)
    return () => clearTimeout(timer)
  }, [confirming])
  const nextOpenKey = () => (openSeq.current += 1)
  const startNew = () => { if (!readOnly) setDraft({ ...blank(), openKey: nextOpenKey() }) }
  const edit = item => {
    if (readOnly) return
    setDraft({
      ...blank(),
      ...item,
      openKey: nextOpenKey(),
      originalName: item.name,
      argsText: (item.args ?? []).join('\n'),
      envText: JSON.stringify(item.env ?? {}, null, 2),
      headersText: JSON.stringify(item.headers ?? {}, null, 2),
      items: [...(item.items ?? [])],
    })
  }
  const remove = item => {
    if (readOnly) return
    if (confirming !== item.name) { setConfirming(item.name); return }
    setConfirming('')
    void run(actions.deleteCapability(item.name))
  }
  return h('section', { className: 'bt-set-section' },
    h('div', { className: 'bt-la-sec-head' },
      h('h3', null, t('Shared capabilities')),
      draft ? null : h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', 'data-tour': 'cap-add', disabled: readOnly || busy, onClick: startNew }, h(PlusIcon), t('Add capability'))),
    // The form holds the preview it ran and the error it hit, so the key follows the target:
    // switching from the add form or one row to another starts a fresh form that previews its
    // own folder, instead of reusing the previous target's preview state.
    draft && !readOnly ? h(CapabilityForm, { key: `${draft.originalName === undefined ? 'add' : `edit:${draft.originalName}`}:${draft.openKey ?? 0}`, draft, setDraft, items, actions, busy, setBusy, onClose: () => setDraft(null) }) : null,
    h('div', { className: 'bt-set-card bt-connectors-card' },
      items.length === 0 ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('No capabilities saved')))
        : items.map(item => h(CapabilityRow, {
          key: item.name,
          item,
          disabled: readOnly || busy,
          confirming: confirming === item.name,
          onEdit: () => edit(item),
          onDelete: () => remove(item),
          onApprove: () => { if (!readOnly) void run(actions.approveCapability(item.name)) },
        }))))
}

export function BotCapabilitiesCard({ bot, roster, actions, run, Card, disabled = false }) {
  const pending = useRef(new Map())
  const [, redraw] = useState(0)
  const refresh = () => redraw(value => value + 1)
  const choose = (name, mode, value) => {
    if (disabled) return
    let entry = pending.current.get(name)
    if ((entry?.desired ?? mode) === value) return
    if (entry) {
      entry.desired = value
      refresh()
      return
    }
    entry = { desired: value, saved: mode }
    pending.current.set(name, entry)
    refresh()
    const save = async () => {
      try {
        while (entry.desired !== entry.saved) {
          const next = entry.desired
          await actions.setBotCapability(bot.id, name, next !== 'off', next === 'catalog' ? 'catalog' : 'always')
          entry.saved = next
        }
      } finally {
        pending.current.delete(name)
        refresh()
      }
    }
    void run(save())
  }
  const items = [...(roster.capabilities ?? [])].sort((a, b) => Number(b.kind === 'pack') - Number(a.kind === 'pack') || a.name.localeCompare(b.name))
  const builtinNames = new Set(items.filter(item => item.builtin).map(item => item.name))
  const attached = new Set(bot.capabilities ?? [])
  const catalog = new Set(bot.packs ?? [])
  const savedMode = name => attached.has(name) ? 'always' : catalog.has(name) ? 'catalog' : 'off'
  const modeOf = name => pending.current.get(name)?.desired ?? savedMode(name)
  const statuses = roster.capabilityStatuses?.[bot.id] ?? {}
  if (items.length === 0) return null
  return h(Card, { title: t('Capabilities') },
    h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint bt-capability-hint' }, t('In catalog: the Bot loads this only when it needs it.'))),
    items.map(item => {
      const saved = savedMode(item.name)
      const mode = modeOf(item.name)
      const sources = mode !== 'always' ? items.filter(pack => pack.kind === 'pack' && pack.items?.includes(item.name)
        && (modeOf(pack.name) === 'always' || (mode === 'off' && modeOf(pack.name) === 'catalog'))) : []
      const needsApproval = (mode !== 'off' || sources.length > 0) && item.kind === 'mcp' && item.transport === 'stdio' && !item.approved
      const hint = mode === 'always' && !needsApproval ? statusText(statuses[item.name], item) : undefined
      const catalogOnly = item.builtin || (item.kind === 'pack' && item.items?.some(name => builtinNames.has(name)))
      const options = [['catalog', 'In catalog'], ['off', 'Off']]
      if (!catalogOnly) options.unshift(['always', 'Always on'])
      return h('div', { key: item.name, className: 'bt-set-row bt-bs-row bt-bs-stack' },
        h('span', { className: 'bt-set-copy' },
          h('span', { className: 'bt-bs-label' }, item.name),
          sources.map(pack => h('span', { key: pack.name, className: 'bt-set-hint bt-capability-hint' }, mode === 'off' ? `${t('Off')} · ` : null,
            modeOf(pack.name) === 'always' ? t('Always on via {name}', { name: pack.name }) : t('In catalog via {name}', { name: pack.name }))),
          needsApproval ? h('span', { className: 'bt-set-hint bt-capability-hint' }, t('Needs approval'), ' · ', t('Allow it in Shared capabilities.')) : null,
          hint ? h('span', { className: 'bt-set-hint' }, hint) : null),
        h(Segmented, { label: item.name, value: mode }, options.map(([value, label]) => h('button', {
          key: value, type: 'button', 'aria-pressed': mode === value, disabled,
          onClick: () => choose(item.name, saved, value),
        }, t(label)))))
    }))
}
