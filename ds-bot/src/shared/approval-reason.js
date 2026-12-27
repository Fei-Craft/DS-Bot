// Shared approval reason cleanup for desktop cards and IM adapters. DSH prefixes the
// escalation reason with an operator-facing explanation; the human justification follows
// after it and is what a compact card should show.
export const ESCALATION_REASON_PREFIX = /^(?:Allow this operation with danger-full-access permissions:|escalate sandbox to danger-full-access:)\s*/i

export function stripEscalationReasonPrefix(reason) {
  return String(reason ?? '').replace(ESCALATION_REASON_PREFIX, '').trim()
}
