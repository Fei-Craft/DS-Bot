// Desktop-only lazy wrappers for Classic Agent UI modules so Bot-mode cold start never
// downloads or parses classic-sidebar, classic-controls, classic-questions, or tool views.
import { createElement as h, Suspense } from 'react'
import { probeClassicPlan, probeClassicQuestion } from '../../../../ds-bot/src/client/request-registry.js'
import { useSessionFeedbackState } from '../classic-feedback-hook.js'
import { shouldShowContextMeter } from '../classic-model.js'
import { createChunkLoader, createLazyGate, createLazyPass, createRetryableLazy } from '../retryable-lazy.js'

export { isComputerToolName, resolveSubagentCatalog, useClassicTab } from '../classic-model.js'

const loadClassicFeedbackStateChunk = createChunkLoader(
  () => import('../classic-feedback-state.js'),
  'classic-feedback-state',
)
const loadFeedbackAttempt = n => loadClassicFeedbackStateChunk(n).then((mod) => {
  if (typeof mod?.createSessionFeedbackController === 'function') return mod
  throw new Error('classic-feedback-state missing createSessionFeedbackController')
})
let feedbackStateMod = null
let feedbackAttempt = 0
const loadClassicFeedbackState = () => (feedbackStateMod ??= loadFeedbackAttempt(feedbackAttempt)
  .catch(() => loadFeedbackAttempt(feedbackAttempt + 1))
  .catch((err) => { feedbackStateMod = null; feedbackAttempt += 2; throw err }))

export function useSessionFeedback(sessionId, enabled) {
  return useSessionFeedbackState(sessionId, enabled, loadClassicFeedbackState)
}

const loadClassicSidebar = createChunkLoader(
  () => import('../classic-sidebar.js'),
  'classic-sidebar',
)
const loadClassicControls = createChunkLoader(
  () => import('../classic-controls.js'),
  'classic-controls',
)
const loadClassicQuestions = createChunkLoader(
  () => import('../classic-questions.js'),
  'classic-questions',
)
const loadClassicSessionUi = createChunkLoader(
  () => import('../classic-session-ui.js'),
  'classic-session-ui',
)
const loadClassicFeedback = createChunkLoader(
  () => import('../classic-feedback.js'),
  'classic-feedback',
)
const loadClassicGoalIsland = createChunkLoader(
  () => import('../classic-goal-island.js'),
  'classic-goal-island',
)
const loadSubagentViewer = createChunkLoader(
  () => import('../subagent-viewer.js'),
  'subagent-viewer',
)
const loadComputerToolView = createChunkLoader(
  () => import('../browser-computer-tool-views.js'),
  'browser-computer-tool-views',
)

function createLazyWhen(loadModule, exportName, shouldRender) {
  const Lazy = createRetryableLazy(loadModule, m => m[exportName])
  return props => (shouldRender(props) ? h(Suspense, { fallback: null }, h(Lazy, props)) : null)
}

export const ClassicSidebar = createLazyPass(loadClassicSidebar, 'ClassicSidebar')
export const ClassicHeader = createLazyPass(loadClassicSidebar, 'ClassicHeader')
export const AgentEmptyHero = createLazyPass(loadClassicSidebar, 'AgentEmptyHero')
export const ClassicControls = createLazyPass(loadClassicControls, 'ClassicControls')
export const ContextMeter = createLazyWhen(loadClassicControls, 'ContextMeter', props => shouldShowContextMeter(props?.pressure, props?.breakdown, props?.subtle))
export const ComputerToolView = createLazyPass(loadComputerToolView, 'ComputerToolView')
export const ClassicGoalIslandPod = createLazyWhen(loadClassicGoalIsland, 'ClassicGoalIslandPod', props => props?.goal && props.goal.phase !== 'complete')
export const ClassicFeedbackActions = createLazyWhen(loadClassicFeedback, 'ClassicFeedbackActions', props => props?.messageId && !props.readOnly)
export const ClassicFeedbackDialog = createLazyGate(loadClassicFeedback, 'ClassicFeedbackDialog', props => !!props?.draft)
export const ClassicSessionFeedbackDialog = createLazyGate(loadClassicFeedback, 'ClassicSessionFeedbackDialog', props => !!props?.open)
const createQuestionTail = (name, probe) => createLazyWhen(loadClassicQuestions, name, ({ ctx }) => ctx.use.userQuestions(list => probe(list, ctx.sessionId)))
export const ClassicPlanReviewTail = createQuestionTail('ClassicPlanReviewTail', probeClassicPlan)
export const ClassicQuestionTail = createQuestionTail('ClassicQuestionTail', probeClassicQuestion)

export const ClassicSessionBar = createLazyPass(loadClassicSessionUi, 'ClassicSessionBar')
export const ClassicPromptTrace = createLazyGate(loadClassicSessionUi, 'ClassicPromptTrace', props => !!props?.active)
export const ClassicStatsFooter = createLazyPass(loadClassicSessionUi, 'ClassicStatsFooter')
export const SubagentLineageBar = createLazyWhen(loadSubagentViewer, 'SubagentLineageBar', props => Array.isArray(props?.stack) && props.stack.length > 0)
export const SubagentReadOnlyBar = createLazyPass(loadSubagentViewer, 'SubagentReadOnlyBar')
