import { loadWorkerViews } from '../../../../ds-bot/src/client/team-core/index.js'
import { createChunkLoader, createLazyGate } from '../retryable-lazy.js'

const load = createChunkLoader(loadWorkerViews, 'worker-result')

export const WorkerIslandPod = createLazyGate(load, 'WorkerIslandPod', ({ bot }) => Boolean(bot?.workers?.length))
export const WorkerInspectorView = createLazyGate(load, 'WorkerInspectorView', () => true)
export const WorkerQuestionTail = createLazyGate(load, 'WorkerQuestionTail', ({ ctx }) =>
  ctx.use.roster(r => (r.byId?.[ctx.sessionId] ?? r.roomsById?.[ctx.sessionId])?.workers?.some(w =>
    w.status === 'needs_input' || w.status === 'blocked' || (w.resultSessionId === ctx.sessionId && w.resultTurn === null)) === true))
export const WorkerTurnTail = createLazyGate(load, 'WorkerTurnTail', ({ useRoster, turn, sessionId }) =>
  useRoster(r => r.byId?.[sessionId]?.workers?.some(w => (w.resultSessionId ?? w.parentSessionId) === sessionId
    && w.resultTurn !== null && (w.resultTurn ?? w.parentTurn) === turn?.turn && w.report) === true))
