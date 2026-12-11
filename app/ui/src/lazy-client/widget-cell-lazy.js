import { probeView } from '../../../../ds-bot/src/client/request-registry.js'
import { createChunkLoader, createLazyGate, createLazyPass } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/widget-cell.js'),
  /\/widget-cell(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

export const WidgetCell = createLazyPass(loadMod, 'WidgetCell')
export const ClosedView = createLazyPass(loadMod, 'ClosedView')
export const AnsweredReply = createLazyPass(loadMod, 'AnsweredReply')
export const ViewTail = createLazyGate(loadMod, 'ViewTail', ({ ctx }) => ctx.use.roster(v => probeView(v, ctx.sessionId)))
