import { createElement as h, useState } from 'react'
import { t } from './i18n.js'
import { DeepView } from './ui/deep-view.js'
import { STATUS_LABEL } from './worker-model.js'
import { WorkerInspectorView, WorkerIslandPod, workerEvidenceSummary } from './worker-island.js'

export { WorkerInspectorView, WorkerIslandPod }

function WorkerResultCard({ worker, actions }) {
  const [open, setOpen] = useState(false)
  const report = worker.report ?? {}
  const evidence = workerEvidenceSummary(report)
  const detail = open
    ? [worker.profileId || worker.model, evidence].filter(Boolean).join(' · ')
    : [report.summary, ...(report.openIssues ?? []).slice(0, 1)].filter(Boolean).join(' · ')
  const inspect = () => {
    if (typeof actions?.openWorkerInspector === 'function') actions.openWorkerInspector(worker.botId)
    else actions?.toggleDetails?.(worker.botId, true)
  }
  return h('div', { className: 'bt-q-inline' },
    h(DeepView, {
      settled: true,
      wide: true,
      title: worker.title,
      detail,
      dataAttrs: { 'data-worker-result': worker.status },
      badge: h('span', { className: 'bt-q-badge' }, t(STATUS_LABEL[worker.status] ?? worker.status)),
      expandable: true,
      open,
      showBody: open,
      onToggle: () => setOpen(v => !v),
    },
    h('div', { className: 'bt-wk-detail' },
      report.summary ? h('div', { className: 'bt-wk-summary' }, report.summary) : null,
      report.artifacts?.length ? h('ul', { className: 'bt-wk-list' },
        report.artifacts.map((art, i) => h('li', { key: i }, [art.path || art.label, art.detail].filter(Boolean).join(': ')))) : null,
      report.verification?.length ? h('ul', { className: 'bt-wk-list bt-wk-verify' },
        report.verification.map((item, i) => h('li', { key: i }, item))) : null,
      report.openIssues?.length ? h('ul', { className: 'bt-wk-list bt-danger' },
        report.openIssues.map((item, i) => h('li', { key: i }, item))) : null,
      h('div', { className: 'bt-actions' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: inspect }, t('Inspect'))))))
}

export function WorkerTurnTail({ sessionId, turn, useRoster, actions }) {
  const bot = useRoster(r => (r?.byId?.[sessionId]?.workers?.length ? r.byId[sessionId] : null))
  if (!bot || turn?.turn === undefined) return null
  const settled = bot.workers.filter(w =>
    w.parentSessionId === sessionId
    && w.parentTurn === turn.turn
    && w.report
    && w.status !== 'needs_input')
  if (settled.length === 0) return null
  return settled.map(worker => h(WorkerResultCard, { key: worker.id, worker, actions }))
}
