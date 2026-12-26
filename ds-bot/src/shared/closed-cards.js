// How a question or view card closed: dismissed, answered by message, or replaced by a newer one.
//
// Some models use the same short call ids again and again, so the outcome is saved under the call
// id, and under the id with what is exact about the call: its number in the log and its time.
// DSH's own page only tells the time. The bare id is for cards closed before that was saved, and
// for calls neither is known of; it tells about the newest call with the id only, the one that
// still has it as `callId`.
const timeKey = (callId, callTime) => `${callId}@t${callTime}`

export function closedCardKeys({ callId, callSeq, callTime }) {
  return [
    ...(Number.isInteger(callSeq) ? [`${callId}@${callSeq}`] : []),
    ...(Number.isFinite(callTime) ? [timeKey(callId, callTime)] : []),
  ]
}

export function closedOutcome(roster, sessionId, { callId, modelCallId = callId, callSeq, callTime }) {
  if (typeof modelCallId !== 'string' || modelCallId === '') return undefined
  const bySeq = Number.isInteger(callSeq)
  const exact = bySeq || Number.isFinite(callTime) ? roster?.closedCardSeqs?.[sessionId] : undefined
  if (exact !== undefined && exact !== null) {
    const key = bySeq ? `${modelCallId}@${callSeq}` : timeKey(modelCallId, callTime)
    if (Object.hasOwn(exact, key)) return exact[key]
    // What the bare id tells is about another call with this id.
    if (Object.keys(exact).some(item => item.startsWith(bySeq ? `${modelCallId}@` : `${modelCallId}@t`))) return undefined
  }
  if (modelCallId !== callId) return undefined
  const byId = roster?.closedCards?.[sessionId]
  return byId !== undefined && byId !== null && Object.hasOwn(byId, modelCallId) ? byId[modelCallId] : undefined
}

// Whether a question or view waits for its answer at this call. Where the chat hands a repeated
// id to the newest call the id is enough; DSH's own page does not, so there the time decides.
export const isWaitingCall = (record, { callId, callSeq, callTime }) => record.callId === callId
  && (Number.isInteger(callSeq) || !Number.isFinite(callTime) || !Number.isFinite(record.callTime) || record.callTime === callTime)
