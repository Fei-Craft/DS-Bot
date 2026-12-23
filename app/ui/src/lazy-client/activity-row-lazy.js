// Desktop-only lazy wrapper for ds-bot/src/client/activity-row.js: keeps `reducedMotion`
// synchronous for sidebar while deferring `ActivityIndicator` into an on-demand chunk.
import { reducedMotion } from '../../../../ds-bot/src/client/motion.js'
import { createCompactLazy } from './compact-lazy.js'

export { reducedMotion }

export const ActivityIndicator = createCompactLazy({
  name: 'activity-row',
  load: () => import('../../../../ds-bot/src/client/activity-row.js'),
  chunkPattern: 'activity-row',
  pick: m => m.ActivityIndicator,
})
