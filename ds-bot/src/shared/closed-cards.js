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
  const exact = roster?.closedCardSeqs?.[sessionId] ?? {}
  const keys = closedCardKeys({ callId: modelCallId, callSeq, callTime })
  const key = keys.find(item => Object.hasOwn(exact, item))
  if (key !== undefined) return exact[key]
  // What the bare id tells is about another call with this id, also for a call the log does not
  // have yet. One record without its time can still be this call when only the time is known.
  const noted = Object.keys(exact).filter(item => item.startsWith(`${modelCallId}@`))
  const isUntimed = !Number.isInteger(callSeq) && Number.isFinite(callTime) && noted.length === 1 && !noted[0].startsWith(`${modelCallId}@t`)
  if (noted.length > 0 && !isUntimed) return undefined
  if (modelCallId !== callId) return undefined
  const byId = roster?.closedCards?.[sessionId]
  return byId !== undefined && byId !== null && Object.hasOwn(byId, modelCallId) ? byId[modelCallId] : undefined
}

// Records with a number in the log but no time: they were saved before the time was.
export function untimedCards(exact) {
  return Object.keys(exact ?? {}).flatMap((key) => {
    const [, callId, seq] = /^(.+)@(\d+)$/.exec(key) ?? []
    return callId === undefined ? [] : [{ callId, seq: Number(seq), outcome: exact[key] }]
  }).filter(({ callId }, _, cards) => (
    cards.filter(card => card.callId === callId).length > Object.keys(exact).filter(key => key.startsWith(`${callId}@t`)).length
  ))
}

// Whether a question or view waits for its answer at this call: the one with its number in the log,
// or with its time. A card saved without what the page knows is at the call that has the id now. A
// call the log does not have yet has asked nothing.
export function isWaitingCall(record, { callId, modelCallId = callId, callSeq, callTime }) {
  if (record.callId !== modelCallId) return false
  if (Number.isInteger(record.callSeq) && Number.isInteger(callSeq)) return record.callSeq === callSeq
  if (Number.isFinite(record.callTime) && Number.isFinite(callTime)) return record.callTime === callTime
  const isNoted = Number.isInteger(record.callSeq) || Number.isFinite(record.callTime)
  return record.callId === callId && (!isNoted || Number.isInteger(callSeq) || Number.isFinite(callTime))
}
