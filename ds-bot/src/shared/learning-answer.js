// A failed answer keeps its card only while another try could work — the host still has
// the proposal. `bot/stale` says it does not, so the card goes; every other failure
// (network, `bot/internal`, a skill of that name already existing) keeps it.
export const answerKeepsCard = failure => failure?.code !== 'bot/stale'

// Shared failed-answer store and subscription primitives kept React-free so pure
// client/session modules (`transcript-compaction.js`, `request-registry.js`) and
// React hooks (`learning-state.js`, `learning-card.js`) observe the exact same state.
export const failedAnswers = new Map()
const failedAnswerListeners = new Set()
let failedAnswersRev = 0

export const failedAnswersVersion = () => failedAnswersRev

export const notifyFailedAnswers = () => {
  failedAnswersRev += 1
  for (const listener of failedAnswerListeners) listener()
}

export const subscribeFailedAnswers = (listener) => {
  if (typeof listener !== 'function') return () => {}
  failedAnswerListeners.add(listener)
  return () => { failedAnswerListeners.delete(listener) }
}

export function failedLearningProposalsForBot(botId) {
  if (!botId || failedAnswers.size === 0) return []
  const out = []
  for (const entry of failedAnswers.values()) {
    if (entry?.proposal && entry.proposal.botId === botId) out.push(entry.proposal)
  }
  return out
}

export function mergeLearningProposals(proposals = [], settled = [], failedProposals = []) {
  const pendingIds = new Set()
  for (const entry of proposals) if (entry?.id) pendingIds.add(entry.id)
  const visible = []
  const seenIds = new Set()
  for (const entry of settled) {
    if (!entry || (entry.id && pendingIds.has(entry.id))) continue
    visible.push(entry)
    if (entry.id) seenIds.add(entry.id)
  }
  for (const entry of proposals) {
    if (!entry) continue
    visible.push(entry)
    if (entry.id) seenIds.add(entry.id)
  }
  for (const entry of failedProposals) {
    if (!entry || (entry.id && seenIds.has(entry.id))) continue
    visible.push(entry)
    if (entry.id) seenIds.add(entry.id)
  }
  return visible
}
