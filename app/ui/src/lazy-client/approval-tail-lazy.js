import { probeApproval } from '../../../../ds-bot/src/client/request-registry.js'
import { createChunkLoader, createLazyGate } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../approval-tail.js'),
  /\/approval-tail(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

export const ApprovalTail = createLazyGate(
  loadMod,
  'ApprovalTail',
  ({ ctx }) => ctx.use.work(w => probeApproval(w, ctx.botId, ctx.sessionId, ctx.subagentSessionId)),
)
