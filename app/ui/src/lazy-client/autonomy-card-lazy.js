// Desktop-only lazy wrapper for autonomy-card.js: keeps `autonomyActionableCount` eager
// while deferring AutonomyIslandPod (and its DeepView dependency) until there is an
// actionable proactive proposal, decision, demotion, pause, or trust recommendation.
import { createCompactLazy } from './compact-lazy.js'

function hasPauseSummary(view) {
  const reason = view?.pausedReason
  return reason === 'quiet_hours' || reason === 'budget_exhausted' || reason === 'oscillation_locked'
}

export function autonomyActionableCount(view) {
  if (!view) return 0
  const pending = Array.isArray(view.pending) ? view.pending.length : 0
  const demotions = Array.isArray(view.demotions) ? view.demotions.length : 0
  const trust = view.trustRecommendation ? 1 : 0
  const pause = hasPauseSummary(view) ? 1 : 0
  return pending + demotions + trust + pause
}

export const AutonomyIslandPod = createCompactLazy({
  name: 'autonomy-card',
  load: () => import('../../../../ds-bot/src/client/autonomy-card.js'),
  chunkPattern: 'autonomy-card',
  pick: m => m.AutonomyIslandPod,
  shouldRender: props => autonomyActionableCount(props?.view) > 0,
})
