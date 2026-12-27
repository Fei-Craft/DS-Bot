// A failed answer keeps its card only while another try could work — the host still has
// the proposal. `bot/stale` says it does not, so the card goes; every other failure
// (network, `bot/internal`, a skill of that name already existing) keeps it.
export const answerKeepsCard = failure => failure?.code !== 'bot/stale'
