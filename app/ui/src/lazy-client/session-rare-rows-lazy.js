// Desktop-only lazy wrappers for rarely-rendered transcript rows split out of session-chat.js.
import { createElement as h, Suspense } from 'react'
import { createChunkLoader, createLazyPass, createRetryableLazy } from '../retryable-lazy.js'

const loadRareRows = createChunkLoader(
  () => import('../session-rare-rows.js'),
  'session-rare-rows',
)

export const CompactionRow = createLazyPass(loadRareRows, 'CompactionRow')
export const SessionEventRow = createLazyPass(loadRareRows, 'SessionEventRow')
export const SessionEventGroupRow = createLazyPass(loadRareRows, 'SessionEventGroupRow')
export const TurnTriggerRow = createLazyPass(loadRareRows, 'TurnTriggerRow')
export const ContextInjectionRow = createLazyPass(loadRareRows, 'ContextInjectionRow')
export const TurnStatusRow = createLazyPass(loadRareRows, 'TurnStatusRow')
export const ModelRetryRow = createLazyPass(loadRareRows, 'ModelRetryRow')
export const TurnErrorRow = createLazyPass(loadRareRows, 'TurnErrorRow')
export const DeliverablesRow = createLazyPass(loadRareRows, 'DeliverablesRow')
export const SessionChangesRow = createLazyPass(loadRareRows, 'SessionChangesRow')
const LazyTurnProcessBar = createRetryableLazy(loadRareRows, m => m.TurnProcessBar)

export function TurnProcessBar(props) {
  const fallback = h('div', {
    'data-bt-vrow': props.wrapVirtualRow === 'committed' ? props.group.key : undefined,
    'aria-hidden': true,
    style: { height: 33 },
  })
  return h(Suspense, { fallback }, h(LazyTurnProcessBar, props))
}
