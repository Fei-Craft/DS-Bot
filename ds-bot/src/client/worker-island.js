import { createElement as h, useRef, useState } from 'react'
import { hostText, t } from './i18n.js'
import { LayersIcon } from './icons.js'
import { MiddleEllipsis } from './ui/controls.js'
import { IslandPanel, IslandPod } from './ui/island.js'
import { useScrollFade } from './ui/scroll-fade.js'

const labels = {
  queued: 'Queued', starting: 'Working', running: 'Working', stopping: 'Stopping...',
  needs_input: 'Waiting for input', blocked: 'Blocked', needs_verification: 'Check required', partial: 'Partial result',
  completed: 'Completed', reported: 'Worker reported', failed: 'Failed', stopped: 'Stopped',
}
export const workerLabel = w => w.status === 'reported'
  ? `${t('Completed')} · ${t('Worker reported')}` : t(labels[w.status] ?? 'Worker')
const active = w => ['queued', 'starting', 'running', 'stopping'].includes(w.status)
export const waiting = w => w.status === 'needs_input' || w.status === 'blocked'
export function reportDetails({ measured, reported, artifacts, verification }) {
  const evidence = measured && reported ? t('{file}: {bytes} bytes, {lines} non-empty lines, {distinct} distinct.', measured) : null
  return [artifacts === measured?.file ? null : artifacts, verification, evidence].filter(Boolean)
}

export function WorkerHistory({ botId, workerId, roomId, actions }) {
  const [rows, setRows] = useState()
  const scroll = useRef(null)
  useScrollFade(scroll, { active: !!rows })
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
    rows ? h('ol', { ref: scroll }, rows.map((row, index) => h('li', { key: index },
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
      details && w.report ? reportDetails(w.report).map((text, i) => h('div', { key: i }, text)) : null,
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
    active(w) || waiting(w) ? h('button', {
      type: 'button', className: 'bt-soft bt-soft-sm', disabled: disabled || busy || w.status === 'stopping',
      onClick: () => submit(true), 'aria-label': `${t('Stop')}: ${w.title}`,
    }, t('Stop')) : null)
}

const rank = w => waiting(w) ? 2 : active(w) ? 1 : 0
const order = (a, b) => rank(b) - rank(a) || b.updatedAt - a.updatedAt

function WorkerList({ bot, roster, actions, details = false }) {
  const [history, setHistory] = useState()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const latest = bot.workers
  const boundary = latest.find(w => w.hasOlder)
  const roomId = latest[0]?.roomId
  // Scope loaded pages to this owner. Live revisions always supersede older
  // copies, even when a follow-up returns a historical task to the top.
  const byId = new Map(history?.rows.map(w => [w.id, w]))
  for (const w of latest) byId.set(w.id, w)
  const list = [...byId.values()].filter(w => !roomId || bot.members.includes(w.botId)).sort(order)
  const [limit, setLimit] = useState(8)
  const moreLocal = !details && limit < list.length
  const cursor = history ? history.next : boundary
  const load = async () => {
    if (moreLocal) { setLimit(limit + 8); return }
    if (!cursor || busy) return
    setBusy(true)
    setError('')
    try {
      const page = await actions.workerPage(roomId ? undefined : bot.id, roomId, { finishedAt: cursor.finishedAt, id: cursor.id })
      const settled = list.filter(w => !rank(w))
      setHistory({ rows: [...settled, ...page], next: page.find(w => w.hasOlder) })
      setLimit(limit + 8)
    } catch (err) { setError(hostText(err.message)) }
    finally { setBusy(false) }
  }
  return h('ul', { className: details ? 'bt-worker-inspector' : 'bt-todo-island-list' },
    (details ? list : list.slice(0, limit)).map(w => {
      const owner = roomId ? roster.byId[w.botId] : bot
      return h(WorkerRow, { key: w.id, w, botId: w.botId ?? bot.id, actions, details,
        disabled: roster.readOnly || owner?.workMode !== 'router' })
    }),
    moreLocal || cursor ? h('li', null,
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: load }, t('Load more')),
      error ? h('div', { role: 'alert', className: 'bt-error' }, error) : null) : null)
}

export function WorkerInspectorView({ bot, roster, actions }) {
  if (!bot.workers?.length) return h('div', { className: 'bt-empty' }, t('No Worker Sessions yet.'))
  return h(WorkerList, { key: bot.id, bot, roster, actions, details: true })
}

export function WorkerIslandPod({ bot, roster, actions, open, onToggle }) {
  const scroll = useRef(null)
  useScrollFade(scroll, { active: open })
  const list = bot.workers
  const top = list.reduce((a, b) => order(a, b) <= 0 ? a : b)
  const running = list.filter(rank).length
  return h(IslandPod, {
    icon: h(LayersIcon), label: rank(top) ? top.title : t('Workers'),
    count: running || (list.some(w => w.hasOlder) ? `${list.length}+` : list.length), open, onClick: onToggle,
    barAttrs: { 'data-worker-island': '', 'aria-label': t('Workers') },
    panel: h(IslandPanel, { label: t('Workers'), className: 'bt-todo-island-panel', bodyRef: scroll },
      h(WorkerList, { key: bot.id, bot, roster, actions })),
  })
}
