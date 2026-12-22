import { posix, win32 } from 'node:path'

// Shared strict closed-world validation for ACP structured file operations.
// Used by both `approval-review.js` (explicit-absolute-target preflight when
// live cwd is unknown) and `acp.js` (`invalidateCwd` so cwd-preservation and
// approval preflight share one security contract and never drift).

// Explicit absolute path validation for external-agent structured file tools
// when the CLI's live cwd is unknown. Rejects drive-relative Windows paths
// (`/foo`, `\foo`, `C:foo`), Windows device namespaces (`\\.\`, `\\?\`),
// parent traversal segments (`..`), NUL/line-break control chars, and
// leading/trailing whitespace so ambiguous targets stay fail-closed.
export function isExplicitAbsolutePath(value, platform = process.platform) {
  if (typeof value !== 'string' || value.length === 0) return false
  if (value.includes('\0') || value.includes('\r') || value.includes('\n')) return false
  if (value.trim() !== value) return false
  if (value.split(/[\\/]/).some(segment => segment === '..')) return false
  if (platform === 'win32') {
    if (/^[A-Za-z]:[\\/]/.test(value)) return !value.slice(2).includes(':')
    if (/^\\\\(?![.?]\\)[^\\/\s]+\\[^\\/\s]+(?:\\|$)/.test(value)) return !value.includes(':')
    if (/^\/\/(?![.?]\/)[^\\/\s]+\/[^\\/\s]+(?:\/|$)/.test(value)) return !value.includes(':')
    return false
  }
  return value.startsWith('/')
}

function hasDotSegment(value) {
  return value.split(/[\\/]/).some(segment => segment === '.' || segment === '..')
}

function isNonEmptyPathString(value, { rejectDotSegments = false } = {}) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.includes('\0') || value.includes('\r') || value.includes('\n')) {
    return false
  }
  if (rejectDotSegments && hasDotSegment(value.trim())) return false
  return true
}

function couldAffectSessionCwd(targetPath, sessionCwd, platform) {
  if (typeof sessionCwd !== 'string' || sessionCwd.trim() === '') return false
  const pathMod = platform === 'win32' ? win32 : posix
  const sep = platform === 'win32' ? '\\' : '/'
  const norm = p => (platform === 'win32' ? p.toLowerCase() : p)
  const resolvedCwd = norm(pathMod.resolve(sessionCwd))
  const resolvedTarget = norm(pathMod.resolve(sessionCwd, targetPath))
  if (resolvedTarget === resolvedCwd) return true
  const prefix = resolvedTarget.endsWith(sep) ? resolvedTarget : `${resolvedTarget}${sep}`
  return resolvedCwd.startsWith(prefix)
}

export const ACP_FILE_OP_KINDS = new Set(['edit', 'delete', 'move'])
export const ACP_READ_ONLY_CWD_KINDS = new Set(['read', 'search', 'think', 'fetch', 'switch_mode'])

const ACP_UNSAFE_TOOL_NAMES = new Set([
  'run_command', 'runcommand', 'execute_command', 'executecommand', 'shell_command', 'shellcommand',
  'bash', 'sh', 'zsh', 'fish', 'cmd', 'powershell', 'pwsh', 'shell', 'terminal', 'run_in_terminal',
  'exec', 'execute', 'eval',
  'invoke_subagent', 'subagent', 'subagent_fork', 'spawn_agent', 'spawn_subagent',
  'task', 'agent', 'run_workflow', 'swarm', 'run_code',
])
const ACP_CWD_UNSAFE_INPUT_KEYS = new Set(['command', 'cmd', 'commandline', 'command_line', 'script', 'shell'])
const ACP_LOCATION_ALLOWED_KEYS = new Set(['path', 'line', 'column', 'startLine', 'endLine'])
const ACP_DIFF_CONTENT_ALLOWED_KEYS = new Set(['type', 'path', 'oldText', 'newText'])
const ACP_TEXT_CONTENT_ALLOWED_KEYS = new Set(['type', 'text'])
const ACP_WRAPPED_CONTENT_ALLOWED_KEYS = new Set(['type', 'content'])
const ACP_EDIT_PATH_KEYS = new Set([
  'path', 'file_path', 'filepath', 'file', 'filename', 'file_name',
  'target_file', 'targetfile', 'target_path', 'targetpath',
  'notebook_path', 'notebookpath', 'absolute_path', 'absolutepath',
])
const ACP_MOVE_SOURCE_KEYS = new Set([
  'old_path', 'oldpath', 'old_file', 'oldfile',
  'source_path', 'sourcepath', 'src_path', 'srcpath',
  'from_path', 'frompath', 'source', 'src', 'from',
])
const ACP_MOVE_DEST_KEYS = new Set([
  'new_path', 'newpath', 'new_file', 'newfile',
  'destination', 'destination_path', 'destinationpath',
  'dest', 'dest_path', 'destpath', 'dst', 'dst_path', 'dstpath',
  'to_path', 'topath', 'to',
])
const ACP_MULTI_PATH_KEYS = new Set([
  'paths', 'files', 'file_paths', 'filepaths',
  'target_files', 'targetfiles', 'target_paths', 'targetpaths',
])
const ACP_NESTED_EDIT_KEYS = new Set([
  'edits', 'replacementchunks', 'replacement_chunks', 'replacements', 'chunks',
])
const ACP_EDIT_NON_PATH_KEYS = new Set([
  'content', 'codecontent', 'code_content',
  'targetcontent', 'target_content', 'replacementcontent', 'replacement_content',
  'target', 'replacement',
  'old_string', 'new_string', 'old_text', 'new_text',
  'oldstring', 'newstring', 'oldtext', 'newtext',
  'text', 'new_source', 'newsource',
  'cell_id', 'cellid', 'cell_type', 'celltype', 'edit_mode', 'editmode',
  'expected_replacements', 'expectedreplacements',
  'startline', 'endline', 'start_line', 'end_line', 'line', 'lines',
  'column', 'start_column', 'end_column', 'startcolumn', 'endcolumn',
  'allowmultiple', 'allow_multiple', 'replace_all', 'replaceall',
  'overwrite', 'append', 'emptyfile', 'empty_file',
  'create_if_missing', 'createifmissing', 'is_artifact', 'isartifact',
  'encoding', 'instruction', 'description', 'complexity', 'mode',
  'recursive', 'force', 'allow_missing', 'ignore_missing',
  'toolsummary', 'tool_summary', 'explanation', 'summary',
])
const ACP_DELETE_NON_PATH_KEYS = new Set([
  'recursive', 'force', 'allow_missing', 'ignore_missing',
  'description', 'instruction', 'explanation', 'summary',
  'toolsummary', 'tool_summary',
])
const ACP_MOVE_NON_PATH_KEYS = new Set([
  'overwrite', 'force', 'recursive', 'create_if_missing', 'createifmissing',
  'allow_missing', 'ignore_missing', 'mode',
  'description', 'instruction', 'explanation', 'summary',
  'toolsummary', 'tool_summary',
])

const MAX_READ_ONLY_INSPECT_DEPTH = 2
const MAX_READ_ONLY_INSPECT_NODES = 64

function isAllowedPrimitive(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  return typeof value === 'number' && Number.isFinite(value)
}

function acpTargetKey(path, platform) {
  return platform === 'win32' ? path.toLowerCase() : path
}

export function isUnsafeAcpToolName(req) {
  const candidates = [req?.name, req?.toolName, req?._meta?.['cognition.ai/toolName']]
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null) continue
    if (typeof candidate !== 'string') return true
    const raw = candidate.trim().toLowerCase()
    if (raw === '') continue
    if (ACP_UNSAFE_TOOL_NAMES.has(raw)) return true
    const base = raw.split(/[:/.]|__/).pop()
    if (base && ACP_UNSAFE_TOOL_NAMES.has(base)) return true
  }
  return false
}

function setsEqual(a, b) {
  if (a.size !== b.size) return false
  for (const item of a) if (!b.has(item)) return false
  return true
}

function isValidPath(value, platform, requireAbsolute, rejectDotSegments = false) {
  return requireAbsolute
    ? isExplicitAbsolutePath(value, platform)
    : isNonEmptyPathString(value, { rejectDotSegments })
}

function validateAcpInput(input, kind, platform, state, { requireAbsolute, rejectDotSegments = false, depth = 0 }) {
  if (input === undefined || input === null) return true
  if (typeof input !== 'object' || Array.isArray(input)) return false
  const entries = Object.entries(input).filter(([, value]) => value !== undefined)
  if (depth === 0 && entries.length > 0) state.hasKeys = true
  if (kind === 'move') {
    for (const [rawKey, value] of entries) {
      const key = rawKey.toLowerCase()
      if (ACP_MOVE_SOURCE_KEYS.has(key)) {
        if (!isValidPath(value, platform, requireAbsolute, rejectDotSegments)) return false
        const normalized = acpTargetKey(value, platform)
        state.sources.add(normalized)
        state.targets.add(normalized)
        continue
      }
      if (ACP_MOVE_DEST_KEYS.has(key)) {
        if (!isValidPath(value, platform, requireAbsolute, rejectDotSegments)) return false
        const normalized = acpTargetKey(value, platform)
        state.destinations.add(normalized)
        state.targets.add(normalized)
        continue
      }
      if (ACP_MOVE_NON_PATH_KEYS.has(key)) {
        if (!isAllowedPrimitive(value)) return false
        continue
      }
      return false
    }
    return true
  }
  const nonPathKeys = kind === 'edit' ? ACP_EDIT_NON_PATH_KEYS : ACP_DELETE_NON_PATH_KEYS
  for (const [rawKey, value] of entries) {
    const key = rawKey.toLowerCase()
    if (ACP_EDIT_PATH_KEYS.has(key)) {
      if (!isValidPath(value, platform, requireAbsolute, rejectDotSegments)) return false
      state.targets.add(acpTargetKey(value, platform))
      continue
    }
    if (ACP_MULTI_PATH_KEYS.has(key)) {
      if (!Array.isArray(value) || value.length === 0) return false
      for (const item of value) {
        if (typeof item === 'string') {
          if (!isValidPath(item, platform, requireAbsolute, rejectDotSegments)) return false
          state.targets.add(acpTargetKey(item, platform))
        } else if (item && typeof item === 'object' && !Array.isArray(item) && depth < 2) {
          const itemState = { hasKeys: false, targets: new Set(), sources: new Set(), destinations: new Set() }
          if (!validateAcpInput(item, kind, platform, itemState, { requireAbsolute, rejectDotSegments, depth: depth + 1 }) || itemState.targets.size === 0) return false
          for (const target of itemState.targets) state.targets.add(target)
        } else {
          return false
        }
      }
      continue
    }
    if (kind === 'edit' && ACP_NESTED_EDIT_KEYS.has(key)) {
      if (!Array.isArray(value) || value.length === 0 || depth >= 2) return false
      for (const item of value) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return false
        if (!validateAcpInput(item, kind, platform, state, { requireAbsolute, rejectDotSegments, depth: depth + 1 })) return false
      }
      continue
    }
    if (kind === 'edit' && (key === 'from' || key === 'to')) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return false
      continue
    }
    if (nonPathKeys.has(key)) {
      if (!isAllowedPrimitive(value)) return false
      continue
    }
    return false
  }
  return true
}

function validateAcpLocations(locations, platform, locationPaths, { requireAbsolute, rejectDotSegments = false }) {
  if (locations === undefined) return true
  if (!Array.isArray(locations)) return false
  for (const loc of locations) {
    if (!loc || typeof loc !== 'object' || Array.isArray(loc)) return false
    for (const [key, value] of Object.entries(loc)) {
      if (value === undefined) continue
      if (!ACP_LOCATION_ALLOWED_KEYS.has(key)) return false
      if (key !== 'path' && value !== null && (typeof value !== 'number' || !Number.isFinite(value))) return false
    }
    if (!isValidPath(loc.path, platform, requireAbsolute, rejectDotSegments)) return false
    locationPaths.add(acpTargetKey(loc.path, platform))
  }
  return true
}

function validateAcpContent(content, platform, contentPaths, { requireAbsolute, rejectDotSegments = false }) {
  if (content === undefined) return true
  if (!Array.isArray(content)) return false
  for (const item of content) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false
    if (item.type === 'terminal') return false
    if (item.type === 'diff') {
      for (const [key, value] of Object.entries(item)) {
        if (value === undefined) continue
        if (!ACP_DIFF_CONTENT_ALLOWED_KEYS.has(key)) return false
      }
      if (!isValidPath(item.path, platform, requireAbsolute, rejectDotSegments)) return false
      if (item.oldText !== undefined && item.oldText !== null && typeof item.oldText !== 'string') return false
      if (item.newText !== undefined && item.newText !== null && typeof item.newText !== 'string') return false
      contentPaths.add(acpTargetKey(item.path, platform))
      continue
    }
    if (item.type === 'text') {
      for (const [key, value] of Object.entries(item)) {
        if (value === undefined) continue
        if (!ACP_TEXT_CONTENT_ALLOWED_KEYS.has(key)) return false
      }
      if (typeof item.text !== 'string') return false
      continue
    }
    if (item.type === 'content') {
      for (const [key, value] of Object.entries(item)) {
        if (value === undefined) continue
        if (!ACP_WRAPPED_CONTENT_ALLOWED_KEYS.has(key)) return false
      }
      const inner = item.content
      if (!inner || typeof inner !== 'object' || Array.isArray(inner) || inner.type !== 'text' || typeof inner.text !== 'string') return false
      for (const [key, value] of Object.entries(inner)) {
        if (value === undefined) continue
        if (!ACP_TEXT_CONTENT_ALLOWED_KEYS.has(key)) return false
      }
      continue
    }
    return false
  }
  return true
}

function validateClosedWorldAcpFileOp(req, platform, { requireAbsolute, requireTargets, sessionCwd = undefined }) {
  if (!req || typeof req !== 'object') return false
  if (typeof req.kind !== 'string' || !ACP_FILE_OP_KINDS.has(req.kind)) return false
  if (isUnsafeAcpToolName(req)) return false
  const rejectDotSegments = !requireAbsolute && (req.kind === 'move' || req.kind === 'delete')
  const locationPaths = new Set()
  const contentPaths = new Set()
  if (!validateAcpLocations(req.locations, platform, locationPaths, { requireAbsolute, rejectDotSegments })) return false
  if (!validateAcpContent(req.content, platform, contentPaths, { requireAbsolute, rejectDotSegments })) return false
  const rawInputState = { hasKeys: false, targets: new Set(), sources: new Set(), destinations: new Set() }
  const argsState = { hasKeys: false, targets: new Set(), sources: new Set(), destinations: new Set() }
  if (!validateAcpInput(req.rawInput, req.kind, platform, rawInputState, { requireAbsolute, rejectDotSegments })) return false
  if (!validateAcpInput(req.args, req.kind, platform, argsState, { requireAbsolute, rejectDotSegments })) return false
  if (rawInputState.targets.size > 0 && argsState.targets.size > 0 && !setsEqual(rawInputState.targets, argsState.targets)) {
    return false
  }
  const inputTargets = new Set([...rawInputState.targets, ...argsState.targets])
  const sources = new Set([...rawInputState.sources, ...argsState.sources])
  const destinations = new Set([...rawInputState.destinations, ...argsState.destinations])
  const auxPaths = new Set([...locationPaths, ...contentPaths])
  const hasInput = rawInputState.hasKeys || argsState.hasKeys

  if (sessionCwd !== undefined && (req.kind === 'move' || req.kind === 'delete')) {
    const affected = req.kind === 'move'
      ? new Set([...sources, ...auxPaths])
      : new Set([...inputTargets, ...auxPaths])
    for (const target of affected) {
      if (couldAffectSessionCwd(target, sessionCwd, platform)) return false
    }
  }

  if (req.kind === 'move') {
    if (!hasInput) return !requireTargets
    if (sources.size !== 1 || destinations.size !== 1) return false
    const [source] = sources
    const [destination] = destinations
    if (source === destination) return false
    for (const path of auxPaths) {
      if (path !== source && path !== destination) return false
    }
    return true
  }

  if (inputTargets.size > 0) {
    for (const path of auxPaths) {
      if (!inputTargets.has(path)) return false
    }
    return true
  }
  if (!hasInput) {
    if (auxPaths.size === 0) return !requireTargets
    if (locationPaths.size > 0 && contentPaths.size > 0 && !setsEqual(locationPaths, contentPaths)) return false
    return true
  }
  return false
}

// Strict preflight check when live cwd is unknown: requires toolCallId,
// closed-world `edit`/`delete`/`move` schema, and explicit absolute target paths.
export function acpActionHasExplicitAbsoluteTarget(req, platform = process.platform) {
  if (!req || typeof req !== 'object') return false
  if (typeof req.toolCallId !== 'string' || req.toolCallId.trim() === '') return false
  return validateClosedWorldAcpFileOp(req, platform, { requireAbsolute: true, requireTargets: true })
}

// Fail-closed recursive inspection for non-mutating ACP kinds (`read`, `search`,
// `think`, `fetch`, `switch_mode`). Any uninspectable depth/size overflow,
// non-plain structure, or shell/command key returns `true` (unsafe -> clear cwd).
function hasUnsafeOrUninspectableInput(value, state = { nodes: 0 }, depth = 0) {
  if (value === undefined || value === null) return false
  if (isAllowedPrimitive(value)) return false
  if (typeof value !== 'object') return true
  if (depth > MAX_READ_ONLY_INSPECT_DEPTH) return true
  state.nodes += 1
  if (state.nodes > MAX_READ_ONLY_INSPECT_NODES) return true
  if (Array.isArray(value)) {
    return value.some(item => hasUnsafeOrUninspectableInput(item, state, depth + 1))
  }
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined) continue
    if (ACP_CWD_UNSAFE_INPUT_KEYS.has(key.toLowerCase())) return true
    if (hasUnsafeOrUninspectableInput(item, state, depth + 1)) return true
  }
  return false
}

// Shared cwd-preservation gate for `AcpEngine.invalidateCwd`.
// - `read`/`search`/`think`/`fetch`/`switch_mode`: preserves cwd only when tool
//   name, content, and bounded input inspection all show no shell/terminal/unknown
//   structure (fail-closed on depth or size overflow).
// - `edit`/`delete`/`move`: reuses the exact same closed-world file-op validator
//   as `approval-review.js` (allowing relative workspace paths while rejecting
//   unrecognized keys, deep/unknown nested structures, unsafe tools, terminal
//   content, or conflicting targets).
// - `execute`, `other`, missing/unknown kinds: always fail closed (clear cwd).
export function isSafeCwdPreservingAcpCall(call, sessionCwd = undefined, platform = process.platform) {
  if (!call || typeof call !== 'object') return false
  if (isUnsafeAcpToolName(call)) return false
  if (ACP_FILE_OP_KINDS.has(call.kind)) {
    return validateClosedWorldAcpFileOp(call, platform, { requireAbsolute: false, requireTargets: false, sessionCwd })
  }
  if (!ACP_READ_ONLY_CWD_KINDS.has(call.kind)) return false
  if (!validateAcpContent(call.content, platform, new Set(), { requireAbsolute: false })) return false
  if (hasUnsafeOrUninspectableInput(call.rawInput) || hasUnsafeOrUninspectableInput(call.args)) return false
  return true
}
