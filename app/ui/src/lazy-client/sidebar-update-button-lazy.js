// Desktop-only retryable lazy gate for sidebar-update-button.js: returns null while no
// update is available/active without loading the popover chunk on cold start.
import { createElement as h } from 'react'
import { showsDshRow } from '../../../../ds-bot/src/client/dsh-offer.js'
import { createCompactLazy } from './compact-lazy.js'

const LazyUpdateButton = createCompactLazy({
  name: 'sidebar-update-button',
  load: () => import('../../../../ds-bot/src/client/sidebar-update-button.js'),
  chunkPattern: /\/sidebar-update-button(?:-[^/?#]+)?\.js(?:$|[?#])/i,
  pick: m => m.UpdateButton,
})

export function UpdateButton(props) {
  const update = props.useUpdate(value => value)
  const phase = update?.phase ?? 'idle'
  const dsh = update?.dsh
  const dshPhase = dsh?.phase ?? 'idle'
  const dshRow = showsDshRow(dsh, update?.app)
  if (!update?.available && !dshRow && phase === 'idle' && dshPhase === 'idle') return null
  return h(LazyUpdateButton, props)
}
