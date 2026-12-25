// How a question or view card closed: dismissed, answered by message, or replaced by a newer one.
//
// Some models use the same short call ids again and again, so the outcome is saved twice: under
// the call id, and under the id with the number of the call in the log. The second one is exact.
// The first is for cards closed before it was saved, and for calls whose number is not known; it
// tells about the newest call with the id only, the one that still has it as `callId`.
export function closedOutcome(roster, sessionId, { callId, modelCallId = callId, callSeq }) {
  if (typeof modelCallId !== 'string' || modelCallId === '') return undefined
  const exact = Number.isInteger(callSeq) ? roster?.closedCardSeqs?.[sessionId] : undefined
  if (exact !== undefined) {
    const key = `${modelCallId}@${callSeq}`
    if (Object.hasOwn(exact, key)) return exact[key]
    // What the bare id tells is about another call with this id.
    if (Object.keys(exact).some(item => item.startsWith(`${modelCallId}@`))) return undefined
  }
  if (modelCallId !== callId) return undefined
  const byId = roster?.closedCards?.[sessionId]
  return byId !== undefined && byId !== null && Object.hasOwn(byId, modelCallId) ? byId[modelCallId] : undefined
}
