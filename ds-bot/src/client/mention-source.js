// DSH hands a chat node its inline-file resolver through its own slot injection, and
// a view that shadows the node replaces that injection. Read the shared service the
// same way DSH's own view does, so inline code of a produced file stays clickable.
export function fileMentionSource(ctx, sessionId) {
  return (owner, getFileTriggerProps) => {
    const service = ctx?.get?.('chatFileMentions')
    return service?.forClosing(owner, sessionId, getFileTriggerProps)
  }
}

const isWindowsStylePath = value => /^[A-Za-z]:[/\\]/.test(value) || value.startsWith('\\\\')
const isAbsoluteWorkspacePath = path => path.startsWith('/') || isWindowsStylePath(path)
const resolveWorkspacePath = (cwd, path) => {
  if (typeof path !== 'string') return path
  if (isAbsoluteWorkspacePath(path)) return path
  if (typeof cwd !== 'string' || cwd === '') return path
  const windows = isWindowsStylePath(cwd)
  // A single leading backslash is rooted on Windows but literal on POSIX.
  if (windows && path.startsWith('\\')) return path.replaceAll('/', '\\')
  const relative = path.replace(/^(?:\.[/\\]+)+/, '')
  if (!windows) return cwd.replace(/\/+$/, '') + '/' + relative
  const separator = cwd.includes('\\') ? '\\' : '/'
  return (cwd.replace(/[/\\]+$/, '') + separator + relative).replace(/[/\\]/g, separator)
}

// Matches DSH's AssistantNodeView: resolve inline file links against the session's
// active working-directory projection, falling back to the session's launch cwd.
export function sessionFilePath(ctx, sessionId) {
  return (path) => {
    const binding = ctx?.sessions?.binding?.(sessionId)
    const projected = binding?.session?.projections?.faceOf?.('workingDirectory')?.getSnapshot?.()
    const cwd = typeof projected === 'string' && projected !== ''
      ? projected
      : ctx?.sessions?.list?.getSnapshot?.()?.byId?.[sessionId]?.cwd
    return resolveWorkspacePath(cwd, path)
  }
}
