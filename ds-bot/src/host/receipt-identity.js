// Shared call identity normalization for card/tool answer receipts. Only non-empty strings are
// kept; rootCallId is omitted when it repeats callId because consumers match either id against
// the same pending tool call entry.
export function receiptCallFields(callId, rootCallId) {
  if (typeof callId !== 'string' || callId === '') return {}
  const root = typeof rootCallId === 'string' && rootCallId !== '' && rootCallId !== callId ? rootCallId : undefined
  return { callId, ...(root !== undefined ? { rootCallId: root } : {}) }
}

export function askBackCallMeta(callId, rootCallId) {
  const fields = receiptCallFields(callId, rootCallId)
  return fields.callId === undefined
    ? undefined
    : { askCallId: fields.callId, ...(fields.rootCallId !== undefined ? { askRootCallId: fields.rootCallId } : {}) }
}
