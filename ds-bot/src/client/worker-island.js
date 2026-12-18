import { createElement as h, useState } from 'react'
import { hostText, t } from './i18n.js'
import { LayersIcon } from './icons.js'
import { IslandPanel, IslandPod } from './ui/island.js'

const labels = {
  queued: 'Queued', starting: 'Working', running: 'Working', stopping: 'Stopping...',
  needs_input: 'Waiting for input', needs_verification: 'Check required', partial: 'Partial result',
  completed: 'Completed', reported: 'Worker reported', failed: 'Failed', stopped: 'Stopped',
}
export const workerLabel = w => t(labels[w.status] ?? 'Worker')
const active = w => ['queued', 'starting', 'running', 'stopping'].includes(w.status)

export function WorkerHistory({ botId, workerId, actions }) {
  const [rows, setRows] = useState()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  async function toggle() {
    if (rows) { setRows(undefined); return }
    setBusy(true)
    setError('')
    try { setRows(await actions.inspectWorker(botId, workerId)) }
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

function WorkerRow({ w, botId, actions, disabled }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const stop = async () => {
    setBusy(true)
    try { await actions.stopWorker(botId, w.id) }
    catch (err) { setError(hostText(err.message)) }
    finally { setBusy(false) }
  }
  return h('li', { className: 'bt-todo-island-item', 'data-worker-row': w.status },
    h('div', { className: 'bt-todo-island-text' },
      h('strong', null, w.title),
      h('div', { className: 'bt-muted' }, `${workerLabel(w)} · ${w.model}`),
      w.pending ? h('div', null, `${t('Queued')} · ${w.pending}`) : null,
      w.report ? h('div', null, [w.report.summary, w.report.gap].filter(Boolean).join(' ')) : null,
      h(WorkerHistory, { botId, workerId: w.id, actions }),
      error ? h('div', { role: 'alert', className: 'bt-error' }, error) : null),
    active(w) || w.status === 'needs_input' ? h('button', {
      type: 'button', className: 'bt-soft bt-soft-sm', disabled: disabled || busy || w.status === 'stopping',
      onClick: stop, 'aria-label': `${t('Stop')}: ${w.title}`,
    }, t('Stop')) : null)
}

export function WorkerIslandPod({ bot, actions, disabled, open, onToggle }) {
  const list = [...bot.workers].sort((a, b) => Number(active(b)) - Number(active(a)) || b.updatedAt - a.updatedAt)
  const running = list.filter(active).length
  return h(IslandPod, {
    icon: h(LayersIcon), label: running ? list[0].title : t('Workers'),
    count: running || list.length, open, onClick: onToggle,
    barAttrs: { 'data-worker-island': '', 'aria-label': t('Workers') },
    panel: h(IslandPanel, { label: t('Workers'), className: 'bt-todo-island-panel' },
      h('ul', { className: 'bt-todo-island-list' },
        list.map(w => h(WorkerRow, { key: w.id, w, botId: bot.id, actions, disabled })))),
  })
}
