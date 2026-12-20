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
let cachedFeedbackState = null
let inflightFeedbackState = null
function loadClassicFeedbackState() {
  if (cachedFeedbackState) return Promise.resolve(cachedFeedbackState)
  if (!inflightFeedbackState) {
    inflightFeedbackState = loadClassicFeedbackStateChunk(0)
      .catch(() => loadClassicFeedbackStateChunk(1))
      .then((mod) => { cachedFeedbackState = mod; return mod })
      .finally(() => { inflightFeedbackState = null })
  }
  return inflightFeedbackState
}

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

const LazyClassicPlanReviewTail = createRetryableLazy(loadClassicQuestions, m => m.ClassicPlanReviewTail)
const LazyClassicQuestionTail = createRetryableLazy(loadClassicQuestions, m => m.ClassicQuestionTail)

export const ClassicSidebar = createLazyPass(loadClassicSidebar, 'ClassicSidebar')
export const ClassicHeader = createLazyPass(loadClassicSidebar, 'ClassicHeader')
export const AgentEmptyHero = createLazyPass(loadClassicSidebar, 'AgentEmptyHero')
export const ClassicControls = createLazyPass(loadClassicControls, 'ClassicControls')
export const ContextMeter = createLazyWhen(loadClassicControls, 'ContextMeter', props => shouldShowContextMeter(props?.pressure, props?.breakdown, props?.subtle))
export const ComputerToolView = createLazyPass(loadComputerToolView, 'ComputerToolView')
export const ClassicGoalIslandPod = createLazyWhen(loadClassicGoalIsland, 'ClassicGoalIslandPod', props => Boolean(props?.goal) && props.goal.phase !== 'complete')
export const ClassicFeedbackActions = createLazyWhen(loadClassicFeedback, 'ClassicFeedbackActions', props => Boolean(props?.messageId) && !props.readOnly)
export const ClassicFeedbackDialog = createLazyGate(loadClassicFeedback, 'ClassicFeedbackDialog', props => Boolean(props?.draft))
export const ClassicSessionFeedbackDialog = createLazyGate(loadClassicFeedback, 'ClassicSessionFeedbackDialog', props => Boolean(props?.open))

export function ClassicPlanReviewTail(props) {
  const { ctx } = props
  const hasPlan = ctx.use.userQuestions(list => probeClassicPlan(list, ctx.sessionId))
  if (!hasPlan) return null
  return h(Suspense, { fallback: null }, h(LazyClassicPlanReviewTail, props))
}
export function ClassicQuestionTail(props) {
  const { ctx } = props
  const hasQuestion = ctx.use.userQuestions(list => probeClassicQuestion(list, ctx.sessionId))
  if (!hasQuestion) return null
  return h(Suspense, { fallback: null }, h(LazyClassicQuestionTail, props))
}

export const ClassicSessionBar = createLazyPass(loadClassicSessionUi, 'ClassicSessionBar')
export const ClassicPromptTrace = createLazyGate(loadClassicSessionUi, 'ClassicPromptTrace', props => Boolean(props?.active))
export const ClassicStatsFooter = createLazyPass(loadClassicSessionUi, 'ClassicStatsFooter')
export const SubagentLineageBar = createLazyWhen(loadSubagentViewer, 'SubagentLineageBar', props => Array.isArray(props?.stack) && props.stack.length > 0)
export const SubagentReadOnlyBar = createLazyPass(loadSubagentViewer, 'SubagentReadOnlyBar')
