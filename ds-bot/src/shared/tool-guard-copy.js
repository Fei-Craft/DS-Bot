// Copy shared by the host gate and the client renderer. The gate answers a call it
// did not run with one of these three openings; the client must show such a result as
// "not executed", never as the action having happened ("Stopped Writer").
export const GUARD_RECEIPT_PREFIX = 'This will do more than it looks like it does.'
export const GUARD_STALE_PREFIX = 'The group changed since you read the list, so that confirmation no longer applies.'
export const GUARD_INVALID_PREFIX = 'That confirmation is not valid for this call.'

// 'receipt' | 'stale' | 'invalid' | undefined — an outcome only when the tool result is
// the gate's own refusal to act.
export const guardOutcomeOf = (text) => {
  const value = String(text ?? '')
  if (value.startsWith(GUARD_RECEIPT_PREFIX)) return 'receipt'
  if (value.startsWith(GUARD_STALE_PREFIX)) return 'stale'
  if (value.startsWith(GUARD_INVALID_PREFIX)) return 'invalid'
  return undefined
}
