// Desktop-only lazy wrapper for member-status.js (~23 KB + approval-helpers/zh-tw).
// Keeps pure `roomApprovals` synchronous while loading MemberDock / ApprovalIslandPod
// only when there is member work, a pending approval, or a paused part.
import { createElement as h, Suspense, useRef } from 'react'
import { roomApprovals } from '../../../../ds-bot/src/client/member-model.js'
import { partSwitchPauses } from '../../../../ds-bot/src/client/team-core/index.js'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

export { roomApprovals }

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/member-status.js'),
  /\/member-status(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyMemberDock = createRetryableLazy(loadMod, m => m.MemberDock)
const LazyApprovalIslandPod = createRetryableLazy(loadMod, m => m.ApprovalIslandPod)

const NO_USE = () => undefined

export function ApprovalIslandPod(props) {
  return h(Suspense, { fallback: null }, h(LazyApprovalIslandPod, props))
}

export function MemberDock(props) {
  const everActiveRef = useRef(false)
  const { sessionId, useRoster, useWork, useComputer } = props
  const subjectKind = useRoster((value) => {
    if (value.roomsById?.[sessionId]) return `room:${value.roomsById[sessionId].id}`
    if (value.byId?.[sessionId]) return `bot:${value.byId[sessionId].id}`
    return ''
  })
  const useReadWork = useWork ?? NO_USE
  const useReadComp = useComputer ?? NO_USE
  const hasWork = useReadWork((work) => {
    if (!work || !subjectKind) return false
    if (subjectKind.startsWith('room:')) {
      const roomId = subjectKind.slice(5)
      if ((work.rooms?.[roomId]?.length ?? 0) > 0) return true
      return (work.approvals ?? []).some(entry => entry.roomId === roomId)
    }
    const botId = subjectKind.slice(4)
    for (const entries of Object.values(work.rooms ?? {})) {
      if (Array.isArray(entries) && entries.some(entry => entry.botId === botId)) return true
    }
    return false
  })
  const hasCompAsk = useReadComp((comp) => {
    if (!comp || !subjectKind.startsWith('room:')) return false
    const roomId = subjectKind.slice(5)
    return Object.values(comp.asks ?? {}).some(ask => ask.roomId === roomId)
  })
  const hasPartPause = useRoster(roster => partSwitchPauses(roster, sessionId).length > 0)
  if (hasWork || hasCompAsk || hasPartPause) everActiveRef.current = true
  if (!everActiveRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyMemberDock, props))
}
