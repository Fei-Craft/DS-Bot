import { createElement as h, useEffect, useMemo, useState } from 'react'
import { AgentBadge } from './agent-badge.js'
import { routeOf } from './agent-routes.js'
import { t } from './i18n.js'
import { IslandPager, IslandPanel, IslandPod } from './ui/island.js'
import {
  STATUS_LABEL,
  activeWorkerCount,
  isWorkerActive,
  workersForConversation,
} from './worker-model.js'

export { activeWorkerCount, isWorkerActive, workersForConversation }

function nextRequestId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID()
  return `wk-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

function workerDotTone(workers) {
  if (workers.some(w => w.status === 'needs_input' || w.status === 'needs_verification' || w.status === 'blocked')) return 'warn'
  if (workers.some(w => isWorkerActive(w.status))) return 'accent'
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

export function workerEvidenceSummary(report) {
  if (!report || typeof report !== 'object') return ''
  const parts = []
  if (Number.isFinite(report.tools) && report.tools > 0) parts.push(`${report.tools} tools`)
  if (Number.isFinite(report.errors) && report.errors > 0) parts.push(`${report.errors} errors`)
  return parts.join(' · ')
}

export function WorkerIslandPod({ bot, room, roster, open = false, onToggle, onClose, actions }) {
  const workers = useMemo(() => workersForConversation({ bot, room, roster }), [bot, room, roster])
  // Bind both selection and input drafts to worker.id so live list reordering
  // (e.g. a sibling transitioning to needs_input) can never misroute a user reply.
  const [selectedId, setSelectedId] = useState(null)
  const [drafts, setDrafts] = useState({})
  const [busyId, setBusyId] = useState(null)
  const [errors, setErrors] = useState({})

  if (workers.length === 0) return null

  const current = workers.find(w => w.id === selectedId) ?? workers[0]
  const safeIndex = Math.max(0, workers.findIndex(w => w.id === current.id))
  const followup = drafts[current.id] ?? ''
  const busy = busyId === current.id
  const error = errors[current.id] ?? ''
  const activeCount = activeWorkerCount(workers)
  const needsInput = workers.filter(w => w.status === 'needs_input').length
  const label = needsInput > 0
    ? t('{count} worker needs input', { count: needsInput })
    : activeCount > 0
      ? t('{count} workers running', { count: activeCount })
      : t('{count} workers', { count: workers.length })
  const step = (delta) => {
    const next = workers[(safeIndex + delta + workers.length) % workers.length]
    if (next) setSelectedId(next.id)
  }

  const updateDraft = (workerId, value) => {
    setSelectedId(workerId)
    setDrafts(prev => ({ ...prev, [workerId]: value }))
  }

  const sendFollowup = async () => {
    const target = current
    const text = (drafts[target.id] ?? '').trim()
    if (!text || busyId === target.id || !actions?.workerSend) return
    setSelectedId(target.id)
    setBusyId(target.id)
    setErrors(prev => ({ ...prev, [target.id]: '' }))
    try {
      await actions.workerSend({
        botId: target.botId,
        ...(target.roomId ? { roomId: target.roomId } : {}),
        workerId: target.id,
        message: text,
        revision: target.revision,
        requestId: nextRequestId(),
      })
      setDrafts(prev => ({ ...prev, [target.id]: '' }))
    } catch (failure) {
      setErrors(prev => ({ ...prev, [target.id]: failure?.message ?? String(failure) }))
    } finally {
      setBusyId(id => (id === target.id ? null : id))
    }
  }

  const stopCurrent = async () => {
    const target = current
    if (busyId === target.id || !actions?.workerStop) return
    setSelectedId(target.id)
    setBusyId(target.id)
    setErrors(prev => ({ ...prev, [target.id]: '' }))
    try {
      await actions.workerStop({
        botId: target.botId,
        ...(target.roomId ? { roomId: target.roomId } : {}),
        workerId: target.id,
      })
    } catch (failure) {
      setErrors(prev => ({ ...prev, [target.id]: failure?.message ?? String(failure) }))
    } finally {
      setBusyId(id => (id === target.id ? null : id))
    }
  }

  const inspectCurrent = () => {
    onClose?.()
    if (typeof actions?.openWorkerInspector === 'function') actions.openWorkerInspector(current.botId)
    else actions?.toggleDetails?.(current.botId, true)
  }

  const readOnly = Boolean(roster?.readOnly)
  const evidence = workerEvidenceSummary(current.report)
  const canStop = (current.status === 'queued' || current.status === 'starting' || current.status === 'running') && !readOnly
  const panel = h(IslandPanel, {
    label: t('Worker Sessions'),
    className: 'bt-wk-panel',
    footer: h('div', { className: 'bt-wk-foot' },
      h(IslandPager, { count: workers.length, index: safeIndex, onStep: step, label: t('Worker Sessions') }),
      h('div', { className: 'bt-actions' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: inspectCurrent }, t('Inspect')),
        canStop
          ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-danger', disabled: busy, onClick: stopCurrent }, t('Stop'))
          : null)),
  },
  h('div', { className: 'bt-wk-head' },
    h('span', { className: 'bt-wk-title' }, current.title),
    h('span', { className: 'bt-wk-status', 'data-status': current.status }, t(STATUS_LABEL[current.status] ?? current.status))),
  h('div', { className: 'bt-wk-meta' },
    executorBadge(current),
    h('span', { className: 'bt-wk-id' }, current.id),
    current.runCount > 1 ? h('span', { className: 'bt-wk-runs' }, t('Run #{count}', { count: current.runCount })) : null,
    evidence ? h('span', { className: 'bt-wk-runs' }, evidence) : null),
  current.pendingQuestion?.question ? h('div', { className: 'bt-wk-ask' }, current.pendingQuestion.question) : null,
  current.report?.summary ? h('div', { className: 'bt-wk-summary' }, current.report.summary) : h('div', { className: 'bt-wk-summary bt-muted' }, current.goal),
  current.report?.artifacts?.length ? h('ul', { className: 'bt-wk-list' },
    current.report.artifacts.slice(0, 4).map((art, i) => h('li', { key: i },
      [art.path || art.label, art.detail].filter(Boolean).join(': ')))) : null,
  current.report?.openIssues?.length ? h('ul', { className: 'bt-wk-list bt-danger' },
    current.report.openIssues.slice(0, 3).map((issue, i) => h('li', { key: i }, issue))) : null,
  current.error?.message ? h('div', { className: 'bt-note bt-danger' }, current.error.message) : null,
  !readOnly ? h('div', { className: 'bt-wk-send' },
    h('input', {
      className: 'bt-input',
      value: followup,
      disabled: busy,
      placeholder: current.status === 'needs_input' ? t('Answer worker…') : t('Send follow-up to this worker…'),
      'aria-label': t('Follow-up message'),
      onFocus: () => setSelectedId(current.id),
      onChange: event => updateDraft(current.id, event.target.value),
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
  const [drafts, setDrafts] = useState({})
  const [busyId, setBusyId] = useState(null)
  const [sendErrors, setSendErrors] = useState({})

  const selected = workers.find(w => w.id === (selectedId ?? initialWorkerId)) ?? workers[0]
  const logKey = selected ? `${selected.id}:${selected.updatedAt ?? 0}` : ''
  const log = logState.key === logKey ? logState.data : null
  const loading = Boolean(selected && actions?.workerRead && logState.key !== logKey)
  const sendError = selected ? (sendErrors[selected.id] ?? '') : ''
  const error = sendError || (logState.key === logKey ? logState.error : '')
  const followup = selected ? (drafts[selected.id] ?? '') : ''
  const busy = Boolean(selected && busyId === selected.id)

  useEffect(() => {
    if (!selected || !actions?.workerRead) return undefined
    let cancelled = false
    const key = `${selected.id}:${selected.updatedAt ?? 0}`
    Promise.resolve(actions.workerRead({
      botId: selected.botId,
      ...(selected.roomId ? { roomId: selected.roomId } : {}),
      workerId: selected.id,
      limit: 40,
    }))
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
    if (!selected) return
    const target = selected
    const text = (drafts[target.id] ?? '').trim()
    if (!text || busyId === target.id || !actions?.workerSend) return
    setSelectedId(target.id)
    setBusyId(target.id)
    setSendErrors(prev => ({ ...prev, [target.id]: '' }))
    try {
      await actions.workerSend({
        botId: target.botId,
        ...(target.roomId ? { roomId: target.roomId } : {}),
        workerId: target.id,
        message: text,
        revision: target.revision,
        requestId: nextRequestId(),
      })
      setDrafts(prev => ({ ...prev, [target.id]: '' }))
    } catch (failure) {
      setSendErrors(prev => ({ ...prev, [target.id]: failure?.message ?? String(failure) }))
    } finally {
      setBusyId(id => (id === target.id ? null : id))
    }
  }

  const evidence = selected ? workerEvidenceSummary(selected.report) : ''
  const canStop = Boolean(selected && (selected.status === 'queued' || selected.status === 'starting' || selected.status === 'running'))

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
        evidence ? h('span', { className: 'bt-wk-runs' }, evidence) : null,
        selected.workDir ? h('span', { className: 'bt-wk-dir' }, selected.workDir) : null),
      h('div', { className: 'bt-section-title' }, t('Goal')),
      h('div', { className: 'bt-wk-goal' }, selected.goal),
      selected.pendingQuestion?.question ? h('div', { className: 'bt-wk-ask' }, selected.pendingQuestion.question) : null,
      selected.report ? [
        h('div', { key: 'rh', className: 'bt-section-title' }, t('Report')),
        h('div', { key: 'rs', className: 'bt-wk-summary' }, selected.report.summary),
        selected.report.artifacts?.length ? h('ul', { key: 'ra', className: 'bt-wk-list' },
          selected.report.artifacts.map((art, i) => h('li', { key: i }, [art.path || art.label, art.detail].filter(Boolean).join(': ')))) : null,
        selected.report.verification?.length ? h('ul', { key: 'rv', className: 'bt-wk-list bt-wk-verify' },
          selected.report.verification.map((item, i) => h('li', { key: i }, item))) : null,
        selected.report.openIssues?.length ? h('ul', { key: 'ro', className: 'bt-wk-list bt-danger' },
          selected.report.openIssues.map((item, i) => h('li', { key: i }, item))) : null,
      ] : null,
      !readOnly ? h('div', { className: 'bt-wk-send' },
        h('input', {
          className: 'bt-input',
          value: followup,
          disabled: busy,
          placeholder: selected.status === 'needs_input' ? t('Answer worker…') : t('Send follow-up to this worker…'),
          'aria-label': t('Follow-up message'),
          onFocus: () => setSelectedId(selected.id),
          onChange: event => {
            setSelectedId(selected.id)
            setDrafts(prev => ({ ...prev, [selected.id]: event.target.value }))
          },
          onKeyDown: event => {
            if (event.key === 'Enter' && !event.nativeEvent?.isComposing) {
              event.preventDefault()
              void sendFollowup()
            }
          },
        }),
        h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: busy || !followup.trim(), onClick: sendFollowup }, t('Send')),
        canStop ? h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm bt-danger',
          disabled: busy,
          onClick: () => void actions.workerStop?.({
            botId: selected.botId,
            ...(selected.roomId ? { roomId: selected.roomId } : {}),
            workerId: selected.id,
          }),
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
