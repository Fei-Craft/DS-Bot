export const managedToolPrefix = name => 'mcp__' + name + '__'

export function isManagedToolAlias(name, alias) {
  return typeof alias === 'string' && /^[A-Za-z0-9_-]+$/u.test(alias) &&
    !alias.startsWith(managedToolPrefix(name)) && managedToolPrefix(name).length + alias.length <= 64
}

export function isManagedMcpOperation(name, operation) {
  if (typeof operation !== 'string') return false
  if (operation.startsWith('tools/call:')) return isManagedToolAlias(name, operation.slice(11))
  return /^(?:resources\/list|resources\/read:[A-Za-z][A-Za-z\d+.-]*:[^\s*]+)$/u.test(operation)
}
