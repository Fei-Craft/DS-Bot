const readOperations = new Set(['preview', 'describe-managed', 'preview-change-managed'])

export function runManagedPluginAction(call, after, operation, body) {
  const request = call(`plugins-${operation}`, body)
  return readOperations.has(operation) ? request : after(request)
}
