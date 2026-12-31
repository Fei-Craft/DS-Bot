import { createElement as h, useLayoutEffect, useRef, useState } from 'react'
import { t } from './i18n.js'
import { Shimmer, workPhrase } from './cells.js'
import { isWorkerPending } from './transcript-compaction.js'
import { approvalOf, groupWorkers, workerState } from './worker-model.js'

// Work under way, inside the pill: a live mark that the pill's own stretch puts into words. It is
// part of that one button, which opens the panel where each Worker is listed.
export function WorkerPillStatus({ id, bot, useWork }) {
  const label = useRef(null)
  const [width, setWidth] = useState(0)
  const doing = useWork(work => work?.workers)
  const approvals = useWork(work => work?.approvals)
  const pending = (bot.workers ?? []).filter(isWorkerPending)
  const first = groupWorkers(pending, approvals)[0]?.workers[0]
  const state = first && workerState(first, approvalOf(approvals, first))
  const text = first && `${first.title} · ${state.tone === 'live' ? `${workPhrase(doing?.[first.id])}…` : t(state.label)}`
  // The spring runs between real widths.
  useLayoutEffect(() => setWidth(label.current?.offsetWidth ?? 0), [text])
  if (!first) return null
  return h('span', { id, className: 'bt-pill-work', 'data-tone': state.tone, style: { '--bt-work-w': `${width}px` } },
    h('span', { className: 'bt-pill-work-dot', 'aria-hidden': true }),
    h('span', { className: 'bt-pill-work-label' },
      h('span', { ref: label, className: 'bt-pill-work-text' }, state.tone === 'live' ? h(Shimmer, null, text) : text)),
    pending.length > 1 ? h('span', { className: 'bt-pill-work-count' }, pending.length) : null)
}
