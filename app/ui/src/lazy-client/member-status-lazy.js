// Desktop-only lazy wrapper for member-status.js (~23 KB + approval-helpers/zh-tw).
// Keeps pure `roomApprovals` and `memberWorkCount` synchronous while loading
// the island pods only when their activities need to be shown.
import { createElement as h, Suspense } from 'react'
import { memberWorkCount, roomApprovals } from '../../../../ds-bot/src/client/member-model.js'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

export { memberWorkCount, roomApprovals }

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/member-status.js'),
  'member-status',
)

function lazyPod(select) {
  const Pod = createRetryableLazy(loadMod, select)
  return props => h(Suspense, { fallback: null }, h(Pod, props))
}

export const ApprovalIslandPod = lazyPod(m => m.ApprovalIslandPod)
export const MemberWorkIslandPod = lazyPod(m => m.MemberWorkIslandPod)
export const PartSwitchPauseIslandPod = lazyPod(m => m.PartSwitchPauseIslandPod)
