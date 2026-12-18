import { createElement as h, useEffect, useMemo, useState } from 'react'
import { AgentBadge } from './agent-badge.js'
import { routeOf } from './agent-routes.js'
import { t } from './i18n.js'
import { IslandPager, IslandPanel, IslandPod } from './ui/island.js'

const STATUS_RANK = {
  needs_input: 0,
  running: 1,
  failed: 2,
  completed: 3,
  stopped: 4,
}

const STATUS_LABEL = {
  running: 'Running',
  needs_input: 'Needs input',
  completed: 'Done',
  failed: 'Failed',
  stopped: 'Stopped',
}

export function workersForConversation({ bot, room, roster }) {
  const list = []
  if (bot) {
    for (const w of bot.workers ?? []) {
      if (!w.roomId) list.push(w)
    }
  } else if (room) {
    for (const memberId of room.members ?? []) {
      const member = roster?.byId?.[memberId]
      for (const w of member?.workers ?? []) {
        if (w.roomId === room.id) list.push({ ...w, botName: member.name })
      }
    }
  }
  return list.sort((a, b) => {
    const ra = STATUS_RANK[a.status] ?? 9
    const rb = STATUS_RANK[b.status] ?? 9
    if (ra !== rb) return ra - rb
    return (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
  })
}

export function activeWorkerCount(workers) {
  return (workers ?? []).filter(w => w.status === 'running' || w.status === 'needs_input').length
}

function workerDotTone(workers) {
  if (workers.some(w => w.status === 'needs_input')) return 'warn'
  if (workers.some(w => w.status === 'running')) return 'accent'
  if (workers.some(w => w.status === 'failed')) return 'danger'
  return 'muted'
}

function executorBadge(worker) {
  const route = worker?.engine === 'local_cli' ? routeOf(worker.model) : undefined
  if (route) {
    return h('span', { className: 'bt-wk-exec' },
      h(AgentBadge, { engine: route, size: 14 }),
      h('span', null, worker.profileId || worker.model))
  }
  return h('span', { className: 'bt-wk-exec' }, worker?.profileId || worker?.model || 'DSH')
}

export function WorkerIslandPod({ bot, room, roster, open = false, onToggle, onClose, actions }) {
  const workers = useMemo(() => workersForConversation({ bot, room, roster }), [bot, room, roster])
  const [index, setIndex] = useState(0)
  const [followup, setFollowup] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  if (workers.length === 0) return null

  const safeIndex = Math.min(index, workers.length - 1)
  const current = workers[safeIndex]
  const activeCount = activeWorkerCount(workers)
  const needsInput = workers.filter(w => w.status === 'needs_input').length
  const label = needsInput > 0
    ? t('{count} worker needs input', { count: needsInput })
    : activeCount > 0
      ? t('{count} workers running', { count: activeCount })
      : t('{count} workers', { count: workers.length })
  const step = delta => setIndex(i => (i + delta + workers.length) % workers.length)

  const sendFollowup = async () => {
    const text = followup.trim()
    if (!text || busy || !actions?.workerSend) return
    setBusy(true)
    setError('')
    try {
      await actions.workerSend({ botId: current.botId, workerId: current.id, message: text })
      setFollowup('')
    } catch (failure) {
      setError(failure?.message ?? String(failure))
    } finally {
      setBusy(false)
    }
  }

  const stopCurrent = async () => {
    if (busy || !actions?.workerStop) return
    setBusy(true)
    setError('')
    try {
      await actions.workerStop({ botId: current.botId, workerId: current.id })
    } catch (failure) {
      setError(failure?.message ?? String(failure))
    } finally {
      setBusy(false)
    }
  }

  const inspectCurrent = () => {
    onClose?.()
    if (typeof actions?.openWorkerInspector === 'function') actions.openWorkerInspector(current.botId)
    else actions?.toggleDetails?.(current.botId, true)
  }

  const readOnly = Boolean(roster?.readOnly)
  const panel = h(IslandPanel, {
    label: t('Worker Sessions'),
    className: 'bt-wk-panel',
    footer: h('div', { className: 'bt-wk-foot' },
      h(IslandPager, { count: workers.length, index: Math.min(index, workers.length - 1), onStep: step, label: t('Worker Sessions') }),
      h('div', { className: 'bt-actions' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: inspectCurrent }, t('Inspect')),
        current.status === 'running' && !readOnly
          ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-danger', disabled: busy, onClick: stopCurrent }, t('Stop'))
          : null)),
  },
  h('div', { className: 'bt-wk-head' },
    h('span', { className: 'bt-wk-title' }, current.title),
    h('span', { className: 'bt-wk-status', 'data-status': current.status }, t(STATUS_LABEL[current.status] ?? current.status))),
  h('div', { className: 'bt-wk-meta' },
    executorBadge(current),
    h('span', { className: 'bt-wk-id' }, current.id),
    current.runCount > 1 ? h('span', { className: 'bt-wk-runs' }, t('Run #{count}', { count: current.runCount })) : null),
  current.pendingQuestion?.question ? h('div', { className: 'bt-wk-ask' }, current.pendingQuestion.question) : null,
  current.report?.summary ? h('div', { className: 'bt-wk-summary' }, current.report.summary) : h('div', { className: 'bt-wk-summary bt-muted' }, current.goal),
  current.report?.artifacts?.length ? h('ul', { className: 'bt-wk-list' },
    current.report.artifacts.slice(0, 4).map((art, i) => h('li', { key: i },
      [art.path || art.label, art.detail].filter(Boolean).join(': ')))) : null,
  current.error?.message ? h('div', { className: 'bt-note bt-danger' }, current.error.message) : null,
  !readOnly ? h('div', { className: 'bt-wk-send' },
    h('input', {
      className: 'bt-input',
      value: followup,
      disabled: busy,
      placeholder: current.status === 'needs_input' ? t('Answer worker…') : t('Send follow-up to this worker…'),
      'aria-label': t('Follow-up message'),
      onChange: event => setFollowup(event.target.value),
      onKeyDown: event => {
        if (event.key === 'Enter' && !event.nativeEvent?.isComposing) {
          event.preventDefault()
          void sendFollowup()
        }
      },
    }),
    h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: busy || !followup.trim(), onClick: sendFollowup }, t('Send'))) : null,
  error ? h('div', { className: 'bt-note bt-danger', role: 'alert' }, error) : null)

  return h(IslandPod, {
    dotTone: workerDotTone(workers),
    label,
    meta: current.title,
    count: activeCount > 0 ? activeCount : workers.length,
    open,
    expandable: true,
    onClick: onToggle,
    barAttrs: { 'data-island-pod': 'workers' },
    panel,
  })
}

export function WorkerInspectorView({ bot, roster, actions, initialWorkerId = null }) {
  const workers = useMemo(() => workersForConversation({ bot, roster }), [bot, roster])
  const [selectedId, setSelectedId] = useState(initialWorkerId || null)
  const [logState, setLogState] = useState({ key: '', data: null, loading: false, error: '' })
  const [followup, setFollowup] = useState('')
  const [busy, setBusy] = useState(false)
  const [sendError, setSendError] = useState('')

  const selected = workers.find(w => w.id === (selectedId ?? initialWorkerId)) ?? workers[0]
  const logKey = selected ? `${selected.id}:${selected.updatedAt ?? 0}` : ''
  const log = logState.key === logKey ? logState.data : null
  const loading = Boolean(selected && actions?.workerRead && logState.key !== logKey)
  const error = sendError || (logState.key === logKey ? logState.error : '')

  useEffect(() => {
    if (!selected || !actions?.workerRead) return undefined
    let cancelled = false
    const key = `${selected.id}:${selected.updatedAt ?? 0}`
    Promise.resolve(actions.workerRead({ botId: selected.botId, workerId: selected.id, limit: 40 }))
      .then((data) => {
        if (!cancelled) setLogState({ key, data, loading: false, error: '' })
      })
      .catch((failure) => {
        if (!cancelled) setLogState({ key, data: null, loading: false, error: failure?.message ?? String(failure) })
      })
    return () => { cancelled = true }
  }, [selected, actions])

  if (workers.length === 0) {
    return h('div', { className: 'bt-empty' }, t('No Worker Sessions yet.'))
  }

  const readOnly = Boolean(roster?.readOnly)
  const sendFollowup = async () => {
    const text = followup.trim()
    if (!selected || !text || busy || !actions?.workerSend) return
    setBusy(true)
    setSendError('')
    try {
      await actions.workerSend({ botId: selected.botId, workerId: selected.id, message: text })
      setFollowup('')
    } catch (failure) {
      setSendError(failure?.message ?? String(failure))
    } finally {
      setBusy(false)
    }
  }

  return h('div', { className: 'bt-wk-inspector' },
    h('div', { className: 'bt-wk-pills', role: 'tablist', 'aria-label': t('Worker Sessions') },
      workers.map(w => h('button', {
        key: w.id,
        type: 'button',
        role: 'tab',
        className: 'bt-wk-pill',
        'aria-selected': w.id === selected?.id,
        'data-status': w.status,
        onClick: () => setSelectedId(w.id),
      }, w.title))),
    selected ? h('div', { className: 'bt-wk-detail' },
      h('div', { className: 'bt-wk-head' },
        h('span', { className: 'bt-wk-title' }, selected.title),
        h('span', { className: 'bt-wk-status', 'data-status': selected.status }, t(STATUS_LABEL[selected.status] ?? selected.status))),
      h('div', { className: 'bt-wk-meta' },
        executorBadge(selected),
        h('span', { className: 'bt-wk-id' }, selected.id),
        selected.workDir ? h('span', { className: 'bt-wk-dir' }, selected.workDir) : null),
      h('div', { className: 'bt-section-title' }, t('Goal')),
      h('div', { className: 'bt-wk-goal' }, selected.goal),
      selected.report ? [
        h('div', { key: 'rh', className: 'bt-section-title' }, t('Report')),
        h('div', { key: 'rs', className: 'bt-wk-summary' }, selected.report.summary),
        selected.report.artifacts?.length ? h('ul', { key: 'ra', className: 'bt-wk-list' },
          selected.report.artifacts.map((art, i) => h('li', { key: i }, [art.path || art.label, art.detail].filter(Boolean).join(': ')))) : null,
        selected.report.verification?.length ? h('ul', { key: 'rv', className: 'bt-wk-list bt-wk-verify' },
          selected.report.verification.map((item, i) => h('li', { key: i }, item))) : null,
      ] : null,
      !readOnly ? h('div', { className: 'bt-wk-send' },
        h('input', {
          className: 'bt-input',
          value: followup,
          disabled: busy,
          placeholder: t('Send follow-up to this worker…'),
          'aria-label': t('Follow-up message'),
          onChange: event => setFollowup(event.target.value),
          onKeyDown: event => {
            if (event.key === 'Enter' && !event.nativeEvent?.isComposing) {
              event.preventDefault()
              void sendFollowup()
            }
          },
        }),
        h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: busy || !followup.trim(), onClick: sendFollowup }, t('Send')),
        selected.status === 'running' ? h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm bt-danger',
          disabled: busy,
          onClick: () => void actions.workerStop?.({ botId: selected.botId, workerId: selected.id }),
        }, t('Stop')) : null) : null,
      h('div', { className: 'bt-section-title' }, t('Steps (read-only)')),
      error ? h('div', { className: 'bt-note bt-danger', role: 'alert' }, error) : null,
      loading ? h('div', { className: 'bt-note' }, t('Loading…'))
        : (log?.entries?.length > 0
            ? h('div', { className: 'bt-wk-log' },
                log.entries.map((entry, idx) => h('div', { key: idx, className: 'bt-wk-log-row', 'data-kind': entry.kind },
                  entry.kind === 'tool'
                    ? h('span', null, `${entry.name} (${entry.status})`)
                    : h('span', null, `${entry.kind}: ${entry.text}`))))
            : h('div', { className: 'bt-note' }, t('No recorded steps yet.')))) : null)
}
