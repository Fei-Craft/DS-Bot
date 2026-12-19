// Desktop-only lazy wrapper for worker UI: keeps worker-island.js and worker-result.js
// out of the cold-start eager bundle until a conversation actually has Worker Sessions.
import { createChunkLoader, createLazyGate } from '../retryable-lazy.js'
import { workersForConversation } from '../../../../ds-bot/src/client/worker-model.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/worker-result.js'),
  'worker-result',
)

export const WorkerIslandPod = createLazyGate(
  loadMod,
  'WorkerIslandPod',
  props => workersForConversation({ bot: props?.bot, room: props?.room, roster: props?.roster }).length > 0,
)

export const WorkerTurnTail = createLazyGate(
  loadMod,
  'WorkerTurnTail',
  ({ useRoster, turn, sessionId }) => useRoster(r =>
    r?.byId?.[sessionId]?.workers?.some(w =>
      w.parentSessionId === sessionId
      && w.parentTurn === turn?.turn
      && w.report
      && w.status !== 'needs_input') === true),
)
