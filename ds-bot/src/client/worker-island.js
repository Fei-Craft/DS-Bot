import { createElement as h, useState } from 'react'
import { hostText, t } from './i18n.js'
import { LayersIcon } from './icons.js'
import { MiddleEllipsis } from './ui/controls.js'
import { IslandPanel, IslandPod } from './ui/island.js'

const labels = {
  queued: 'Queued', starting: 'Working', running: 'Working', stopping: 'Stopping...',
  needs_input: 'Waiting for input', needs_verification: 'Check required', partial: 'Partial result',
  completed: 'Completed', reported: 'Worker reported', failed: 'Failed', stopped: 'Stopped',
}
export const workerLabel = w => w.status === 'reported'
  ? `${t('Completed')} · ${t('Worker reported')}` : t(labels[w.status] ?? 'Worker')
const active = w => ['queued', 'starting', 'running', 'stopping'].includes(w.status)

export function WorkerHistory({ botId, workerId, roomId, actions }) {
  const [rows, setRows] = useState()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  async function toggle() {
    if (rows) { setRows(undefined); return }
    setBusy(true)
    setError('')
    try { setRows(await actions.inspectWorker(botId, workerId, roomId)) }
    catch (err) { setError(hostText(err.message)) }
    finally { setBusy(false) }
  }
  return h('div', { className: 'bt-worker-history' },
    h('button', { type: 'button', className: 'bt-soft bt-soft-sm', 'aria-expanded': !!rows, disabled: busy, onClick: toggle },
      rows ? t('Hide details') : t('Execution history')),
    error ? h('div', { role: 'alert', className: 'bt-error' }, error) : null,
    rows ? h('ol', null, rows.map((row, index) => h('li', { key: index },
      row.role === 'tool' ? h('code', null, row.text) : row.text))) : null)
}

function WorkerRow({ w, botId, actions, disabled, details }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [draft, setDraft] = useState('')
  const [editing, setEditing] = useState(false)
  const submit = async (stop = false) => {
    if (busy || disabled || (!stop && !draft.trim())) return
    setBusy(true)
    setError('')
    try {
      if (stop) await actions.stopWorker(botId, w.id, w.revision, w.roomId)
      else await actions.sendWorker(botId, w.id, draft.trim(), w.revision, w.roomId)
      setDraft('')
      setEditing(false)
    }
    catch (err) { setError(hostText(err.message)) }
    finally { setBusy(false) }
  }
  return h('li', { className: 'bt-todo-island-item', 'data-worker-row': w.status, 'data-worker-id': w.id },
    h('div', { className: 'bt-todo-island-text' },
      h('strong', null, w.title),
      h('div', { className: 'bt-muted' }, `${workerLabel(w)} · `, h(MiddleEllipsis, { text: w.profile ?? w.model })),
      w.pending ? h('div', null, `${t('Queued')} · ${w.pending}`) : null,
      w.report ? h('div', null, [w.report.summary, w.report.gap].filter(Boolean).join(' ')) : null,
      details && w.report ? [w.report.artifacts, w.report.verification].filter(Boolean).map((text, i) => h('div', { key: i }, text)) : null,
      h('div', { className: 'bt-worker-actions' },
        h(WorkerHistory, { key: w.updatedAt, botId, workerId: w.id, roomId: w.roomId, actions }),
        !disabled && w.status !== 'stopping' && !editing ? h('button', {
          type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setEditing(true),
        }, t('Follow-up message')) : null),
      editing && !disabled ? h('form', {
        className: 'bt-worker-send', onSubmit: event => { event.preventDefault(); void submit() },
      },
      h('input', {
        className: 'bt-input', value: draft, disabled: busy, 'aria-label': `${t('Follow-up message')}: ${w.title}`,
        onChange: event => setDraft(event.target.value),
        onKeyDown: event => { if (event.key === 'Enter' && event.nativeEvent.isComposing) event.preventDefault() },
      }),
      h('button', { type: 'submit', className: 'bt-send bt-soft-sm', disabled: busy || !draft.trim() }, t('Send')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: () => setEditing(false) }, t('Cancel'))) : null,
      error ? h('div', { role: 'alert', className: 'bt-error' }, error) : null),
    active(w) || w.status === 'needs_input' ? h('button', {
      type: 'button', className: 'bt-soft bt-soft-sm', disabled: disabled || busy || w.status === 'stopping',
      onClick: () => submit(true), 'aria-label': `${t('Stop')}: ${w.title}`,
    }, t('Stop')) : null)
}

const rank = w => w.status === 'needs_input' ? 2 : active(w) ? 1 : 0
const sorted = bot => [...bot.workers].sort((a, b) => rank(b) - rank(a) || b.updatedAt - a.updatedAt)
function rows(list, bot, actions, disabled, details = false) {
  return list.map(w => h(WorkerRow, { key: w.id, w, botId: w.botId ?? bot.id, actions, disabled, details }))
}

export function WorkerInspectorView({ bot, roster, actions }) {
  if (!bot.workers?.length) return h('div', { className: 'bt-empty' }, t('No Worker Sessions yet.'))
  return h('ul', { className: 'bt-worker-inspector' }, rows(sorted(bot), bot, actions, roster.readOnly, true))
}

export function WorkerIslandPod({ bot, actions, disabled, open, onToggle }) {
  const list = sorted(bot)
  const running = list.filter(active).length
  return h(IslandPod, {
    icon: h(LayersIcon), label: rank(list[0]) ? list[0].title : t('Workers'),
    count: running || list.length, open, onClick: onToggle,
    barAttrs: { 'data-worker-island': '', 'aria-label': t('Workers') },
    panel: h(IslandPanel, { label: t('Workers'), className: 'bt-todo-island-panel' },
      h('ul', { className: 'bt-todo-island-list' },
        rows(list, bot, actions, disabled))),
  })
}
