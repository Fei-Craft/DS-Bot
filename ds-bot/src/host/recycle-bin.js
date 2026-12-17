// Recycle bin. Off unless config.recycleBin is true. While it is on, a Bot's
// delete does not unlink a file the Bot is allowed to change: the file moves
// into <home>/trash. The move runs in the host process, so it only accepts a
// path inside the Session's working folder or its extra folders. Anything
// outside stays put, and a delete whose paths cannot be read literally is
// refused instead of being handed to the real tool.
import { randomBytes } from 'node:crypto'
import { cp, lstat, mkdir, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { expandHome, within } from './folders.js'
import { unquote } from './text.js'

// Older DSH releases lack @deepseek-ai/dsh-fs-patch; patch parsing then falls
// back to the header scanner in splitPatchDeletes.
const { parsePatch } = await import('@deepseek-ai/dsh-fs-patch').catch(() => ({}))

const SHELL_TOOLS = new Set(['bash', 'pwsh', 'vault_shell', 'terminal_send', 'terminal_open'])
const SHELL_FIELDS = {
  bash: ['command', 'cmd', 'script'],
  pwsh: ['command', 'cmd', 'script'],
  vault_shell: ['command'],
  terminal_send: ['text', 'input', 'command', 'cmd'],
  terminal_open: ['command', 'cmd', 'script'],
}
const DELETE_VERBS = new Set(['rm', 'unlink', 'rmdir', 'del', 'erase', 'rd', 'remove-item', 'ri'])
const PS_VERBS = new Set(['remove-item', 'ri'])
const CMD_VERBS = new Set(['del', 'erase', 'rd'])
const NESTED_SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ash', 'ksh', 'pwsh', 'powershell', 'cmd'])
const INTERPRETERS = new Set(['python', 'python2', 'python3', 'node', 'nodejs', 'perl', 'ruby', 'php', 'osascript', 'deno', 'bun'])
const DELETE_SNIPPET = /\b(unlinkSync|rmSync|rmdirSync|removeSync|os\.remove|os\.unlink|shutil\.rmtree|fs\.rm|fs\.unlink|fs\.rmdir|File\.Delete|Directory\.Delete|\.unlink\(|Remove-Item)\b/
// Same prefixes parsePatch matches. The space after the colon is part of the
// prefix, so a hunk line that merely mentions the words does not qualify.
const PATCH_ADD = '*** Add File: '
const PATCH_DELETE = '*** Delete File: '
const PATCH_UPDATE = '*** Update File: '
// parsePatch trims with Unicode White_Space, not JavaScript \s.
const PATCH_WHITE = /\p{White_Space}/u
const MAX_SHELL_DEPTH = 4
const CONTROL_PREFIXES = new Set(['if', 'while', 'until', 'then', 'do', 'else', 'elif', '!'])
const LOOP_KEYWORDS = new Set(['for', 'while', 'until'])
const TERMINATORS = new Set(['done', 'fi', 'esac'])

const commandName = text => String(text ?? '').split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|cmd|bat|ps1|com)$/, '')
const refuse = reason => ({ action: 'refuse', reason })
const passthrough = () => ({ action: 'passthrough' })

export const recycleBinEnabled = config => config?.recycleBin === true
export const trashRootOf = home => join(home, 'trash')

function hasGlob(value) {
  return value.includes('*') || value.includes('?') || value.includes('[')
}

function takePath(paths, value) {
  if (typeof value !== 'string' || value.trim() === '' || value === '-') return 'a delete is missing a path'
  if (value.startsWith('~') && value !== '~' && !/^~[\\/]/.test(value)) return `cannot expand ${value}`
  if (hasGlob(value)) return 'wildcards are not moved; pass one explicit path at a time'
  if (/[$`]/.test(value)) return 'a delete path is not literal'
  paths.push(value)
  return undefined
}

function parseUnix(verb, rest) {
  let recursive = false
  let force = false
  let dirOnly = verb === 'rmdir'
  const paths = []
  let ended = false
  for (const token of rest) {
    const value = token.text
    if (!ended && value === '--') { ended = true; continue }
    if (!ended && value.startsWith('-') && value !== '-') {
      if (value.startsWith('--')) {
        const flag = value.split('=')[0]
        if (flag === '--recursive') recursive = true
        else if (flag === '--force') force = true
        else if (flag === '--dir') dirOnly = true
        else if (flag === '--verbose' || flag === '--interactive' || flag === '--ignore-fail-on-non-empty') {
          if (flag === '--ignore-fail-on-non-empty') force = true
        } else return refuse(`unsupported option ${flag}`)
        continue
      }
      if (!/^[rRfFidvI]+$/.test(value.slice(1))) return refuse(`unsupported option ${value}`)
      if (/[rR]/.test(value)) recursive = true
      if (value.includes('f')) force = true
      if (value.includes('d')) dirOnly = true
      continue
    }
    const problem = takePath(paths, value)
    if (problem) return refuse(problem)
  }
  if (verb === 'unlink') dirOnly = false
  return { action: 'trash', ops: [{ paths, recursive: verb === 'unlink' ? false : recursive, force, dirOnly }] }
}

function parseCmd(verb, rest) {
  let recursive = false
  let force = false
  const paths = []
  for (const token of rest) {
    const value = token.text
    if (/^\/[a-z]$/i.test(value)) {
      const flag = value.slice(1).toLowerCase()
      if (flag === 's') recursive = true
      else if (flag === 'f' || flag === 'q') force = true
      else if (flag === 'p') return refuse('an interactive delete was not run')
      else if (flag !== 'a') return refuse(`unsupported option ${value}`)
      continue
    }
    const problem = takePath(paths, value)
    if (problem) return refuse(problem)
  }
  return { action: 'trash', ops: [{ paths, recursive, force, dirOnly: verb === 'rd' }] }
}

function parsePowerShell(rest) {
  let recursive = false
  let force = false
  const paths = []
  for (let i = 0; i < rest.length; i += 1) {
    const value = rest[i].text
    const lower = value.toLowerCase()
    if (lower === '-recurse' || lower === '-r' || lower === '-rec') { recursive = true; continue }
    if (lower === '-force' || lower === '-fo') { force = true; continue }
    if (lower === '-whatif' || lower === '-confirm' || lower === '-wi' || lower === '-cf') return refuse('an interactive delete was not run')
    if (lower === '-include' || lower === '-exclude' || lower === '-filter') return refuse('wildcards are not moved; pass one explicit path at a time')
    if (lower === '-path' || lower === '-literalpath' || lower === '-lp') {
      const next = rest[i + 1]
      if (next === undefined) return refuse('a delete is missing a path')
      i += 1
      const problem = takePath(paths, next.text)
      if (problem) return refuse(problem)
      continue
    }
    const named = /^-(?:path|literalpath):(.*)$/i.exec(value)
    if (named) {
      const problem = takePath(paths, named[1])
      if (problem) return refuse(problem)
      continue
    }
    if (lower.startsWith('-')) {
      if (/^-(erroraction|ea|errorvariable|ev|verbose|vb|debug|db|warningaction|wa)$/i.test(lower)) {
        const next = rest[i + 1]
        if (next !== undefined && !next.text.startsWith('-')) i += 1
        continue
      }
      return refuse(`unsupported option ${value}`)
    }
    const problem = takePath(paths, value)
    if (problem) return refuse(problem)
  }
  return { action: 'trash', ops: [{ paths, recursive, force, dirOnly: false }] }
}

// Unquoted grouping is syntax. Quoted parentheses stay inside the token, so a
// name like "backup (2026)" is one path. `{` `}` split only at a word edge:
// `file{1}.txt` is still one path, while `{ rm x; }` is a group.
function wordEdge(char) {
  return char === undefined || /[\s;|&(){}<>#"'\\\n\r]/.test(char)
}

function scanCommand(command) {
  const segments = []
  let current = { tokens: [], redirections: [] }
  let token = ''
  let quote = null
  let tokenQuoted = false
  let tokenSingleQuoted = true
  let escapedFrom = null
  let redirecting = false
  const resetToken = () => {
    token = ''
    tokenQuoted = false
    tokenSingleQuoted = true
  }
  const pushToken = () => {
    if (token === '' && !tokenQuoted) return
    if (redirecting) {
      current.redirections.push(token)
      redirecting = false
      resetToken()
      return
    }
    const substitution = !tokenSingleQuoted && /[$`]|\$\(|\$\{|\$\w/.test(token)
    current.tokens.push({ text: token, substitution })
    resetToken()
  }
  const pushSegment = () => {
    pushToken()
    if (current.tokens.length > 0 || current.redirections.length > 0) segments.push(current)
    current = { tokens: [], redirections: [] }
    redirecting = false
  }
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i]
    if (escapedFrom !== null) {
      token += char
      if (escapedFrom !== "'") tokenSingleQuoted = false
      quote = escapedFrom
      escapedFrom = null
      continue
    }
    if (quote !== null) {
      if (char === quote) { quote = null; tokenQuoted = true; continue }
      if (char === '\\' && quote !== "'") { escapedFrom = quote; quote = null; continue }
      token += char
      if (quote === '"') tokenSingleQuoted = false
      continue
    }
    if (char === '\r' || char === '\n') { pushSegment(); continue }
    if (char === '#' && token === '' && !tokenQuoted) {
      while (i + 1 < command.length && command[i + 1] !== '\n' && command[i + 1] !== '\r') i += 1
      continue
    }
    if (char === '"' || char === "'") { quote = char; tokenQuoted = true; if (char === '"') tokenSingleQuoted = false; continue }
    if (char === '\\') {
      escapedFrom = null
      tokenSingleQuoted = false
      if (command[i + 1] === '\n') { i += 1; continue }
      if (command[i + 1] === '\r' && command[i + 2] === '\n') { i += 2; continue }
      i += 1
      if (i < command.length) token += command[i]
      continue
    }
    if (/[\s]/.test(char)) { pushToken(); continue }
    if (char === '>' || char === '<') {
      if (!tokenQuoted && /^\d+$/.test(token)) resetToken()
      else pushToken()
      redirecting = true
      continue
    }
    if (char === ';' || char === '|' || char === '&' || char === '(' || char === ')') { pushSegment(); continue }
    if (char === '{' && token === '' && !tokenQuoted) { pushSegment(); continue }
    if (char === '}' && wordEdge(command[i + 1])) { pushSegment(); continue }
    tokenSingleQuoted = false
    token += char
  }
  pushSegment()
  return segments
}

function peel(tokens) {
  let i = 0
  while (i < tokens.length) {
    const text = tokens[i].text
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(text)) { i += 1; continue }
    const name = commandName(text)
    if (CONTROL_PREFIXES.has(name)) { i += 1; continue }
    if (name === 'sudo') {
      i += 1
      while (i < tokens.length && tokens[i].text.startsWith('-')) {
        i += /^-(u|g|C|h|p|r|t|T|U)$/.test(tokens[i].text) ? 2 : 1
      }
      continue
    }
    if (name === 'command' || name === 'builtin' || name === 'nohup' || name === 'exec') {
      i += 1
      while (i < tokens.length && tokens[i].text.startsWith('-') && tokens[i].text !== '-') i += 1
      continue
    }
    if (name === 'nice' || name === 'time') {
      i += 1
      while (i < tokens.length && tokens[i].text.startsWith('-') && tokens[i].text !== '-') {
        i += name === 'nice' && tokens[i].text === '-n' ? 2 : 1
      }
      continue
    }
    if (name === 'timeout') {
      const start = i
      i += 1
      while (i < tokens.length && tokens[i].text.startsWith('-') && tokens[i].text !== '-') {
        i += /^(-k|--kill-after|-s|--signal)$/.test(tokens[i].text) ? 2 : 1
      }
      if (i >= tokens.length || !/^[0-9]/.test(tokens[i].text)) return { name: 'timeout', rest: tokens.slice(start + 1) }
      i += 1
      continue
    }
    if (name === 'env') {
      i += 1
      let chdir = false
      let sawSplit = false
      let splitText = ''
      while (i < tokens.length) {
        const item = tokens[i].text
        if (item === '--') { i += 1; break }
        if (item === '-C' || item === '--chdir') { chdir = true; i += 2; continue }
        if (item === '-S' || item === '--split-string') {
          sawSplit = true
          splitText = tokens[i + 1]?.text ?? ''
          i += 2
          continue
        }
        const chdirArg = /^--chdir=(.*)$/.exec(item)
        if (chdirArg) { chdir = true; i += 1; continue }
        const splitArg = /^--split-string=(.*)$/.exec(item)
        if (splitArg) { sawSplit = true; splitText = splitArg[1]; i += 1; continue }
        if (item.startsWith('-') && item !== '-') {
          if (item.startsWith('-C') && item.length > 2) { chdir = true; i += 1; continue }
          if (item.startsWith('-S') && item.length > 2) { sawSplit = true; splitText = item.slice(2); i += 1; continue }
          i += item === '-u' || item === '--unset' ? 2 : 1
          continue
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(item)) { i += 1; continue }
        break
      }
      // -C runs in another directory and -S re-parses a string. Either one hides
      // the path this module would resolve, so the caller refuses a delete there.
      if (sawSplit) return { name: 'env', wrap: 'split', splitText, rest: tokens.slice(i), token: tokens[i] }
      if (chdir) return { name: 'env', wrap: 'chdir', rest: tokens.slice(i), token: tokens[i] }
      continue
    }
    return { name, rest: tokens.slice(i + 1), token: tokens[i] }
  }
  return { name: undefined, rest: [], token: undefined }
}

function nestedScript(name, rest) {
  const texts = rest.map(token => token.text)
  if (name === 'cmd') {
    const at = texts.findIndex(token => /^\/[cC]$/.test(token))
    return at === -1 ? undefined : texts.slice(at + 1).join(' ')
  }
  if (name === 'pwsh' || name === 'powershell') {
    for (let i = 0; i < texts.length; i += 1) {
      const token = texts[i]
      if (/^(-c|-Command)$/i.test(token)) return texts[i + 1]
      const named = /^(-c|-Command):(.*)$/i.exec(token)
      if (named) return named[2]
    }
    return undefined
  }
  for (let i = 0; i < texts.length; i += 1) {
    const token = texts[i]
    if (token === '-c' || token === '--command') return texts[i + 1]
    if (token.startsWith('-') && !token.startsWith('--') && token.includes('c')) return texts[i + 1]
  }
  return undefined
}

function shellStyle(tool, verb, rest) {
  if (tool === 'pwsh' || tool === 'powershell' || PS_VERBS.has(verb)) return 'ps'
  if (rest.some(token => /^-(force|fo|recurse|rec|literalpath|lp|erroraction|ea)$/i.test(token.text))) return 'ps'
  if (tool === 'cmd' || CMD_VERBS.has(verb)) return 'cmd'
  return 'unix'
}

function classifySegment(segment, tool, depth) {
  const tokens = segment.tokens ?? []
  if (tokens.length === 0) return passthrough()
  if (depth > MAX_SHELL_DEPTH) return refuse('a nested delete was too deep to check, so it was not run')
  const peeled = peel(tokens)
  if (peeled.wrap === 'split') {
    const inner = classifyCommand(peeled.splitText ?? '', { tool }, depth + 1)
    if (inner.action !== 'passthrough') return refuse('env -S around a delete was not run')
    return passthrough()
  }
  if (peeled.wrap === 'chdir') {
    const inner = classifySegment({ tokens: peeled.rest, redirections: segment.redirections }, tool, depth + 1)
    if (inner.action !== 'passthrough') return refuse('env -C around a delete was not run')
    return passthrough()
  }
  const substituted = tokens.some(token => token.substitution)
  if (substituted && (DELETE_VERBS.has(peeled.name) || peeled.name === 'find' || peeled.name === 'git' || peeled.name === 'shred')) {
    return refuse('a delete command uses substitution, so its paths are not literal')
  }
  if (substituted) return passthrough()
  if ((segment.redirections ?? []).length > 0 && DELETE_VERBS.has(peeled.name)) {
    return refuse('a delete that also redirects was not run')
  }
  const { name, rest } = peeled
  if (name === undefined) return passthrough()
  if (name === 'timeout' || name === 'xargs') {
    if (rest.some(token => DELETE_VERBS.has(commandName(token.text)) || commandName(token.text) === 'shred')) {
      return refuse('this delete was not a single explicit command, so it was not run')
    }
    return passthrough()
  }
  if (name === 'find') {
    const texts = rest.map(token => token.text)
    if (texts.includes('-delete')) return refuse('find -delete was not run')
    for (let i = 0; i < texts.length; i += 1) {
      if (texts[i] === '-exec' || texts[i] === '-execdir' || texts[i] === '-ok' || texts[i] === '-okdir') {
        const next = commandName(texts[i + 1])
        if (DELETE_VERBS.has(next) || next === 'shred' || next === 'git') return refuse('find -exec of a delete was not run')
      }
    }
    return passthrough()
  }
  if (name === 'git') {
    let j = 0
    const texts = rest.map(token => token.text)
    while (j < texts.length && texts[j].startsWith('-')) {
      j += texts[j] === '-C' || texts[j] === '-c' || texts[j] === '--git-dir' || texts[j] === '--work-tree' ? 2 : 1
    }
    if (texts[j] === 'clean') return refuse('git clean was not run')
    if (texts[j] === 'rm' && !texts.slice(j + 1).includes('--cached')) return refuse('git rm was not run; git rm --cached leaves the file in place')
    return passthrough()
  }
  if (name === 'shred' || name === 'srm' || name === 'wipe') return refuse('a secure delete was not run')
  if (INTERPRETERS.has(name)) {
    const blob = [name, ...rest.map(token => token.text)].join('\n')
    if (DELETE_SNIPPET.test(blob)) return refuse('an interpreter command that deletes files was not run')
    return passthrough()
  }
  if (NESTED_SHELLS.has(name)) {
    const script = nestedScript(name, rest)
    if (script === undefined) return passthrough()
    const nestedTool = name === 'pwsh' || name === 'powershell' ? 'pwsh' : name === 'cmd' ? 'cmd' : 'bash'
    return classifyCommand(script, { tool: nestedTool }, depth + 1)
  }
  if (!DELETE_VERBS.has(name)) return passthrough()
  const style = shellStyle(tool, name, rest)
  if (style === 'ps') return parsePowerShell(rest)
  if (style === 'cmd') return parseCmd(name, rest)
  return parseUnix(name, rest)
}

function isSyntaxMarker(tokens) {
  if (tokens.length === 0) return true
  return tokens.every((token) => {
    const text = token.text
    if (/^[(){}]+$/.test(text)) return true
    const name = commandName(text)
    return CONTROL_PREFIXES.has(name) || TERMINATORS.has(name)
  })
}

// A loop is refused only when some segment inside it actually deletes, or when
// the command word itself is expanded (`do "$cmd"`). A read such as
// `for f in a.txt; do echo "$f"; done` stays on the real shell.
function refuseLoop(segments, tool, depth) {
  let depthLoop = 0
  for (const segment of segments) {
    const tokens = segment.tokens ?? []
    if (tokens.length === 0) continue
    const first = commandName(tokens[0].text)
    const opens = LOOP_KEYWORDS.has(first)
    if (opens) depthLoop += 1
    if (depthLoop > 0) {
      const decision = classifySegment(segment, tool, depth)
      if (decision.action === 'trash' || decision.action === 'refuse') {
        return refuse('a delete inside a loop was not run; run the delete as one explicit path at a time')
      }
      const command = peel(tokens).token
      if (command !== undefined && command.substitution === true) {
        return refuse('a loop command is not a literal name, so it was not run')
      }
    }
    if (depthLoop > 0 && commandName(peel(tokens).name) === 'done') depthLoop -= 1
  }
  return undefined
}

// What a shell command would delete. `passthrough` keeps the real tool.
// `trash` is only explicit paths. `refuse` is a delete this module will not run.
export function classifyCommand(command, { tool = 'bash' } = {}, depth = 0) {
  if (depth > MAX_SHELL_DEPTH) return refuse('a nested delete was too deep to check, so it was not run')
  if (typeof command !== 'string' || command.trim() === '') return passthrough()
  const segments = scanCommand(command)
  if (segments.length === 0) return passthrough()
  const loop = refuseLoop(segments, tool, depth)
  if (loop !== undefined) return loop
  const ops = []
  let other = false
  for (const segment of segments) {
    const tokens = segment.tokens ?? []
    if (isSyntaxMarker(tokens)) continue
    const decision = classifySegment(segment, tool, depth)
    if (decision.action === 'refuse') return decision
    if (decision.action === 'trash') ops.push(...decision.ops)
    else other = true
  }
  if (ops.length === 0) return passthrough()
  if (other) return refuse('a delete is mixed with other commands; run the delete on its own so it can go to the recycle bin')
  return { action: 'trash', ops }
}

function trimPatchEnd(value) {
  let end = value.length
  while (end > 0 && PATCH_WHITE.test(value.charAt(end - 1))) end -= 1
  return value.slice(0, end)
}

function trimPatch(value) {
  let start = 0
  while (start < value.length && PATCH_WHITE.test(value.charAt(start))) start += 1
  return trimPatchEnd(value.slice(start))
}

// Delete File sections of an apply_patch body, and the patch with those
// sections removed. parsePatch allows an indented header only at a block
// boundary: inside an Update File it keeps the leading whitespace (a context
// line starts with a space), and an Add File body is only the `+` lines. A
// `*** Delete File:` matched outside those bodies is removed. `stripped` is how
// many such lines were removed; the caller refuses the patch when that count
// disagrees with `deletes`, so a delete line is never handed to apply_patch.
export function splitPatchDeletes(input, operations) {
  const lines = String(input ?? '').split(/\r?\n/)
  const textDeletes = []
  const kept = []
  let stripped = 0
  let sawOther = false
  let op
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    const header = op === 'update' && index !== lines.length - 1 ? trimPatchEnd(line) : trimPatch(line)
    if (header.startsWith(PATCH_ADD)) {
      op = 'add'
      sawOther = true
      kept.push(line)
      continue
    }
    if (header.startsWith(PATCH_DELETE)) {
      op = 'delete'
      stripped += 1
      const path = unquote(header.slice(PATCH_DELETE.length))
      if (path !== '') textDeletes.push(path)
      continue
    }
    if (header.startsWith(PATCH_UPDATE)) {
      op = 'update'
      sawOther = true
      kept.push(line)
      continue
    }
    if (op === 'add' && line.startsWith('+')) {
      kept.push(line)
      continue
    }
    if (op === 'update') {
      kept.push(line)
      continue
    }
    kept.push(line)
  }
  const parsed = Array.isArray(operations)
    ? operations.filter(item => item?.kind === 'delete').map(item => item.path).filter(path => typeof path === 'string' && path !== '')
    : undefined
  const hasOtherOps = Array.isArray(operations)
    ? operations.some(item => item?.kind !== 'delete')
    : sawOther
  return { deletes: parsed ?? textDeletes, input: kept.join('\n'), hasOtherOps, stripped }
}

// parsePatch when available: a patch it rejects is handed to apply_patch
// unchanged, which reports the syntax error instead of a partial trash move.
export function parsePatchOperations(input) {
  if (typeof parsePatch !== 'function') return undefined
  try {
    return parsePatch(input)
  } catch {
    return null
  }
}

function commandText(name, args) {
  const fields = SHELL_FIELDS[name]
  if (fields === undefined || args === null || typeof args !== 'object') return undefined
  for (const field of fields) {
    const value = args[field]
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return undefined
}

function sessionIds(exec) {
  return [exec?.agent?.id, exec?.agent?.session?.id].filter(id => typeof id === 'string')
}

function isBotExec(rt, exec) {
  return sessionIds(exec).some(id => rt.isBotSession?.(id) === true)
}

// Where a relative delete resolves. The live folder the host tracks for the
// Session (rt.sessionFolder follows working_directory changes) outranks the
// static cwd written when the Session was created; the header is only the
// fallback. A persistent terminal runs its own shell with its own current
// directory, which the host cannot observe, so terminal_send refuses relative
// delete paths instead of guessing.
function cwdOf(rt, exec) {
  const args = exec.arguments ?? {}
  if (typeof args.workdir === 'string' && args.workdir !== '') return args.workdir
  if (typeof args.cwd === 'string' && args.cwd !== '') return args.cwd
  const session = exec.agent?.session
  const id = session?.id ?? exec.agent?.id
  const folder = rt.sessionFolder?.(session ?? { id })
  if (typeof folder === 'string' && folder !== '') return folder
  if (typeof session?.header?.cwd === 'string' && session.header.cwd !== '') return session.header.cwd
  return undefined
}

// Trusted delete roots. The primary workspace matches extra-folders: the sandbox
// workspace when it has one, otherwise a local agent's own folder (its header
// cwd is the shared team directory), otherwise the cwd the session was created
// with. A stale header cwd is not a root of its own, and a tool workdir only
// resolves relative paths.
async function rootsFor(rt, exec) {
  const session = exec.agent?.session ?? { id: exec.agent?.id }
  const id = session.id ?? exec.agent?.id
  const extras = typeof rt.extraDirsOfSession === 'function' ? rt.extraDirsOfSession(id) : []
  const extraList = Array.isArray(extras) ? extras : []
  let workspaceRoot
  try {
    workspaceRoot = rt.ctx?.get?.('sandboxPolicy')?.resolve?.({ session: exec.agent?.session })?.workspaceRoot
  } catch {
    workspaceRoot = undefined
  }
  const folder = rt.sessionFolder?.(session)
  const headerCwd = typeof session?.header?.cwd === 'string' && session.header.cwd !== '' ? session.header.cwd : undefined
  const primaryPath = typeof workspaceRoot === 'string' && workspaceRoot !== ''
    ? workspaceRoot
    : rt.isLocalAgentSession?.(id) === true
      ? folder
      : headerCwd ?? folder
  const candidates = [primaryPath, folder, ...extraList]
  const roots = []
  let primary
  for (const path of candidates) {
    if (typeof path !== 'string' || path === '') continue
    const real = await realpath(path).catch(() => undefined)
    if (real === undefined) continue
    if (path === primaryPath) primary = real
    if (roots.includes(real)) continue
    roots.push(real)
  }
  return { roots, primary }
}

function insideRoot(entry, roots) {
  const path = resolve(entry)
  return roots.some(root => path !== resolve(root) && within(path, root))
}

function resultOf(text, { error = false, exitCode = error ? 1 : 0 } = {}) {
  return {
    isError: error,
    ...(error ? { error: { message: text } } : {}),
    value: { kind: 'foreground', exitCode, stdout: { text: error ? '' : text }, stderr: { text: error ? text : '' } },
    content: [{ type: 'text', text: error ? `Error: ${text}` : text }],
  }
}

async function place(absPath, { trashRoot, now, tool, sessionId }) {
  const stamp = now.toISOString().replace(/[:.]/g, '')
  const dir = join(trashRoot, `${stamp}-${randomBytes(3).toString('hex')}`)
  const dest = join(dir, 'payload', basename(absPath))
  // Trash entries carry deleted private files, so the directory is not
  // group/other-readable on platforms that honor POSIX modes.
  await mkdir(join(dir, 'payload'), { recursive: true, mode: 0o700 })
  await writeFile(join(dir, 'entry.json'), `${JSON.stringify({
    from: absPath,
    to: dest,
    at: now.toISOString(),
    tool,
    ...(sessionId === undefined ? {} : { sessionId }),
  }, null, 2)}\n`)
  try {
    await rename(absPath, dest)
  } catch (error) {
    if (error?.code !== 'EXDEV') {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
      throw error
    }
    await cp(absPath, dest, { recursive: true, verbatimSymlinks: true, errorOnExist: true })
    await rm(absPath, { recursive: true })
  }
  return dest
}

// Validate one delete path without touching the file. Splitting validation
// from the move lets a mixed apply_patch run apply_patch first and only then
// commit the trash moves, so a refused or failed patch never strands files.
async function validatePath(token, op, { cwd, roots, trashRoot }) {
  const absPath = resolve(cwd, expandHome(token))
  let parentReal
  try {
    parentReal = await realpath(dirname(absPath))
  } catch (error) {
    if (error?.code === 'ENOENT') {
      if (op.force) return { missing: true, from: absPath, force: true }
      throw new Error(`cannot remove ${token}: No such file or directory`)
    }
    throw error
  }
  const entry = join(parentReal, basename(absPath))
  // trashRoot is join(home, 'trash'); home itself may be a symlink.
  const realTrash = await realpath(trashRoot).catch(() => resolve(trashRoot))
  if (insideRoot(entry, [realTrash]) || resolve(entry) === resolve(realTrash)) {
    throw new Error(`${token} is already in the recycle bin`)
  }
  if (!insideRoot(entry, roots)) throw new Error(`${token} is outside the working folders, so it was not moved`)
  let info
  try {
    info = await lstat(absPath)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      if (op.force) return { missing: true, from: absPath, force: true }
      throw new Error(`cannot remove ${token}: No such file or directory`)
    }
    throw error
  }
  if (info.isDirectory() && !info.isSymbolicLink()) {
    if (!op.recursive && !op.dirOnly) throw new Error(`cannot remove ${token}: Is a directory`)
    if (op.dirOnly && !op.recursive) {
      const names = await readdir(absPath)
      if (names.length > 0) {
        if (op.force) return { skipped: true, from: absPath, force: true }
        throw new Error(`cannot remove ${token}: Directory not empty`)
      }
    }
  } else if (op.dirOnly && !op.recursive) {
    throw new Error(`cannot remove ${token}: Not a directory`)
  }
  return { from: absPath, entry, force: op.force === true }
}

// Everything validatePath accepts, for approval and pre-commit inspection.
export async function validateOps(ops, context) {
  const targets = []
  for (const op of ops) {
    if (op.paths.length === 0) throw new Error('a delete is missing a path')
    for (const token of op.paths) targets.push(await validatePath(token, op, context))
  }
  return targets
}

function movedAncestor(from, placed) {
  const path = resolve(from)
  return placed.some(dir => path !== dir && within(path, dir))
}

async function commitTargets(targets, { trashRoot, tool, sessionId, now }) {
  const moved = []
  const placed = []
  for (const target of targets) {
    if (target.missing === true || target.skipped === true || target.to !== undefined) {
      moved.push(target)
      continue
    }
    try {
      const to = await place(target.from, { trashRoot, now, tool, sessionId })
      moved.push({ ...target, to })
      placed.push(resolve(target.from))
    } catch (error) {
      // Validation saw the path, then an earlier place in this batch removed it:
      // `rm -f dup dup`, or `rm -rf parent parent/child` after parent is gone.
      if (error?.code === 'ENOENT' && (target.force === true || movedAncestor(target.from, placed))) {
        moved.push({ ...target, missing: true })
        continue
      }
      throw error
    }
  }
  return moved
}

function reportMoved(moved) {
  const lines = moved.filter(item => item.to !== undefined).map(item => `- ${item.from} → ${item.to}`)
  if (lines.length === 0) return 'Nothing was removed. The recycle bin is on; missing paths were left as the delete command would leave them.'
  return ['Moved to the recycle bin:', ...lines].join('\n')
}

// Read-only windows of the host: a Session in read-only sandbox mode, the
// read-only span of a scheduled check, or a host that does not hold state.lock.
// In any of them a delete belongs to the real tool, which refuses it with the
// original error instead of the recycle bin writing around the boundary.
function writableNow(rt, exec) {
  if (rt.readOnly?.() !== undefined) return false
  if (rt.inScheduledCheck?.() === true) return false
  try {
    const session = exec?.agent?.session
    const mode = rt.ctx?.get?.('sandboxPolicy')?.resolve?.(session === undefined ? {} : { session })?.mode
    if (mode === 'read-only') return false
  } catch {
    return false
  }
  return true
}

// A shell delete into an extra folder asks the user, the same approval the
// real shell tool would raise for writing outside the workspace. Targets in
// the primary root (or already missing) are covered by the existing boundary.
function outsidePrimary(targets, primaryRoot) {
  if (primaryRoot === undefined) return []
  const root = resolve(primaryRoot)
  return targets.filter((target) => {
    // Canonical real paths on both sides: a symlinked workspace would read as
    // outside itself otherwise.
    if (target.entry === undefined || target.missing === true || target.skipped === true) return false
    const path = resolve(target.entry)
    return !within(path, root) || path === root
  })
}

function needsExtraApproval(targets, primaryRoot) {
  return outsidePrimary(targets, primaryRoot).length > 0
}

async function askApproval(rt, exec, targets, primaryRoot) {
  const approval = rt.ctx?.get?.('approval')
  const agent = exec.agent
  const list = outsidePrimary(targets, primaryRoot).map(target => target.from)
  const reason = `Delete ${list.length === 1 ? list[0] : `${list.length} paths`} outside the working folder into the recycle bin?`
  if (approval === undefined || agent?.session === undefined) {
    throw new Error(`${reason.slice(0, -1)}, and there is no way to ask for approval, so it was not run.`)
  }
  const request = {
    agent,
    toolName: exec.name,
    ...(exec.callId !== undefined ? { callId: exec.callId } : {}),
    reason,
    displayReason: { en: reason, zh: `把工作文件夹外的 ${list.length === 1 ? list[0] : `${list.length} 个路径`} 删除并移入回收站吗？` },
    ...(exec.signal ? { signal: exec.signal } : {}),
  }
  const evidence = { kind: 'recycle-bin-delete', paths: list, arguments: exec.arguments }
  // Full access otherwise pins this on a local approval card. The same option
  // is what a shell delete outside the workspace uses when the recycle bin is off.
  const outcome = await (rt.requestActionApproval ?? (item => approval.request(item)))(request, evidence, { allowFullAccess: true })
  if (outcome === 'allowed-once') return
  throw new Error(outcome === 'rejected'
    ? 'The delete was not allowed, so nothing was moved.'
    : outcome === 'cancelled'
      ? 'The approval was cancelled, so nothing was moved.'
      : 'The delete needs approval, and no one could answer, so nothing was moved.')
}

// Absolute, or a literal ~/ path: anything else in a terminal depends on the
// terminal's own current directory, which the host cannot observe.
function literalAbsolute(token) {
  return isAbsolute(expandHome(token))
}

function promptFor(rt, context) {
  if (!recycleBinEnabled(rt.config)) return ''
  const agent = context?.agent
  const id = agent?.session?.id ?? agent?.id
  if (typeof id !== 'string' || rt.isBotSession?.(id) !== true) return ''
  return [
    '## Recycle bin',
    'Deleting a file moves it into the recycle bin. It leaves its original path.',
    'Delete an explicit path with rm, rmdir, unlink, del, Remove-Item, or an apply_patch Delete File line, inside your working folder.',
    'Wildcards, find -delete, git clean, git rm, and a delete mixed with other commands are refused. Do not delete the working folder itself.',
  ].join('\n')
}

export function install(rt) {
  const { ctx } = rt
  const trashRoot = () => trashRootOf(rt.home)

  ctx.on('tools/execute', async function recycleBinExecute(exec, next) {
    if (!recycleBinEnabled(rt.config) || !isBotExec(rt, exec)) return next()
    const name = exec?.name
    try {
      if (name === 'apply_patch') {
        const input = exec.arguments?.input
        if (typeof input !== 'string' || input === '') return next()
        const operations = parsePatchOperations(input)
        // A patch the real parser cannot read is apply_patch's error to give.
        if (operations === null) return next()
        const split = splitPatchDeletes(input, operations ?? undefined)
        if (split.stripped !== split.deletes.length) {
          return resultOf('The recycle bin is on, so this delete was not run. The patch deletes could not be separated from the other changes, so nothing was changed.', { error: true })
        }
        if (split.deletes.length === 0) return next()
        if (!writableNow(rt, exec)) return next()
        const cwd = cwdOf(rt, exec)
        if (typeof cwd !== 'string' || cwd === '') return resultOf('The recycle bin is on, and this delete has no working folder, so it was not run.', { error: true })
        const { roots } = await rootsFor(rt, exec)
        if (roots.length === 0) return resultOf('The recycle bin is on, and this delete has no working folder, so it was not run.', { error: true })
        const context = {
          cwd, roots, trashRoot: trashRoot(), tool: name, sessionId: sessionIds(exec)[0], now: new Date(),
        }
        const targets = await validateOps([{ paths: split.deletes, recursive: true, force: false, dirOnly: false }], context)
        if (!split.hasOtherOps) {
          const moved = await commitTargets(targets, context)
          return resultOf(reportMoved(moved))
        }
        // The other file operations run first, exactly as without the recycle
        // bin; only their success commits the trash moves, so a patch the
        // sandbox or the approval flow refuses never strands the deleted files.
        exec.arguments = { ...exec.arguments, input: split.input }
        const result = await next()
        if (result !== null && typeof result === 'object' && result.isError === true) return result
        const moved = await commitTargets(targets, context)
        const text = reportMoved(moved)
        if (result !== null && typeof result === 'object' && Array.isArray(result.content)) {
          return { ...result, content: [...result.content, { type: 'text', text }] }
        }
        return result
      }
      if (!SHELL_TOOLS.has(name)) return next()
      const command = commandText(name, exec.arguments)
      if (command === undefined) return next()
      const tool = name === 'pwsh' ? 'pwsh' : 'bash'
      const decision = classifyCommand(command, { tool })
      if (decision.action === 'passthrough') return next()
      if (decision.action === 'refuse') {
        return resultOf(`The recycle bin is on, so this delete was not run. ${decision.reason}.`, { error: true })
      }
      if (!writableNow(rt, exec)) return next()
      if (name === 'terminal_send') {
        const relative = decision.ops.some(op => op.paths.some(token => !literalAbsolute(token)))
        if (relative) {
          return resultOf('The recycle bin is on, so this delete was not run. A terminal keeps its own current directory, so pass the delete path in full.', { error: true })
        }
      }
      const cwd = cwdOf(rt, exec)
      if (typeof cwd !== 'string' || cwd === '') return resultOf('The recycle bin is on, and this delete has no working folder, so it was not run.', { error: true })
      const { roots, primary } = await rootsFor(rt, exec)
      if (roots.length === 0) return resultOf('The recycle bin is on, and this delete has no working folder, so it was not run.', { error: true })
      const context = {
        cwd, roots, trashRoot: trashRoot(), tool: name, sessionId: sessionIds(exec)[0], now: new Date(),
      }
      const targets = await validateOps(decision.ops, context)
      // A shell delete that lands outside the session workspace asks the user,
      // as the real shell tool would for writing outside the workspace.
      if (needsExtraApproval(targets, primary)) await askApproval(rt, exec, targets, primary)
      const moved = await commitTargets(targets, context)
      return resultOf(reportMoved(moved))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return resultOf(`The recycle bin is on, so this delete was not run. ${message}`, { error: true })
    }
  })

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'bot-recycle-bin',
    order: 10316,
    interpolate: false,
    text: context => promptFor(rt, context),
  }), 'ds-bot: recycle bin section')
}
