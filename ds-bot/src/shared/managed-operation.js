export function isManagedToolName(name) {
  return typeof name === 'string' && /^[a-zA-Z0-9_-]+$/.test(name)
}

export function isManagedMcpOperation(op) {
  if (typeof op !== 'string') return false
  if (op.startsWith('tools/call:')) return isManagedToolName(op.slice('tools/call:'.length))
  return op === 'resources/list' || /^resources\/read:[A-Za-z][A-Za-z\d+.-]*:[^\s*]+$/u.test(op)
}
