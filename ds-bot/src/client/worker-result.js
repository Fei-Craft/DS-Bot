import { createElement as h, useState } from 'react'
import { t } from './i18n.js'
import { isVisibleWorkerReceipt } from './transcript-compaction.js'
import { DeepView } from './ui/deep-view.js'
import { DeepViewActions, DeepViewFields, useCardAction } from './ui/deep-view-blocks.js'
import { WorkerHistory, reportDetails, waiting, workerLabel } from './worker-island.js'
export { WorkerIslandPod, WorkerInspectorView } from './worker-island.js'

function WorkerReply({ botId, worker, actions, readOnly }) {
  const [text, setText] = useState('')
  const { busy, error, run } = useCardAction(
    () => actions.sendWorker(botId, worker.id, text.trim(), worker.revision, worker.roomId),
    { readOnly, onSuccess: () => setText('') },
  )
  const submit = () => { if (text.trim()) void run() }
  const queued = worker.pending ? `${t('Queued')} · ${worker.pending}` : null
  return h('div', { className: 'bt-q-inline' },
    h(DeepView, {
      title: worker.title, detail: [worker.report.summary, worker.report.gap, queued].filter(Boolean).join('\n'), dotTone: 'warn', busy, error,
      dataAttrs: { 'data-worker-question': worker.id },
      footer: h(DeepViewActions, { actions: [
        { variant: 'primary', label: t('Send'), disabled: readOnly || busy || !text.trim(), onClick: submit },
      ] }),
    }, h(DeepViewFields, {
      fields: [{ id: 'answer', ariaLabel: worker.title, value: text, onChange: setText, disabled: readOnly }],
      busy, onSubmit: submit,
    })))
}

const visibleReceipt = isVisibleWorkerReceipt

export function WorkerQuestionTail({ ctx }) {
  const owner = ctx.use.roster(r => r?.byId?.[ctx.sessionId] ?? r?.roomsById?.[ctx.sessionId])
  if (ctx.isClassic || !owner?.workers) return null
  const current = (owner.sessionId ?? owner.id) === ctx.sessionId
  return owner.workers.map(worker => {
    const props = { key: worker.id, botId: worker.botId ?? ctx.botId, worker, actions: ctx.actions }
    if (current && waiting(worker) && !worker.report?.askRouter) return h(WorkerReply, { ...props, readOnly: ctx.readOnly })
    return worker.resultSessionId === ctx.sessionId && worker.resultTurn === null && visibleReceipt(worker)
      ? h(WorkerResult, props) : null
  })
}

function WorkerResult({ botId, worker, actions, rowKey, rowSession }) {
  const [open, setOpen] = useState(worker.resultTurn !== undefined)
  const { summary, gap } = worker.report
  return h('div', {
    className: 'bt-q-inline',
    ...(rowKey ? { 'data-bt-row-key': rowKey } : {}),
    ...(rowKey && rowSession ? { 'data-bt-row-session': rowSession } : {}),
  },
    h(DeepView, {
      settled: true, wide: true, title: worker.title,
      detail: open ? worker.model : [summary, gap].filter(Boolean).join(' '),
      dataAttrs: { 'data-worker-result': worker.status },
      badge: h('span', { className: 'bt-q-badge' }, workerLabel(worker)),
      expandable: true, open, showBody: open, onToggle: () => setOpen(value => !value),
    }, h('div', { className: 'bt-q-detail' },
      [summary, gap, ...reportDetails(worker.report)].filter(Boolean).map((text, i) => h('p', { key: i }, text)),
      h(WorkerHistory, { botId, workerId: worker.id, actions }))))
}

export function WorkerTurnTail({ sessionId, turn, useRoster, actions, rowKey }) {
  const bot = useRoster(r => r?.byId?.[sessionId]?.workers ? r.byId[sessionId] : null)
  if (!bot) return null
  const matched = bot.workers.filter(w => (w.resultSessionId ?? w.parentSessionId) === sessionId
    && w.resultTurn !== null && (w.resultTurn ?? w.parentTurn) === turn?.turn && visibleReceipt(w))
  if (matched.length === 0) return null
  return matched.map((worker, index) => h(WorkerResult, {
    key: worker.id,
    botId: bot.id,
    worker,
    actions,
    rowKey: index === 0 ? rowKey : undefined,
    rowSession: index === 0 ? sessionId : undefined,
  }))
}
